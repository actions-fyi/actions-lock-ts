import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseLockfile, serializeLockfile, type LockedAction } from '../src/index.ts';
import { entry, lockfile, SHA_A, WORKFLOW_PATH } from './support.ts';

const FIXTURES = new URL('fixtures/lockfiles/', import.meta.url);
const TENANT = { homeHost: 'tenant.ghe.com' };

function readFixture(name: string, file: string): string {
  return readFileSync(new URL(`${name}/${file}`, FIXTURES), 'utf8');
}

// The Go tool wrote each expected.lock from the input.lock beside it.
describe.each(readdirSync(FIXTURES))('fixture %s', (name) => {
  const expected = readFixture(name, 'expected.lock');

  test('is written byte for byte as the Go tool writes it', () => {
    expect(serializeLockfile(parseLockfile(readFixture(name, 'input.lock')))).toBe(expected);
  });

  test('stays the same when written again', () => {
    expect(serializeLockfile(parseLockfile(expected))).toBe(expected);
  });
});

const ACTION: LockedAction = {
  ref: 'v1',
  commit: `sha1-${SHA_A}`,
  ownerId: 1,
  repoId: 2,
  uses: [],
};

function withAction(
  action: Partial<LockedAction>,
  key = 'o/r@v1',
): Parameters<typeof serializeLockfile> {
  return [
    {
      workflows: new Map([[WORKFLOW_PATH, [key]]]),
      dependencies: new Map([[key, { ...ACTION, ...action }]]),
    },
  ];
}

test('has nothing to write when no workflow is left', () => {
  expect(
    serializeLockfile({ workflows: new Map(), dependencies: new Map([['o/r@v1', ACTION]]) }),
  ).toBeUndefined();
});

test('does not depend on the order of entries', () => {
  const file = parseLockfile(readFixture('real-file', 'input.lock'));
  const reversed = {
    workflows: new Map(
      [...file.workflows].reverse().map(([path, pins]) => [path, pins.toReversed()] as const),
    ),
    dependencies: new Map([...file.dependencies].reverse()),
  };
  expect(serializeLockfile(reversed)).toBe(serializeLockfile(file));
});

test('writes entries that use each other', () => {
  const written = serializeLockfile({
    workflows: new Map([[WORKFLOW_PATH, ['o/a@v1']]]),
    dependencies: new Map([
      ['o/a@v1', { ...ACTION, uses: ['o/b@v1'] }],
      ['o/b@v1', { ...ACTION, uses: ['o/a@v1'] }],
    ]),
  });
  expect(written).toContain("    'o/b@v1':\n");
});

describe('hostnames', () => {
  test('the home host is left out', () => {
    const [file] = withAction({ hostname: 'github.com' });
    expect(serializeLockfile(file)).not.toContain('hostname:');
  });

  test('github.com is recorded in the lockfile of another host', () => {
    const [file] = withAction({ hostname: 'github.com' });
    expect(serializeLockfile(file, TENANT)).toContain("hostname: 'github.com'");
  });

  test('a third host is refused', () => {
    const [file] = withAction({ hostname: 'other.ghe.com' });
    expect(() => serializeLockfile(file, TENANT)).toThrow('not the home host');
  });

  test.each(['v0.0.1', 'v0.0.2'])('%s entries are on github.com', (version) => {
    const text = `version: ${version}\nworkflows:\n  ${WORKFLOW_PATH}: [o/r@v1]\ndependencies:\n${entry('o/r@v1')}`;
    const legacy = version === 'v0.0.1' ? text.replace('ref:', 'tag:') : text;
    const file = parseLockfile(legacy, TENANT);
    expect(serializeLockfile(file, TENANT)).toContain("hostname: 'github.com'");
  });

  test('one repository on two hosts is refused', () => {
    const text = lockfile(
      ['o/r@public', 'o/r@tenant'],
      [entry('o/r@public', { hostname: 'github.com' }), entry('o/r@tenant')],
    );
    expect(() => parseLockfile(text, TENANT)).toThrow(
      'o/r is locked on both github.com and tenant.ghe.com',
    );
    expect(() => serializeLockfile(parseLockfile(text), TENANT)).toThrow('locked on both');
  });

  test('an unsupported home host is refused', () => {
    const [file] = withAction({});
    expect(() => serializeLockfile(file, { homeHost: 'ghes.example.com' })).toThrow(RangeError);
  });
});

test.each([
  ['a control character', withAction({ ref: 'v1\n' })],
  ['a line break only YAML 1.1 knows', withAction({ ref: 'v1\u2028' })],
  ['a zero ID', withAction({ ownerId: 0 })],
  ['a fractional ID', withAction({ repoId: 1.5 })],
])('refuses to write %s', (_, [file]) => {
  expect(() => serializeLockfile(file)).toThrow(RangeError);
});
