import { describe, expect, test } from 'vitest';
import { highestInSeries, isFullVersion, parseVersion, preferredTag } from '../src/version.ts';

describe('parseVersion', () => {
  test.each(['main', 'release-1', '', 'feature/2fa', 'v99999999999999999999', 'a'.repeat(40)])(
    'does not take %j for a version',
    (tag) => {
      expect(parseVersion(tag)).toBeUndefined();
    },
  );

  test.each([
    ['v4', false],
    ['v4.2', false],
    ['v4.2.1', true],
    ['4.2.1', true],
    ['v4.2.1-rc.1', false],
    ['actions/verify/v0.5.1', true],
  ])('reads %s, which names one release: %s', (tag, isFull) => {
    const version = parseVersion(tag);
    expect(version && isFullVersion(version)).toBe(isFull);
  });
});

const TAGS = ['v4', 'v4.1.0', 'v4.10.0', 'v4.9.0', 'v4.11.0-rc.1', 'v5.0.0', 'x/v4.12.0'];

test.each([
  ['v4', 'v4.10.0'],
  ['v4.9', 'v4.9.0'],
  ['v3', undefined],
  ['x/v4', 'x/v4.12.0'],
])('the highest version of %s is %s', (ref, expected) => {
  const version = parseVersion(ref);
  expect(version && highestInSeries(TAGS, version)).toBe(expected);
});

test.each([
  ['the hint', ['v4', 'v4.1.0'], 'v4', 'v4'],
  ['a full version', ['v4', 'v4.1.0', 'latest'], '', 'v4.1.0'],
  ['the highest one', ['v4.9.0', 'v4.10.0'], '', 'v4.10.0'],
  ['a stable one', ['v4.1.0-rc.1', 'v4.1'], '', 'v4.1'],
  ['the first by name', ['stable', 'latest'], '', 'latest'],
  ['nothing', [], 'v4', undefined],
])('preferredTag picks %s', (_, tags, hint, expected) => {
  expect(preferredTag(tags, hint)).toBe(expected);
});
