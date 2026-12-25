import { describe, expect, test } from 'vitest';
import {
  formatPin,
  isAcceptedRefName,
  isValidEntryRef,
  isValidRefName,
  parseLegacyPin,
  parsePin,
  pinKey,
  recordsOwnSha,
} from '../src/pin.ts';

const SHA = '9ddf35b71a482be7d8922b28e8d00df16b77e315';

describe('parsePin', () => {
  test.each([
    ['actions/checkout@v4', { owner: 'actions', repo: 'checkout', ref: 'v4' }],
    [`actions/checkout@${SHA}`, { owner: 'actions', repo: 'checkout', ref: SHA }],
    [
      'actions/attest-build-provenance@predicate@1.1.4',
      { owner: 'actions', repo: 'attest-build-provenance', ref: 'predicate@1.1.4' },
    ],
  ])('reads %s and writes it back', (text, pin) => {
    expect(parsePin(text)).toEqual(pin);
    expect(formatPin(pin)).toBe(text);
  });

  test.each([
    '',
    'actions/checkout',
    'actions/checkout@',
    '/@v4',
    'actions/@v4',
    'actions/cache/save@v4',
    'owner/repo/a/b@v1',
    'actions/checkout@v4:foo',
    'actions/checkout@:',
    'actions/checkout@v4\n',
    'actions/checkout@v\u20284',
  ])('refuses %j', (text) => {
    expect(parsePin(text)).toBeUndefined();
  });
});

test.each([
  ['actions', 'checkout', 'v4', 'actions/checkout@v4'],
  ['Actions', 'Checkout', 'V4', 'actions/checkout@V4'],
  ['actions', 'checkout', '', 'actions/checkout@'],
])('pinKey(%s, %s, %s) is %s', (owner, repo, ref, key) => {
  expect(pinKey(owner, repo, ref)).toBe(key);
});

test.each([
  [`actions/checkout@v4:sha1-${SHA}`, 'v4'],
  ['actions/checkout@v4', 'v4'],
  ['ACTIONS/Checkout@v4:sha1-abc123', 'v4'],
  [`org/repo@release/v1.2:sha256-${'ab'.repeat(32)}`, 'release/v1.2'],
  ['not-a-pin', undefined],
  ['actions/checkout', undefined],
  ['actions/checkout@v4:md5-abc123', undefined],
  [`actions/sub/path@v4:sha1-${SHA}`, undefined],
])('the ref of the v0.0.1 pin %s is %s', (text, ref) => {
  expect(parseLegacyPin(text)?.ref).toBe(ref);
});

test.each(['v4', 'v4.2.1', 'main', 'releases/v4', 'feature/x-y_z', 'v1.0.0-rc.1'])(
  'accepts the ref name %s',
  (name) => {
    expect(isValidRefName(name)).toBe(true);
  },
);

test.each([
  '',
  '@',
  'main~1',
  'v1^',
  'v1^{commit}',
  'v1@{1}',
  'a..b',
  'refs:x',
  'a?b',
  'a*b',
  'a[b',
  'a\\b',
  'a b',
  'a\tb',
  'a\u007fb',
  '-x',
  '/x',
  'x/',
  'x.',
  'x//y',
  '.x',
  'x/.y',
  'x.lock',
  'x.lock/y',
])('refuses the ref name %j', (name) => {
  expect(isValidRefName(name)).toBe(false);
});

test.each([
  ['v6.1.0', true],
  ['v6.1.0-1-g373d742f768e', false],
  ['v1-g1234', false],
  ['release-gABCD', false],
  ['v1-gabc', true],
  ['v1-gxyz1', true],
  ['v1-G1234', true],
  ['v1-g1234-rc', true],
  ['main~1', false],
  ['predicate@2.0.0', true],
])('whether the backend accepts the ref name %s: %s', (name, accepted) => {
  expect(isAcceptedRefName(name)).toBe(accepted);
});

test.each([
  ['v4.2.1', 'v4.2.1', true],
  ['main', 'main', true],
  [SHA, 'v6.1.0', true],
  [SHA, 'main', true],
  [SHA, '', false],
  [SHA, SHA, false],
  ['v4', SHA, false],
  ['v4', 'main', false],
  ['Main', 'main', false],
  [SHA, 'refs/tags/v6.1.0', false],
  [SHA, 'refs/heads/main', false],
  [SHA, 'refs/pull/1/head', false],
  ['refs/heads/main', 'refs/heads/main', false],
  [SHA, 'main~1', false],
  [SHA, 'v1^', false],
  [SHA, 'v1@{1}', false],
  [SHA, 'a..b', false],
  [SHA, 'refs:x', false],
  ['main~1', 'main~1', false],
  [SHA, 'v6.1.0-1-g373d742f768e', false],
  ['v1-g1234', 'v1-g1234', false],
  [SHA, 'v1-gabc', true],
  [SHA, 'v1-G1234', true],
])('whether a pin on %s may record %j: %s', (pinRef, ref, valid) => {
  expect(isValidEntryRef({ owner: 'actions', repo: 'checkout', ref: pinRef }, ref)).toBe(valid);
});

test.each([
  [SHA, SHA.toUpperCase(), true],
  [SHA, 'v4', false],
  ['v4', 'v4', false],
])('whether a pin on %s with ref %s records its own SHA: %s', (pinRef, ref, own) => {
  expect(recordsOwnSha({ owner: 'o', repo: 'r', ref: pinRef }, ref)).toBe(own);
});
