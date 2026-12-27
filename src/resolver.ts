import {
  dependencyKey,
  mergeDependencies,
  repositoryName,
  type Dependency,
  type Parents,
} from './dependency.ts';
import type { ActionFile, ActionFileRequest, GitHub } from './github.ts';
import { LookupError } from './github-client.ts';
import { isDockerUse, readImage, type ContainerImage } from './images.ts';
import { keyOfAction } from './issue.ts';
import { canonicalRef, splitRepository } from './pin.ts';
import {
  formatAction,
  hasSelfRepositoryVersion,
  isSelfRepositoryUse,
  parseUses,
  SELF_REPOSITORY_PREFIX,
  type ActionRef,
} from './uses.ts';
import { readActionManifest, WorkflowError } from './workflow.ts';

/** Something that keeps an action, or one it uses, from being locked. */
export type ResolveProblem =
  /** GitHub did not give the action. */
  | { readonly kind: 'lookup'; readonly action: ActionRef; readonly error: LookupError }
  /** A composite action uses a `./…` path of the workspace. */
  | { readonly kind: 'local'; readonly parent: string; readonly path: string }
  /** A composite action uses a `$/…` path with a ref. */
  | { readonly kind: 'versioned'; readonly parent: string; readonly use: string }
  /** An action file that can't be read, or has an invalid `uses:`. */
  | { readonly kind: 'malformed'; readonly parent: string; readonly message: string }
  | { readonly kind: 'too-deep' };

export interface Resolution {
  readonly dependencies: readonly Dependency[];
  readonly parents: Parents;
  readonly problems: readonly ResolveProblem[];
}

/** An action that a composite action uses. */
export interface NestedUse {
  readonly action: ActionRef;
  /** The commit to read it at, when that is not what its ref names. */
  readonly commit?: string;
}

/** What the action file of a locked or resolved action says. */
export interface CompositeUses {
  readonly uses: readonly NestedUse[];
  readonly problems: readonly ResolveProblem[];
  readonly images: readonly ContainerImage[];
  /** Whether the file may be a composite action, but can't be read as one. */
  readonly isUnreadable: boolean;
}

interface CacheEntry {
  readonly dependency: Dependency;
  readonly composite: CompositeUses;
}

/** GitHub Actions itself stops at this depth. */
const MAX_DEPTH = 10;
const NOTHING: CompositeUses = { uses: [], problems: [], images: [], isUnreadable: false };

function cacheKey(action: ActionRef): string {
  return JSON.stringify([keyOfAction(action), action.path]);
}

function readUse(
  use: string,
  parent: Pick<Dependency, 'repository' | 'ref' | 'sha'>,
): Partial<CompositeUses> {
  const name = `${parent.repository}@${parent.ref}`;
  if (hasSelfRepositoryVersion(use)) {
    return { problems: [{ kind: 'versioned', parent: name, use }] };
  }
  if (isSelfRepositoryUse(use)) {
    // It comes with the action, so it is part of the same entry.
    const path = use.slice(SELF_REPOSITORY_PREFIX.length);
    const action = { ...splitRepository(parent.repository), path, ref: parent.ref };
    return { uses: [{ action, commit: parent.sha }] };
  }
  const uses = parseUses(use);
  if (uses.kind === 'local') {
    return { problems: [{ kind: 'local', parent: name, path: use }] };
  }
  if (uses.kind === 'invalid') {
    return { problems: [{ kind: 'malformed', parent: name, message: uses.message }] };
  }
  return uses.kind === 'action'
    ? { uses: [{ action: { ...uses.action, ref: canonicalRef(uses.action.ref) } }] }
    : {};
}

/** Reads what an action uses. `name` is how findings call it. */
export function readComposite(
  text: string,
  parent: Pick<Dependency, 'repository' | 'ref' | 'sha'>,
  name: string,
): CompositeUses {
  try {
    const manifest = readActionManifest(text);
    const found = manifest.uses.map((use) => readUse(use, parent));
    const images = manifest.uses.filter(isDockerUse).flatMap((use) => readImage(use, name) ?? []);
    const own = isDockerUse(manifest.image)
      ? readImage(manifest.image, name)
      : manifest.image && { name: manifest.image, kind: 'build' as const, where: name };
    return {
      uses: found.flatMap(({ uses = [] }) => uses),
      problems: found.flatMap(({ problems = [] }) => problems),
      images: [...images, ...(own ? [own] : [])].map((image) => ({ ...image, action: name })),
      isUnreadable: false,
    };
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
    const message = `can't read its action file: ${error.message}`;
    const problem = {
      kind: 'malformed',
      parent: `${parent.repository}@${parent.ref}`,
      message,
    } as const;
    return { ...NOTHING, problems: [problem], isUnreadable: true };
  }
}

/** Adds each parent of a child once, in the order they were found. */
class ParentsBuilder {
  readonly parents = new Map<string, readonly string[]>();

  add(child: string, parent: string): void {
    const known = this.parents.get(child) ?? [];
    if (child !== parent && !known.includes(parent)) {
      this.parents.set(child, [...known, parent]);
    }
  }
}

/** Resolves actions, and those they use, to commits. Each is read once. */
export class Resolver {
  readonly #github: GitHub;
  readonly #cache = new Map<string, CacheEntry>();
  /** Failed lookups, so that workflows with the same broken use share one. */
  readonly #failures = new Map<string, LookupError>();
  readonly #locked: ReadonlySet<string>;
  readonly #unreadCommits = new Map<string, string>();
  /** Uses whose repository keeps its written name, by {@link keyOfAction}. */
  readonly #keptNames: ReadonlySet<string>;

  /**
   * `locked` are entries to take from the lockfile instead of GitHub.
   * `keptNames` are actions that `$/…` action files name, which stay as written.
   * `unread` are keys of locked entries to read again, at their locked commit.
   */
  constructor(
    github: GitHub,
    locked: readonly Dependency[],
    keptNames: readonly ActionRef[],
    unread: ReadonlySet<string> = new Set(),
  ) {
    this.#github = github;
    this.#keptNames = new Set(keptNames.map(keyOfAction));
    this.#locked = new Set(locked.map(dependencyKey).filter((key) => !unread.has(key)));
    for (const dependency of locked) {
      if (unread.has(dependencyKey(dependency))) {
        this.#unreadCommits.set(dependencyKey(dependency), dependency.sha);
        continue;
      }
      const { repository, ref } = dependency;
      const action = { ...splitRepository(repository), path: '', ref };
      this.#cache.set(cacheKey(action), { dependency, composite: NOTHING });
    }
  }

  /** Whether the action was taken from the lockfile. */
  isLocked(action: ActionRef): boolean {
    return !action.path && this.#locked.has(keyOfAction(action));
  }

  /** Whether the action has to keep the name its `uses:` has. */
  keepsName(action: ActionRef, currentName: string): boolean {
    const renamed = { ...action, ...splitRepository(currentName) };
    return this.#keptNames.has(keyOfAction(action)) || this.#keptNames.has(keyOfAction(renamed));
  }

  /** Makes a locked action resolve to its repository's new name from now on. */
  rename(action: ActionRef, currentName: string): void {
    if (this.keepsName(action, currentName)) {
      return;
    }
    for (const key of new Set([cacheKey({ ...action, path: '' }), cacheKey(action)])) {
      const entry = this.#cache.get(key);
      if (entry) {
        const { renamedFrom } = entry.dependency;
        const isKnown = renamedFrom.some((other) => keyOfAction(other) === keyOfAction(action));
        const dependency = {
          ...entry.dependency,
          repository: currentName,
          renamedFrom: isKnown ? renamedFrom : [...renamedFrom, action],
        };
        this.#cache.set(key, { ...entry, dependency });
      }
    }
  }

  /**
   * A renamed repository is no reason to move to another commit, so its locked
   * entry also stands for the folders in it.
   */
  #cached(action: ActionRef): CacheEntry | undefined {
    const locked = this.#cache.get(cacheKey({ ...action, path: '' }));
    const isRenamed = locked?.dependency.fromLock && locked.dependency.renamedFrom.length;
    return this.#cache.get(cacheKey(action)) ?? (isRenamed ? locked : undefined);
  }

  /** Resolves actions and everything they use. */
  async resolve(actions: readonly ActionRef[]): Promise<Resolution> {
    const seen = new Set<string>();
    const builder = new ParentsBuilder();
    const dependencies: Dependency[] = [];
    const problems: ResolveProblem[] = [];
    let level: readonly NestedUse[] = actions.map((action) => ({ action }));
    for (let depth = 0; level.length; depth++) {
      const isNew = ({ action }: NestedUse): boolean => {
        const key = cacheKey(action);
        const isFirst = !seen.has(key);
        seen.add(key);
        return isFirst;
      };
      const requests = level.filter(isNew);
      if (requests.length && depth >= MAX_DEPTH) {
        problems.push({ kind: 'too-deep' });
        break;
      }
      problems.push(...(await this.#load(requests)));

      const next: NestedUse[] = [];
      for (const { action } of requests) {
        const found = this.#find(action, depth > 0);
        if (!found) {
          continue;
        }
        const parent = dependencyKey(found.dependency);
        dependencies.push(found.dependency);
        problems.push(...found.composite.problems);
        for (const use of found.composite.uses) {
          builder.add(keyOfAction(use.action), parent);
          next.push(use);
        }
      }
      level = next;
    }
    return {
      dependencies: mergeDependencies(dependencies),
      parents: builder.parents,
      problems,
    };
  }

  /**
   * Gives a dependency the name to lock it under. An action that another one
   * uses keeps its written name, because the runner looks it up by that.
   */
  #named(dependency: Dependency, action: ActionRef, isNested: boolean): Dependency {
    const isRenamed = Boolean(dependency.renamedFrom.length);
    if (isRenamed && !isNested && !this.keepsName(action, dependency.repository)) {
      return dependency;
    }
    return { ...dependency, repository: repositoryName(action), renamedFrom: [] };
  }

  /** Returns a cached action under the name to lock it by. */
  #find(action: ActionRef, isNested: boolean): CacheEntry | undefined {
    const entry = this.#cached(action);
    if (!entry) {
      return undefined;
    }
    const dependency = this.#named(entry.dependency, action, isNested);
    // A `$/…` use is the same repository, so it has to follow a new name too.
    const uses = entry.composite.uses.map((use) =>
      use.commit
        ? { ...use, action: { ...use.action, ...splitRepository(dependency.repository) } }
        : use,
    );
    return { dependency, composite: { ...entry.composite, uses } };
  }

  /** Reads the actions that are not cached yet, and returns what went wrong. */
  async #load(requests: readonly NestedUse[]): Promise<readonly ResolveProblem[]> {
    const missing = requests.filter(
      ({ action }) => !this.#cached(action) && !this.#failures.has(cacheKey(action)),
    );
    const files = await this.#github.actionFiles(
      missing.map(({ action, commit }): ActionFileRequest => ({
        repository: repositoryName(action),
        path: action.path,
        ref: commit ?? this.#lockedCommit(action) ?? action.ref,
      })),
    );
    missing.forEach(({ action }, index) => {
      const file = files[index] ?? new LookupError('no result');
      if (file instanceof LookupError) {
        this.#failures.set(cacheKey(action), file);
      } else {
        this.#store(action, file);
      }
    });
    return requests.flatMap(({ action }) => {
      const error = this.#failures.get(cacheKey(action));
      return error ? [{ kind: 'lookup', action, error }] : [];
    });
  }

  /** An entry covers all folders of its repository, so they share its commit. */
  #lockedCommit(action: ActionRef): string | undefined {
    const locked = this.#cache.get(cacheKey({ ...action, path: '' }))?.dependency;
    return locked?.fromLock ? locked.sha : this.#unreadCommits.get(keyOfAction(action));
  }

  #store(action: ActionRef, file: ActionFile): void {
    const dependency: Dependency = {
      repository: file.repository,
      path: action.path,
      ref: action.ref,
      sha: file.commit.toLowerCase(),
      origin: '',
      fromLock: false,
      renamedFrom: file.repository === repositoryName(action) ? [] : [action],
    };
    const parent = { ...dependency, repository: repositoryName(action) };
    const composite =
      file.manifest.status === 'found'
        ? readComposite(file.manifest.text, parent, formatAction(action))
        : unreadComposite(file, parent);
    this.#cache.set(cacheKey(action), { dependency, composite });
  }

  /** Lists the images of the given actions and of all they use. */
  images(actions: readonly ActionRef[]): readonly ContainerImage[] {
    const seen = new Set<string>();
    const images: ContainerImage[] = [];
    const queue = actions.map((action) => ({ action, isNested: false }));
    for (const { action, isNested } of queue) {
      const key = cacheKey(action);
      const found = seen.has(key) ? undefined : this.#find(action, isNested);
      seen.add(key);
      if (found) {
        images.push(...found.composite.images);
        queue.push(...found.composite.uses.map((use) => ({ action: use.action, isNested: true })));
      }
    }
    return images;
  }
}

function unreadComposite(file: ActionFile, { repository, ref }: Dependency): CompositeUses {
  const parent = `${repository}@${ref}`;
  const message = "can't read its action file, which is too large or not text";
  return file.manifest.status === 'missing'
    ? NOTHING
    : { ...NOTHING, problems: [{ kind: 'malformed', parent, message }] };
}
