/**
 * Runs `gh actions-lock` on every scenario and stores what it reports and
 * writes, which the library's results are compared with:
 *
 *   node scripts/record-scenarios.ts path/to/gh-actions-lock
 *
 * The tool sends its requests to the made-up GitHub of the tests, through gh's
 * `http_unix_socket` setting. Nothing leaves the machine.
 */
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { LOCKFILE_PATH } from '../src/lockfile.ts';
import { FakeGitHub, type FakeResponse } from '../test/fake-github.ts';
import { toolFlags, type Recording } from '../test/scenarios/recordings.ts';
import { SCENARIOS, type Scenario } from '../test/scenarios/scenarios.ts';

const OUTPUT = new URL('../test/fixtures/scenarios.json', import.meta.url);
const GRAPHQL_PATH = '/graphql';

interface ToolOutput {
  readonly valid: boolean;
  readonly findings: Recording['findings'] | null;
}

async function answer(github: FakeGitHub, request: IncomingMessage): Promise<FakeResponse> {
  const { pathname, searchParams } = new URL(request.url ?? '', 'http://localhost');
  if (pathname !== GRAPHQL_PATH) {
    return github.get(decodeURIComponent(pathname), searchParams);
  }
  // The body that the tool's GraphQL client always sends.
  const { query, variables } = JSON.parse(await text(request)) as {
    readonly query: string;
    readonly variables?: Readonly<Record<string, unknown>>;
  };
  return await github.query(query, variables ?? {});
}

/** Runs the tool, and returns what it printed whatever its exit code is. */
async function runTool(
  tool: string,
  flags: readonly string[],
  directory: string,
  home: string,
): Promise<ToolOutput> {
  const env = {
    PATH: process.env['PATH'],
    HOME: home,
    GH_CONFIG_DIR: home,
    GH_HOST: 'github.com',
    GH_TOKEN: 'made-up-token',
    GH_ACTIONS_LOCK_REPO_ROOT: directory,
    GH_ACTIONS_LOCK_CACHE_DIR: join(home, 'cache'),
  };
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((done) => {
    execFile(tool, flags, { cwd: directory, env }, (_, stdout, stderr) => {
      done({ stdout, stderr });
    });
  });
  if (!stdout) {
    throw new Error(`no output from ${tool} ${flags.join(' ')}: ${stderr}`);
  }
  // The tool's own --json format.
  return JSON.parse(stdout) as ToolOutput;
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function record(tool: string, home: string, scenario: Scenario): Promise<Recording> {
  const directory = await mkdtemp(join(home, 'repository-'));
  const files = Object.entries(scenario.files);
  for (const [path, content] of files) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  const { valid, findings } = await runTool(tool, toolFlags(scenario), directory, home);
  const paths = new Set([...Object.keys(scenario.files), LOCKFILE_PATH]);
  const written = await Promise.all(
    [...paths].map(async (path) => [path, await readIfPresent(join(directory, path))] as const),
  );
  return {
    valid,
    findings: (findings ?? []).map(({ category, severity, workflow, dependency }) => ({
      category,
      severity,
      ...(workflow && { workflow }),
      ...(dependency && { dependency }),
    })),
    changes: Object.fromEntries(
      written.filter(([path, content]) => content !== (scenario.files[path] ?? null)),
    ),
  };
}

const [, , toolPath] = process.argv;
if (!toolPath) {
  throw new Error('usage: node scripts/record-scenarios.ts path/to/gh-actions-lock');
}
const home = await mkdtemp(join(tmpdir(), 'record-scenarios-'));
const socket = join(home, 'github.sock');
await writeFile(join(home, 'config.yml'), `http_unix_socket: ${socket}\n`);

let github = new FakeGitHub({ repositories: {} });
const server = createServer((request, response) => {
  // A failed answer is left unhandled, so it ends the script instead of being recorded.
  void answer(github, request).then(({ status, body }) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
});
server.listen(socket);
await once(server, 'listening');
try {
  const recordings: Record<string, Recording> = {};
  for (const scenario of SCENARIOS) {
    github = new FakeGitHub(scenario.world);
    recordings[scenario.name] = await record(resolve(toolPath), home, scenario);
  }
  await writeFile(OUTPUT, `${JSON.stringify(recordings, null, 2)}\n`);
} finally {
  server.close();
  await rm(home, { recursive: true });
}
