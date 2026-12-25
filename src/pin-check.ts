import { repositoryOf } from './checks.ts';
import { actionFileKey } from './action-scan.ts';
import { LockedActionFiles, lockedCommitId, type LockedActionFile } from './composite-check.ts';
import { dependencyKey, type Dependency, type Parents } from './dependency.ts';
import {
  ACCEPT_MOVED,
  isUnreadable,
  notInHistoryDetail,
  splitByEntry,
  type DiagnosisContext,
} from './diagnose.ts';
import type { GitHub, PinCheck, PinFacts, PinState } from './github.ts';
import { attempt, briefly, LookupError, retryFields } from './github-client.ts';
import {
  Category,
  commitKey,
  isError,
  issueKey,
  keyOfAction,
  type Finding,
  type Issue,
} from './issue.ts';
import type { LockedPin, LockState } from './lock-state.ts';
import { isDescribeName, parsePin, recordsOwnSha, splitRepository } from './pin.ts';
import type { Resolver } from './resolver.ts';
import type { ScannedWorkflow } from './scan.ts';
import { isFullSha, shortSha, sorted } from './text.ts';
import { formatAction, type ActionRef } from './uses.ts';
import { isFullVersion, parseVersion } from './version.ts';
import type { PruneEffect, RunMode, WorkflowReport } from './workflow-report.ts';

/** A locked or newly resolved commit, as one workflow uses it. */
interface Subject {
  readonly report: WorkflowReport;
  readonly key: string;
  readonly repository: string;
  /** The ref in the key. */
  readonly ref: string;
  readonly sha: string;
  /** The repository ID the lockfile records, or 0. */
  readonly repoId: number;
  /** The ref the entry records. Empty for a new commit without one. */
  readonly recordedRef: string;
  /** The tag or branch to look the commit up on. Empty when there is none. */
  readonly checkedRef: string;
  /** The key of the action that uses it, or empty for the workflow itself. */
  readonly parent: string;
  readonly action: ActionRef;
  /** Whether this run resolved it, so that it is what a write would record. */
  readonly isFresh: boolean;
  /** Whether a write replaces or removes the recorded entry. */
  readonly isReplaced: boolean;
  /** The action whose recorded use keeps the entry, whatever the workflow does. */
  readonly holder: string;
}

/** What GitHub says about a commit and the ref it was taken from. */
interface Assessment {
  readonly state: PinState;
  /** Whether a tag that names one release moved ahead of the commit. */
  readonly hasMovedRelease: boolean;
}

type FindingParts = Pick<Finding, 'category' | 'severity' | 'detail'> &
  Partial<Pick<Finding, 'remediation' | 'retryable'>> & { readonly isRefMissing?: boolean };

/** What to do with a finding, given what the run is going to write. */
type Disposal =
  /** Report it as it is. */
  | { readonly kind: 'keep'; readonly issue: Issue }
  /** Leave it out, because the write should replace or remove the entry. */
  | { readonly kind: 'excuse' }
  /** Report it as a warning, because the write should repair the entry. */
  | { readonly kind: 'accept'; readonly issue: Issue };

/** Identity and access problems, which resolving an entry again can't solve. */
const NEVER_EXCUSED: ReadonlySet<Category> = new Set([
  Category.RepoRenamed,
  Category.RepoReplaced,
  Category.RepoUnavailable,
  Category.UnreachablePin,
]);

/** The next step for a commit that its ref no longer vouches for. */
export function unreachableRemediation(holder: string, repository: string): string {
  return holder
    ? `upgrade or replace ${holder} with a version whose pin of ${repository} can be verified, or stop using it`
    : ACCEPT_MOVED;
}

function namesOneRelease(ref: string): boolean {
  const version = parseVersion(ref);
  return Boolean(version && isFullVersion(version));
}

function isReplacedBy(
  { parent, ref }: LockedPin,
  composites: readonly LockedPin[],
  effect: PruneEffect | undefined,
): boolean {
  if (parent || !effect) {
    return false;
  }
  // A recorded use keeps the entry, unless the workflow's own use overwrites
  // its key. That is certain only for a tag or branch: a SHA can get a new key.
  return !composites.length || (effect === 'renewed' && !isFullSha(ref));
}

function holderOf(pin: LockedPin, composites: readonly LockedPin[]): string {
  return isReplacedBy(pin, composites, 'renewed') ? '' : pin.parent || (composites[0]?.key ?? '');
}

function via({ parent }: Subject): string {
  return parent && ` (used by ${parent})`;
}

function describeFailure(subject: Subject, error: LookupError): FindingParts {
  const { repository, sha } = subject;
  const detail = `could not verify locked ${repository}@${shortSha(sha)}${via(subject)}: ${briefly(error)}`;
  return error.transient
    ? { category: Category.ReachabilityUnknown, detail, ...retryFields(error) }
    : {
        category: Category.RepoUnavailable,
        severity: 'error',
        detail,
        remediation: `use a token that can read ${repository} or authorize SSO for ${splitRepository(repository).owner}, then re-run`,
      };
}

function describeMissingRepository(subject: Subject): FindingParts {
  const { repository } = subject;
  return {
    category: Category.RepoUnavailable,
    severity: 'error',
    detail: `${repository} is missing or not visible to this token${via(subject)}`,
    remediation: `if the repository moved or was deleted, update \`uses:\` and run \`gh actions-lock\`; if it's private or internal, use a token that can read it or authorize SSO for ${splitRepository(repository).owner}`,
  };
}

function describeReplaced(subject: Subject, { repoId }: PinFacts): FindingParts {
  const { repository, parent } = subject;
  const start =
    'do not trust it: the locked repository was deleted and its name taken over, possibly by an attacker.';
  return {
    category: Category.RepoReplaced,
    severity: 'error',
    detail: `${repository}${via(subject)} now resolves to a different repository than the one locked (repo ID ${repoId}, locked ${subject.repoId})`,
    remediation: parent
      ? `${start} Stop using ${parent} or upgrade it to a version that doesn't use ${repository}`
      : `${start} Point \`uses:\` at a repository you have verified`,
  };
}

function describeUnreachable(subject: Subject, { refCommit }: PinFacts): FindingParts {
  const { repository, sha, checkedRef, ref, parent } = subject;
  return {
    category: Category.UnreachablePin,
    severity: 'error',
    detail: notInHistoryDetail(sha, repository, checkedRef || ref, refCommit) + via(subject),
    remediation: unreachableRemediation(parent, repository),
  };
}

function describeMissingRef(subject: Subject): FindingParts {
  const { repository, checkedRef, ref, parent } = subject;
  const isRefused = isDescribeName(checkedRef);
  const reason = isRefused
    ? `looks like \`git describe\` output, which the Actions backend refuses as a tag or branch name; it will reject this pin`
    : `is not a tag or branch of ${repository}; the Actions backend will reject this pin`;
  const target = isRefused ? "whose name doesn't end in -g<hex>" : 'that exists';
  // A full SHA in `uses:` names no ref to change: the entry is what is wrong.
  const isRefMissing = !isFullSha(ref);
  return {
    category: Category.UnreachablePin,
    severity: 'error',
    detail: `ref ${checkedRef} ${reason}${via(subject)}`,
    remediation: isRefMissing
      ? `point \`uses:\` at a tag or branch ${target}, then run \`gh actions-lock\``
      : unreachableRemediation(parent, repository),
    isRefMissing,
  };
}

/** Lists the files to edit by hand when an action file names the repository. */
function filesThatKeepName(
  { ownActions, actionFiles, path }: ScannedWorkflow,
  action: ActionRef,
): { readonly files: readonly string[]; readonly hasOnePath: boolean } {
  const key = keyOfAction(action);
  const named = [...actionFiles].filter(([fileKey]) => fileKey.startsWith(`["${key}"`));
  const own = ownActions.filter((use) => keyOfAction(use) === key);
  if (!named.length) {
    return { files: [], hasOnePath: true };
  }
  return {
    files: [...sorted(new Set(named.flatMap(([, files]) => files))), ...(own.length ? [path] : [])],
    hasOnePath:
      named.every(([fileKey]) => fileKey === actionFileKey(action)) &&
      own.every((use) => use.path === action.path),
  };
}

function describeRenamed(subject: Subject, { name }: PinFacts, resolver: Resolver): FindingParts {
  const { repository, action, parent, report } = subject;
  const use = `\`uses: ${formatAction({ ...action, ...splitRepository(name) })}\``;
  const { files, hasOnePath } = filesThatKeepName(report.workflow, action);
  const edited = files.length || !resolver.keepsName(action, name) ? files : [report.path];
  const manual = hasOnePath ? `it to ${use}` : `${repository} to ${name}`;
  const direct = edited.length
    ? `change ${manual} in ${edited.join(', ')}, then run \`gh actions-lock\``
    : `run \`gh actions-lock\` to rewrite it as ${use}`;
  return {
    category: Category.RepoRenamed,
    severity: 'warning',
    detail: `${repository} was renamed or transferred to ${name}${via(subject)}; the runner follows the redirect while the repo ID matches`,
    remediation: parent ? `upgrade ${parent} to a version that uses ${name}` : direct,
  };
}

/** Says what is wrong with a pin, as the runner sees it when a job starts. */
function describePin(
  subject: Subject,
  state: PinState,
  resolver: Resolver,
): FindingParts | undefined {
  if (state.status === 'failed') {
    return describeFailure(subject, state.error);
  }
  if (state.status === 'repository-missing') {
    return describeMissingRepository(subject);
  }
  const { facts } = state;
  // Only the ID tells whether a name still means the locked repository.
  if (subject.repoId && facts.repoId && subject.repoId !== facts.repoId) {
    return describeReplaced(subject, facts);
  }
  if (!facts.hasCommit) {
    return describeUnreachable(subject, facts);
  }
  if (subject.checkedRef && !facts.refCommit) {
    return describeMissingRef(subject);
  }
  return facts.name && facts.name.toLowerCase() !== subject.repository.toLowerCase()
    ? describeRenamed(subject, facts, resolver)
    : undefined;
}

/** Reports an entry for a release tag that locks an older commit than the tag. */
function describeMismatch(subject: Subject, { refCommit }: PinFacts): FindingParts {
  const { checkedRef, sha, parent } = subject;
  const remediation = "run `gh actions-lock --relock` to lock the tag's commit";
  return {
    category: Category.TagCommitMismatch,
    severity: 'error',
    detail: `tag ${checkedRef} points at ${shortSha(refCommit)}; the lockfile locks ${shortSha(sha)}, an older commit in its history${via(subject)}`,
    remediation: parent
      ? remediation
      : `${remediation}, or change \`uses:\` to the release you want`,
  };
}

/** Warns that the tag recorded for a commit SHA has moved ahead of it. */
function describeMovedTag(subject: Subject, { refCommit }: PinFacts): FindingParts {
  const { checkedRef, sha, parent, action, repository } = subject;
  const use = formatAction({ ...action, ...splitRepository(repository), ref: checkedRef });
  return {
    category: Category.RefMoved,
    severity: 'warning',
    detail: `tag ${checkedRef} now points at ${shortSha(refCommit)}; locked commit ${shortSha(sha)} is still in its history${via(subject)}`,
    remediation: parent
      ? `the Actions backend accepts this pin; only upgrading ${parent} follows the tag`
      : `the Actions backend accepts this pin; to follow the tag, change \`uses:\` to ${use} and run \`gh actions-lock\``,
  };
}

function describeSubject(
  subject: Subject,
  { state, hasMovedRelease }: Assessment,
  resolver: Resolver,
  mode: RunMode,
): readonly FindingParts[] {
  const found = describePin(subject, state, resolver);
  // A new name says nothing about the commit, so its tag still counts.
  const isTrusted = !found || found.category === Category.RepoRenamed;
  const others: FindingParts[] = [];
  if (hasMovedRelease && isTrusted && state.status === 'found') {
    if (namesOneRelease(subject.ref)) {
      others.push(describeMismatch(subject, state.facts));
    } else if (mode.isReadOnly) {
      others.push(describeMovedTag(subject, state.facts));
    }
  }
  return [...(found ? [found] : []), ...others];
}

function toIssue(
  { report, repository, ref, key, sha, action, parent }: Subject,
  { isRefMissing, ...parts }: FindingParts,
  { state }: Assessment,
): Issue {
  const refCommit = state.status === 'found' ? state.facts.refCommit : '';
  return {
    finding: {
      ...parts,
      workflow: report.path,
      dependency: `${repository}@${ref}`,
      ...(parent && { parent }),
    },
    entryKey: key,
    sha,
    action,
    isPinCheck: true,
    ...(refCommit && { observedSha: refCommit }),
    ...(isRefMissing && { isRefMissing }),
  };
}

function acceptedRemediation(ref: string): string {
  return isFullSha(ref)
    ? 'accepted: --accept-moved records a tag or branch that contains this commit'
    : `accepted: --accept-moved locks ${ref} at its current commit`;
}

/** Returns the issue as it stands when the run leaves the entry as recorded. */
function asRecorded(issue: Issue, { holder, isFresh, repository }: Subject): Issue {
  const isHeld =
    !isFresh && issue.finding.category === Category.UnreachablePin && !issue.isRefMissing;
  const remediation = unreachableRemediation(holder, repository);
  return isHeld ? { ...issue, finding: { ...issue.finding, remediation } } : issue;
}

/**
 * Weighs a finding against what the run is going to do. `relock` excuses only
 * what resolving the entry again repairs, and `acceptMoved` accepts a commit
 * that left its ref's history. The planned write is held to both later.
 */
function dispose(mode: RunMode, issue: Issue, subject: Subject, isUnanswered: boolean): Disposal {
  const { isFresh, ref, holder, isReplaced, checkedRef, recordedRef } = subject;
  const keep = { kind: 'keep', issue } as const;
  const isOwnSha = !isFresh && Boolean(recordedRef) && !checkedRef;
  if (isFresh || (isOwnSha && isUnanswered)) {
    return keep;
  }
  const { category } = issue.finding;
  const isCommit = isFullSha(ref);
  if (
    mode.acceptMoved &&
    category === Category.UnreachablePin &&
    !issue.isRefMissing &&
    (!isCommit || !holder)
  ) {
    const finding = {
      ...issue.finding,
      severity: 'warning',
      remediation: acceptedRemediation(ref),
    } as const;
    return { kind: 'accept', issue: { ...issue, finding } };
  }
  const isExcused = mode.relock && (isReplaced || !isCommit);
  // A commit SHA stays the same whatever is resolved, so it has to be proven.
  const isUnproven = isUnanswered && Boolean(checkedRef) && isCommit;
  return isExcused && !isUnproven && !NEVER_EXCUSED.has(category) ? { kind: 'excuse' } : keep;
}

async function assess(github: GitHub, check: PinCheck, state: PinState): Promise<Assessment> {
  const { repository, sha, ref } = check;
  const isCurrent =
    state.status !== 'found' ||
    !ref ||
    !state.facts.hasCommit ||
    !state.facts.refCommit ||
    state.facts.refCommit.toLowerCase() === sha.toLowerCase();
  if (isCurrent) {
    return { state, hasMovedRelease: false };
  }
  const { facts } = state;
  const isKept = await attempt(github.contains(repository, sha, facts.refCommit));
  if (isKept instanceof LookupError) {
    const error = new LookupError(`could not check ${ref} history: ${briefly(isKept)}`, {
      transient: isKept.transient,
      isRateLimited: isKept.isRateLimited,
      cause: isKept,
    });
    return { state: { status: 'failed', error }, hasMovedRelease: false };
  }
  return isKept
    ? { state, hasMovedRelease: facts.isTag && namesOneRelease(ref) }
    : {
        state: { status: 'found', facts: { ...facts, hasCommit: false } },
        hasMovedRelease: false,
      };
}

/** The pins of one workflow, and the action files to compare with its entries. */
interface WorkflowPins {
  readonly subjects: readonly Subject[];
  readonly files: readonly LockedActionFile[];
}

/** Collects the pins a workflow uses, from the lockfile and from this run. */
class PinCollector {
  readonly #state: LockState;
  readonly #resolver: Resolver;
  readonly #mode: RunMode;

  constructor(state: LockState, resolver: Resolver, mode: RunMode) {
    this.#state = state;
    this.#resolver = resolver;
    this.#mode = mode;
  }

  async collect(report: WorkflowReport, needsLookup: boolean): Promise<WorkflowPins> {
    const { recorded, unrecorded } = splitByEntry(report.workflow, this.#state);
    const locked = this.#recorded(report, recorded);
    const fresh = needsLookup
      ? await this.#fresh(report, this.#mode.relock ? report.workflow.actions : unrecorded)
      : { subjects: [], files: [] };
    return {
      subjects: [...locked.subjects, ...fresh.subjects],
      files: [...locked.files, ...fresh.files],
    };
  }

  #recorded(report: WorkflowReport, actions: readonly ActionRef[]): WorkflowPins {
    const actionsByKey = Map.groupBy(actions, keyOfAction);
    const closure = this.#state.closure(report.path, (key) => actionsByKey.has(key));
    const pairs = closure.flatMap((pin) => pin.entry.uses.map((use) => ({ use, pin })));
    const composites = Map.groupBy(pairs, ({ use }) => use);
    const effects = report.pruneEffects(this.#mode);
    const { isReadOnly, relock } = this.#mode;
    const found = closure.map((pin): WorkflowPins => {
      const users = (composites.get(pin.key) ?? []).map((pair) => pair.pin);
      const effect = effects.get(commitKey(pin.key, pin.sha));
      const isReplaced = isReplacedBy(pin, users, effect);
      const uses = pin.parent ? [] : (actionsByKey.get(pin.key) ?? []);
      // An entry that is resolved again has its new action file read.
      const isRead = isReadOnly || (!relock && !isReplaced);
      return {
        subjects: [
          {
            ...recordedSubject(report, pin),
            ...(uses[0] && { action: uses[0] }),
            isReplaced,
            holder: holderOf(pin, users),
          },
        ],
        files: isRead ? uses.map(({ path }) => ({ key: pin.key, path })) : [],
      };
    });
    return {
      subjects: found.flatMap(({ subjects }) => subjects),
      files: found.flatMap(({ files }) => files),
    };
  }

  async #fresh(report: WorkflowReport, actions: readonly ActionRef[]): Promise<WorkflowPins> {
    const { dependencies, parents } = await this.#resolver.resolve(actions);
    return {
      subjects: dependencies.flatMap((dependency) => [
        this.#freshSubject(report, dependency, parents, actions),
        ...this.#keptDescendants(report, dependency),
      ]),
      files: dependencies
        .filter(({ fromLock }) => fromLock)
        .map((dependency) => dependencyKey(dependency))
        .filter((key) => this.#state.dependencies.has(key))
        .map((key) => ({ key, path: '' })),
    };
  }

  #freshSubject(
    report: WorkflowReport,
    dependency: Dependency,
    parents: Parents,
    actions: readonly ActionRef[],
  ): Subject {
    const { repository, ref, sha, path, renamedFrom } = dependency;
    const key = dependencyKey(dependency);
    const names = new Set([key, ...renamedFrom.map(keyOfAction)]);
    const use = actions.find((action) => names.has(keyOfAction(action)));
    const checkedRef = isFullSha(ref) ? '' : ref;
    const repositories = [repository, ...renamedFrom.map(repositoryOf)];
    return {
      report,
      key,
      repository,
      ref,
      sha,
      repoId: repositories.map((name) => this.#state.recordedRepoId(name)).find(Boolean) ?? 0,
      recordedRef: checkedRef,
      checkedRef,
      parent: use ? '' : (parents.get(key)?.[0] ?? ''),
      action: use ?? { ...splitRepository(repository), path, ref },
      isFresh: true,
      isReplaced: false,
      holder: '',
    };
  }

  /** What an entry of another workflow uses, when this one takes it over. */
  #keptDescendants(report: WorkflowReport, dependency: Dependency): readonly Subject[] {
    const key = dependencyKey(dependency);
    const pin = this.#state.pin(key);
    if (!dependency.fromLock || pin?.sha !== dependency.sha) {
      return [];
    }
    return this.#state
      .descendants(key)
      .map((descendant) => recordedSubject(report, descendant))
      .filter(({ checkedRef }) => checkedRef)
      .map((subject) => ({ ...subject, holder: subject.parent }));
  }
}

function recordedSubject(report: WorkflowReport, pin: LockedPin): Subject {
  const { key, repository, ref, sha, entry, parent } = pin;
  const parsed = parsePin(key);
  const isOwnSha = parsed && recordsOwnSha(parsed, entry.ref);
  return {
    report,
    key,
    repository,
    ref,
    sha,
    repoId: entry.repoId,
    recordedRef: entry.ref,
    checkedRef: isOwnSha ? '' : entry.ref,
    parent,
    action: { ...splitRepository(repository), path: '', ref },
    isFresh: false,
    isReplaced: false,
    holder: parent,
  };
}

/**
 * Leaves out findings that another one answers. A failed comparison is asked
 * twice, once for the ref and once for the pin, and a workflow's failed lookup
 * says less than an error about one of its pins.
 */
function dropRepeated(report: WorkflowReport): void {
  const isAboutEntry = (issue: Issue): boolean => isError(issue) && Boolean(issue.entryKey);
  const pinErrors = new Set(
    [
      ...report.issues.filter(({ isPinCheck }) => isPinCheck),
      ...report.deferred.map(({ issue }) => issue),
    ]
      .filter(isAboutEntry)
      .map(issueKey),
  );
  const hasPinError = report.issues.some(isAboutEntry) || Boolean(pinErrors.size);
  const { AncestryUnknown, RepoUnavailable, ReachabilityUnknown } = Category;
  report.remove((issue) => {
    const { category, retryable } = issue.finding;
    const isComparison =
      !issue.isPinCheck &&
      (category === AncestryUnknown || (category === RepoUnavailable && issue.observedSha));
    return issue.entryKey
      ? Boolean(isComparison) && pinErrors.has(issueKey(issue))
      : category === ReachabilityUnknown && Boolean(retryable) && hasPinError;
  });
}

export interface PinCheckResult {
  /** The {@link commitKey} of each commit this run resolved and found genuine. */
  readonly verified: ReadonlySet<string>;
}

/**
 * Checks every pin the way the runner does when a job starts: it is still the
 * same repository, which still has the commit, and the tag or branch recorded
 * for it still leads to it. That a commit exists proves nothing, because a
 * commit of a fork can be read under the original repository's name.
 */
export async function checkPins(
  reports: readonly WorkflowReport[],
  needsLookup: ReadonlySet<string>,
  state: LockState,
  mode: RunMode,
  context: DiagnosisContext,
): Promise<PinCheckResult> {
  const { github, resolver } = context;
  const collector = new PinCollector(state, resolver, mode);
  const workflows = await Promise.all(
    reports
      .filter(({ workflow }) => !isUnreadable(workflow))
      .map(async (report) => ({
        report,
        ...(await collector.collect(report, needsLookup.has(report.path))),
      })),
  );
  const subjects = workflows.flatMap((workflow) => workflow.subjects);
  const checks = new Map(
    subjects.map(({ repository, sha, checkedRef }) => {
      const check = { repository: repository.toLowerCase(), sha, ref: checkedRef };
      return [checkId(check), check] as const;
    }),
  );
  const files = new LockedActionFiles(context, state);
  const [states] = await Promise.all([
    github.checkPins([...checks.values()]),
    files.read(workflows.flatMap((workflow) => workflow.files)),
  ]);
  const assessments = new Map(
    await Promise.all(
      [...checks].map(async ([id, check], index) => {
        const found = states[index] ?? { status: 'failed', error: new LookupError('no result') };
        return [id, await assess(github, check, found)] as const;
      }),
    ),
  );

  const rejected = new Set<string>();
  const verified = new Set<string>();
  const seen = new Map<WorkflowReport, Set<string>>();
  for (const subject of subjects) {
    const id = checkId({
      repository: subject.repository.toLowerCase(),
      sha: subject.sha,
      ref: subject.checkedRef,
    });
    const assessment = assessments.get(id);
    const known = seen.get(subject.report) ?? new Set();
    seen.set(subject.report, known);
    if (!assessment || known.has(id)) {
      continue;
    }
    known.add(id);
    const isGenuine = applyAssessment(subject, assessment, resolver, mode);
    if (!isGenuine.isAccepted) {
      rejected.add(lockedCommitId(subject));
    }
    if (subject.isFresh && isGenuine.isClean) {
      verified.add(commitKey(subject.key, subject.sha));
    }
  }
  for (const { report, files: roots } of workflows) {
    await files.report(report, roots, rejected);
    dropRepeated(report);
  }
  return { verified };
}

function checkId({ repository, sha, ref }: PinCheck): string {
  return JSON.stringify([repository, sha, ref]);
}

/** Adds the findings about one pin to its workflow's report. */
function applyAssessment(
  subject: Subject,
  assessment: Assessment,
  resolver: Resolver,
  mode: RunMode,
): { readonly isAccepted: boolean; readonly isClean: boolean } {
  const { report, key, sha, recordedRef, parent, action } = subject;
  const { state } = assessment;
  const isUnanswered = state.status === 'failed' && state.error.transient;
  const issues = describeSubject(subject, assessment, resolver, mode).map((parts) =>
    asRecorded(toIssue(subject, parts, assessment), subject),
  );
  let isClean = true;
  for (const issue of issues) {
    const disposal = dispose(mode, issue, subject, isUnanswered);
    if (disposal.kind !== 'keep') {
      report.defer({ key, ref: recordedRef, sha, issue });
    }
    if (disposal.kind === 'excuse') {
      isClean = false;
      continue;
    }
    if (issue.finding.category === Category.RepoRenamed && !parent && state.status === 'found') {
      resolver.rename(action, state.facts.name);
    }
    isClean &&= !isError(disposal.issue);
    report.addBlocking(disposal.issue);
  }
  const pinIssue = issues.find(({ finding }) => finding.category !== Category.TagCommitMismatch);
  return { isAccepted: !(pinIssue && isError(pinIssue)), isClean };
}
