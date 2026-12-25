import { findMissingEntries } from './checks.ts';
import { childrenOf, dependencyKey, type Dependency, type Parents } from './dependency.ts';
import type { RepositoryIds } from './github.ts';
import { keyOfAction } from './issue.ts';
import type { LockedAction, Lockfile } from './lockfile.ts';
import {
  describeEntryRefProblem,
  isValidEntryRef,
  parsePin,
  pinRepository,
  recordsOwnSha,
  splitCommit,
} from './pin.ts';
import { isFullSha } from './text.ts';
import type { ActionRef } from './uses.ts';

/** A lockfile entry on the way from a workflow to everything it uses. */
export interface LockedPin {
  readonly key: string;
  readonly repository: string;
  readonly ref: string;
  readonly sha: string;
  readonly entry: LockedAction;
  /** The key of the entry that uses this one. Empty for the workflow itself. */
  readonly parent: string;
}

/** A dependency with what a write has to know about it. */
export interface PlannedDependency extends Dependency {
  /** The key it has in the lockfile, when this run gives it another ref. */
  readonly previousKey?: string;
}

/** The planned entry of one workflow. */
export interface WorkflowEntry {
  readonly path: string;
  readonly dependencies: readonly PlannedDependency[];
  readonly parents: Parents;
  /** The keys the workflow uses itself, or through its `$/…` actions. */
  readonly directKeys: ReadonlySet<string>;
}

/** A planned write that would make the lockfile invalid. */
export class RefusedWriteError extends Error {
  override readonly name = 'RefusedWriteError';
  readonly workflow: string;

  constructor(workflow: string, reason: string) {
    super(`refusing to write ${workflow}: ${reason}`);
    this.workflow = workflow;
  }
}

/** Repository IDs in a preview, where only keys, refs and commits matter. */
const PREVIEW_IDS: RepositoryIds = { ownerId: 1, repoId: 1 };
const SHA1_LENGTH = 40;

function commitOf(sha: string): string {
  return `${sha.length === SHA1_LENGTH ? 'sha1' : 'sha256'}-${sha.toLowerCase()}`;
}

function describeCycle([first = '', ...rest]: readonly string[]): string {
  return `${first} uses ${rest.join(', which uses ')}`;
}

/** Finds the parts of a workflow's recorded graph that a write can change. */
export class LockState implements Lockfile {
  readonly #workflows: Map<string, readonly string[]>;
  readonly #dependencies: Map<string, LockedAction>;
  readonly #ids: ReadonlyMap<string, RepositoryIds>;
  /** The uses recorded before the first write to a key. */
  readonly #recordedUses = new Map<string, readonly string[]>();
  /** The uses that action files read in this run name. */
  readonly #readUses = new Map<string, Set<string>>();
  /** Keys with an action whose file was not read in this run. */
  readonly #reusedKeys = new Set<string>();

  constructor(lockfile: Lockfile, ids: ReadonlyMap<string, RepositoryIds> = new Map()) {
    this.#workflows = new Map(lockfile.workflows);
    this.#dependencies = new Map(lockfile.dependencies);
    this.#ids = new Map([
      ...ids,
      ...[...lockfile.dependencies].flatMap(([key, { ownerId, repoId }]) => {
        const pin = parsePin(key);
        return pin ? [[pinRepository(pin), { ownerId, repoId }] as const] : [];
      }),
    ]);
  }

  get workflows(): ReadonlyMap<string, readonly string[]> {
    return this.#workflows;
  }

  get dependencies(): ReadonlyMap<string, LockedAction> {
    return this.#dependencies;
  }

  /** A copy to try a write on. It knows the same repository IDs. */
  copy(): LockState {
    return new LockState(this, this.#ids);
  }

  /** The repository ID recorded for `owner/repo`, or 0. */
  recordedRepoId(repository: string): number {
    return this.#ids.get(repository.toLowerCase())?.repoId ?? 0;
  }

  pin(key: string, parent = ''): LockedPin | undefined {
    const pin = parsePin(key);
    const entry = this.#dependencies.get(key);
    return pin && entry
      ? {
          key,
          repository: pinRepository(pin),
          ref: pin.ref,
          sha: splitCommit(entry.commit).hex,
          entry,
          parent,
        }
      : undefined;
  }

  /** The entries a workflow lists, as dependencies. */
  dependenciesOf(workflow: string): readonly Dependency[] {
    return (this.#workflows.get(workflow) ?? []).flatMap((key) => {
      const pin = this.pin(key);
      return pin ? [toDependency(pin)] : [];
    });
  }

  allDependencies(): readonly Dependency[] {
    return [...this.#dependencies.keys()].flatMap((key) => {
      const pin = this.pin(key);
      return pin ? [toDependency(pin)] : [];
    });
  }

  /**
   * Follows the workflow's entries for which `isLive` holds to every entry they
   * reach. An entry the workflow lists itself never has a parent.
   */
  closure(workflow: string, isLive: (key: string) => boolean = () => true): readonly LockedPin[] {
    return this.#reach((this.#workflows.get(workflow) ?? []).filter(isLive));
  }

  /** Every entry below `key`, with the entry that led to it. */
  descendants(key: string): readonly LockedPin[] {
    return this.#reach([key]).filter(({ parent }) => parent);
  }

  #reach(roots: readonly string[]): readonly LockedPin[] {
    const found = new Map(
      roots.flatMap((key) => {
        const pin = this.pin(key);
        return pin ? [[key, pin] as const] : [];
      }),
    );
    const followed = new Set<string>();
    const stack = roots.toReversed().map((key) => ({ key, parent: '' }));
    for (let next = stack.pop(); next; next = stack.pop()) {
      const { key, parent } = next;
      const pin = followed.has(key) ? undefined : (found.get(key) ?? this.pin(key, parent));
      followed.add(key);
      if (pin) {
        found.set(key, pin);
        stack.push(...pin.entry.uses.toReversed().map((use) => ({ key: use, parent: key })));
      }
    }
    return [...found.values()];
  }

  /** The keys of the entries that use `key`, sorted. */
  usedBy(key: string): readonly string[] {
    return [...this.#dependencies]
      .filter(([, { uses }]) => uses.includes(key))
      .map(([parent]) => parent)
      .sort();
  }

  /** Removes the workflows that `isKept` rejects, and what only they used. */
  removeWorkflows(isKept: (path: string) => boolean, kept: readonly ActionRef[]): void {
    for (const path of [...this.#workflows.keys()].filter((key) => !isKept(key))) {
      this.#workflows.delete(path);
    }
    this.removeUnused(kept.map(keyOfAction));
  }

  /** Removes the entries that no workflow and none of `keys` reaches. */
  removeUnused(keys: readonly string[] = []): void {
    const roots = [...this.#workflows.values()].flat();
    const used = new Set(this.#reach([...roots, ...keys]).map(({ key }) => key));
    for (const key of [...this.#dependencies.keys()].filter((name) => !used.has(name))) {
      this.#dependencies.delete(key);
    }
  }

  setEntryRef(key: string, ref: string): void {
    const entry = this.#dependencies.get(key);
    if (entry) {
      this.#dependencies.set(key, { ...entry, ref });
    }
  }

  /**
   * Keeps every recorded use of the entries that `workflows` reach. A run that
   * does not write these workflows may have read other folders of the same
   * action than the ones they use.
   */
  keepUses(workflows: readonly string[]): void {
    for (const { key } of workflows.flatMap((path) => this.closure(path))) {
      this.#mergeUses(key, true, []);
    }
  }

  /**
   * Returns the uses to record for a key. Those its action file names replace
   * the recorded ones, so that a dropped one goes. When the file of one of its
   * folders was not read, the recorded ones stay as well.
   */
  #mergeUses(key: string, isReused: boolean, children: readonly string[]): readonly string[] {
    const recorded = this.#recordedUses.get(key) ?? this.#dependencies.get(key)?.uses ?? [];
    this.#recordedUses.set(key, recorded);
    const read = this.#readUses.get(key) ?? new Set();
    this.#readUses.set(key, read);
    if (isReused) {
      this.#reusedKeys.add(key);
    } else {
      children.forEach((child) => read.add(child));
    }
    return this.#reusedKeys.has(key)
      ? [...read, ...children, ...(this.#dependencies.get(key)?.uses ?? []), ...recorded]
      : [...read];
  }

  /** Writes a workflow and the entries it needs. */
  setWorkflow(entry: WorkflowEntry, ids: ReadonlyMap<string, RepositoryIds>): void {
    const keys = new Set(entry.dependencies.map(dependencyKey));
    const children = childrenOf(entry.parents);
    for (const dependency of entry.dependencies) {
      const key = dependencyKey(dependency);
      const uses = (children.get(key) ?? []).filter((child) => keys.has(child));
      this.#setDependency(entry.path, dependency, uses, ids);
    }
    this.#workflows.set(
      entry.path,
      [...keys].filter((key) => entry.directKeys.has(key)),
    );
  }

  #setDependency(
    workflow: string,
    dependency: PlannedDependency,
    children: readonly string[],
    ids: ReadonlyMap<string, RepositoryIds>,
  ): void {
    const { ref, sha, origin, fromLock, previousKey, renamedFrom } = dependency;
    const key = dependencyKey(dependency);
    const pin = parsePin(key);
    const entryRef = isFullSha(ref) && origin ? origin : ref;
    if (!pin || !isValidEntryRef(pin, entryRef)) {
      const problem = pin ? describeEntryRefProblem(pin, entryRef) : 'is not a valid key';
      throw new RefusedWriteError(workflow, `entry for ${key} ${problem}`);
    }
    const existing = this.#dependencies.get(key);
    const previous = previousKey ? this.#dependencies.get(previousKey) : undefined;
    const renamed = existing
      ? []
      : renamedFrom
          .flatMap((action) => this.#dependencies.get(keyOfAction(action)) ?? [])
          .filter(({ commit }) => splitCommit(commit).hex === sha);
    const inherited = fromLock
      ? [...renamed, ...(previous ? [previous] : [])].flatMap(({ uses }) => uses)
      : [];
    const uses = new Set([...this.#mergeUses(key, fromLock, children), ...inherited]);
    // Two names for one commit can become the same key, which uses itself then.
    uses.delete(key);
    const repository = pinRepository(pin);
    this.#dependencies.set(key, {
      ...(existing?.hostname && { hostname: existing.hostname }),
      ref: entryRef,
      commit: commitOf(sha),
      ...(this.#ids.get(repository) ?? ids.get(repository) ?? PREVIEW_IDS),
      uses: [...uses].sort(),
    });
  }

  /** @throws {RefusedWriteError} when a reader would reject the workflow's graph. */
  checkGraph(workflow: string): void {
    const roots = this.#workflows.get(workflow) ?? [];
    const [missing] = findMissingEntries(this.#dependencies, roots);
    if (missing) {
      throw new RefusedWriteError(
        workflow,
        `its lock graph is incomplete: ${missing.parent ?? 'the workflow'} uses ${missing.child}, which has no dependencies entry; run \`gh actions-lock --relock\` to rebuild it`,
      );
    }
    const cycle = this.#findCycle(roots);
    if (cycle) {
      throw new RefusedWriteError(
        workflow,
        `${describeCycle(cycle)}; the lockfile can't record actions that use each other, so pin one of them to a different commit`,
      );
    }
  }

  /** Returns the keys along a cycle, with the first one repeated at the end. */
  #findCycle(roots: readonly string[]): readonly string[] | undefined {
    const done = new Set<string>();
    const path: string[] = [];
    const stack = roots.map((key) => ({ key, isLeaving: false }));
    for (let step = stack.pop(); step; step = stack.pop()) {
      const { key, isLeaving } = step;
      if (isLeaving) {
        path.pop();
        done.add(key);
        continue;
      }
      if (path.includes(key)) {
        return [...path.slice(path.indexOf(key)), key];
      }
      if (done.has(key)) {
        continue;
      }
      path.push(key);
      const uses = this.#dependencies.get(key)?.uses ?? [];
      stack.push({ key, isLeaving: true }, ...uses.map((use) => ({ key: use, isLeaving: false })));
    }
    return undefined;
  }
}

function toDependency({ repository, ref, sha, entry }: LockedPin): Dependency {
  return {
    repository,
    path: '',
    ref,
    sha,
    origin: entry.ref,
    fromLock: true,
    renamedFrom: [],
  };
}

/** Whether an entry names a real tag or branch, so its commit can be trusted. */
export function hasUsableOrigin({ repository, ref, origin }: Dependency): boolean {
  const pin = parsePin(dependencyKey({ repository, ref }));
  return Boolean(pin && !recordsOwnSha(pin, origin));
}
