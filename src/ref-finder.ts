import type { Dependency } from './dependency.ts';
import type { Branch, GitHub } from './github.ts';
import { LookupError } from './github-client.ts';
import { isRecordableRefName } from './pin.ts';
import { compareCodePoints, isFullSha, shortSha } from './text.ts';
import { parseVersion, preferredTag } from './version.ts';

const PAGE_SIZE = 100;

/** The tag at a commit, else a branch that contains it. */
export type Origin =
  | { readonly kind: 'tag' | 'branch'; readonly name: string }
  | { readonly kind: 'none' };

/** What helps to choose between the branches that contain a commit. */
interface BranchHints {
  /** The branch the lockfile records for the commit. */
  readonly recorded: string;
  readonly defaultBranch: string;
}

function isSameCommit(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Orders branches by how likely they are to hold a published commit. */
function byLikelihood(
  branches: readonly Branch[],
  { recorded, defaultBranch }: BranchHints,
): readonly Branch[] {
  const rank = ({ name, isProtected }: Branch): number => {
    const named = [recorded, defaultBranch].indexOf(name);
    return named < 0 ? 2 + Number(!isProtected) : named;
  };
  return branches.toSorted((a, b) => rank(a) - rank(b) || compareCodePoints(a.name, b.name));
}

/** Finds the tag or branch that vouches for a commit. */
export class RefFinder {
  readonly #github: GitHub;
  readonly #recordedBranches: ReadonlyMap<string, string>;

  /** `recorded` holds the lockfile's entries, whose branches are tried first. */
  constructor(github: GitHub, recorded: readonly Dependency[] = []) {
    this.#github = github;
    this.#recordedBranches = new Map(
      recorded.flatMap(({ repository, sha, origin }) => {
        const version = parseVersion(origin);
        const isTag = version && !version.suffix && !version.family;
        return isTag ? [] : [[`${repository.toLowerCase()}@${sha}`, origin] as const];
      }),
    );
  }

  /**
   * Finds what a lockfile can record for a commit.
   *
   * @throws {LookupError} when GitHub did not say.
   */
  async find(repository: string, sha: string): Promise<Origin> {
    const tag = preferredTag(await this.#tagsAt(repository, sha), '');
    if (tag) {
      return { kind: 'tag', name: tag };
    }
    const branch = await this.#branchWith(repository, sha);
    return branch ? { kind: 'branch', name: branch } : { kind: 'none' };
  }

  async #tagsAt(repository: string, sha: string): Promise<readonly string[]> {
    const select = (tags: readonly { readonly name: string; readonly sha: string }[]) =>
      tags
        .filter((tag) => isSameCommit(tag.sha, sha) && isRecordableRefName(tag.name))
        .map(({ name }) => name);
    const recent = await this.#github.recentTags(repository);
    const names = select(recent);
    return names.length || recent.length < PAGE_SIZE
      ? names
      : select(await this.#github.allTags(repository));
  }

  /**
   * Searches the branches in groups, the cheapest and likeliest first. A branch
   * that shares its name with a tag is skipped, since the name means the tag.
   */
  async #branchWith(repository: string, sha: string): Promise<string | undefined> {
    const recorded = this.#recordedBranches.get(`${repository.toLowerCase()}@${sha}`) ?? '';
    const hints = { recorded, defaultBranch: await this.#github.defaultBranch(repository) };
    const groups: readonly (() => Promise<readonly Branch[]>)[] = [
      async () => {
        const names = [...new Set([hints.recorded, hints.defaultBranch])];
        const found = await Promise.all(names.map((name) => this.#github.branch(repository, name)));
        return found.flatMap((branch) => branch ?? []);
      },
      () => this.#github.likelyBranches(repository),
      async () => {
        const all = await this.#github.allBranches(repository);
        return all.filter(({ isProtected }) => isProtected);
      },
      () => this.#github.allBranches(repository),
    ];
    const tried = new Set<string>();
    for (const load of groups) {
      const branches = (await load()).filter(
        ({ name }) => isRecordableRefName(name) && !tried.has(name),
      );
      const found = await this.#firstWith(repository, sha, byLikelihood(branches, hints), hints);
      if (found) {
        return found;
      }
      branches.forEach(({ name }) => tried.add(name));
    }
    return undefined;
  }

  async #firstWith(
    repository: string,
    sha: string,
    branches: readonly Branch[],
    { defaultBranch }: BranchHints,
  ): Promise<string | undefined> {
    // A branch that ends in the commit names it exactly, and needs no request.
    const exact = byLikelihood(
      branches
        .filter((branch) => isSameCommit(branch.sha, sha))
        .map((branch) => ({ ...branch, isProtected: false })),
      { recorded: defaultBranch, defaultBranch },
    );
    const names = new Set(exact.map(({ name }) => name));
    for (const branch of [...exact, ...branches.filter(({ name }) => !names.has(name))]) {
      if (
        (await this.#contains(repository, sha, branch)) &&
        !(await this.#github.hasTag(repository, branch.name))
      ) {
        return branch.name;
      }
    }
    return undefined;
  }

  async #contains(repository: string, sha: string, branch: Branch): Promise<boolean> {
    try {
      return await this.#github.contains(repository, sha, branch.sha);
    } catch (error) {
      if (!(error instanceof LookupError)) {
        throw error;
      }
      throw new LookupError(
        `comparing ${shortSha(sha)} with ${repository} branch ${branch.name}: ${error.message}`,
        { status: error.status, transient: error.transient, cause: error },
      );
    }
  }

  /** Whether `uses: owner/repo@name` runs exactly this commit now. */
  async isNameOf(repository: string, name: string, sha: string): Promise<boolean> {
    if (!isRecordableRefName(name)) {
      return false;
    }
    const commit = await this.#github.namedCommit(repository, name);
    return Boolean(commit && isSameCommit(commit, sha));
  }

  /** Whether the branch a commit was found on ends in that commit. */
  async endsBranch(repository: string, name: string, sha: string): Promise<boolean> {
    const branch = await this.#github.branch(repository, name);
    return Boolean(branch && !isFullSha(name) && isSameCommit(branch.sha, sha));
  }
}
