import { describe, expect, test } from 'vitest';
import { LockfileError, LockfileErrorCode, parseLockfile } from '../src/index.ts';
import { MAX_FILE_BYTES } from '../src/text.ts';
import { entry, lockfile, SHA_A, SHA_B, thrownBy, WORKFLOW_PATH } from './support.ts';

const SHA_256 = 'c'.repeat(64);
const PREFIX = '.github/workflows/actions.lock: ';

const FIELDS = {
  ref: 'v4',
  commit: `sha1-${SHA_A}`,
  owner_id: '1',
  repo_id: '2',
};

/** Writes a lockfile with one entry, whose fields are written as given. */
function withFields(
  fields: Readonly<Record<string, string>>,
  { version = 'v0.0.2', key = 'actions/checkout@v4' } = {},
): string {
  const lines = Object.entries(fields).map(([name, value]) => `    ${name}: ${value}\n`);
  return `version: ${version}\ndependencies:\n  ${key}:\n${lines.join('')}`;
}

function without(name: keyof typeof FIELDS): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(FIELDS).filter(([field]) => field !== name));
}

describe('format versions', () => {
  test.each([
    ['dependencies: {}\n', 'version is required'],
    ['', 'version is required'],
    ['# only a comment\n', 'version is required'],
    [
      'version: garbage\ndependencies: {}\n',
      'line 1, column 10: unsupported dependency lockfile version "garbage"',
    ],
    ['version: v9\n', 'unsupported'],
    ['version: v0.0.0\n', 'unsupported'],
  ])('refuses %j', (text, message) => {
    const error = thrownBy(() => parseLockfile(text));
    expect(error).toBeInstanceOf(LockfileError);
    expect(error).toMatchObject({
      code: LockfileErrorCode.Invalid,
      message: expect.stringContaining(message),
    });
  });

  test.each(['v0.0.4', 'v0.0.999', 'v0.1.0', 'v1.0.0', 'v9.0.0'])(
    'tells %s apart as a newer format',
    (version) => {
      expect(
        thrownBy(() => parseLockfile(`version: ${version}\ndependencies: {}\n`)),
      ).toMatchObject({
        name: 'LockfileError',
        code: LockfileErrorCode.FutureVersion,
        message: expect.stringMatching(version),
      });
    },
  );

  test('reads a file without entries', () => {
    expect(parseLockfile('version: v0.0.3\ndependencies:\nworkflows:\n')).toEqual({
      workflows: new Map(),
      dependencies: new Map(),
    });
  });
});

describe('v0.0.1', () => {
  const key = `actions/checkout@v4:sha1-${SHA_A}`;
  const base = { commit: `sha1-${SHA_A}`, owner_id: '1', repo_id: '2' };

  test.each([
    ['a tag', { tag: 'v4' }],
    ['a tag and a branch', { tag: 'v4', branch: 'main' }],
    ['a branch', { branch: 'v4' }],
    ['neither', {}],
  ])('takes the ref from %s', (_, fields) => {
    const { dependencies } = parseLockfile(
      withFields({ ...base, ...fields }, { version: 'v0.0.1', key }),
    );
    expect(dependencies).toEqual(
      new Map([
        [
          'actions/checkout@v4',
          {
            hostname: 'github.com',
            ref: 'v4',
            commit: `sha1-${SHA_A}`,
            ownerId: 1,
            repoId: 2,
            uses: [],
          },
        ],
      ]),
    );
  });

  test('has no ref field', () => {
    expect(() =>
      parseLockfile(withFields({ ...base, ref: 'v4' }, { version: 'v0.0.1', key })),
    ).toThrow('unknown action field "ref"');
  });

  test('requires the repository IDs', () => {
    const text = withFields({ branch: 'main', commit: base.commit }, { version: 'v0.0.1', key });
    expect(thrownBy(() => parseLockfile(text))).toMatchObject({ code: LockfileErrorCode.Invalid });
  });
});

describe('keys', () => {
  test('are canonical in entries, uses and workflows', () => {
    const upper = SHA_A.toUpperCase();
    const file = parseLockfile(
      lockfile(
        [`O/Comp@${upper}`],
        [
          entry(`O/Comp@${upper}`, {
            ref: 'v1',
            commit: `sha1-${upper}`,
            uses: ['o/other@V3', `O/child@${SHA_B.toUpperCase()}`, 'O/other@V3'],
          }),
        ],
      ),
    );
    expect(file.workflows).toEqual(new Map([[WORKFLOW_PATH, [`o/comp@${SHA_A}`]]]));
    expect(file.dependencies.get(`o/comp@${SHA_A}`)).toEqual({
      ref: 'v1',
      commit: `sha1-${SHA_A}`,
      ownerId: 1,
      repoId: 2,
      uses: [`o/child@${SHA_B}`, 'o/other@V3'],
    });
  });

  test('that differ only in spelling are one entry', () => {
    const uses = ['o/x@v1', 'o/y@v1'];
    const text = lockfile(
      [],
      [entry('O/R@v1', { uses }), entry('o/r@v1', { uses: uses.toReversed() }), entry('o/r@V1')],
    );
    expect([...parseLockfile(text).dependencies.keys()]).toEqual(['o/r@v1', 'o/r@V1']);
  });

  test('that differ only in spelling must agree', () => {
    const text = lockfile([], [entry('o/r@v1'), entry('O/R@v1', { commit: `sha1-${SHA_B}` })]);
    expect(() => parseLockfile(text)).toThrow(
      'line 10, column 3: entries o/r@v1 and O/R@v1 name the same action but record different dependencies',
    );
  });

  test('may not repeat', () => {
    const text = lockfile([], [entry('o/r@v1'), entry('o/r@v1')]);
    expect(() => parseLockfile(text)).toThrow('line 10: mapping key "o/r@v1" is already defined');
  });

  test.each(['not a pin', `actions/checkout@v4:sha1-${SHA_A}`, 'actions/cache/save@v4'])(
    'may not be %j anywhere',
    (key) => {
      const quoted = `"${key}"`;
      const invalid = 'not a valid pin';
      expect(() => parseLockfile(withFields(FIELDS, { key: quoted }))).toThrow(invalid);
      expect(() => parseLockfile(withFields({ ...FIELDS, uses: `[${quoted}]` }))).toThrow(invalid);
      expect(() => parseLockfile(lockfile([key], []))).toThrow(invalid);
    },
  );
});

describe('fields', () => {
  test('an unknown top-level field is refused where it stands', () => {
    expect(() => parseLockfile('version: v0.0.2\ndependencies: {}\ntypo_section: {}\n')).toThrow(
      'line 3, column 1: unknown lockfile field "typo_section"',
    );
  });

  test.each(['flavor', 'hostname'])('v0.0.2 has no %s', (name) => {
    expect(() => parseLockfile(withFields({ ...FIELDS, [name]: 'github.com' }))).toThrow(
      `line 8, column 5: unknown action field "${name}" for dependency "actions/checkout@v4"`,
    );
  });

  test.each(['ref', 'commit', 'owner_id', 'repo_id'] as const)('%s is required', (name) => {
    expect(() => parseLockfile(withFields(without(name)))).toThrow(
      `line 3, column 3: missing required action field "${name}" for dependency "actions/checkout@v4"`,
    );
  });

  test.each(['""', 'HEAD', 'notadigest', 'sha1', 'sha1-', 'sha1-abc123', `sha1-${'z'.repeat(40)}`])(
    'the commit %s is refused',
    (commit) => {
      expect(() => parseLockfile(withFields({ ...FIELDS, commit }))).toThrow(
        /action field "commit" must/,
      );
    },
  );

  test.each([`sha1-${SHA_A}`, `sha256-${SHA_256}`])('the commit %s is accepted', (commit) => {
    const file = parseLockfile(withFields({ ...FIELDS, commit }));
    expect(file.dependencies.get('actions/checkout@v4')?.commit).toBe(commit);
  });

  test.each(['0', '-1', '1.5', '1e3', "'5'", 'null', '9007199254740993'])(
    'the ID %s is refused',
    (id) => {
      const message = 'must be a positive integer';
      expect(() => parseLockfile(withFields({ ...FIELDS, owner_id: id }))).toThrow(message);
      expect(() => parseLockfile(withFields({ ...FIELDS, repo_id: id }))).toThrow(message);
    },
  );

  // The Go tool's parser reads YAML 1.1 numbers.
  test.each([
    ['44036562', 44036562],
    ['+3', 3],
    ['010', 8],
  ])('the ID %s is %d', (id, ownerId) => {
    const file = parseLockfile(withFields({ ...FIELDS, owner_id: id }));
    expect(file.dependencies.get('actions/checkout@v4')?.ownerId).toBe(ownerId);
  });
});

describe('hostname', () => {
  const read = (hostname: string): string | undefined =>
    parseLockfile(withFields({ hostname, ...FIELDS }, { version: 'v0.0.3' })).dependencies.get(
      'actions/checkout@v4',
    )?.hostname;

  test('may be left out', () => {
    const file = parseLockfile(withFields(FIELDS, { version: 'v0.0.3' }));
    expect(file.dependencies.get('actions/checkout@v4')).not.toHaveProperty('hostname');
  });

  test.each(['github.com', 'octocorp.ghe.com', 'octo-corp1.ghe.com'])('may be %s', (hostname) => {
    expect(read(hostname)).toBe(hostname);
  });

  test.each([
    'example.com',
    'GITHUB.COM',
    'https://github.com',
    'github.com:443',
    'github.com/path',
    'github.com?tenant=octocorp',
    'github.com#fragment',
    ' github.com',
    'github.com ',
    'api.octocorp.ghe.com',
    '-octocorp.ghe.com',
    'octocorp-.ghe.com',
  ])('may not be %j', (hostname) => {
    expect(() => read(JSON.stringify(hostname))).toThrow('canonical GHE tenant hostname');
  });

  test.each([
    ['""', 'must not be empty'],
    ['null', 'must be a string'],
  ])('may not be %s', (hostname, message) => {
    expect(() => read(hostname)).toThrow(message);
  });
});

describe('refs', () => {
  const at = (key: string, ref: string, hex = SHA_A): string =>
    lockfile([], [entry(`actions/checkout@${key}`, { ref, commit: `sha1-${hex}` })]);

  test.each([
    ['v4', 'v4'],
    [SHA_A, 'v6.1.0'],
    [SHA_A, 'releases/v3'],
    [SHA_A, 'pull/1/head'],
    [SHA_A, 'predicate@2.0.0'],
    // Reported as a finding, so that a run can repair it.
    [SHA_A, SHA_A],
  ])('a pin on %s may record %s', (key, ref) => {
    const file = parseLockfile(at(key, ref));
    expect(file.dependencies.get(`actions/checkout@${key}`)?.ref).toBe(ref);
  });

  test.each([
    ['v4', 'v3'],
    ['main', 'develop'],
    ['1e7e51e', 'v9.2.0'],
    ['v4', 'v4:foo'],
  ])('a pin on %s may not record %s', (key, ref) => {
    expect(() => parseLockfile(at(key, ref))).toThrow(
      `action body ref "${ref}" does not match pin key ref "${key}"`,
    );
  });

  test.each([
    [SHA_A, SHA_B, 'a commit SHA rather than the tag or branch it was taken from'],
    [SHA_A, 'refs/tags/v6.1.0', "which isn't a short tag or branch name"],
    [SHA_A, 'refs/pull/1/head', "which isn't a short tag or branch name"],
    [SHA_A, 'main~1', "which isn't a tag or branch name the Actions backend accepts"],
    [SHA_A, 'v6.1.0-1-g373d742f768e', "which isn't a tag or branch name"],
    ['main~1', 'main~1', "which isn't a tag or branch name"],
  ])('a pin on %s recording %s is explained', (key, ref, message) => {
    expect(() => parseLockfile(at(key, ref))).toThrow(
      `${PREFIX}line 5: entry for actions/checkout@${key} records ref "${ref}", ${message}`,
    );
  });

  test('may not contain @ in a key', () => {
    expect(() => parseLockfile(at('rel@1', 'rel@1'))).toThrow(
      'line 5: entry for actions/checkout@rel@1 has a ref containing @',
    );
  });

  test('a pin on a full SHA records that commit', () => {
    expect(() => parseLockfile(at(SHA_B, 'v4', SHA_A))).toThrow(/commit digest .* does not match/);
  });

  test('the first bad entry of the file is named, whatever its key looks like', () => {
    const bad = (key: string): string => entry(key, { ref: 'refs/heads/main' });
    const zeta = `actions/zeta@${SHA_A}`;
    const text = lockfile([], [bad(zeta), bad(`actions/alpha@${SHA_A}`)]);
    const message = `line 5: entry for ${zeta} `;
    expect(() => parseLockfile(text)).toThrow(message);
    expect(() => parseLockfile(text.replace(`'${zeta}':`, `"${zeta}":`))).toThrow(message);
    expect(() => parseLockfile(text.replace(`'${zeta}':`, `${zeta}: # pinned`))).toThrow(message);
  });

  test('that differ in case are different entries', () => {
    const text = lockfile([], [entry('o/r@V1-G1234ABCD'), entry('O/R@v1-g1234abcd')]);
    expect(() => parseLockfile(text)).toThrow('line 10: entry for o/r@v1-g1234abcd ');
  });
});

describe('workflow paths', () => {
  const at = (path: string): string =>
    `version: v0.0.3\nworkflows:\n  ${JSON.stringify(path)}: []\n`;

  test.each(['.github/workflows/CI.yml', 'custom/path/workflow.yml'])('may be %s', (path) => {
    expect([...parseLockfile(at(path)).workflows.keys()]).toEqual([path]);
  });

  test.each([
    '',
    '/etc/shadow',
    '../../../etc/passwd',
    '.github/../../../etc/passwd',
    '.github/workflows/../../evil.yml',
    'C:/Windows/system.ini',
    '..\\..\\secret',
    '\\\\server\\share',
    'a\nb.yml',
  ])('may not be %j', (path) => {
    expect(() => parseLockfile(at(path))).toThrow('workflow path key');
  });
});

describe('uses', () => {
  test('may form a tree with shared parts', () => {
    const text = lockfile(
      ['o/a@v1'],
      [
        entry('o/a@v1', { uses: ['o/b@v1', 'o/c@v1'] }),
        entry('o/b@v1', { uses: ['o/c@v1'] }),
        entry('o/c@v1'),
      ],
    );
    expect(parseLockfile(text).dependencies.size).toBe(3);
  });

  test.each([
    ['itself', [entry('o/a@v1', { uses: ['o/a@v1'] })]],
    [
      'itself through another action',
      [entry('o/a@v1', { uses: ['o/b@v1'] }), entry('o/b@v1', { uses: ['o/a@v1'] })],
    ],
  ])('may not lead an action to %s', (_, entries) => {
    expect(() => parseLockfile(lockfile([], entries))).toThrow('uses cycle detected');
  });

  test('may form a chain deeper than the call stack', () => {
    const length = 5000;
    const key = (index: number): string => `o/r@${index}`;
    const entries = Array.from({ length }, (_, index) =>
      entry(key(index), { uses: index + 1 < length ? [key(index + 1)] : [] }),
    );
    expect(parseLockfile(lockfile([], entries)).dependencies.size).toBe(length);
  });
});

describe('shape', () => {
  test.each([
    [
      'a workflow that is a mapping',
      `version: v0.0.2\nworkflows:\n  a.yml:\n    dependencies: [o/r@v1]\n`,
      'line 4',
    ],
    ['an entry that is text', 'version: v0.0.2\ndependencies:\n  o/r@v1: x\n', 'line 3'],
    ['a file that is a list', '- version: v0.0.3\n', 'line 1'],
    ['an explicit tag', 'version: !!str v0.0.3\n', 'explicit YAML tags are not supported'],
    ['an alias', 'version: &v v0.0.3\nworkflows:\n  *v : []\n', 'YAML aliases are not supported'],
    ['a merge key', '<<: {}\nversion: v0.0.3\n', 'merge keys are not supported'],
    ['content that is not YAML', 'version: [v0.0.3\n', 'line'],
  ])('%s is refused with its place', (_, text, message) => {
    const error = thrownBy(() => parseLockfile(text));
    expect(error).toMatchObject({
      name: 'LockfileError',
      code: LockfileErrorCode.Invalid,
      message: expect.stringContaining(message),
    });
  });
});

describe('size', () => {
  const head = 'version: v0.0.3\n#';

  test('a file of the largest size is read', () => {
    const text = head + 'x'.repeat(MAX_FILE_BYTES - head.length);
    expect(parseLockfile(text).dependencies.size).toBe(0);
  });

  // Counted in bytes, so half as many two-byte characters are already too many.
  test.each(['x', 'é'])('a larger file of %s is refused', (char) => {
    const text = head + char.repeat(MAX_FILE_BYTES / new TextEncoder().encode(char).length);
    expect(() => parseLockfile(text)).toThrow('lockfile too large');
  });
});

test('an unsupported home host is refused', () => {
  expect(() => parseLockfile('version: v0.0.3\n', { homeHost: 'example.com' })).toThrow(RangeError);
});
