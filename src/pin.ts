import { hasControlCharacters, hasLegacyLineBreak, isFullSha, quote } from './text.ts';

/** A dependency key, `owner/repo@ref`. Owner and repo are lowercase. */
export interface Pin {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
}

const DIGEST_LENGTHS: ReadonlyMap<string, number> = new Map([
  ['sha1', 40],
  ['sha256', 64],
]);
const BLOCKED_REF_CHARACTERS: readonly string[] = [' ', '~', '^', ':', '?', '*', '[', '\\'];
const BLOCKED_REF_SEQUENCES: readonly string[] = ['..', '@{', '//'];
const BLOCKED_REF_STARTS: readonly string[] = ['-', '/'];
const BLOCKED_REF_ENDS: readonly string[] = ['/', '.'];

// The end of a `git describe` name: "-g" and at least four hex digits. Matches "v6.1.0-1-g373d742f768e"; rejects "v1-gabc" and "v1-G1234".
// https://regex101.com/?flavor=javascript&regex=-g%5B0-9a-fA-F%5D%7B4%2C%7D%24&flags=gm&testString=v6.1.0-1-g373d742f768e%0Av1-gabc%0Av1-G1234
const DESCRIBE_SUFFIX = /-g[0-9a-fA-F]{4,}$/;

/** The repository part of a pin, `owner/repo`. */
export function pinRepository(pin: Pin): string {
  return `${pin.owner}/${pin.repo}`;
}

/** Splits `owner/repo[/path]`. */
export function splitRepository(repository: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const [owner = '', repo = ''] = repository.split('/');
  return { owner, repo };
}

export function pinKey(owner: string, repo: string, ref: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}@${ref}`;
}

export function formatPin(pin: Pin): string {
  return pinKey(pin.owner, pin.repo, pin.ref);
}

function splitPin(text: string): Pin | undefined {
  const at = text.indexOf('@');
  if (at < 0 || hasControlCharacters(text) || hasLegacyLineBreak(text)) {
    return undefined;
  }
  const [owner, repo, ...rest] = text.slice(0, at).split('/');
  const ref = text.slice(at + 1);
  if (!owner || !repo || rest.length || !ref) {
    return undefined;
  }
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase(), ref };
}

/** Parses `owner/repo@ref`. A path after the repository is not a pin. */
export function parsePin(text: string): Pin | undefined {
  const pin = splitPin(text);
  return pin && !pin.ref.includes(':') ? pin : undefined;
}

/** Parses a v0.0.1 pin, whose ref may carry a `:sha1-<hex>` suffix. */
export function parseLegacyPin(text: string): Pin | undefined {
  const pin = splitPin(text);
  if (!pin) {
    return undefined;
  }
  const colon = pin.ref.lastIndexOf(':');
  const hasDigest = colon > 0 && looksLikeLegacyDigest(pin.ref.slice(colon + 1));
  const ref = hasDigest ? pin.ref.slice(0, colon) : pin.ref;
  return ref.includes(':') ? undefined : { ...pin, ref };
}

function looksLikeLegacyDigest(text: string): boolean {
  const { algorithm, hex } = splitCommit(text);
  return DIGEST_LENGTHS.has(algorithm) && Boolean(hex) && isFullHexLowercase(hex);
}

function isFullHexLowercase(hex: string): boolean {
  return [...hex].every((char) => '0123456789abcdef'.includes(char));
}

export interface Commit {
  readonly algorithm: string;
  readonly hex: string;
}

/** Splits a recorded commit, `sha1-<hex>`, at its first dash. */
export function splitCommit(commit: string): Commit {
  const dash = commit.indexOf('-');
  return dash < 0
    ? { algorithm: '', hex: commit }
    : { algorithm: commit.slice(0, dash), hex: commit.slice(dash + 1) };
}

export function isValidCommit(commit: string): boolean {
  const { algorithm, hex } = splitCommit(commit);
  return hex.length === DIGEST_LENGTHS.get(algorithm.toLowerCase()) && isFullSha(hex);
}

/** Spells a full SHA in lowercase. Any other ref is case-sensitive and kept. */
export function canonicalRef(ref: string): string {
  return isFullSha(ref) ? ref.toLowerCase() : ref;
}

/** Whether git accepts `name` as a short tag or branch name. */
export function isValidRefName(name: string): boolean {
  return (
    Boolean(name) &&
    name !== '@' &&
    !hasControlCharacters(name) &&
    !BLOCKED_REF_STARTS.some((start) => name.startsWith(start)) &&
    !BLOCKED_REF_ENDS.some((end) => name.endsWith(end)) &&
    !BLOCKED_REF_SEQUENCES.some((sequence) => name.includes(sequence)) &&
    !BLOCKED_REF_CHARACTERS.some((char) => name.includes(char)) &&
    name.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

/** Whether the Actions backend accepts `name`; it refuses `git describe` names. */
export function isAcceptedRefName(name: string): boolean {
  return isValidRefName(name) && !DESCRIBE_SUFFIX.test(name);
}

const QUALIFIED_REF_PREFIX = 'refs/';

/** Whether a name is a valid ref that the backend refuses for its shape. */
export function isDescribeName(name: string): boolean {
  return isValidRefName(name) && DESCRIBE_SUFFIX.test(name);
}

/**
 * Whether a tag or branch can be recorded as an entry's ref. One that looks
 * like a commit SHA or a full ref name can't.
 */
export function isRecordableRefName(name: string): boolean {
  return !name.startsWith(QUALIFIED_REF_PREFIX) && !isFullSha(name) && isAcceptedRefName(name);
}

/**
 * Whether the Actions backend accepts `ref` as the tag or branch recorded for
 * `pin`. Only a pin on a full SHA may record a ref other than its own.
 */
export function isValidEntryRef(pin: Pin, ref: string): boolean {
  return isRecordableRefName(ref) && (isFullSha(pin.ref) || ref === pin.ref);
}

/**
 * Whether an entry for a full SHA records that same SHA as its ref. The
 * backend rejects such an entry, but the tag or branch can be looked up again,
 * so it is reported as a finding instead of making the lockfile unreadable.
 */
export function recordsOwnSha(pin: Pin, ref: string): boolean {
  return isFullSha(pin.ref) && ref.toLowerCase() === pin.ref.toLowerCase();
}

type RefProblem = readonly [applies: (ref: string) => boolean, describe: (ref: string) => string];

const REF_PROBLEMS: readonly RefProblem[] = [
  [(ref) => !ref, () => 'records no ref'],
  [
    isFullSha,
    (ref) =>
      `records ref ${quote(ref)}, a commit SHA rather than the tag or branch it was taken from`,
  ],
  [
    (ref) => ref.startsWith(QUALIFIED_REF_PREFIX),
    (ref) => `records ref ${quote(ref)}, which isn't a short tag or branch name`,
  ],
  [
    (ref) => !isAcceptedRefName(ref),
    (ref) =>
      `records ref ${quote(ref)}, which isn't a tag or branch name the Actions backend accepts`,
  ],
];

/** Says what is wrong with a ref that fails {@link isValidEntryRef}. */
export function describeEntryRefProblem(pin: Pin, ref: string): string {
  return (
    REF_PROBLEMS.find(([applies]) => applies(ref))?.[1](ref) ??
    `records ref ${quote(ref)}, which doesn't match its key's ref ${quote(pin.ref)}`
  );
}
