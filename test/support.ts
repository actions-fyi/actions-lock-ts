import type { RepoFiles } from '../src/index.ts';

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const WORKFLOW_PATH = '.github/workflows/ci.yml';

export interface EntryFields {
  readonly ref?: string;
  readonly commit?: string;
  readonly hostname?: string;
  readonly uses?: readonly string[];
}

/** Writes one dependency entry. The ref defaults to the one in the key. */
export function entry(key: string, fields: EntryFields = {}): string {
  const {
    ref = key.slice(key.indexOf('@') + 1),
    commit = `sha1-${SHA_A}`,
    hostname,
    uses,
  } = fields;
  return [
    `  '${key}':`,
    ...(hostname === undefined ? [] : [`    hostname: ${hostname}`]),
    `    ref: '${ref}'`,
    `    commit: '${commit}'`,
    '    owner_id: 1',
    '    repo_id: 2',
    ...(uses ? ['    uses:', ...uses.map((use) => `      - '${use}'`)] : []),
    '',
  ].join('\n');
}

/** Writes a v0.0.3 lockfile, with the pins of {@link WORKFLOW_PATH}. */
export function lockfile(pins: readonly string[], entries: readonly string[]): string {
  const list = pins.length ? `\n${pins.map((pin) => `    - '${pin}'\n`).join('')}` : ' []\n';
  const dependencies = entries.length ? `dependencies:\n${entries.join('')}` : '';
  return `version: 'v0.0.3'\nworkflows:\n  '${WORKFLOW_PATH}':${list}${dependencies}`;
}

/** Writes a workflow with one job and one step for each value. */
export function workflow(...uses: readonly string[]): string {
  const steps = uses.map((value) => `      - uses: ${value}\n`).join('');
  return `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n${steps}`;
}

export function composite(...uses: readonly string[]): string {
  const steps = uses.map((value) => `    - uses: ${value}\n`).join('');
  return `runs:\n  using: composite\n  steps:\n    - run: echo\n      shell: bash\n${steps}`;
}

/** A repository held in memory. */
export function repository(contents: Readonly<Record<string, string>>): RepoFiles {
  const files = new Map(Object.entries(contents));
  return {
    list: async (directory) =>
      [...files.keys()]
        .filter((path) => path.startsWith(`${directory}/`))
        .map((path) => path.slice(directory.length + 1))
        .filter((name) => !name.includes('/')),
    read: async (path) => files.get(path),
  };
}

/** Returns what `run` throws, so that a test can check its class and fields. */
export function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error');
}
