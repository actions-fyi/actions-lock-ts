import { describe, expect, test } from 'vitest';
import { findFixedUses, migrateLocalUses, rewriteUses } from '../src/rewrite.ts';

const REWRITES = new Map([
  ['a/b@v1', { ref: 'v1.2.3' }],
  ['old/name@v1', { ref: 'v1', repository: 'new/name' }],
]);

/** Puts a step's lines into a workflow, below `steps:`. */
function steps(lines: string): string {
  return `jobs:\n  x:\n    steps:\n${lines}\n`;
}

describe('rewriteUses', () => {
  test.each([
    ['a plain value', '    - uses: a/b@v1', '    - uses: a/b@v1.2.3'],
    ['a quoted value', '    - uses: "a/b@v1"', '    - uses: "a/b@v1.2.3"'],
    ['a flow mapping', "    - { uses: 'a/b@v1', id: q }", "    - { uses: 'a/b@v1.2.3', id: q }"],
    ['a folder of the action', '    - uses: a/b/c@v1', '    - uses: a/b/c@v1.2.3'],
    ['another spelling', '    - uses: A/B@v1', '    - uses: A/B@v1.2.3'],
    ['a renamed repository', '    - uses: old/name/c@v1', '    - uses: new/name/c@v1'],
    ['its comment', '    - uses: a/b@v1  # v1', '    - uses: a/b@v1.2.3'],
    ['a comment behind a quote', "    - uses: 'a/b@v1' # v1", "    - uses: 'a/b@v1.2.3'"],
    ['a line with \\r\\n', '    - uses: a/b@v1 # v1\r', '    - uses: a/b@v1.2.3\r'],
    [
      'two steps',
      '    - uses: a/b@v1\n    - uses: a/b@v1',
      '    - uses: a/b@v1.2.3\n    - uses: a/b@v1.2.3',
    ],
  ])('changes %s', (_, before, after) => {
    expect(rewriteUses(steps(before), REWRITES)).toBe(steps(after));
  });

  test.each([
    ['another ref', '    - uses: a/b@v2 # v2'],
    ['the same text in a script', '    - run: "uses: a/b@v1"'],
    ['an escaped value', '    - uses: "a/b\\u0040v1"'],
    ['an anchored value', '    - uses: &pin a/b@v1\n    - uses: *pin'],
  ])('leaves %s alone', (_, lines) => {
    expect(rewriteUses(steps(lines), REWRITES)).toBe(steps(lines));
  });

  test('leaves the call of a reusable workflow alone', () => {
    const text = 'jobs:\n  x:\n    uses: a/b/.github/workflows/c.yml@v1\n';
    expect(rewriteUses(text, REWRITES)).toBe(text);
  });
});

test('findFixedUses names the actions whose text can not be edited', () => {
  const text = steps('    - uses: a/b@v1\n    - uses: &pin c/d@v1\n    - uses: "e/f\\u0040v1"');
  expect(findFixedUses(text)).toEqual(new Set(['c/d@v1', 'e/f@v1']));
});

test('migrateLocalUses changes only the given paths', () => {
  const before = steps('    - uses: ./one\n    - uses: ./two');
  const after = steps('    - uses: $/one\n    - uses: ./two');
  expect(migrateLocalUses(before, new Set(['./one']))).toBe(after);
});
