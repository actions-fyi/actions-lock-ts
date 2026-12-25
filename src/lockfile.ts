import {
  canonicalRef,
  describeEntryRefProblem,
  formatPin,
  isValidCommit,
  isValidEntryRef,
  parseLegacyPin,
  parsePin,
  pinRepository,
  recordsOwnSha,
  splitCommit,
  type Pin,
} from './pin.ts';
import {
  exceedsMaxFileSize,
  hasControlCharacters,
  hasLegacyLineBreak,
  isFullSha,
  MAX_FILE_BYTES,
  quote,
  shortSha,
  sorted,
  utf8Length,
} from './text.ts';
import {
  findEntry,
  isNull,
  parseYaml,
  rawValue,
  readMapping,
  readSequence,
  readText,
  resolveAlias,
  YamlError,
  type MappingNode,
  type YamlDocument,
  type YamlNode,
} from './yaml.ts';

/** Where GitHub Actions looks for the lockfile, from the repository root. */
export const LOCKFILE_PATH = '.github/workflows/actions.lock';

/** The lockfile format this library writes. It also reads the older ones. */
export const LOCKFILE_VERSION = 'v0.0.3';

export const GITHUB_HOST = 'github.com';

/** What a lockfile records for one `owner/repo@ref`. */
export interface LockedAction {
  /** The GitHub host of the repository. Absent means the home host. */
  readonly hostname?: string;
  /** The tag or branch the commit was taken from. */
  readonly ref: string;
  /** The locked commit with its algorithm, such as `sha1-<40 hex digits>`. */
  readonly commit: string;
  readonly ownerId: number;
  readonly repoId: number;
  /** Keys of the actions this one uses itself. */
  readonly uses: readonly string[];
}

export interface Lockfile {
  /** Keys of the actions each workflow uses, by the workflow's path. */
  readonly workflows: ReadonlyMap<string, readonly string[]>;
  /** Every locked action, by its `owner/repo@ref` key. */
  readonly dependencies: ReadonlyMap<string, LockedAction>;
}

export interface LockfileOptions {
  /** The host of the repository that holds the lockfile. */
  readonly homeHost?: string;
}

export const LockfileErrorCode = {
  /** The content can't be used, and must not be overwritten silently. */
  Invalid: 'invalid',
  /** The lockfile was written by a newer tool. */
  FutureVersion: 'future-version',
  /** An action is locked on another GitHub host, which the client can't ask. */
  OtherHost: 'other-host',
} as const;
export type LockfileErrorCode = (typeof LockfileErrorCode)[keyof typeof LockfileErrorCode];

export class LockfileError extends Error {
  override readonly name = 'LockfileError';
  readonly code: LockfileErrorCode;

  constructor(message: string, code: LockfileErrorCode, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

function invalid(message: string, options?: ErrorOptions): LockfileError {
  return new LockfileError(`${LOCKFILE_PATH}: ${message}`, LockfileErrorCode.Invalid, options);
}

type Field = 'hostname' | 'ref' | 'commit' | 'owner_id' | 'repo_id' | 'uses' | 'tag' | 'branch';

interface Format {
  readonly allowed: readonly Field[];
  readonly required: readonly Field[];
  readonly parsePin: (text: string) => Pin | undefined;
  readonly pinDescription: string;
  /** Older formats could only lock actions on github.com. */
  readonly impliedHost: string | undefined;
  /** Whether an entry's fields must agree with the ref in its key. */
  readonly checksKey: boolean;
}

const PIN_SHAPE = 'a valid pin (expected OWNER/REPO@REF)';

const FORMATS: ReadonlyMap<string, Format> = new Map<string, Format>([
  [
    'v0.0.1',
    {
      allowed: ['tag', 'branch', 'commit', 'owner_id', 'repo_id', 'uses'],
      required: ['commit', 'owner_id', 'repo_id'],
      parsePin: parseLegacyPin,
      pinDescription: 'a valid v0.0.1 pin',
      impliedHost: GITHUB_HOST,
      checksKey: false,
    },
  ],
  [
    'v0.0.2',
    {
      allowed: ['ref', 'commit', 'owner_id', 'repo_id', 'uses'],
      required: ['ref', 'commit', 'owner_id', 'repo_id'],
      parsePin,
      pinDescription: PIN_SHAPE,
      impliedHost: GITHUB_HOST,
      checksKey: true,
    },
  ],
  [
    LOCKFILE_VERSION,
    {
      allowed: ['hostname', 'ref', 'commit', 'owner_id', 'repo_id', 'uses'],
      required: ['ref', 'commit', 'owner_id', 'repo_id'],
      parsePin,
      pinDescription: PIN_SHAPE,
      impliedHost: undefined,
      checksKey: true,
    },
  ],
]);

const FILE_FIELDS: readonly string[] = ['version', 'workflows', 'dependencies'];
const REQUIRED_TEXT_FIELDS: readonly Field[] = ['hostname', 'ref', 'commit'];

// github.com or one lowercase tenant label under ghe.com. Matches "github.com" and "octo-corp1.ghe.com"; rejects "GITHUB.COM" and "api.octocorp.ghe.com".
// https://regex101.com/?flavor=javascript&regex=%5E%28%3F%3Agithub%5C.com%7C%5Ba-z0-9%5D%28%3F%3A%5Ba-z0-9-%5D%7B0%2C61%7D%5Ba-z0-9%5D%29%3F%5C.ghe%5C.com%29%24&flags=gm&testString=github.com%0Aocto-corp1.ghe.com%0AGITHUB.COM%0Aapi.octocorp.ghe.com
const CANONICAL_HOST = /^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;

// A format version, "v" optional. Matches "v0.0.3" → ("0", "0", "3") and "9.0.0"; rejects "v1.2" and "v0.0.3-rc.1".
// https://regex101.com/?flavor=javascript&regex=%5Ev%3F%28%5Cd%2B%29%5C.%28%5Cd%2B%29%5C.%28%5Cd%2B%29%24&flags=gm&testString=v0.0.3%0A9.0.0%0Av1.2%0Av0.0.3-rc.1
const FORMAT_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

// A decimal integer without a minus sign. Matches "44036562", "+1" and "010"; rejects "-1", "1e3" and "1_000".
// https://regex101.com/?flavor=javascript&regex=%5E%5C%2B%3F%5Cd%2B%24&flags=gm&testString=44036562%0A%2B1%0A010%0A-1%0A1e3%0A1_000
const UNSIGNED_INTEGER = /^\+?\d+$/;

// YAML 1.1 reads a number with a leading zero as octal. Matches "010" and "+0777"; rejects "08" and "10".
// https://regex101.com/?flavor=javascript&regex=%5E%5C%2B%3F0%2B%5B0-7%5D%2B%24&flags=gm&testString=010%0A%2B0777%0A08%0A10
const LEGACY_OCTAL = /^\+?0+[0-7]+$/;
const OCTAL_RADIX = 8;

function parseId(node: YamlNode): number | undefined {
  if (node.kind !== 'scalar' || !node.plain || !UNSIGNED_INTEGER.test(node.value)) {
    return undefined;
  }
  const id = LEGACY_OCTAL.test(node.value)
    ? Number.parseInt(node.value, OCTAL_RADIX)
    : Number(node.value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** An entry as the file spells it, before its key is made canonical. */
interface Entry {
  readonly keyNode: YamlNode;
  readonly key: string;
  readonly pin: Pin;
  readonly action: LockedAction;
}

/** Reads one lockfile document in the format its version names. */
class LockfileReader {
  readonly #document: YamlDocument;

  constructor(document: YamlDocument) {
    this.#document = document;
  }

  read(): Lockfile {
    const { root, firstTagged, firstAlias } = this.#document;
    if (firstTagged) {
      throw this.#fail(firstTagged, 'explicit YAML tags are not supported');
    }
    if (firstAlias) {
      throw this.#fail(firstAlias, 'YAML aliases are not supported');
    }
    if (!root) {
      throw invalid('dependency lockfile version is required');
    }
    const fields = readMapping(this.#document, root);
    const format = this.#format(root, fields.get('version'));

    const unknown = [...fields.keys()].find((name) => !FILE_FIELDS.includes(name));
    if (unknown !== undefined) {
      throw this.#fail(
        findEntry(root, unknown)?.key ?? root,
        `unknown lockfile field ${quote(unknown)}`,
      );
    }
    const dependencies = this.#dependencies(fields.get('dependencies'), format);
    const workflows = this.#workflows(fields.get('workflows'), format);
    return { workflows, dependencies };
  }

  #fail(node: YamlNode, message: string): LockfileError {
    const { line, column } = this.#document.position(node);
    return invalid(`line ${line}, column ${column}: ${message}`);
  }

  #format(root: YamlNode, node: YamlNode | undefined): Format {
    const version = node && readText(this.#document, node);
    if (!version) {
      throw this.#fail(root, 'dependency lockfile version is required');
    }
    const format = FORMATS.get(version);
    if (format) {
      return format;
    }
    if (isNewerFormat(version)) {
      const { line, column } = this.#document.position(node);
      throw new LockfileError(
        `reading ${LOCKFILE_PATH}: line ${line}, column ${column}: lockfile version ${version} is newer than this library supports (${LOCKFILE_VERSION})`,
        LockfileErrorCode.FutureVersion,
      );
    }
    throw this.#fail(node, `unsupported dependency lockfile version ${quote(version)}`);
  }

  #dependencies(node: YamlNode | undefined, format: Format): ReadonlyMap<string, LockedAction> {
    if (!node || isNull(node)) {
      return new Map();
    }
    // Reads the mapping for its shape and duplicate keys; the entries are then
    // taken from the nodes, whose positions the errors need.
    readMapping(this.#document, node);
    const mapping = resolveAlias(node);
    const entries =
      mapping.kind === 'mapping'
        ? mapping.entries.map(({ key, value }) => this.#entry(key, value, format))
        : [];

    const canonical = new Map<string, Entry>();
    for (const entry of entries) {
      this.#checkRef(entry);
      const pin = { ...entry.pin, ref: canonicalRef(entry.pin.ref) };
      const key = formatPin(pin);
      const next = { ...entry, action: canonicalAction(entry.action) };
      const previous = canonical.get(key);
      if (previous && !isSameAction(previous.action, next.action)) {
        throw this.#fail(
          entry.keyNode,
          `entries ${previous.key} and ${entry.key} name the same action but record different dependencies`,
        );
      }
      if (!previous) {
        canonical.set(key, next);
      }
    }
    this.#rejectCycles(canonical);
    return new Map([...canonical].map(([key, { action }]) => [key, action]));
  }

  #entry(keyNode: YamlNode, node: YamlNode, format: Format): Entry {
    const key = readText(this.#document, keyNode) ?? rawValue(keyNode);
    const pin = format.parsePin(key);
    if (!pin) {
      throw this.#fail(keyNode, `dependency key ${quote(key)} is not ${format.pinDescription}`);
    }
    if (node.kind !== 'mapping') {
      throw this.#fail(node, `action metadata for dependency ${quote(key)} must be a mapping`);
    }
    this.#checkFields(keyNode, key, node, format);
    const fields = readMapping(this.#document, node);
    this.#checkValues(key, pin, fields, format);

    const text = (name: Field): string => {
      const value = fields.get(name);
      return (value && readText(this.#document, value)) ?? '';
    };
    const hostname = format.impliedHost ?? text('hostname');
    return {
      keyNode,
      key,
      pin,
      action: {
        ...(hostname && { hostname }),
        ref: text('ref') || text('tag') || text('branch') || pin.ref,
        commit: text('commit'),
        ownerId: this.#id(key, 'owner_id', fields),
        repoId: this.#id(key, 'repo_id', fields),
        uses: this.#pinList(
          fields.get('uses'),
          format,
          (use) => `uses entry ${quote(use)} in dependency ${quote(key)}`,
        ),
      },
    };
  }

  #checkFields(keyNode: YamlNode, key: string, node: MappingNode, format: Format): void {
    const names = node.entries.map((entry) => rawValue(entry.key));
    const allowed: readonly string[] = format.allowed;
    const unknown = node.entries.find((entry) => !allowed.includes(rawValue(entry.key)));
    if (unknown) {
      throw this.#fail(
        unknown.key,
        `unknown action field ${quote(rawValue(unknown.key))} for dependency ${quote(key)}`,
      );
    }
    const missing = format.required.find((name) => !names.includes(name));
    if (missing) {
      throw this.#fail(
        keyNode,
        `missing required action field ${quote(missing)} for dependency ${quote(key)}`,
      );
    }
  }

  #checkValues(key: string, pin: Pin, fields: ReadonlyMap<string, YamlNode>, format: Format): void {
    const suffix = `for dependency ${quote(key)}`;
    for (const name of REQUIRED_TEXT_FIELDS) {
      const node = fields.get(name);
      if (!node) {
        continue;
      }
      const value = readText(this.#document, node);
      if (value === undefined && rawValue(node)) {
        throw this.#fail(node, `action field ${quote(name)} must be a string ${suffix}`);
      }
      if (!value) {
        throw this.#fail(node, `action field ${quote(name)} must not be empty ${suffix}`);
      }
    }

    const hostname = fields.get('hostname');
    if (hostname && !isSupportedHost(readText(this.#document, hostname) ?? '')) {
      throw this.#fail(
        hostname,
        `action field "hostname" must be "github.com" or a lowercase canonical GHE tenant hostname ${suffix}, got ${quote(rawValue(hostname))}`,
      );
    }
    const commitNode = fields.get('commit');
    const commit = (commitNode && readText(this.#document, commitNode)) ?? '';
    if (commitNode && !isValidCommit(commit)) {
      throw this.#fail(
        commitNode,
        `action field "commit" must be an algo-hex digest (e.g. "sha1-abc...") ${suffix}, got ${quote(commit)}`,
      );
    }
    if (!format.checksKey) {
      return;
    }

    const refNode = fields.get('ref');
    const ref = (refNode && readText(this.#document, refNode)) ?? '';
    if (refNode && !isFullSha(pin.ref) && ref !== pin.ref) {
      throw this.#fail(
        refNode,
        `action body ref ${quote(ref)} does not match pin key ref ${quote(pin.ref)} ${suffix}`,
      );
    }
    const isOwnCommit = splitCommit(commit).hex.toLowerCase() === pin.ref.toLowerCase();
    if (commitNode && isFullSha(pin.ref) && !isOwnCommit) {
      throw this.#fail(
        commitNode,
        `pin key ref is a full SHA (${shortSha(pin.ref)}) but commit digest ${quote(commit)} does not match ${suffix}`,
      );
    }
  }

  #id(key: string, name: Field, fields: ReadonlyMap<string, YamlNode>): number {
    const node = fields.get(name);
    const id = node && parseId(resolveAlias(node));
    if (node && id === undefined) {
      throw this.#fail(
        node,
        `action field ${quote(name)} must be a positive integer for dependency ${quote(key)}`,
      );
    }
    return id ?? 0;
  }

  /** Reads a list of pins, sorted and without repeats, as it is written. */
  #pinList(
    node: YamlNode | undefined,
    format: Format,
    describe: (text: string) => string,
  ): readonly string[] {
    const items = node ? readSequence(this.#document, node) : [];
    const keys = items.flatMap((item) => {
      const text = readText(this.#document, item);
      if (text === undefined) {
        return [];
      }
      const pin = format.parsePin(text);
      if (!pin) {
        throw this.#fail(item, `${describe(text)} is not ${format.pinDescription}`);
      }
      return [formatPin({ ...pin, ref: canonicalRef(pin.ref) })];
    });
    return sorted(new Set(keys));
  }

  #checkRef(entry: Entry): void {
    const { line } = this.#document.position(entry.keyNode);
    const key = formatPin(entry.pin);
    if (entry.pin.ref.includes('@')) {
      throw invalid(
        `line ${line}: entry for ${key} has a ref containing @, which the Actions backend rejects`,
      );
    }
    const { ref } = entry.action;
    if (!isValidEntryRef(entry.pin, ref) && !recordsOwnSha(entry.pin, ref)) {
      throw invalid(`line ${line}: entry for ${key} ${describeEntryRefProblem(entry.pin, ref)}`);
    }
  }

  #rejectCycles(entries: ReadonlyMap<string, Entry>): void {
    const key = findUsesCycle(entries);
    const entry = key === undefined ? undefined : entries.get(key);
    if (key !== undefined && entry) {
      throw this.#fail(entry.keyNode, `uses cycle detected at dependency ${quote(key)}`);
    }
  }

  #workflows(node: YamlNode | undefined, format: Format): ReadonlyMap<string, readonly string[]> {
    if (!node) {
      return new Map();
    }
    const workflows = [...readMapping(this.#document, node)];
    return new Map(
      workflows.map(([path, list]) => {
        const problem = describePathProblem(path);
        if (problem) {
          throw this.#fail(findEntry(resolveAlias(node), path)?.key ?? node, problem);
        }
        const pins = this.#pinList(
          list,
          format,
          (use) => `workflow ${quote(path)} dependency ${quote(use)}`,
        );
        return [path, pins];
      }),
    );
  }
}

function isNewerFormat(version: string): boolean {
  const parts = FORMAT_VERSION.exec(version)?.slice(1).map(Number);
  const supported = FORMAT_VERSION.exec(LOCKFILE_VERSION)?.slice(1).map(Number) ?? [];
  const difference = parts
    ?.map((part, index) => part - (supported[index] ?? 0))
    .find((delta) => delta !== 0);
  return (difference ?? 0) > 0;
}

function canonicalAction(action: LockedAction): LockedAction {
  return {
    ...action,
    ref: canonicalRef(action.ref),
    commit: action.commit.toLowerCase(),
  };
}

function isSameAction(a: LockedAction, b: LockedAction): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

type PathProblem = readonly [applies: (path: string) => boolean, message: string];

// A workflow path is opened as a file, so it must stay inside the repository.
const PATH_PROBLEMS: readonly PathProblem[] = [
  [(path) => !path, 'must not be empty'],
  [(path) => path.startsWith('/'), 'must be repo-relative, not absolute'],
  [(path) => hasControlCharacters(path) || hasLegacyLineBreak(path), 'contains control characters'],
  [(path) => path.includes('\\') || path.includes(':'), 'contains an invalid character'],
  [(path) => path.split('/').includes('..'), 'contains path traversal'],
];

function describePathProblem(path: string): string | undefined {
  const problem = PATH_PROBLEMS.find(([applies]) => applies(path));
  return problem && `workflow path key ${problem[1]}: ${quote(path)}`;
}

/** Finds an action that uses itself, directly or through others. */
function findUsesCycle(
  entries: ReadonlyMap<string, { readonly action: LockedAction }>,
): string | undefined {
  const active = new Set<string>();
  const finished = new Set<string>();
  for (const root of entries.keys()) {
    // An explicit stack: a chain of entries can be longer than the call stack.
    const stack = [{ key: root, leaving: false }];
    for (let next = stack.pop(); next; next = stack.pop()) {
      const { key, leaving } = next;
      if (leaving) {
        active.delete(key);
        finished.add(key);
        continue;
      }
      if (active.has(key)) {
        return key;
      }
      if (finished.has(key)) {
        continue;
      }
      active.add(key);
      stack.push({ key, leaving: true });
      const uses = entries.get(key)?.action.uses ?? [];
      stack.push(...uses.toReversed().map((child) => ({ key: child, leaving: false })));
    }
  }
  return undefined;
}

export function isSupportedHost(host: string): boolean {
  return CANONICAL_HOST.test(host);
}

/** The Actions backend binds each repository to one host. */
export function rejectSplitRepositories(
  dependencies: ReadonlyMap<string, LockedAction>,
  homeHost: string,
): void {
  const hosts = new Map<string, string>();
  for (const key of sorted(dependencies.keys())) {
    const pin = parsePin(key);
    if (!pin) {
      continue;
    }
    const repository = pinRepository(pin);
    const host = dependencies.get(key)?.hostname ?? homeHost;
    const previous = hosts.get(repository);
    if (previous && previous !== host) {
      throw invalid(
        `${repository} is locked on both ${previous} and ${host}; a repository can be locked on only one host`,
      );
    }
    hosts.set(repository, host);
  }
}

export function homeHostOf(options: LockfileOptions): string {
  const { homeHost = GITHUB_HOST } = options;
  if (!isSupportedHost(homeHost)) {
    throw new RangeError(`unsupported GitHub host: ${homeHost}`);
  }
  return homeHost;
}

/**
 * Parses a lockfile and makes its keys canonical: owner, repository and full
 * SHAs in lowercase, lists sorted.
 *
 * @throws {LockfileError} when the content can't be used as a lockfile.
 */
export function parseLockfile(text: string, options: LockfileOptions = {}): Lockfile {
  const homeHost = homeHostOf(options);
  if (exceedsMaxFileSize(text)) {
    throw invalid(`lockfile too large: ${utf8Length(text)} bytes (max ${MAX_FILE_BYTES})`);
  }
  try {
    const lockfile = new LockfileReader(parseYaml(text)).read();
    rejectSplitRepositories(lockfile.dependencies, homeHost);
    return lockfile;
  } catch (cause) {
    if (!(cause instanceof YamlError)) {
      throw cause;
    }
    const line = cause.position ? `line ${cause.position.line}: ` : '';
    throw invalid(`${line}${cause.message}`, { cause });
  }
}
