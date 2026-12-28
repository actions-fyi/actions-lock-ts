import { canonicalRef, pinKey } from './pin.ts';
import type { ActionRef } from './uses.ts';

/**
 * What a finding is about. The names are the ones `gh actions-lock` reports,
 * except for `pin-moved` and `pin-outdated`, which only comparing two versions
 * can find.
 */
export const Category = {
  /** The workflow uses no actions. */
  RunOnly: 'run-only',
  /** An action, or a whole workflow, has no lockfile entry. */
  NotPinned: 'not-pinned',
  /** `onboard: false` keeps a new workflow or action out of the lockfile. */
  OnboardingRequired: 'onboarding-required',
  /** A workflow file could not be read. */
  InvalidWorkflow: 'invalid-workflow',
  /** An action is pinned to a commit without naming a tag or branch. */
  ShaAsRef: 'sha-as-ref',
  /** The workflow names another ref than the lockfile. */
  RefChanged: 'ref-changed',
  /** The lockfile pins an action the workflow does not use. */
  Stale: 'stale',
  /** The lockfile lists a workflow that no longer exists. */
  StaleWorkflow: 'stale-workflow',
  /** A `./…` action, which a lockfile can't cover. */
  LocalAction: 'local-action',
  /** A `$/…` value that carries a ref or can't be followed. */
  InvalidSelfRepositoryRef: 'invalid-self-repository-ref',
  /** An entry uses an action that has no entry of its own. */
  IncompleteLockfile: 'incomplete-lockfile',
  /** The tag, branch or commit a `uses:` names does not exist. */
  RefMissing: 'ref-missing',
  /** A ref now points at a newer commit than the locked one. */
  RefMoved: 'ref-moved',
  /** A change locks the same action to another commit than before. */
  PinMoved: 'pin-moved',
  /** A change locks an older commit than the tag or branch names now. */
  PinOutdated: 'pin-outdated',
  /** A release tag points at another commit than the locked one. */
  TagCommitMismatch: 'tag-commit-mismatch',
  /** A tag or branch named like a commit SHA leads to another commit. */
  MisleadingSha: 'misleading-sha',
  /** The locked commit is not in the history of its tag or branch. */
  UnreachablePin: 'unreachable-pin',
  /** The repository has a new name. */
  RepoRenamed: 'repo-renamed',
  /** Another repository took over the locked one's name. */
  RepoReplaced: 'repo-replaced',
  /** The repository is gone, or the token can't read it. */
  RepoUnavailable: 'repo-unavailable',
  /** GitHub did not answer, so a history check could not finish. */
  AncestryUnknown: 'ancestry-unknown',
  /** GitHub did not answer, so an action could not be checked. */
  ReachabilityUnknown: 'reachability-unknown',
  /** A partial version such as `v4`, which can move. */
  VersionRef: 'version-ref',
  /** A release that was published very recently. */
  FreshTag: 'fresh-tag',
  /** A Dependabot cooldown setting that has no effect here. */
  CooldownConfigIgnored: 'cooldown-config-ignored',
  /** A container image that is not pinned by digest. */
  ContainerImage: 'container-image',
} as const;
export type Category = (typeof Category)[keyof typeof Category];

/** Only an `error` makes a report invalid. */
export type Severity = 'ok' | 'info' | 'warning' | 'error';

export interface Finding {
  readonly category: Category;
  readonly severity: Severity;
  /** The workflow's path. Absent when the finding is not about one workflow. */
  readonly workflow?: string;
  /** The action concerned, `owner/repo[/path]@ref`. */
  readonly dependency?: string;
  /** The action that uses `dependency`, when the workflow does not itself. */
  readonly parent?: string;
  readonly detail: string;
  readonly remediation?: string;
  /** Set when GitHub did not answer, so a later run may succeed. */
  readonly retryable?: true;
}

/** A finding with what later steps need to know about its subject. */
export interface Issue {
  readonly finding: Finding;
  /** The lockfile key the finding is about. Absent when it is about a use. */
  readonly entryKey?: string;
  /** The commit locked or resolved for that key. */
  readonly sha?: string;
  /** The use the finding is about. */
  readonly action?: ActionRef;
  /** The commit the ref points at now. */
  readonly observedSha?: string;
  /** Whether the finding came from checking a pin with GitHub. */
  readonly isPinCheck?: boolean;
  /** Whether the ref itself does not exist, so that moving the pin can't help. */
  readonly isRefMissing?: boolean;
  /**
   * Whether a new pin is a change to an action the workflow already locks,
   * which `onboard: false` allows.
   */
  readonly isTracked?: boolean;
  /** Whether the entry has to be resolved again to be repaired. */
  readonly needsNewEntry?: boolean;
  /** Whether locking can't repair a missing pin. */
  readonly isUnfixable?: boolean;
}

export function isError({ finding }: Issue): boolean {
  return finding.severity === 'error';
}

/** Names one locked commit: its key and SHA. */
export function commitKey(entryKey: string, sha: string): string {
  return `${entryKey}:${sha.toLowerCase()}`;
}

/** The {@link commitKey} an issue is about. Empty when it is about no entry. */
export function issueKey({ entryKey, sha = '' }: Issue): string {
  return entryKey ? commitKey(entryKey, sha) : '';
}

/** The lockfile key of `repository@ref`, where a path after the name is dropped. */
export function keyOfAction({ owner, repo, ref }: ActionRef): string {
  return pinKey(owner, repo, canonicalRef(ref));
}
