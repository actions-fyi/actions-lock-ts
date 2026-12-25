import { isFullSha } from './text.ts';

/** A tag read as a version. Unlike strict semver, `v4` and `v4.2` count too. */
export interface Version {
  /** The tag as written. */
  readonly tag: string;
  /**
   * The series the tag belongs to, such as `actions/verify/` in
   * `actions/verify/v0.5.1`. Empty for ordinary tags. Versions can only be
   * compared within one family.
   */
  readonly family: string;
  readonly hasV: boolean;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Everything after the numbers, such as `-beta.1`. */
  readonly suffix: string;
}

const VERSION_PREFIX = 'v';
const SUFFIX_STARTS: readonly string[] = ['-', '+'];

// An optional v, one to three numbers, then anything. Matches "v4.2.1-rc.1" → ("v", "4", "2", "1", "-rc.1") and "4" → ("", "4"); rejects "main" and "release-1".
// https://regex101.com/?flavor=javascript&regex=%5E%28v%3F%29%28%5Cd%2B%29%28%3F%3A%5C.%28%5Cd%2B%29%29%3F%28%3F%3A%5C.%28%5Cd%2B%29%29%3F%28.%2A%29%24&flags=gm&testString=v4.2.1-rc.1%0A4%0Amain%0Arelease-1
const VERSION = /^(v?)(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/;

/** Reads a tag as a version. Undefined when it isn't shaped like one. */
export function parseVersion(tag: string): Version | undefined {
  const slash = tag.lastIndexOf('/');
  const family = tag.slice(0, slash + 1);
  const name = tag.slice(slash + 1);
  const match = isFullSha(name) ? undefined : VERSION.exec(name);
  if (!match) {
    return undefined;
  }
  const [, prefix = '', major = '0', minor = '0', patch = '0', suffix = ''] = match;
  const numbers = [major, minor, patch].map(Number);
  // Behind a path, `2fa` is a branch such as `feature/2fa`, not a version.
  const isBranchLike = family && suffix && !SUFFIX_STARTS.some((start) => suffix.startsWith(start));
  if (isBranchLike || !numbers.every(Number.isSafeInteger)) {
    return undefined;
  }
  return {
    tag,
    family,
    hasV: prefix === VERSION_PREFIX,
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    suffix,
  };
}

function majorTag({ family, hasV, major }: Version): string {
  return `${family}${hasV ? VERSION_PREFIX : ''}${major}`;
}

export function isMajorOnly(version: Version): boolean {
  return version.tag === majorTag(version);
}

/** Whether the tag names one release: all three numbers and no suffix. */
export function isFullVersion(version: Version): boolean {
  return (
    !version.suffix &&
    !isMajorOnly(version) &&
    version.tag !== `${majorTag(version)}.${version.minor}`
  );
}

/** Orders by the numbers alone. Positive when `a` is the higher version. */
function compareNumbers(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** Whether `a` ranks above `b`. Ties go to stable tags, then those with a `v`. */
function outranks(a: Version, b: Version): boolean {
  const order =
    compareNumbers(a, b) ||
    Number(!a.suffix) - Number(!b.suffix) ||
    // Only a bare `v` counts here, not one behind a path.
    Number(a.hasV && !a.family) - Number(b.hasV && !b.family);
  return order ? order > 0 : a.tag > b.tag;
}

/** Whether `candidate` is a version `ref` stands for, such as v4.1.0 for v4. */
function isInSeries(candidate: Version, ref: Version): boolean {
  return (
    candidate.family === ref.family &&
    candidate.major === ref.major &&
    (isMajorOnly(ref) || candidate.minor === ref.minor)
  );
}

function highest(versions: readonly Version[]): Version | undefined {
  return versions.reduce<Version | undefined>(
    (best, version) => (best && !outranks(version, best) ? best : version),
    undefined,
  );
}

/** The highest full version that `accepts` allows. The first of equals wins. */
function highestFull(
  tags: readonly string[],
  accepts: (version: Version) => boolean,
): string | undefined {
  return tags
    .flatMap((tag) => parseVersion(tag) ?? [])
    .filter((version) => isFullVersion(version) && accepts(version))
    .reduce<Version | undefined>(
      (best, version) => (best && compareNumbers(version, best) <= 0 ? best : version),
      undefined,
    )?.tag;
}

/** The highest full version that `ref` stands for, such as v4.1.0 for v4. */
export function highestInSeries(tags: readonly string[], ref: Version): string | undefined {
  return highestFull(tags, (version) => isInSeries(version, ref));
}

export function highestOfFamily(tags: readonly string[], family: string): string | undefined {
  return highestFull(tags, (version) => version.family === family);
}

/**
 * Picks the tag to record for a commit that several tags name: `hint` when it
 * is one of them, else the highest full version, else any version, else the
 * first by name.
 */
export function preferredTag(tags: readonly string[], hint: string): string | undefined {
  if (tags.includes(hint)) {
    return hint;
  }
  const family = parseVersion(hint)?.family ?? '';
  const versions = tags
    .flatMap((tag) => parseVersion(tag) ?? [])
    .filter((version) => version.family === family);
  const best = highest(versions.filter(isFullVersion)) ?? highest(versions);
  return best?.tag ?? tags.toSorted((a, b) => (a < b ? -1 : 1))[0];
}
