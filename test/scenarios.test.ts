import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';
import { Category, lock, verify } from '../src/index.ts';
import { LOCKFILE_PATH } from '../src/lockfile.ts';
import { FakeGitHub } from './fake-github.ts';
import type { Recording } from './scenarios/recordings.ts';
import { SCENARIOS } from './scenarios/scenarios.ts';
import { repository } from './support.ts';

// Written by scripts/record-scenarios.ts.
const recordings = JSON.parse(
  await readFile(new URL('fixtures/scenarios.json', import.meta.url), 'utf8'),
) as Readonly<Record<string, Recording>>;

/** Warnings that the tool still shows after its own write settled them, see PARITY.md. */
const SETTLED: ReadonlySet<Category> = new Set([Category.RefMoved, Category.RepoRenamed]);

/** The tool names no action in this finding. */
const UNNAMED: ReadonlySet<Category> = new Set([Category.VersionRef]);

function describeFindings(findings: Recording['findings']): readonly string[] {
  return findings
    .map(({ category, severity, workflow, dependency = '' }) =>
      [category, severity, workflow, UNNAMED.has(category) ? '' : dependency.toLowerCase()].join(
        ' ',
      ),
    )
    .toSorted();
}

describe('gives the same result as gh actions-lock', () => {
  test('for every recorded scenario, and no other', () => {
    expect(SCENARIOS.map(({ name }) => name)).toEqual(Object.keys(recordings));
  });

  test.each(SCENARIOS)('$name', async ({ name, mode, files, options, world, extra }) => {
    const recorded = recordings[name];
    const repo = repository(files);
    const github = new FakeGitHub(world);
    const { valid, findings, changes } =
      mode === 'lock'
        ? await lock(repo, github, options)
        : { ...(await verify(repo, github, options)), changes: new Map() };

    const isSettled = ({ category }: Recording['findings'][number]): boolean =>
      mode === 'lock' && valid && SETTLED.has(category);
    expect(valid).toBe(recorded?.valid);
    expect(describeFindings(findings.filter(({ category }) => category !== extra))).toEqual(
      describeFindings(recorded?.findings.filter((finding) => !isSettled(finding)) ?? []),
    );
    expect(
      Object.fromEntries([...changes].map(([path, content]) => [path, content ?? null])),
    ).toEqual(recorded?.changes);
  });
});

test.each(SCENARIOS.filter(({ mode, files }) => mode === 'lock' && !files[LOCKFILE_PATH]))(
  'a second run changes nothing: $name',
  async ({ files, options, world }) => {
    const { changes } = await lock(repository(files), new FakeGitHub(world), options);
    const written = Object.entries(files).map(([path, text]) => [path, changes.get(path) ?? text]);
    const lockfileText = changes.get(LOCKFILE_PATH);
    const after = repository({
      ...Object.fromEntries(written),
      ...(lockfileText !== undefined && { [LOCKFILE_PATH]: lockfileText }),
    });
    const second = await lock(after, new FakeGitHub(world), options);
    expect(second.changes).toEqual(new Map());
  },
);
