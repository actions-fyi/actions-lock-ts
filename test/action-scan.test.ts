import { describe, expect, test, vi } from 'vitest';
import { actionFileKey, ActionReader, normalizePath } from '../src/action-scan.ts';
import { formatAction } from '../src/uses.ts';
import { composite, repository } from './support.ts';

test.each([
  ['a/b', 'a/b'],
  ['./a//b/', 'a/b'],
  ['a/../b/.', 'b'],
  ['', ''],
  ['a/../..', undefined],
  ['../a', undefined],
])('normalizePath(%j) is %j', (path, expected) => {
  expect(normalizePath(path)).toBe(expected);
});

describe('ActionReader.scan', () => {
  test('follows $/ actions through each other, once each', async () => {
    const files = repository({
      'actions/root/action.yml': composite('$/actions/child', 'vendor/tool@v1', './workspace'),
      'actions/child/action.yaml': composite(
        '$/actions/root',
        'actions/checkout@v4',
        './workspace',
        'docker://alpine:3.18',
        '$/actions/bad@v2',
        '"$/actions/expression@${{ matrix.ref }}"',
        'malformed',
      ),
    });
    const scan = await new ActionReader(files).scan(['$/actions/root']);
    expect({ ...scan, actions: scan.actions.map(formatAction) }).toEqual({
      actions: ['vendor/tool@v1', 'actions/checkout@v4'],
      files: new Map([
        [
          actionFileKey({ owner: 'vendor', repo: 'tool', path: '', ref: 'v1' }),
          ['actions/root/action.yml'],
        ],
        [
          actionFileKey({ owner: 'actions', repo: 'checkout', path: '', ref: 'v4' }),
          ['actions/child/action.yaml'],
        ],
      ]),
      images: [{ kind: 'tag', name: 'alpine:3.18', where: '$/actions/child' }],
      localUses: [
        { path: './workspace', parent: '$/actions/root', file: 'actions/root/action.yml' },
        { path: './workspace', parent: '$/actions/child', file: 'actions/child/action.yaml' },
      ],
      versionedSelfRepositoryUses: ['$/actions/bad@v2', '$/actions/expression@${{ matrix.ref }}'],
      problems: ['uses: malformed is not an action reference the Actions backend accepts'],
      errors: [],
    });
  });

  test.each([
    ['$/missing', "can't inspect self repository action $/missing: there is no action.yml"],
    ['$/broken', "can't inspect self repository action $/broken: parsing action.yml: line 1"],
    ['$/expression', "`uses:` can't contain an expression"],
    ['$/../outside', 'refusing to read self repository action outside repo root'],
  ])('reports %s', async (root, message) => {
    const files = repository({
      'broken/action.yml': '- a list\n',
      'expression/action.yml': composite('actions/checkout@${{ inputs.ref }}'),
    });
    const { errors } = await new ActionReader(files).scan([root]);
    expect(errors).toEqual([expect.stringContaining(message)]);
  });

  test('reads the action at the root of the repository', async () => {
    const reader = new ActionReader(repository({ 'action.yml': composite('a/b@v1') }));
    expect((await reader.scan(['$/'])).actions.map(formatAction)).toEqual(['a/b@v1']);
  });

  test('stops at the depth limit', async () => {
    const chain = Array.from({ length: 105 }, (_, index) => [
      `a${index}/action.yml`,
      composite(`$/a${index + 1}`),
    ]);
    const { errors } = await new ActionReader(repository(Object.fromEntries(chain))).scan(['$/a0']);
    expect(errors).toEqual(['self repository action recursion exceeded max depth 100 at $/a101']);
  });

  test('reads each file once', async () => {
    const files = repository({ 'a/action.yml': composite('x/y@v1') });
    const read = vi.spyOn(files, 'read');
    const reader = new ActionReader(files);
    await reader.scan(['$/a', '$/./a']);
    await reader.scan(['$/a']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('passes on a failed read instead of reporting the action', async () => {
    const failure = new Error('HTTP 503');
    const files = { list: async () => [], read: () => Promise.reject(failure) };
    await expect(new ActionReader(files).scan(['$/a'])).rejects.toBe(failure);
  });
});

test.each([
  ['./remote', true],
  ['./outer', true],
  ['./runonly', false],
  ['./node', false],
  ['./generated', false],
  ['./../escape', false],
])('whether %s uses remote actions: %s', async (path, expected) => {
  const files = repository({
    'remote/action.yml': composite('actions/setup-node@v4', './other', '$/self'),
    'runonly/action.yml': composite(),
    'node/action.yml': 'runs:\n  using: node20\n  main: index.js\n',
    'outer/action.yml': composite('./mid'),
    'mid/action.yml': composite('./outer', './leaf'),
    'leaf/action.yml': composite('actions/checkout@v4'),
  });
  const found = await new ActionReader(files).remoteActionsOfLocal(path);
  expect(Boolean(found.length)).toBe(expected);
});
