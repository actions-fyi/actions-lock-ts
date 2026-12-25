import { describe, expect, test } from 'vitest';
import {
  Category,
  LOCKFILE_PATH,
  LockfileError,
  verifyLocal,
  WorkflowError,
  type Finding,
  type RepoFiles,
  type Report,
} from '../src/index.ts';
import {
  composite,
  entry,
  lockfile,
  repository,
  SHA_A,
  SHA_B,
  workflow,
  WORKFLOW_PATH,
} from './support.ts';

const CHECKOUT = lockfile(['actions/checkout@v4'], [entry('actions/checkout@v4')]);

async function verify(
  uses: readonly string[],
  lock: string | undefined,
  files: Readonly<Record<string, string>> = {},
): Promise<Report> {
  return await verifyLocal(
    repository({
      [WORKFLOW_PATH]: workflow(...uses),
      ...(lock !== undefined && { [LOCKFILE_PATH]: lock }),
      ...files,
    }),
  );
}

function summarize({ findings }: Report): readonly string[] {
  return findings.map(({ category, severity, dependency }) =>
    [category, severity, dependency].filter(Boolean).join(' '),
  );
}

function only({ findings }: Report): Finding {
  expect(findings).toHaveLength(1);
  const [finding] = findings;
  if (!finding) {
    throw new Error('expected a finding');
  }
  return finding;
}

describe('pins', () => {
  test('a covered workflow has no findings', async () => {
    expect(await verify(['actions/checkout@v4'], CHECKOUT)).toEqual({ valid: true, findings: [] });
  });

  test('owner and repository may be spelled in any case', async () => {
    expect((await verify(['Actions/Checkout@v4'], CHECKOUT)).valid).toBe(true);
  });

  test('actions in one repository share a pin', async () => {
    const lock = lockfile(['actions/cache@v4'], [entry('actions/cache@v4')]);
    const report = await verify(['actions/cache/save@v4', 'actions/cache/restore@v4'], lock);
    expect(report.findings).toEqual([]);
  });

  test.each([
    {
      name: 'an action without an entry',
      uses: ['actions/checkout@v4', 'actions/setup-go@v5'],
      lock: CHECKOUT,
      findings: ['not-pinned error actions/setup-go@v5'],
    },
    {
      name: 'an action without a lockfile',
      uses: ['actions/checkout@v4'],
      lock: undefined,
      findings: ['not-pinned error actions/checkout@v4'],
    },
    {
      name: 'a full SHA without an entry',
      uses: [`actions/checkout@${SHA_B}`],
      lock: undefined,
      findings: [
        `not-pinned error actions/checkout@${SHA_B}`,
        `sha-as-ref warning actions/checkout@${SHA_B}`,
      ],
    },
    {
      name: 'a full SHA whose repository is pinned at another ref',
      uses: ['actions/checkout@v4', `actions/checkout@${SHA_B}`],
      lock: CHECKOUT,
      findings: [
        `not-pinned error actions/checkout@${SHA_B}`,
        `sha-as-ref warning actions/checkout@${SHA_B}`,
      ],
    },
    {
      name: 'a full SHA locked only under its tag',
      uses: [`actions/checkout@${SHA_A}`],
      lock: CHECKOUT,
      findings: [
        `not-pinned error actions/checkout@${SHA_A}`,
        `sha-as-ref warning actions/checkout@${SHA_A}`,
        'stale error actions/checkout@v4',
      ],
    },
    {
      name: 'another ref than the lockfile',
      uses: ['actions/checkout@v3'],
      lock: CHECKOUT,
      findings: ['ref-changed error actions/checkout@v3', 'stale error actions/checkout@v4'],
    },
    {
      name: 'an entry that no step uses',
      uses: [],
      lock: CHECKOUT,
      findings: ['stale error actions/checkout@v4'],
    },
  ])('reports $name', async ({ uses, lock, findings }) => {
    const report = await verify(uses, lock);
    expect(summarize(report)).toEqual(findings);
    expect(report.valid).toBe(false);
  });

  test('a full SHA with an entry is only a warning, in either case', async () => {
    const key = `actions/checkout@${SHA_A}`;
    const lock = lockfile([key], [entry(key, { ref: 'v4' })]);
    const report = await verify([`actions/checkout@${SHA_A.toUpperCase()}`], lock);
    expect(summarize(report)).toEqual([`sha-as-ref warning ${key}`]);
    expect(report.valid).toBe(true);
  });

  test('says what to do about a missing pin', async () => {
    expect(only(await verify(['actions/setup-go@v5'], undefined))).toEqual({
      category: Category.NotPinned,
      severity: 'error',
      workflow: WORKFLOW_PATH,
      dependency: 'actions/setup-go@v5',
      detail: 'used in workflow but not pinned in lockfile (actions/setup-go@v5)',
      remediation: 'pin with `gh actions-lock`',
    });
  });
});

describe('a workflow without actions', () => {
  test('is covered by an empty entry', async () => {
    expect((await verify([], lockfile([], []))).findings).toEqual([]);
  });

  test('still needs an entry', async () => {
    const finding = only(await verify([], undefined));
    expect(finding).toMatchObject({
      category: Category.NotPinned,
      severity: 'error',
      detail: 'workflow has no lockfile entry',
    });
    expect(finding).not.toHaveProperty('dependency');
  });
});

describe('entries that record their own SHA as their ref', () => {
  const key = `actions/cache@${SHA_A}`;

  test('are reported for the workflow that uses them', async () => {
    const report = await verify([key], lockfile([key], [entry(key)]));
    expect(summarize(report)).toEqual([`not-pinned error ${key}`, `sha-as-ref warning ${key}`]);
    expect(report.findings[0]).toMatchObject({
      detail: expect.stringContaining(`${key} records ref ${SHA_A.slice(0, 12)}, a commit SHA`),
      remediation: 'run `gh actions-lock` to record the tag or branch this commit came from',
    });
  });

  test('are reported once when only another entry, or nothing, uses them', async () => {
    const parent = 'actions/checkout@v4';
    const orphan = `actions/setup-go@${SHA_A}`;
    const lock = lockfile([parent], [entry(parent, { uses: [key] }), entry(key), entry(orphan)]);
    const report = await verify([parent], lock);
    expect(summarize(report)).toEqual([`not-pinned error ${key}`, `not-pinned error ${orphan}`]);
    expect(report.findings.map(({ detail }) => detail)).toEqual([
      expect.stringContaining(`used by ${parent}`),
      expect.stringContaining('used by no workflow'),
    ]);
  });

  test('name the workflow file that is gone', async () => {
    const lock = lockfile([key], [entry(key)]).replace(WORKFLOW_PATH, '.github/workflows/gone.yml');
    const [finding] = (await verify([], lock)).findings;
    expect(finding).toMatchObject({ workflow: '.github/workflows/gone.yml', dependency: key });
  });
});

describe('the lock graph', () => {
  const parent = 'octo/comp@v1';
  const child = 'octo/child@v2';

  test('may not lead to a missing entry', async () => {
    const lock = lockfile([parent], [entry(parent, { uses: [child] })]);
    expect(only(await verify([parent], lock))).toMatchObject({
      category: Category.IncompleteLockfile,
      severity: 'error',
      dependency: parent,
      detail: `lock graph is incomplete: ${parent} uses ${child}, which has no dependencies entry`,
      remediation: expect.stringContaining('gh actions-lock --relock'),
    });
  });

  test('is followed to the end', async () => {
    const deep = [entry(parent, { uses: [child] }), entry(child, { uses: ['octo/leaf@v3'] })];
    const finding = only(await verify([parent], lockfile([parent], deep)));
    expect(finding.detail).toContain(`${child} uses octo/leaf@v3`);
  });

  test('includes the pins of the workflow itself', async () => {
    const finding = only(await verify([parent], lockfile([parent], [])));
    expect(finding.detail).toContain(`the workflow uses ${parent}`);
  });

  test('is not followed from a pin that the workflow no longer uses', async () => {
    const lock = lockfile([parent], [entry(parent, { uses: [child] })]);
    expect(summarize(await verify([], lock))).toEqual([`stale error ${parent}`]);
  });
});

describe('$/ actions', () => {
  const invalid = Category.InvalidSelfRepositoryRef;

  test('need no pin themselves', async () => {
    const report = await verify(['$/.github/actions/mine'], lockfile([], []), {
      '.github/actions/mine/action.yml': 'runs:\n  using: node20\n  main: index.js\n',
    });
    expect(report).toEqual({ valid: true, findings: [] });
  });

  test('need no pin as reusable workflows', async () => {
    const report = await verify([], lockfile([], []), {
      [WORKFLOW_PATH]: 'jobs:\n  call:\n    uses: $/.github/workflows/reusable.yml\n',
    });
    expect(report.findings).toEqual([]);
  });

  test('bring in the actions they use', async () => {
    const files = { 'actions/root/action.yml': composite('actions/checkout@v4') };
    expect((await verify(['$/actions/root'], CHECKOUT, files)).valid).toBe(true);
    expect(summarize(await verify(['$/actions/root'], lockfile([], []), files))).toEqual([
      'not-pinned error actions/checkout@v4',
    ]);
  });

  test.each([
    { name: 'a missing action', uses: '$/actions/missing', detail: "can't inspect" },
    {
      name: 'a ref',
      uses: '$/actions/root@v1',
      detail: 'must not carry an @ref: $/actions/root@v1',
    },
    {
      name: 'a nested ref',
      uses: '$/actions/root',
      detail: 'must not carry an @ref: $/actions/child@v1',
    },
  ])('report $name', async ({ uses, detail }) => {
    const report = await verify([uses], lockfile([], []), {
      'actions/root/action.yml': composite('$/actions/child@v1'),
    });
    expect(only(report)).toMatchObject({
      category: invalid,
      severity: 'error',
      detail: expect.stringContaining(detail),
    });
    expect(report.valid).toBe(false);
  });

  // Another repository can run the action without this lockfile, so a SHA in
  // it is its only pin and must not be reported.
  test.each([
    [SHA_A, []],
    [SHA_B, [`sha-as-ref warning octo/cache@${SHA_A}`]],
  ])('that pin the commit %s excuse only that commit', async (sha, findings) => {
    const keys = [...new Set([`octo/cache@${SHA_A}`, `octo/cache@${sha}`])];
    const entries = keys.map((key) =>
      entry(key, { ref: 'v2', commit: `sha1-${key.slice(key.indexOf('@') + 1)}` }),
    );
    const report = await verify([`octo/cache@${SHA_A}`, '$/mine'], lockfile(keys, entries), {
      'mine/action.yml': composite(`octo/cache/restore@${sha}`),
    });
    expect(summarize(report)).toEqual(findings);
  });
});

describe('./ actions', () => {
  test('are a warning, and other actions stay checked', async () => {
    const report = await verify(['actions/missing@v1', './my-action'], lockfile([], []));
    expect(summarize(report)).toEqual([
      'local-action warning',
      'not-pinned error actions/missing@v1',
    ]);
    expect(report.findings[0]?.detail).toBe('cannot follow workspace-local action ./my-action');
  });

  test('are an error when they use remote actions', async () => {
    const report = await verify(['./mine'], lockfile([], []), {
      'mine/action.yml': composite('actions/checkout@v4'),
    });
    expect(only(report)).toMatchObject({
      category: Category.LocalAction,
      severity: 'error',
      detail: expect.stringContaining("the lockfile can't cover it"),
    });
  });

  test('are reported inside $/ actions with their file', async () => {
    const report = await verify(['$/outer'], lockfile([], []), {
      'outer/action.yml': composite('./mine', './other'),
      'mine/action.yml': composite('actions/checkout@v4'),
    });
    expect(report.findings.map(({ detail }) => detail)).toEqual([
      expect.stringContaining('Change it to $/mine in outer/action.yml'),
      'cannot follow workspace-local action ./other used by $/outer',
    ]);
  });
});

describe('files', () => {
  test.each([
    ['is not YAML', 'jobs: [\n'],
    ['has an expression', workflow('${{ matrix.action }}')],
    ['has a value the backend rejects', workflow('actions/checkout')],
  ])('a workflow that %s is one finding', async (_, text) => {
    const report = await verify([], CHECKOUT, { [WORKFLOW_PATH]: text });
    expect(only(report)).toMatchObject({
      category: Category.InvalidWorkflow,
      severity: 'error',
      workflow: WORKFLOW_PATH,
    });
  });

  test('every workflow is checked, in order of its path', async () => {
    const report = await verify(['a/b@v1'], lockfile([], []), {
      '.github/workflows/b.yaml': workflow('a/b@v1'),
      '.github/workflows/a.yml': workflow('a/b@v1'),
      '.github/workflows/notes.md': 'text',
      '.github/workflows/nested/c.yml': workflow('a/b@v1'),
    });
    expect(report.findings.map((finding) => finding.workflow)).toEqual([
      '.github/workflows/a.yml',
      '.github/workflows/b.yaml',
      WORKFLOW_PATH,
    ]);
  });

  test('a file that vanished after it was listed is a finding', async () => {
    const files: RepoFiles = { list: async () => ['ci.yml'], read: async () => undefined };
    expect(only(await verifyLocal(files)).category).toBe(Category.InvalidWorkflow);
  });

  test('a repository without workflows is refused', async () => {
    await expect(verifyLocal(repository({ 'README.md': '' }))).rejects.toThrow(WorkflowError);
  });

  test('an action definition among the workflows is refused', async () => {
    const files = repository({ [WORKFLOW_PATH]: composite('a/b@v1') });
    await expect(verifyLocal(files)).rejects.toThrow(WorkflowError);
  });

  test('a lockfile that cannot be used is an error, not a finding', async () => {
    await expect(verify([], 'version: garbage\n')).rejects.toThrow(LockfileError);
  });

  test('a failed read is passed on', async () => {
    const failure = new Error('HTTP 503');
    const files: RepoFiles = {
      list: async () => ['ci.yml'],
      read: () => Promise.reject(failure),
    };
    await expect(verifyLocal(files)).rejects.toBe(failure);
  });
});
