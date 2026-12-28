import { describe, expect, test } from 'vitest';
import {
  Category,
  lock,
  lockChanges,
  LockfileError,
  parseLockfile,
  verify,
  type ChangeOptions,
  type ChangeResult,
} from '../src/index.ts';
import { LOCKFILE_PATH } from '../src/lockfile.ts';
import { FakeGitHub, shaOf, type FakeRepository, type FakeWorld } from './fake-github.ts';
import { composite, repository, workflow } from './support.ts';

const CI = '.github/workflows/ci.yml';
const RELEASE = '.github/workflows/release.yml';
const ACTION = 'tools/build/action.yml';

const JAVASCRIPT = 'runs:\n  using: node24\n  main: index.js\n';

type Files = Readonly<Record<string, string>>;

/** GitHub with `v1` of each action at the given commit. */
function world(v1: 'first' | 'second'): FakeWorld {
  const own = (id: number, extra: Files = {}): FakeRepository => {
    const files = { 'action.yml': JAVASCRIPT, ...extra };
    return {
      id,
      commits: { first: { files }, second: { parent: 'first', files }, fork: { files } },
      tags: { v1, 'v2.0.0': 'second' },
      branches: { main: 'second' },
    };
  };
  return {
    repositories: {
      'octo/tool': own(1),
      'octo/other': own(2),
      'octo/child': own(3),
      'octo/parent': own(4, { 'action.yml': composite('octo/child@v1') }),
      'octo/folders': own(5, { 'save/action.yml': composite('octo/child@v1') }),
    },
  };
}

/** The tags when the base was locked. They have all moved since. */
const BEFORE = world('first');
const NOW = world('second');

/** Locks files as they are, with the pins that `pins` has already. */
async function locked(files: Files, at: FakeWorld = BEFORE): Promise<Files> {
  const { valid, changes } = await lock(repository(files), new FakeGitHub(at), {
    narrow: false,
    ignoreLocalActions: true,
  });
  expect(valid).toBe(true);
  return { ...files, [LOCKFILE_PATH]: changes.get(LOCKFILE_PATH) ?? files[LOCKFILE_PATH] ?? '' };
}

/** The lockfile of `files`, for a repository that has other ones. */
async function lockfileOf(files: Files, at?: FakeWorld): Promise<string> {
  return (await locked(files, at))[LOCKFILE_PATH] ?? '';
}

interface Outcome extends ChangeResult {
  /** The head with the changes. */
  readonly after: Files;
  /** The lines of the lockfile that changed, with their sign. */
  readonly pins: Readonly<Record<string, string>>;
  readonly requests: readonly string[];
}

/** The name of the fake commit that each action is locked to. */
function pinsOf(files: Files): Readonly<Record<string, string>> {
  const text = files[LOCKFILE_PATH];
  const dependencies = text === undefined ? [] : [...parseLockfile(text).dependencies];
  return Object.fromEntries(
    dependencies.map(([key, { commit }]) => {
      const [name = ''] = key.split('@');
      const commits = ['first', 'second', 'fork'];
      return [key, commits.find((id) => commit.endsWith(shaOf(name, id))) ?? commit];
    }),
  );
}

async function run(base: Files, head: Files, options: ChangeOptions = {}): Promise<Outcome> {
  const github = new FakeGitHub(NOW);
  const result = await lockChanges(repository(base), repository(head), github, {
    narrow: false,
    ...options,
  });
  const after = Object.fromEntries(
    Object.entries({ ...head, ...Object.fromEntries(result.changes) }).flatMap(([path, text]) =>
      text === undefined ? [] : [[path, text]],
    ),
  );
  return { ...result, after, pins: pinsOf(after), requests: github.requests };
}

function listOf({ after }: Outcome, path: string): readonly string[] | undefined {
  return parseLockfile(after[LOCKFILE_PATH] ?? '').workflows.get(path);
}

function without(files: Files, path: string): Files {
  return Object.fromEntries(Object.entries(files).filter(([name]) => name !== path));
}

function edit(files: Files, change: (lockfile: string) => string): Files {
  const text = change(files[LOCKFILE_PATH] ?? '');
  expect(text).not.toBe(files[LOCKFILE_PATH]);
  return { ...files, [LOCKFILE_PATH]: text };
}

function categoriesOf(findings: ChangeResult['findings']): readonly string[] {
  return findings.map(({ category, severity }) => `${severity} ${category}`);
}

describe('follows what the head changes', async () => {
  const base = await locked({ [CI]: workflow('octo/tool@v1', 'octo/parent@v1') });
  const all = { 'octo/tool@v1': 'first', 'octo/parent@v1': 'first', 'octo/child@v1': 'first' };

  test.each([
    [
      'locks an added action',
      { [CI]: workflow('octo/tool@v1', 'octo/parent@v1', 'octo/other@v1') },
      { ...all, 'octo/other@v1': 'second' },
    ],
    [
      'locks a new version with all it uses at their locked commits',
      { [CI]: workflow('octo/tool@v1', 'octo/parent@v2.0.0') },
      { 'octo/tool@v1': 'first', 'octo/parent@v2.0.0': 'second', 'octo/child@v1': 'first' },
    ],
    [
      'removes what nothing uses any more',
      { [CI]: workflow('octo/tool@v1') },
      { 'octo/tool@v1': 'first' },
    ],
    ['gives a new workflow the entry of another one', { [RELEASE]: workflow('octo/tool@v1') }, all],
    ['adds a new workflow without actions', { [RELEASE]: workflow() }, all],
    [
      'reads the actions of a new folder',
      {
        [RELEASE]: workflow('$/tools/build'),
        [ACTION]: composite('octo/other@main'),
      },
      { ...all, 'octo/other@main': 'second' },
    ],
  ] as const)('%s', async (_, files, pins) => {
    const outcome = await run(base, { ...base, ...files });
    expect(outcome).toMatchObject({ valid: true, older: [] });
    expect(outcome.pins).toEqual(pins);
    const options = { ignoreLocalActions: true };
    const check = await verify(repository(outcome.after), new FakeGitHub(NOW), options);
    expect(check.valid).toBe(true);
    // The result needs nothing more.
    expect((await run(base, outcome.after)).changes).toEqual(new Map());
  });

  test('removes a deleted workflow', async () => {
    const two = await locked({ ...base, [RELEASE]: workflow('octo/other@v1') });
    const { after, requests } = await run(two, without(two, RELEASE));
    expect(after).toEqual(base);
    expect(requests).toEqual([]);
  });

  test('deletes the lockfile with the last workflow', async () => {
    const { changes } = await run(base, without(base, CI));
    expect([...changes]).toEqual([[LOCKFILE_PATH, undefined]]);
  });

  test('follows an action of the repository', async () => {
    const local = { [CI]: workflow('$/tools/build'), [ACTION]: composite('octo/tool@v1') };
    const start = await locked(local);
    const outcome = await run(start, { ...start, [ACTION]: composite('octo/tool@v2.0.0') });
    expect(outcome.pins).toEqual({ 'octo/tool@v2.0.0': 'second' });
  });

  test('confirms a head that is right, and asks GitHub about it', async () => {
    const files = { ...base, [CI]: workflow('octo/tool@v2.0.0') };
    const { valid, changes, requests } = await run(base, await locked(files, NOW));
    expect({ valid, changes }).toEqual({ valid: true, changes: new Map() });
    expect(requests).not.toEqual([]);
  });

  test('changes nothing for another edit, and asks nothing', async () => {
    const outcome = await run(base, { ...base, [CI]: `${base[CI]}# A comment\n` });
    expect(outcome).toMatchObject({ valid: true, findings: [], older: [], requests: [] });
    expect(outcome.changes.size).toBe(0);
  });

  test('reports an action that does not exist, and writes nothing', async () => {
    const outcome = await run(base, { ...base, [CI]: workflow('octo/tool@v9') });
    expect(outcome.valid).toBe(false);
    expect(categoriesOf(outcome.findings)).toEqual(['error ref-missing']);
    expect(outcome.changes.size).toBe(0);
  });
});

describe('keeps reviewed commits', async () => {
  const base = await locked({
    [CI]: workflow('octo/tool@v1', 'octo/parent@v1'),
    [RELEASE]: workflow('octo/other@v1'),
  });

  test.each([
    ['a pin', (text: string) => text.replace("        - 'octo/tool@v1'\n", '')],
    ['an action that another one uses', (text: string) => text.replace(/ {8}uses:\n.*\n/, '')],
    ['a workflow', (text: string) => text.replace(/ {4}'.*release.yml':\n.*\n/, '')],
  ])('restores %s that the head dropped', async (_, change) => {
    const { valid, after, findings, requests } = await run(base, edit(base, change));
    expect({ valid, after, findings }).toEqual({ valid: true, after: base, findings: [] });
    expect(requests).toEqual([]);
  });

  test('restores a deleted lockfile', async () => {
    expect((await run(base, without(base, LOCKFILE_PATH))).after).toEqual(base);
  });

  test('points out a pin that moved without a new version', async () => {
    const moved = edit(base, (text) =>
      text.replace(shaOf('octo/tool', 'first'), shaOf('octo/tool', 'second')),
    );
    const { valid, findings, changes } = await run(base, moved);
    expect({ valid, changes }).toEqual({ valid: true, changes: new Map() });
    expect(findings).toContainEqual(
      expect.objectContaining({
        category: Category.PinMoved,
        severity: 'warning',
        dependency: 'octo/tool@v1',
        detail: expect.stringContaining(
          `${shaOf('octo/tool', 'second')} instead of ${shaOf('octo/tool', 'first')}`,
        ),
      }),
    );
  });

  test.each(['octo/tool', 'octo/child'])('rejects a foreign commit for %s', async (name) => {
    const forged = edit(base, (text) => text.replace(shaOf(name, 'first'), shaOf(name, 'fork')));
    const { valid, findings, changes } = await run(base, forged);
    expect({ valid, changes }).toEqual({ valid: false, changes: new Map() });
    expect(categoriesOf(findings)).toContain('error unreachable-pin');
  });

  test('reads a new folder of a locked action at the locked commit', async () => {
    const start = await locked({ [CI]: workflow('octo/folders@v1') });
    const head = { ...start, [CI]: workflow('octo/folders@v1', 'octo/folders/save@v1') };
    const { valid, pins, after } = await run(start, head);
    expect(valid).toBe(true);
    expect(pins).toEqual({ 'octo/folders@v1': 'first', 'octo/child@v1': 'second' });
    expect((await run(start, after)).changes.size).toBe(0);
  });

  test('drops the uses of a folder that is gone', async () => {
    const both = workflow('octo/folders@v1', 'octo/folders/save@v1');
    const start = await locked({ [CI]: both });
    const lean = await locked({ [CI]: workflow('octo/folders@v1') });
    const { valid, changes } = await run(start, lean);
    expect({ valid, changes }).toEqual({ valid: true, changes: new Map() });
    // While the folder is in use, its action can't go.
    const { after } = await run(start, { ...lean, [CI]: both });
    expect(after).toEqual(start);
  });
});

test.each([
  ['a new folder', workflow('octo/tool@v1', 'octo/tool/sub@v1'), 'octo/tool@v1'],
  ['a new version', workflow('octo/tool@v2.0.0'), 'octo/new@v2.0.0'],
])('names a renamed repository as its lines need it: %s', async (_, text, key) => {
  const start = await locked({ [CI]: workflow('octo/tool@v1') });
  const base = edit(start, (lockfile) =>
    lockfile.replace(shaOf('octo/tool', 'first'), shaOf('octo/new', 'first')),
  );
  const { 'octo/tool': tool, ...others } = NOW.repositories;
  const github = new FakeGitHub({
    repositories: { ...others, ...(tool && { 'octo/new': tool }) },
    renamed: { 'octo/tool': 'octo/new' },
  });
  const head = { ...base, [CI]: text };
  const options = { narrow: false };
  const { valid, findings, changes } = await lockChanges(
    repository(base),
    repository(head),
    github,
    options,
  );
  expect({ valid, findings }).toMatchObject({ valid: true });
  const after = parseLockfile(changes.get(LOCKFILE_PATH) ?? base[LOCKFILE_PATH] ?? '');
  expect([...after.dependencies.keys()]).toEqual([key]);
  expect(changes.get(CI) ?? text).toBe(text.replaceAll('octo/tool@v2', 'octo/new@v2'));
});

describe('leaves older problems alone', async () => {
  /** `octo/other` has no pin in either workflow. */
  const base = {
    [CI]: workflow('octo/tool@v1', 'octo/other@v1'),
    [RELEASE]: workflow('octo/other@v1'),
    [LOCKFILE_PATH]: await lockfileOf({ [CI]: workflow('octo/tool@v1'), [RELEASE]: workflow() }),
  };

  test('lists them without failing', async () => {
    const { valid, findings, older, changes, requests } = await run(base, base);
    expect({ valid, findings, changes }).toEqual({ valid: true, findings: [], changes: new Map() });
    expect(older.map(({ workflow: path, dependency }) => [path, dependency])).toEqual([
      [CI, 'octo/other@v1'],
      [RELEASE, 'octo/other@v1'],
    ]);
    expect(requests).toEqual([]);
  });

  test('locks a new action beside them', async () => {
    const head = { ...base, [CI]: workflow('octo/tool@v1', 'octo/other@v1', 'octo/parent@v1') };
    const outcome = await run(base, head);
    expect(outcome.valid).toBe(true);
    expect(listOf(outcome, CI)).toEqual(['octo/parent@v1', 'octo/tool@v1']);
    expect(outcome.older).toHaveLength(2);
  });

  test('gives an action the pin that the head adds for it', async () => {
    const head = { ...base, [CI]: workflow('octo/tool@v1', 'octo/other@v1', 'octo/other/sub@v1') };
    const outcome = await run(base, head);
    expect(listOf(outcome, CI)).toEqual(['octo/other@v1', 'octo/tool@v1']);
    expect(outcome.older.map(({ workflow: path }) => path)).toEqual([RELEASE]);
  });

  test('keeps an unused pin until the head changes its action', async () => {
    const start = { ...base, [CI]: workflow('octo/parent@v1') };
    const same = await run(start, { ...start, [RELEASE]: workflow() });
    expect(listOf(same, CI)).toEqual(['octo/tool@v1']);
    expect(categoriesOf(same.older)).toEqual(['error not-pinned', 'error stale']);
    const changed = await run(start, {
      ...start,
      [CI]: workflow('octo/parent@v1', 'octo/tool@main'),
    });
    expect(listOf(changed, CI)).toEqual(['octo/tool@main']);
  });

  test('does not let the head change an entry that nothing uses', async () => {
    const start = { ...base, [CI]: workflow('octo/parent@v1') };
    const forged = edit(start, (text) =>
      text.replace(shaOf('octo/tool', 'first'), shaOf('octo/tool', 'fork')),
    );
    expect((await run(start, forged)).pins).toEqual({});
  });

  test('removes entries that the head adds for nothing', async () => {
    const good = await locked({ [CI]: workflow('octo/tool@v1') });
    const more = await locked({ [CI]: workflow('octo/tool@v1', 'octo/other@v1') });
    const extra = edit(more, (text) => text.replace("        - 'octo/other@v1'\n", ''));
    expect(
      (await run(good, { ...good, [LOCKFILE_PATH]: extra[LOCKFILE_PATH] ?? '' })).after,
    ).toEqual(good);
  });

  test('keeps a workflow out of the lockfile that was not in it', async () => {
    const start = {
      ...(await locked({ [CI]: workflow('octo/tool@v1') })),
      [RELEASE]: workflow('octo/other@v1'),
    };
    const outcome = await run(start, {
      ...start,
      [RELEASE]: workflow('octo/other@v1', 'octo/tool@v1'),
    });
    expect({ valid: outcome.valid, changes: outcome.changes }).toEqual({
      valid: false,
      changes: new Map(),
    });
    expect(outcome.findings).toEqual([
      expect.objectContaining({
        category: Category.NotPinned,
        severity: 'error',
        workflow: RELEASE,
        dependency: 'octo/tool@v1',
        remediation: expect.stringContaining(`gh actions-lock ${RELEASE}`),
      }),
    ]);
    expect(outcome.older.map(({ dependency }) => dependency)).toEqual(['octo/other@v1']);
  });

  describe('a workflow that the lockfile leaves out', async () => {
    const start = {
      ...(await locked({ [CI]: workflow('octo/tool@v1') })),
      [ACTION]: composite('octo/tool@v1'),
      [RELEASE]: workflow('octo/other@v1', './tools/build', '$/tools/build'),
    };

    test.each([
      [
        'a new version',
        { [RELEASE]: workflow('octo/other@v2.0.0', '$/tools/build') },
        ['error not-pinned'],
      ],
      [
        'another folder',
        { [RELEASE]: workflow('octo/other@v1', 'octo/other/sub@v1', '$/tools/build') },
        ['error not-pinned'],
      ],
      [
        'an action of a $/ action and of a ./ action',
        { [ACTION]: composite('octo/tool@v1', 'octo/child@v1') },
        ['error local-action', 'error not-pinned'],
      ],
      [
        'a new ./ action',
        { [RELEASE]: workflow('octo/other@v1', '$/tools/build', './tools/../tools/build') },
        ['error local-action'],
      ],
    ])('must not get %s', async (_, files, categories) => {
      const { valid, findings } = await run(start, { ...start, ...files });
      expect(valid).toBe(false);
      expect(categoriesOf(findings)).toEqual(categories);
    });

    test('may lose actions and change otherwise', async () => {
      const outcome = await run(start, { ...start, [RELEASE]: `${workflow('octo/other@v1')}# x` });
      expect(outcome).toMatchObject({ valid: true, findings: [], requests: [] });
      expect(outcome.older).toHaveLength(1);
    });

    test('is right again once all of it is locked', async () => {
      const more = { ...start, [RELEASE]: workflow('octo/other@v1', 'octo/child@v1') };
      const outcome = await run(start, await locked(more, NOW));
      expect(outcome).toMatchObject({ valid: true, findings: [], older: [], changes: new Map() });
    });

    test('only gets a note with onboard: false', async () => {
      const head = { ...start, [RELEASE]: workflow('octo/other@v1', 'octo/child@v1') };
      const { valid, findings } = await run(start, head, { onboard: false });
      expect(valid).toBe(true);
      expect(categoriesOf(findings)).toEqual(['info onboarding-required']);
    });
  });

  test('locks such a workflow when the head brings all its actions', async () => {
    const start = { ...(await locked({ [CI]: workflow('octo/tool@v1') })), [RELEASE]: workflow() };
    const outcome = await run(start, { ...start, [RELEASE]: workflow('octo/other@v1') });
    expect(listOf(outcome, RELEASE)).toEqual(['octo/other@v1']);
  });

  test('accepts one workflow after the other', async () => {
    const start = without(base, LOCKFILE_PATH);
    expect(await run(start, { ...start, [CI]: workflow('octo/parent@v1') })).toMatchObject({
      valid: true,
      older: [],
      requests: [],
    });
    const [first] = [await lockfileOf({ [RELEASE]: workflow('octo/other@v1') }, NOW)];
    const outcome = await run(start, { ...start, [LOCKFILE_PATH]: first });
    expect(outcome.valid).toBe(true);
    expect(outcome.changes.size).toBe(0);
    expect(outcome.older.every(({ workflow: path }) => path === CI)).toBe(true);
  });

  test.each([
    ['an unreadable workflow', 'jobs: ['],
    ['an action file among the workflows', composite('octo/tool@v1')],
  ])('counts %s only when it is new', async (_, text) => {
    const good = await locked({ [CI]: workflow('octo/tool@v1') });
    const bad = { ...good, [RELEASE]: text };
    const added = await run(good, bad);
    expect(categoriesOf(added.findings)).toEqual(['error invalid-workflow']);
    const outcome = await run(bad, { ...bad, [CI]: workflow('octo/tool@v2.0.0') });
    expect(outcome.valid).toBe(true);
    expect(outcome.pins).toEqual({ 'octo/tool@v2.0.0': 'second' });
    expect(categoriesOf(outcome.older)).toEqual(['error invalid-workflow']);
  });

  test('counts an unreadable workflow as new once it is edited', async () => {
    const bad = { ...(await locked({ [CI]: workflow('octo/tool@v1') })), [RELEASE]: 'jobs: [' };
    const { findings, older } = await run(bad, { ...bad, [RELEASE]: 'jobs: [ # evil' });
    expect(categoriesOf(findings)).toEqual(['error invalid-workflow']);
    expect(older).toEqual([]);
  });

  test('refuses changed entries that an unreadable workflow may use', async () => {
    const good = await locked({ [CI]: workflow('octo/tool@v1') });
    const bad = { ...good, [CI]: 'jobs: [' };
    const forged = edit(bad, (text) =>
      text.replace(shaOf('octo/tool', 'first'), shaOf('octo/tool', 'fork')),
    );
    expect((await run(bad, bad)).valid).toBe(true);
    expect((await run(bad, forged)).valid).toBe(false);
  });

  test('takes a broken base lockfile for an empty one', async () => {
    const good = await locked({ [CI]: workflow('octo/tool@v1') });
    const outcome = await run({ ...good, [LOCKFILE_PATH]: 'broken' }, good);
    expect(outcome).toMatchObject({ valid: true, older: [], pins: { 'octo/tool@v1': 'second' } });
    expect(categoriesOf(outcome.findings)).toEqual(['warning pin-outdated']);
    await expect(run(good, { ...good, [LOCKFILE_PATH]: 'broken' })).rejects.toThrow(LockfileError);
  });

  test('tells old local actions from new ones', async () => {
    const files = { [ACTION]: composite('octo/tool@v1') };
    const start = await locked({ ...files, [CI]: workflow('./tools/build') });
    const head = { ...start, [RELEASE]: workflow('./tools/build') };
    const outcome = await run(start, head);
    expect(categoriesOf(outcome.findings)).toContain('error local-action');
    expect(categoriesOf(outcome.older)).toEqual(['error local-action']);
  });
});

describe('wants new and changed pins at the current commit', async () => {
  const base = await locked({ [CI]: workflow('octo/tool@v1', 'octo/parent@v1') });
  const reset = (files: Files, name: string): Files =>
    edit(files, (text) => text.replace(shaOf(name, 'second'), shaOf(name, 'first')));
  const add = async (...uses: readonly string[]): Promise<Files> =>
    await locked({ ...base, [CI]: workflow('octo/tool@v1', 'octo/parent@v1', ...uses) }, NOW);

  const kept = { 'octo/tool@v1': 'first', 'octo/parent@v1': 'first', 'octo/child@v1': 'first' };

  test.each([
    ['a tag', 'octo/other@v1', 'octo/other'],
    ['a branch', 'octo/other@main', 'octo/other'],
    ['a full version', 'octo/other@v2.0.0', 'octo/other'],
  ])('replaces an older commit of %s', async (_, use, name) => {
    const head = await add(use);
    expect((await run(base, head)).changes).toEqual(new Map());
    const outcome = await run(base, reset(head, name));
    expect(outcome.valid).toBe(true);
    expect(outcome.after).toEqual(head);
    expect(outcome.pins).toEqual({ ...kept, [use]: 'second' });
    expect(outcome.findings).toEqual([
      expect.objectContaining({
        category: Category.PinOutdated,
        severity: 'warning',
        dependency: use,
      }),
    ]);
    expect((await run(base, outcome.after)).changes).toEqual(new Map());
  });

  test('replaces a pin that moved from the base to another older commit', async () => {
    const start = await locked({ [CI]: workflow('octo/tool@v1', 'octo/parent@v1') }, NOW);
    for (const name of ['octo/tool', 'octo/child']) {
      const outcome = await run(start, reset(start, name));
      expect(outcome).toMatchObject({ valid: true, after: start });
      expect(categoriesOf(outcome.findings)).toEqual(['warning pin-outdated']);
    }
  });

  test('replaces what a new action uses, and what a planted entry offers', async () => {
    const start = await locked({ [CI]: workflow('octo/tool@v1') });
    const files = { [CI]: workflow('octo/tool@v1', 'octo/parent@v1') };
    const head = await locked({ ...start, ...files }, NOW);
    expect((await run(start, reset(head, 'octo/child'))).after).toEqual(head);
    const planted = edit(reset(head, 'octo/child'), (text) =>
      text.replace("        - 'octo/parent@v1'\n", ''),
    );
    expect((await run(start, planted)).after).toEqual(head);
  });

  test('keeps the commit of the base, whatever the tag names now', async () => {
    const head = await add('octo/other@v1');
    const { pins, findings } = await run(base, head);
    expect(pins).toEqual({ ...kept, 'octo/other@v1': 'second' });
    expect(findings).toEqual([]);
  });

  test('takes a commit SHA in the workflow as it is', async () => {
    const use = `octo/other@${shaOf('octo/other', 'first')}`;
    const { valid, findings, changes } = await run(base, await add(use));
    expect({ valid, changes }).toEqual({ valid: true, changes: new Map() });
    expect(categoriesOf(findings)).toEqual(['warning sha-as-ref']);
  });

  test('rejects another commit under the SHA that the workflow names', async () => {
    const sha = shaOf('octo/other', 'second');
    const head = edit(await add(`octo/other@${sha}`), (text) =>
      text.replace(`sha1-${sha}`, `sha1-${shaOf('octo/other', 'first')}`),
    );
    const outcome = await run(base, head).catch((error: unknown) => error);
    expect(outcome).toSatisfy(
      (value) => value instanceof LockfileError || !(value as Outcome).valid,
    );
  });

  test('is an error when nothing can be written', async () => {
    const head = reset(await add('octo/other@v1'), 'octo/other');
    const { valid, findings } = await run(base, {
      ...head,
      [RELEASE]: workflow('octo/tool@v9'),
    });
    expect(valid).toBe(false);
    expect(categoriesOf(findings)).toContain('error pin-outdated');
  });

  test('works with onboard: false', async () => {
    const head = await add('octo/other@v1');
    const outcome = await run(base, reset(head, 'octo/other'), { onboard: false });
    expect(outcome).toMatchObject({ valid: true, after: head });
  });

  test.each(['graphql', 'GET /repos/octo/other/compare'])(
    'does not accept a pin while %s fails',
    async (request) => {
      const head = await add('octo/other@v1');
      const github = new FakeGitHub({ ...NOW, failures: [{ request, status: 502 }] });
      const old = reset(head, 'octo/other');
      const { valid, changes } = await lockChanges(repository(base), repository(old), github, {
        narrow: false,
      });
      expect(valid && !changes.size).toBe(false);
    },
  );
});

describe('options', async () => {
  const base = await locked({ [CI]: workflow('octo/tool@v1') });

  test('narrow changes only new lines', async () => {
    const head = { ...base, [CI]: workflow('octo/tool@v1', 'octo/other@v2') };
    const tags = { v2: 'second', 'v2.0.0': 'second', v1: 'second', 'v1.3.0': 'first' };
    const other = NOW.repositories['octo/other'];
    const tool = NOW.repositories['octo/tool'];
    if (!other || !tool) {
      throw new Error('the world has both');
    }
    const github = new FakeGitHub({
      repositories: { 'octo/other': { ...other, tags }, 'octo/tool': { ...tool, tags } },
    });
    const { changes } = await lockChanges(repository(base), repository(head), github);
    expect(changes.get(CI)).toBe(workflow('octo/tool@v1', 'octo/other@v2.0.0'));
  });

  test('migrateLocalActions changes only new lines', async () => {
    const files = {
      [ACTION]: composite('octo/tool@v1'),
      'tools/old/action.yml': composite(),
    };
    const start = await locked({ ...files, [CI]: workflow('./tools/old') });
    const head = { ...start, [CI]: workflow('./tools/old', './tools/build') };
    const { valid, changes, pins } = await run(start, head, { migrateLocalActions: true });
    expect(valid).toBe(true);
    expect(changes.get(CI)).toBe(workflow('./tools/old', '$/tools/build'));
    expect(pins).toEqual({ 'octo/tool@v1': 'second' });
  });

  test('onboard: false adds nothing new, but follows a new version', async () => {
    const options = { onboard: false };
    const added = { ...base, [CI]: workflow('octo/tool@v1', 'octo/other@v1') };
    const refused = await run(base, added, options);
    expect(categoriesOf(refused.findings)).toEqual(['info onboarding-required']);
    expect(refused.changes.size).toBe(0);

    const second = { ...base, [CI]: workflow('octo/tool@v1', 'octo/tool@v2.0.0') };
    expect((await run(base, second, options)).pins).toEqual({
      'octo/tool@v1': 'first',
      'octo/tool@v2.0.0': 'second',
    });
  });

  test('onboard: false lets a workflow leave', async () => {
    const two = await locked({ ...base, [RELEASE]: workflow('octo/other@v1') });
    const head = { ...two, [LOCKFILE_PATH]: base[LOCKFILE_PATH] ?? '' };
    const outcome = await run(two, head, { onboard: false });
    expect(outcome.valid).toBe(true);
    expect(outcome.changes.size).toBe(0);
  });
});
