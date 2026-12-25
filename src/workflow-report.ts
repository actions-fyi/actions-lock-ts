import type { Dependency, Parents } from './dependency.ts';
import type { ContainerImage } from './images.ts';
import { Category, isError, issueKey, type Finding, type Issue } from './issue.ts';
import type { ScannedWorkflow } from './scan.ts';
import type { ActionRef } from './uses.ts';

/**
 * A finding left out, or shown as a warning, because the run should replace or
 * remove the entry it is about. It returns when the planned write does not.
 */
export interface Deferred {
  readonly key: string;
  /** The ref and commit the entry records. */
  readonly ref: string;
  readonly sha: string;
  /** The issue as it stands when the entry stays as it is. */
  readonly issue: Issue;
}

/** What the run may do to recorded entries. */
export interface RunMode {
  /** Whether nothing is written, so that every entry stays as recorded. */
  readonly isReadOnly: boolean;
  /** Whether every action is resolved again. */
  readonly relock: boolean;
  /** Whether a pin that left the history of its ref is replaced. Implies `relock`. */
  readonly acceptMoved: boolean;
}

/**
 * What a write does with a recorded entry that an issue is about. A `renewed`
 * one is resolved again under its key; the workflow no longer uses a `dropped`
 * one, or uses it under another name.
 */
export type PruneEffect = 'renewed' | 'dropped';

const DROPPING: ReadonlySet<Category> = new Set([Category.Stale, Category.RepoRenamed]);
const MOVED: ReadonlySet<Category> = new Set([Category.RefMoved, Category.TagCommitMismatch]);

function pruneEffect(issue: Issue, { relock, acceptMoved }: RunMode): PruneEffect | undefined {
  const { category } = issue.finding;
  if (DROPPING.has(category)) {
    // A stale entry is an error, and a renamed repository is a warning.
    return 'dropped';
  }
  const isRenewed =
    issue.needsNewEntry ||
    (category === Category.UnreachablePin && acceptMoved) ||
    (MOVED.has(category) && relock);
  return isRenewed ? 'renewed' : undefined;
}

/** Categories that need nothing from a run that writes. */
const SETTLED: ReadonlySet<Category> = new Set([
  Category.RunOnly,
  Category.LocalAction,
  Category.MisleadingSha,
  Category.RefMoved,
  Category.VersionRef,
  Category.ContainerImage,
  Category.AncestryUnknown,
  Category.ReachabilityUnknown,
]);

/** Errors that a run which writes can't repair. */
const UNFIXABLE: ReadonlySet<Category> = new Set([
  Category.LocalAction,
  Category.InvalidSelfRepositoryRef,
  Category.RefMissing,
  Category.InvalidWorkflow,
  Category.RepoRenamed,
  Category.RepoReplaced,
  Category.RepoUnavailable,
  Category.ReachabilityUnknown,
  Category.AncestryUnknown,
]);

/** Everything a run finds out about one workflow. */
export class WorkflowReport {
  readonly workflow: ScannedWorkflow;
  /** The lockfile's entries to keep, unless a finding is about them. */
  readonly recorded: readonly Dependency[];
  /** Whether the workflow has an error that keeps it from being written. */
  isBlocked = false;
  /** The actions to lock. */
  actions: readonly ActionRef[];
  #issues: readonly Issue[] = [];
  #deferred: readonly Deferred[] = [];

  /** Which of the actions this run resolved use each other. */
  parents: Parents = new Map();
  /** The images that run without a digest. */
  images: readonly ContainerImage[];

  constructor(workflow: ScannedWorkflow, recorded: readonly Dependency[]) {
    this.workflow = workflow;
    this.recorded = recorded;
    this.actions = workflow.actions;
    this.images = workflow.images;
  }

  get path(): string {
    return this.workflow.path;
  }

  get issues(): readonly Issue[] {
    return this.#issues;
  }

  get deferred(): readonly Deferred[] {
    return this.#deferred;
  }

  get needsAttention(): boolean {
    return this.#issues.some(({ finding }) => !SETTLED.has(finding.category));
  }

  /** Whether the workflow has an error that a write would leave in place. */
  isUnfixable({ acceptMoved }: RunMode): boolean {
    return (
      this.isBlocked ||
      this.#issues.some(
        (issue) =>
          isError(issue) &&
          (issue.isUnfixable ||
            UNFIXABLE.has(issue.finding.category) ||
            (issue.finding.category === Category.UnreachablePin && !acceptMoved)),
      )
    );
  }

  add(...issues: readonly Issue[]): void {
    this.#issues = [...this.#issues, ...issues];
  }

  /** Adds an issue that, as an error, keeps the workflow from being written. */
  addBlocking(issue: Issue): void {
    if (isError(issue)) {
      this.isBlocked = true;
    }
    this.add(issue);
  }

  remove(matches: (issue: Issue) => boolean): void {
    this.#issues = this.#issues.filter((issue) => !matches(issue));
  }

  /** What a write does with recorded entries, by their {@link issueKey}. */
  pruneEffects(mode: RunMode): ReadonlyMap<string, PruneEffect> {
    const effects = this.#issues.flatMap((issue) => {
      const effect = pruneEffect(issue, mode);
      return effect && issue.entryKey ? [[issueKey(issue), effect] as const] : [];
    });
    // A dropped use leaves its key, whatever else is wrong with the entry.
    return new Map([...effects, ...effects.filter(([, effect]) => effect === 'dropped')]);
  }

  defer(deferred: Deferred): void {
    this.#deferred = [...this.#deferred, deferred];
  }

  /** Puts a deferred issue back, in place of the warning that stood for it. */
  restore(deferred: Deferred, issue: Issue = deferred.issue): void {
    this.#deferred = this.#deferred.filter((other) => other !== deferred);
    this.remove(
      (other) =>
        !isError(other) &&
        other.finding.category === issue.finding.category &&
        issueKey(other) === issueKey(issue),
    );
    this.addBlocking(issue);
  }

  /** Puts every deferred issue back, for a run that writes nothing. */
  restoreAll(): void {
    this.#deferred.forEach((deferred) => this.restore(deferred));
  }
}

/** Returns the finding with some of its fields replaced. */
export function withFinding(issue: Issue, fields: Partial<Finding>): Issue {
  return { ...issue, finding: { ...issue.finding, ...fields } };
}
