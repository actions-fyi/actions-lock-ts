import { repositoryOf } from './checks.ts';
import { dependencyKey, renameParents, type Dependency, type Parents } from './dependency.ts';
import type { GitHub } from './github.ts';
import { attempt, briefly, LookupError } from './github-client.ts';
import { commitKey, keyOfAction } from './issue.ts';
import type { LockState, PlannedDependency } from './lock-state.ts';
import {
  parsePin,
  pinKey,
  pinRepository,
  recordsOwnSha,
  splitCommit,
  splitRepository,
} from './pin.ts';
import type { RefFinder } from './ref-finder.ts';
import type { Resolver, ResolveProblem } from './resolver.ts';
import type { Rewrite, Rewrites } from './rewrite.ts';
import { isFullSha } from './text.ts';
import { formatAction, type ActionRef } from './uses.ts';
import { highestInSeries, isFullVersion, parseVersion } from './version.ts';
import type { RunMode, WorkflowReport } from './workflow-report.ts';

/** An entry that a write records for a workflow. */
export interface PlannedEntry extends PlannedDependency {
  /** Whether the workflow uses it itself. */
  readonly isDirect: boolean;
  /** The keys of the actions that use it. */
  readonly parents: readonly string[];
  /** Whether the workflow already locks it at this commit. */
  readonly isKnown: boolean;
  /** Whether the entry recorded its own SHA, and now gets a tag or branch. */
  readonly isRerecorded: boolean;
}

/** An action that can't be locked. Nothing is written while there is one. */
export interface Unresolved {
  readonly workflow: string;
  readonly repository: string;
  readonly ref: string;
  readonly sha: string;
  /** `history` means that no tag or branch of the repository has the commit. */
  readonly kind: 'lookup' | 'history' | 'identity';
  readonly reason: string;
  readonly retryable: boolean;
  readonly parent: string;
}

export interface WorkflowPlan {
  readonly report: WorkflowReport;
  readonly entries: readonly PlannedEntry[];
  readonly rewrites: Rewrites;
  /** The keys whose rewrite must happen, because the repository was renamed. */
  readonly required: ReadonlySet<string>;
  readonly unresolved: readonly Unresolved[];
}

export interface PlanContext {
  readonly github: GitHub;
  readonly resolver: Resolver;
  readonly finder: RefFinder;
  readonly state: LockState;
  readonly mode: RunMode;
  /** Whether `@v4` becomes the full version it stands for. */
  readonly narrow: boolean;
}

interface EntryWithRewrite {
  readonly entry: PlannedEntry;
  readonly rewrite?: Rewrite;
}

/** `uses:` can't name a ref with an `@`, though an entry can record one. */
const REF_SEPARATOR = '@';

function familyKey(repository: string, family: string): string {
  return `${repository.toLowerCase()} ${family}`;
}

/** The version a ref stands for when it leaves out the minor or patch number. */
function partialVersion(ref: string): ReturnType<typeof parseVersion> {
  const version = parseVersion(ref);
  return version && !isFullVersion(version) ? version : undefined;
}

function describeProblem(problem: ResolveProblem): string {
  return problem.kind === 'lookup'
    ? `${formatAction(problem.action)}: ${briefly(problem.error)}`
    : 'an action it uses is not valid';
}

/** Whether `to` can be reached from `from` through at least one other key. */
function reachesByDetour(
  children: ReadonlyMap<string, readonly string[]>,
  from: string,
  to: string,
): boolean {
  const queue = (children.get(from) ?? []).filter((key) => key !== to);
  const seen = new Set([from, ...queue]);
  for (const key of queue) {
    for (const child of children.get(key) ?? []) {
      if (child === to) {
        return true;
      }
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return false;
}

/** Whether merging two entries into one would make it use itself. */
function mergeMakesCycle(parents: Parents, a: string, b: string): boolean {
  const pairs = [...parents].flatMap(([child, keys]) => keys.map((parent) => ({ parent, child })));
  const children = new Map(
    [...Map.groupBy(pairs, ({ parent }) => parent)].map(([parent, group]) => [
      parent,
      group.map(({ child }) => child),
    ]),
  );
  return a !== b && (reachesByDetour(children, a, b) || reachesByDetour(children, b, a));
}

/** Decides what a write records for each workflow. It writes nothing itself. */
export class Planner {
  readonly #context: PlanContext;
  /** Tag series that some workflow deliberately keeps at a partial version. */
  readonly #partialFamilies: ReadonlySet<string>;
  /** Keys that some workflow still needs after unused ones are removed. */
  readonly #retained: ReadonlySet<string>;

  constructor(context: PlanContext, reports: readonly WorkflowReport[]) {
    this.#context = context;
    const { state } = context;
    this.#partialFamilies = new Set(
      // A listed pin counts even when its entry is missing.
      [...state.workflows.values()].flat().flatMap((key) => {
        const pin = parsePin(key);
        const version = pin && partialVersion(pin.ref);
        return version ? [familyKey(pinRepository(pin), version.family)] : [];
      }),
    );
    const used = new Map(
      reports
        .filter((report) => !report.isBlocked)
        .map(({ path, workflow }) => [path, new Set(workflow.actions.map(keyOfAction))]),
    );
    this.#retained = new Set(
      [...state.workflows.keys()].flatMap((path) =>
        state.closure(path, (key) => used.get(path)?.has(key) ?? true).map(({ key }) => key),
      ),
    );
  }

  async plan(report: WorkflowReport): Promise<WorkflowPlan> {
    const { mode } = this.#context;
    const recorded = this.#recordedEntries(report);
    if (!mode.relock && !report.needsAttention) {
      return await this.#keep(report, recorded);
    }
    const kept = mode.relock ? [] : recorded;
    const keys = new Set(kept.map(dependencyKey));
    const missing = report.actions.filter((action) => !keys.has(keyOfAction(action)));
    return missing.length
      ? await this.#resolve(report, recorded, kept, missing)
      : await this.#keep(report, kept);
  }

  /** The recorded entries that no finding says to replace or remove. */
  #recordedEntries(report: WorkflowReport): readonly PlannedEntry[] {
    const direct = new Set(report.workflow.actions.map(repositoryOf));
    const effects = report.pruneEffects(this.#context.mode);
    return report.recorded
      .filter((dependency) => !effects.has(commitKey(dependencyKey(dependency), dependency.sha)))
      .map((dependency) => {
        const isDirect = direct.has(dependency.repository.toLowerCase());
        const parents = report.parents.get(dependencyKey(dependency)) ?? [];
        return {
          ...dependency,
          isDirect,
          parents: isDirect ? [] : parents,
          isKnown: true,
          isRerecorded: false,
        };
      });
  }

  async #keep(report: WorkflowReport, entries: readonly PlannedEntry[]): Promise<WorkflowPlan> {
    const narrowed = await this.#narrowRecorded(report, entries);
    return {
      report,
      entries: narrowed.entries,
      rewrites: narrowed.rewrites,
      required: new Set(),
      unresolved: [],
    };
  }

  /** Narrows the refs of locked entries, where the workflow can follow. */
  async #narrowRecorded(
    report: WorkflowReport,
    entries: readonly PlannedEntry[],
  ): Promise<{ readonly entries: readonly PlannedEntry[]; readonly rewrites: Rewrites }> {
    const rewritable = new Set(report.workflow.rewritableActions.map(keyOfAction));
    const results = await Promise.all(
      entries.map(async (entry): Promise<EntryWithRewrite> => {
        const previousKey = dependencyKey(entry);
        const isCandidate = this.#context.narrow && entry.isDirect && rewritable.has(previousKey);
        const ref = isCandidate ? await this.#narrowerRef(entry) : undefined;
        return ref ? { entry: { ...entry, ref, previousKey }, rewrite: { ref } } : { entry };
      }),
    );
    return {
      entries: results.map(({ entry }) => entry),
      rewrites: new Map(
        results.flatMap(({ entry, rewrite }) =>
          rewrite && entry.previousKey ? [[entry.previousKey, rewrite] as const] : [],
        ),
      ),
    };
  }

  async #narrowerRef(entry: PlannedEntry): Promise<string | undefined> {
    const { repository, ref, sha, origin } = entry;
    if (!isFullSha(ref)) {
      return await this.#fullVersion(entry);
    }
    if (!origin || origin.includes(REF_SEPARATOR) || this.#isTaken(repository, origin, sha)) {
      return undefined;
    }
    // The recorded ref is only a claim, and `uses:` would trust it from now on,
    // so it has to name exactly this commit today.
    const isName = await attempt(this.#context.finder.isNameOf(repository, origin, sha));
    return isName === true ? origin : undefined;
  }

  /** The full version at the commit that a ref such as `v4` stands for. */
  async #fullVersion({
    repository,
    ref,
    sha,
  }: Pick<Dependency, 'repository' | 'ref' | 'sha'>): Promise<string | undefined> {
    const version = partialVersion(ref);
    if (!version || this.#partialFamilies.has(familyKey(repository, version.family))) {
      return undefined;
    }
    const { github } = this.#context;
    // A family's tags can be spread over many pages, as in a monorepo.
    const tags = await attempt(
      version.family ? github.allTags(repository) : github.recentTags(repository),
    );
    if (tags instanceof LookupError) {
      return undefined;
    }
    const names = tags.filter((tag) => tag.sha.toLowerCase() === sha).map(({ name }) => name);
    return highestInSeries(names, version);
  }

  /** Whether a key that stays in the lockfile is locked to another commit. */
  #isTaken(repository: string, ref: string, sha: string): boolean {
    const { owner, repo } = splitRepository(repository);
    const key = pinKey(owner, repo, ref);
    const entry = this.#context.state.dependencies.get(key);
    return Boolean(entry && this.#retained.has(key) && splitCommit(entry.commit).hex !== sha);
  }

  async #resolve(
    report: WorkflowReport,
    recorded: readonly PlannedEntry[],
    kept: readonly PlannedEntry[],
    missing: readonly ActionRef[],
  ): Promise<WorkflowPlan> {
    const { resolver } = this.#context;
    const { dependencies, parents, problems } = await resolver.resolve(missing);
    const failures = problems.filter(({ kind }) => kind !== 'local');
    if (failures.length) {
      const reason = `resolution failed: ${failures.map(describeProblem).join('; ')}`;
      const unresolved = missing.map(({ owner, repo, ref }) => ({
        workflow: report.path,
        repository: `${owner}/${repo}`,
        ref,
        sha: '',
        kind: 'lookup' as const,
        reason,
        retryable: failures.some((problem) => problem.kind === 'lookup' && problem.error.transient),
        parent: '',
      }));
      const rewrites = new Map();
      return { report, entries: kept, rewrites, required: new Set(), unresolved };
    }

    const roots = new Set(missing.map(keyOfAction));
    const rewritable = new Set(report.workflow.rewritableActions.map(keyOfAction));
    const pinned = await Promise.all(
      dependencies.map((dependency) =>
        this.#pin(report, dependency, { parents, roots, rewritable, recorded }),
      ),
    );
    const found = pinned.flatMap((result) => ('entry' in result ? [result] : []));
    const renames = new Map(
      found.flatMap(({ dependency, entry, rewrite }) =>
        rewrite ? [[dependencyKey(dependency), dependencyKey(entry)] as const] : [],
      ),
    );
    const newParents = renameParents(parents, renames);
    const keptCommits = new Set(kept.map((entry) => commitKey(dependencyKey(entry), entry.sha)));
    const entries = found
      .map(({ entry }) => ({ ...entry, parents: newParents.get(dependencyKey(entry)) ?? [] }))
      .filter(
        (entry) =>
          entry.parents.length || !keptCommits.has(commitKey(dependencyKey(entry), entry.sha)),
      );

    const narrowed = await this.#narrowRecorded(report, kept);
    const split = await this.#splitShared(report, entries);
    const moves = this.#repositoryMoves(report, found);
    return {
      report,
      entries: [...narrowed.entries, ...split.entries],
      rewrites: new Map([
        ...found.flatMap(({ dependency, rewrite }) =>
          rewrite ? [[dependencyKey(dependency), rewrite] as const] : [],
        ),
        ...narrowed.rewrites,
        ...moves,
        ...split.rewrites,
      ]),
      required: new Set(moves.keys()),
      unresolved: pinned.flatMap((result) => ('reason' in result ? [result] : [])),
    };
  }

  /** Chooses the ref to lock one resolved action by. */
  async #pin(
    report: WorkflowReport,
    dependency: Dependency,
    {
      parents,
      roots,
      rewritable,
      recorded,
    }: {
      readonly parents: Parents;
      readonly roots: ReadonlySet<string>;
      readonly rewritable: ReadonlySet<string>;
      readonly recorded: readonly PlannedEntry[];
    },
  ): Promise<
    | { readonly dependency: Dependency; readonly entry: PlannedEntry; readonly rewrite?: Rewrite }
    | Unresolved
  > {
    const { state, mode, narrow, finder } = this.#context;
    const { repository, sha, ref, renamedFrom } = dependency;
    const key = dependencyKey(dependency);
    const names = [key, ...renamedFrom.map(keyOfAction)];
    const isRewritable = names.some((name) => rewritable.has(name));
    // The entry has to keep the ref that a composite action names it by.
    const isShared = parents.has(key);
    const canChange = isRewritable && !isShared && narrow;
    const isRerecorded = isFullSha(ref) && names.some((name) => recordsItself(state, name));

    const version = canChange && !isFullSha(ref) ? await this.#fullVersion(dependency) : undefined;
    const { owner, repo } = splitRepository(repository);
    const isNarrowed = version && !mergeMakesCycle(parents, key, pinKey(owner, repo, version));
    const known = recorded.find(
      (entry) => dependencyKey(entry) === key && entry.sha === sha && !isNarrowed,
    );
    const isSettled = Boolean(mode.relock && known && isRewritable && !isRerecorded);
    const entry: PlannedEntry = {
      ...dependency,
      ref: isNarrowed ? version : ref,
      origin: isSettled && known ? known.origin : '',
      isDirect: names.some((name) => roots.has(name)),
      parents: [],
      isKnown: state
        .dependenciesOf(report.path)
        .some((other) => dependencyKey(other) === key && other.sha === sha && !isNarrowed),
      isRerecorded,
    };
    if (isNarrowed) {
      return { dependency, entry, rewrite: { ref: version } };
    }
    if (!isFullSha(ref) || isSettled) {
      return { dependency, entry };
    }

    const origin = await attempt(finder.find(repository, sha));
    if (origin instanceof LookupError || origin.kind === 'none') {
      const isUnknown = origin instanceof LookupError;
      return {
        workflow: report.path,
        repository,
        ref,
        sha,
        kind: isUnknown ? 'lookup' : 'history',
        reason: isUnknown
          ? `reverse lookup: ${origin.message}`
          : 'this commit has no exact tag and is not on any branch. Update the workflow to use a current upstream tag or branch, then rerun',
        retryable: isUnknown && origin.transient,
        parent: parents.get(key)?.[0] ?? '',
      };
    }
    const { name } = origin;
    const isChanged =
      canChange &&
      !isRerecorded &&
      !(mode.relock && known) &&
      !name.includes(REF_SEPARATOR) &&
      !this.#isTaken(repository, name, sha) &&
      (origin.kind === 'tag' || (await finder.endsBranch(repository, name, sha)));
    return isChanged
      ? {
          dependency,
          entry: { ...entry, origin: name, ref: name, isKnown: false },
          rewrite: { ref: name },
        }
      : { dependency, entry: { ...entry, origin: name } };
  }

  /**
   * Gives the workflow its own entry when it shares a commit SHA with a
   * composite action. The shared one keeps the SHA, which the action names.
   */
  async #splitShared(
    report: WorkflowReport,
    entries: readonly PlannedEntry[],
  ): Promise<{ readonly entries: readonly PlannedEntry[]; readonly rewrites: Rewrites }> {
    const isShared = (entry: PlannedEntry): boolean =>
      entry.isDirect && Boolean(entry.parents.length) && isFullSha(entry.ref);
    const own = entries.filter(isShared).map((entry) => ({ ...entry, parents: [] }));
    const narrowed = await this.#narrowRecorded(report, own);
    const changed = narrowed.entries.filter((entry) =>
      narrowed.rewrites.has(entry.previousKey ?? ''),
    );
    const left = new Set(changed.map(({ previousKey }) => previousKey));
    return {
      entries: [
        ...entries.map((entry) =>
          isShared(entry) && left.has(dependencyKey(entry)) ? { ...entry, isDirect: false } : entry,
        ),
        ...changed,
      ],
      rewrites: narrowed.rewrites,
    };
  }

  /** The rewrites that move `uses:` to the new name of a repository. */
  #repositoryMoves(
    report: WorkflowReport,
    found: readonly { readonly dependency: Dependency; readonly entry: PlannedEntry }[],
  ): Rewrites {
    const written = new Set(report.workflow.ownActions.map(keyOfAction));
    return new Map(
      found
        .filter(({ entry }) => entry.isDirect)
        .flatMap(({ dependency: { repository, renamedFrom }, entry: { ref } }) =>
          renamedFrom
            .map(keyOfAction)
            .filter((key) => written.has(key))
            .map((key) => [key, { ref, repository }] as const),
        ),
    );
  }
}

function recordsItself(state: LockState, key: string): boolean {
  const pin = parsePin(key);
  const entry = state.dependencies.get(key);
  return Boolean(pin && entry && recordsOwnSha(pin, entry.ref));
}
