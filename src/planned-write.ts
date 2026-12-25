import { dependencyKey } from './dependency.ts';
import type { GitHub, PinState, RepositoryIds } from './github.ts';
import { attempt, briefly, LookupError } from './github-client.ts';
import { Category, commitKey, keyOfAction, type Issue } from './issue.ts';
import type { LockState } from './lock-state.ts';
import type { LockedAction } from './lockfile.ts';
import { unreachableRemediation } from './pin-check.ts';
import { parsePin, pinRepository, recordsOwnSha, splitCommit } from './pin.ts';
import type { PlannedEntry, Unresolved, WorkflowPlan } from './plan.ts';
import type { RefFinder } from './ref-finder.ts';
import { isFullSha, shortSha, sorted } from './text.ts';
import { withFinding, type Deferred } from './workflow-report.ts';

/** A tag or branch to record for an entry that no plan covers. */
export interface EntryRepair {
  readonly key: string;
  readonly ref: string;
  /** The workflows that lead to the entry. One of them has to be written. */
  readonly workflows: readonly string[];
}

export interface PlannedWrite {
  readonly plans: readonly WorkflowPlan[];
  readonly repairs: readonly EntryRepair[];
}

/**
 * Applies a write to a copy of the lockfile.
 *
 * @throws {RefusedWriteError} when the result would not be valid.
 */
export function applyWrite(
  state: LockState,
  { plans, repairs }: PlannedWrite,
  ids: ReadonlyMap<string, RepositoryIds> = new Map(),
): LockState {
  const result = state.copy();
  const written = new Set(plans.map(({ report }) => report.path));
  repairs
    .filter(({ workflows }) => workflows.some((path) => written.has(path)))
    .forEach(({ key, ref }) => result.setEntryRef(key, ref));
  result.keepUses([...state.workflows.keys()].filter((path) => !written.has(path)));
  for (const { report, entries } of plans) {
    result.setWorkflow(
      {
        path: report.path,
        dependencies: entries,
        parents: new Map(
          entries
            .filter(({ parents }) => parents.length)
            .map((entry) => [dependencyKey(entry), entry.parents]),
        ),
        directKeys: new Set(entries.filter(({ isDirect }) => isDirect).map(dependencyKey)),
      },
      ids,
    );
  }
  // A written workflow can share entries with one that is left as it was.
  plans.forEach(({ report }) => result.checkGraph(report.path));
  result.removeUnused();
  return result;
}

/** Entries that record their own SHA, with what leads to them. */
interface Repairable {
  readonly key: string;
  readonly entry: LockedAction;
  readonly workflows: readonly string[];
  readonly parents: readonly string[];
}

function findRepairable(preview: LockState, plans: readonly WorkflowPlan[]): readonly Repairable[] {
  const unresolved = new Set(
    plans.flatMap((plan) =>
      plan.unresolved.map(({ repository, ref }) => dependencyKey({ repository, ref })),
    ),
  );
  const found = plans.flatMap(({ report }) =>
    preview.closure(report.path).map((pin) => ({ pin, workflow: report.path })),
  );
  const own = found.filter(({ pin }) => {
    const parsed = parsePin(pin.key);
    return parsed && recordsOwnSha(parsed, pin.entry.ref) && !unresolved.has(pin.key);
  });
  return [...Map.groupBy(own, ({ pin }) => pin.key)].flatMap(([key, group]) => {
    const [first] = group;
    return first
      ? [
          {
            key,
            entry: first.pin.entry,
            workflows: [...new Set(group.map(({ workflow }) => workflow))],
            parents: sorted(new Set(group.flatMap(({ pin }) => pin.parent || []))),
          },
        ]
      : [];
  });
}

/** Says why an entry's repository can't be taken for the one it was locked in. */
function identityProblem(
  repository: string,
  { repoId, commit }: LockedAction,
  state: PinState | undefined,
): string | undefined {
  if (!state || state.status === 'failed') {
    const reason = state ? briefly(state.error) : 'no result';
    return `could not confirm ${repository} is the repository locked: ${reason}`;
  }
  if (state.status === 'repository-missing') {
    return `${repository} is missing or not visible to this token`;
  }
  const { facts } = state;
  const problems: readonly (readonly [boolean, string])[] = [
    [!repoId, `the lockfile records no repo ID for ${repository} to confirm`],
    [
      !facts.repoId,
      `could not confirm ${repository} is the repository locked: no repo ID returned`,
    ],
    [
      facts.repoId !== repoId,
      `${repository} now resolves to a different repository than the one locked (repo ID ${facts.repoId}, locked ${repoId})`,
    ],
    [!facts.hasCommit, `commit ${shortSha(splitCommit(commit).hex)} is not in ${repository}`],
  ];
  return problems.find(([applies]) => applies)?.[1];
}

/** Checks entries against the repository they were locked in, by their key. */
async function proveIdentities(
  github: GitHub,
  entries: ReadonlyMap<string, LockedAction>,
): Promise<ReadonlyMap<string, { readonly reason: string; readonly retryable: boolean }>> {
  const subjects = [...entries].flatMap(([key, entry]) => {
    const pin = parsePin(key);
    return pin ? [{ key, entry, repository: pinRepository(pin) }] : [];
  });
  const states = await github.checkPins(
    subjects.map(({ repository, entry }) => ({
      repository,
      sha: splitCommit(entry.commit).hex,
      ref: '',
    })),
  );
  return new Map(
    subjects.flatMap(({ key, entry, repository }, index) => {
      const state = states[index];
      const reason = identityProblem(repository, entry, state);
      const retryable = state?.status === 'failed' && state.error.transient;
      return reason ? [[key, { reason, retryable }] as const] : [];
    }),
  );
}

function identityAdvice(reason: string, parents: readonly string[]): string {
  const advice = `${reason}; nothing is written. Retry if the check was inconclusive, or change to a verified repository and ref`;
  return parents.length
    ? `${advice}; for a pin a composite uses, upgrade or replace ${parents.join(', ')}`
    : advice;
}

function describeUnresolved(
  { key, workflows, parents }: Omit<Repairable, 'entry'>,
  kind: Unresolved['kind'],
  reason: string,
  retryable = false,
): readonly Unresolved[] {
  const pin = parsePin(key);
  return pin
    ? workflows.map((workflow) => ({
        workflow,
        repository: pinRepository(pin),
        ref: pin.ref,
        sha: pin.ref,
        kind,
        reason,
        retryable,
        parent: parents[0] ?? '',
      }))
    : [];
}

/** The recorded entries of a commit that a plan gives a tag or branch. */
function rerecordedEntries(
  state: LockState,
  plans: readonly WorkflowPlan[],
): readonly { readonly key: string; readonly workflow: string; readonly entry: LockedAction }[] {
  const keysOf = (entry: PlannedEntry): readonly string[] => [
    dependencyKey(entry),
    ...entry.renamedFrom.map(keyOfAction),
  ];
  return plans.flatMap(({ report, entries }) =>
    entries
      .filter(({ isRerecorded }) => isRerecorded)
      .flatMap(keysOf)
      .flatMap((key) => {
        const pin = parsePin(key);
        const entry = state.dependencies.get(key);
        return pin && entry && recordsOwnSha(pin, entry.ref)
          ? [{ key, workflow: report.path, entry }]
          : [];
      }),
  );
}

/**
 * Finds the tag or branch to record for each entry that still records its own
 * SHA after the write. Nothing else in the run may have looked at such an
 * entry, so its repository is checked first.
 */
export async function planRepairs(
  state: LockState,
  plans: readonly WorkflowPlan[],
  github: GitHub,
  finder: RefFinder,
): Promise<{
  readonly repairs: readonly EntryRepair[];
  readonly unresolved: readonly Unresolved[];
}> {
  const repairable = findRepairable(applyWrite(state, { plans, repairs: [] }), plans);
  const rerecorded = rerecordedEntries(state, plans);
  const failures = await proveIdentities(
    github,
    new Map([...rerecorded, ...repairable].map(({ key, entry }) => [key, entry])),
  );
  const unproven = rerecorded.flatMap(({ key, workflow }) => {
    const failure = failures.get(key);
    const subject = { key, workflows: [workflow], parents: [] };
    return failure
      ? describeUnresolved(
          subject,
          'identity',
          identityAdvice(failure.reason, []),
          failure.retryable,
        )
      : [];
  });
  const results = await Promise.all(
    repairable.map(async (subject): Promise<EntryRepair | readonly Unresolved[]> => {
      const { key, workflows, parents, entry } = subject;
      const failure = failures.get(key);
      const pin = parsePin(key);
      if (failure || !pin) {
        const reason = identityAdvice(failure?.reason ?? '', parents);
        return describeUnresolved(subject, 'identity', reason, failure?.retryable);
      }
      const sha = splitCommit(entry.commit).hex;
      const origin = await attempt(finder.find(pinRepository(pin), sha));
      if (origin instanceof LookupError) {
        return describeUnresolved(subject, 'lookup', origin.message, origin.transient);
      }
      return origin.kind === 'none'
        ? describeUnresolved(
            subject,
            'history',
            'this commit has no exact tag and is not on any branch. Update the action that uses it to a version pinning a current upstream tag or branch, then rerun',
          )
        : { key, ref: origin.name, workflows };
    }),
  );
  return {
    repairs: results.flatMap((result) => ('key' in result ? [result] : [])),
    unresolved: [...unproven, ...results.flatMap((result) => ('key' in result ? [] : result))],
  };
}

/** Adds the new keys that plans give to commits that were found genuine. */
function followRewrites(
  preview: LockState,
  verified: ReadonlySet<string>,
  plans: readonly WorkflowPlan[],
): ReadonlySet<string> {
  const moved = plans.flatMap(({ rewrites }) =>
    [...rewrites].flatMap(([key, { ref, repository }]) => {
      const pin = parsePin(key);
      const newKey = pin && dependencyKey({ repository: repository ?? pinRepository(pin), ref });
      const sha = newKey && preview.pin(newKey)?.sha;
      return sha && verified.has(commitKey(key, sha)) ? [commitKey(newKey, sha)] : [];
    }),
  );
  return new Set([...verified, ...moved]);
}

/** Whether the write replaces or removes the entry a finding was deferred for. */
function isSettled(preview: LockState, verified: ReadonlySet<string>, deferred: Deferred): boolean {
  const pin = preview.pin(deferred.key);
  if (!pin) {
    return true;
  }
  return pin.sha === deferred.sha
    ? isFullSha(pin.ref) && pin.entry.ref !== deferred.ref
    : verified.has(commitKey(deferred.key, pin.sha));
}

/** Names the action whose recorded use kept an entry that should have changed. */
function withHolder(preview: LockState, { key, issue }: Deferred): Issue {
  const [holder] = preview.usedBy(key);
  const pin = parsePin(key);
  if (!holder || !pin || issue.isRefMissing) {
    return issue;
  }
  const repository = pinRepository(pin);
  const remediations: Partial<Record<Category, string>> = {
    [Category.UnreachablePin]: unreachableRemediation(holder, repository),
    [Category.TagCommitMismatch]: `upgrade ${holder} to a version that locks ${key} at the tag's commit`,
  };
  const remediation = remediations[issue.finding.category];
  return remediation ? withFinding(issue, { remediation }) : issue;
}

/**
 * Holds every finding that was left out for the sake of the write to what the
 * write does. One that the write does not settle goes back on its workflow,
 * which then isn't written, so the rest is checked again without it.
 */
export function auditWrite(
  state: LockState,
  { plans, repairs }: PlannedWrite,
  verified: ReadonlySet<string>,
): void {
  for (let isDone = false; !isDone;) {
    const writable = plans.filter(({ report }) => !report.isBlocked);
    const preview = applyWrite(state, { plans: writable, repairs });
    const genuine = followRewrites(preview, verified, writable);
    isDone = true;
    for (const { report } of plans) {
      const wasBlocked = report.isBlocked;
      report.deferred
        .filter((deferred) => !isSettled(preview, genuine, deferred))
        .forEach((deferred) => report.restore(deferred, withHolder(preview, deferred)));
      isDone &&= wasBlocked === report.isBlocked;
    }
  }
}

/**
 * Looks up the IDs of the repositories that the lockfile does not record yet.
 *
 * @throws {LookupError} when GitHub does not tell one.
 */
export async function findNewIds(
  state: LockState,
  plans: readonly WorkflowPlan[],
  github: GitHub,
): Promise<ReadonlyMap<string, RepositoryIds>> {
  const repositories = new Set(
    plans
      .flatMap(({ entries }) => entries.map(({ repository }) => repository.toLowerCase()))
      .filter((repository) => !state.recordedRepoId(repository)),
  );
  return new Map(
    await Promise.all(
      [...repositories].map(
        async (repository) => [repository, await github.repositoryIds(repository)] as const,
      ),
    ),
  );
}

/** Returns a key that two plans lock to different commits, if there is one. */
export function findConflict(plans: readonly WorkflowPlan[]): string | undefined {
  const entries = plans.flatMap((plan) => plan.entries);
  return [...Map.groupBy(entries, dependencyKey)].find(
    ([, group]) => new Set(group.map(({ sha }) => sha)).size > 1,
  )?.[0];
}
