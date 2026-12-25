import { pinKey, splitRepository } from './pin.ts';
import type { ActionRef } from './uses.ts';

/** An action resolved to a commit, before it becomes a lockfile entry. */
export interface Dependency {
  /** `owner/repo`, as the `uses:` spells it, or the new name after a rename. */
  readonly repository: string;
  /** The folder inside the repository. It is not part of a lockfile entry. */
  readonly path: string;
  /** The ref that keys the entry. A full SHA is lowercase. */
  readonly ref: string;
  readonly sha: string;
  /** The tag or branch found for a commit. Empty when none was looked up. */
  readonly origin: string;
  /** Whether it comes from the lockfile, so its action file was not read. */
  readonly fromLock: boolean;
  /** The uses that named the repository before it was renamed. */
  readonly renamedFrom: readonly ActionRef[];
}

/** For each lockfile key, the keys of the actions whose files use it. */
export type Parents = ReadonlyMap<string, readonly string[]>;

export function dependencyKey({ repository, ref }: Pick<Dependency, 'repository' | 'ref'>): string {
  const { owner, repo } = splitRepository(repository);
  return pinKey(owner, repo, ref);
}

export function repositoryName({ owner, repo }: ActionRef): string {
  return `${owner}/${repo}`;
}

/** Merges the actions of one repository and ref, which share an entry. */
export function mergeDependencies(dependencies: readonly Dependency[]): readonly Dependency[] {
  return [...Map.groupBy(dependencies, dependencyKey).values()].flatMap(([first, ...rest]) =>
    first
      ? [
          {
            ...first,
            fromLock: [first, ...rest].some(({ fromLock }) => fromLock),
            renamedFrom: [first, ...rest].flatMap(({ renamedFrom }) => renamedFrom),
          },
        ]
      : [],
  );
}

/** Inverts {@link Parents}: for each key, the keys its action file uses. */
export function childrenOf(parents: Parents): ReadonlyMap<string, readonly string[]> {
  const pairs = [...parents].flatMap(([child, keys]) => keys.map((parent) => ({ parent, child })));
  return new Map(
    [...Map.groupBy(pairs, ({ parent }) => parent)].map(([parent, group]) => [
      parent,
      group.map(({ child }) => child),
    ]),
  );
}

/**
 * Follows entries to other keys, which merges those that become the same. An
 * edge between two such entries is dropped: they are now one, already locked.
 */
export function renameParents(parents: Parents, renames: ReadonlyMap<string, string>): Parents {
  const rename = (key: string): string => renames.get(key) ?? key;
  const pairs = [...parents].flatMap(([child, keys]) =>
    keys.map((parent) => ({ child: rename(child), parent: rename(parent) })),
  );
  const groups = Map.groupBy(
    pairs.filter(({ child, parent }) => child !== parent),
    ({ child }) => child,
  );
  return new Map(
    [...groups].map(([child, group]) => [child, [...new Set(group.map(({ parent }) => parent))]]),
  );
}
