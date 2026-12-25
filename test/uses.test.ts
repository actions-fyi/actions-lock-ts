import { describe, expect, test } from 'vitest';
import {
  actionName,
  formatAction,
  hasSelfRepositoryVersion,
  isExpressionUse,
  isSelfRepositoryUse,
  parseUses,
} from '../src/uses.ts';

const SHA = '11bd71901bbe5b1630ceea73d27597364c9af683';

describe('parseUses', () => {
  test.each([
    ['actions/checkout@v4', 'actions/checkout', '', 'v4'],
    ['actions/cache/save@v4', 'actions/cache', 'save', 'v4'],
    [`actions/checkout@${SHA}`, 'actions/checkout', '', SHA],
    ['owner/repo/some/path@v1', 'owner/repo', 'some/path', 'v1'],
    ['  actions/checkout@v4  ', 'actions/checkout', '', 'v4'],
    [
      'owner/repo/tools/.github/workflows/x.yml@v1',
      'owner/repo',
      'tools/.github/workflows/x.yml',
      'v1',
    ],
  ])('reads the action %j', (value, repository, path, ref) => {
    const [owner, repo] = repository.split('/');
    expect(parseUses(value)).toEqual({ kind: 'action', action: { owner, repo, path, ref } });
  });

  test.each([
    ['octo/repo/.github/workflows/ci.yml@v1', '.github/workflows/ci.yml', 'v1'],
    ['octo/repo/.github/workflows/ci.yaml@main', '.github/workflows/ci.yaml', 'main'],
    [`octo/repo/.github/workflows/ci.yml@${SHA}`, '.github/workflows/ci.yml', SHA],
    ['octo/repo/.github/workflows/ci.yml@feature/foo', '.github/workflows/ci.yml', 'feature/foo'],
  ])('reads the reusable workflow %s only at job level', (value, path, ref) => {
    expect(parseUses(value, 'job')).toEqual({
      kind: 'reusable-workflow',
      action: { owner: 'octo', repo: 'repo', path, ref },
    });
    expect(parseUses(value, 'step').kind).toBe('invalid');
  });

  test.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['./local', 'local'],
    ['./.github/workflows/reusable.yml', 'local'],
    ['./repo@v1', 'local'],
    ['docker://alpine:3.18', 'docker'],
    ['${{ matrix.action }}', 'expression'],
    ['${{ matrix.wf }}@v1', 'expression'],
    ['$/actions/thing', 'self-repository'],
  ])('reads %j as %s', (value, kind) => {
    expect(parseUses(value).kind).toBe(kind);
  });

  test.each([
    'actions/checkout',
    'actions/checkout@',
    'checkout@v4',
    '/repo@v1',
    'owner/@v1',
    '/@v1',
    'actions\n/checkout@v1',
    'actions"/checkout@v1',
    'actions /checkout@v1',
    'actions/check\tout@v1',
    'owner/repo/bad path@v1',
    'owner/repo/bad"path@v1',
    'owner/repo/../etc@v1',
    'owner/repo/./foo@v1',
    'owner/repo/a//b@v1',
    'octo/action@rel@1',
    '../repo@v1',
    'foo/..@v1',
    'foo/.@v1',
    'a/b@v1:foo',
    'actions/checkout@main:action.yml',
    'octo/repo/.github/workflows/sub/ci.yml@v1',
    'octo/repo/.github/workflows/../../x.yml@v1',
    'octo/repo/.github/workflows/ci.yml@',
    'octo/repo/.github/workflows/ci\t.yml@v1',
    'octo/repo/.github/workflows/ci.yml@release@2024',
  ])('refuses %j in a step and in a job', (value) => {
    expect(parseUses(value, 'step').kind).toBe('invalid');
    expect(parseUses(value, 'job').kind).toBe('invalid');
  });

  test.each([
    [
      'actions/checkout@main:action.yml',
      'uses: actions/checkout@main:action.yml is not an action reference the Actions backend accepts',
    ],
    [
      'actions/checkout/.github/workflows/ci.yml@v4',
      'uses: actions/checkout/.github/workflows/ci.yml@v4 is a reusable workflow; reusable workflows should be referenced at the top-level `jobs.<job_id>.uses` key, not within steps',
    ],
    [
      'octo/action@rel@1',
      'uses: octo/action@rel@1 has more than one @; the Actions backend expects {owner}/{repo}[/path]@ref',
    ],
  ])('explains what is wrong with %s', (value, message) => {
    expect(parseUses(value)).toEqual({ kind: 'invalid', message });
  });
});

test('writes an action the way the workflow names it', () => {
  const action = { owner: 'Actions', repo: 'Cache', path: 'save', ref: 'v4' };
  expect(actionName(action)).toBe('Actions/Cache/save');
  expect(formatAction(action)).toBe('Actions/Cache/save@v4');
});

test.each([
  ['$/', true, false],
  ['$/actions/foo', true, false],
  ['$/.github/workflows/x.yml', true, false],
  ['  $/actions/foo', true, false],
  ['$/actions/foo@v1', true, true],
  ['$/.github/workflows/x.yml@v1', true, true],
  ['./actions/foo', false, false],
  ['./actions/foo@v1', false, false],
  ['actions/checkout@v4', false, false],
  ['${{ matrix.action }}', false, false],
  ['', false, false],
])('%j is a $/ value: %s, with a ref: %s', (value, isSelf, hasVersion) => {
  expect(isSelfRepositoryUse(value)).toBe(isSelf);
  expect(hasSelfRepositoryVersion(value)).toBe(hasVersion);
});

test.each([
  ['actions/checkout@${{ inputs.ref }}', true],
  ['$/actions/${{ matrix.name }}', true],
  ['$/actions/foo@${{ matrix.ref }}', false],
  ['actions/checkout@v4', false],
])('%s makes GitHub Actions reject the file: %s', (value, rejected) => {
  expect(isExpressionUse(value)).toBe(rejected);
});
