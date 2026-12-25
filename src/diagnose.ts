import {
  checkWorkflow,
  localActionFinding,
  lockedSha,
  repositoryOf,
  useIssue,
  type LocalUseParent,
} from './checks.ts';
import { dependencyKey, type Dependency } from './dependency.ts';
import type { GitHub } from './github.ts';
import { attempt, briefly, isHexName, MissingRefError, retryFields } from './github-client.ts';
import { Category, keyOfAction, type Finding, type Issue } from './issue.ts';
import type { Lockfile } from './lockfile.ts';
import { parsePin } from './pin.ts';
import type { ResolveProblem, Resolver } from './resolver.ts';
import { selfRepositoryIssues, type ScannedWorkflow, type WorkflowReader } from './scan.ts';
import { isFullSha, shortSha } from './text.ts';
import { formatAction, type ActionRef } from './uses.ts';
import { localActionIssues } from './verify-local.ts';
import { withFinding, type WorkflowReport } from './workflow-report.ts';

export interface DiagnosisContext {
  readonly lockfile: Lockfile;
  readonly github: GitHub;
  readonly resolver: Resolver;
  readonly reader: WorkflowReader;
  readonly ignoreLocalActions: boolean;
}

export const ACCEPT_MOVED = 'verify it, then run `gh actions-lock --accept-moved`';

/** Whether a workflow has errors that leave its actions unknown. */
export function isUnreadable(workflow: ScannedWorkflow): boolean {
  return Boolean(
    workflow.loadError !== undefined ||
    workflow.versionedSelfRepositoryUses.length ||
    workflow.selfRepositoryErrors.length,
  );
}

/** Splits actions into those the workflow's list in the lockfile has, and the rest. */
export function splitByEntry(
  { path, actions }: Pick<ScannedWorkflow, 'path' | 'actions'>,
  lockfile: Lockfile,
): { readonly recorded: readonly ActionRef[]; readonly unrecorded: readonly ActionRef[] } {
  const listed = new Set(lockfile.workflows.get(path));
  const isRecorded = (action: ActionRef): boolean =>
    listed.has(keyOfAction(action)) && lockfile.dependencies.has(keyOfAction(action));
  return {
    recorded: actions.filter(isRecorded),
    unrecorded: actions.filter((action) => !isRecorded(action)),
  };
}

function describeNotInHistory(sha: string, repository: string): string {
  return `locked commit ${shortSha(sha)} is not in ${repository}'s history: it was force-pushed away, or the lockfile was edited`;
}

/** Describes a locked commit that its ref no longer leads to. */
export function notInHistoryDetail(
  sha: string,
  repository: string,
  ref: string,
  current: string,
): string {
  const now = current && `; ${ref} currently points at ${shortSha(current)}`;
  return `${describeNotInHistory(sha, repository)}${now}`;
}

function missingRefFinding({ ref }: MissingRefError, repository: string): Partial<Finding> {
  if (isFullSha(ref)) {
    return {
      detail: `commit ${shortSha(ref)} does not exist or is not reachable in ${repository}`,
      remediation: `pin a commit that exists in ${repository}, or point \`uses:\` at a tag or branch`,
    };
  }
  return isHexName(ref)
    ? {
        detail: `ref ${ref} does not resolve in ${repository}`,
        remediation:
          'if this is a commit, use the full 40-character SHA; otherwise point `uses:` at a tag or branch that exists',
      }
    : {
        detail: `ref ${ref} does not exist in ${repository}`,
        remediation: 'point `uses:` at a tag or branch that exists',
      };
}

/** The issue for a problem that keeps the workflow from being locked, if it is one. */
function blockingIssue(workflow: string, problem: ResolveProblem): Issue | undefined {
  if (problem.kind === 'versioned') {
    return {
      finding: {
        category: Category.InvalidSelfRepositoryRef,
        severity: 'error',
        workflow,
        parent: problem.parent,
        detail: `self repository actions must not carry an @ref: ${problem.use} in ${problem.parent}`,
        remediation: 'drop the `@ref` suffix — `$/…` always resolves to the running ref',
      },
    };
  }
  if (problem.kind === 'malformed') {
    return {
      finding: {
        category: Category.NotPinned,
        severity: 'error',
        workflow,
        parent: problem.parent,
        detail: `composite action ${problem.parent}: ${problem.message}`,
        remediation: `fix the reference in ${problem.parent}, or stop using that version`,
      },
      isUnfixable: true,
    };
  }
  if (problem.kind !== 'lookup' || !(problem.error instanceof MissingRefError)) {
    return undefined;
  }
  const { action, error } = problem;
  const finding = {
    category: Category.RefMissing,
    severity: 'error',
    workflow,
    detail: error.message,
    ...missingRefFinding(error, `${action.owner}/${action.repo}`),
  } as const;
  return { ...useIssue(finding, action, ''), isRefMissing: true };
}

/** Reports lookups that failed for another reason than a missing ref. */
function lookupIssues(workflow: string, problems: readonly ResolveProblem[]): readonly Issue[] {
  const failures = problems.flatMap((problem) => (problem.kind === 'lookup' ? [problem] : []));
  const isTooDeep = problems.some(({ kind }) => kind === 'too-deep');
  if (!failures.length && !isTooDeep) {
    return [];
  }
  const outage = failures.find(({ error }) => error.transient)?.error;
  const reasons = [
    ...failures.map(({ action, error }) => `${formatAction(action)}: ${briefly(error)}`),
    ...(isTooDeep ? ['the actions use each other more than 10 levels deep'] : []),
  ];
  const finding = {
    category: outage ? Category.ReachabilityUnknown : Category.RepoUnavailable,
    severity: 'error',
    workflow,
    detail: `could not re-resolve actions: ${reasons.join('; ')}`,
    remediation:
      "check that each action's repository exists and this token can read it, then re-run",
    ...(outage && retryFields(outage)),
  } as const;
  return [{ finding }];
}

/** Finds out what is wrong with one workflow, without checking its pins. */
class Diagnosis {
  readonly #report: WorkflowReport;
  readonly #context: DiagnosisContext;

  constructor(report: WorkflowReport, context: DiagnosisContext) {
    this.#report = report;
    this.#context = context;
  }

  async run(needsLookup: boolean): Promise<void> {
    const report = this.#report;
    const { workflow } = report;
    if (workflow.loadError !== undefined) {
      const detail = `failed to load workflow: ${workflow.loadError}`;
      const category = Category.InvalidWorkflow;
      report.addBlocking({
        finding: { category, severity: 'error', workflow: workflow.path, detail },
      });
      return;
    }
    report.add(...localActionIssues(workflow, this.#context.ignoreLocalActions));
    selfRepositoryIssues(workflow).forEach((issue) => report.addBlocking(issue));
    if (isUnreadable(workflow)) {
      return;
    }
    if (needsLookup) {
      await this.#checkResolved();
    } else {
      report.add(...checkWorkflow(workflow, this.#context.lockfile));
    }
    this.#addRunOnly();
  }

  async #checkResolved(): Promise<void> {
    const report = this.#report;
    const { resolver, lockfile } = this.#context;
    const { workflow } = report;
    const resolution = await resolver.resolve(workflow.actions);
    report.parents = resolution.parents;
    report.images = [...report.images, ...resolver.images(workflow.actions)];
    report.add(...(await this.compositeLocalUses(resolution.problems)));

    const blocking = resolution.problems.flatMap(
      (problem) => blockingIssue(workflow.path, problem) ?? [],
    );
    if (blocking.length) {
      blocking.forEach((issue) => report.addBlocking(issue));
      return;
    }
    lookupIssues(workflow.path, resolution.problems).forEach((issue) => report.addBlocking(issue));

    const live = new Map(
      resolution.dependencies.map((dependency) => [dependencyKey(dependency), dependency]),
    );
    const issues = [
      ...checkWorkflow(workflow, lockfile),
      ...(await this.#misleadingShas(live)),
      ...(await this.#movedRefs(live)),
    ];
    const used = new Set([...lockfile.dependencies.values()].flatMap(({ uses }) => uses));
    const direct = new Set(workflow.actions.map(repositoryOf));
    for (const issue of issues) {
      const { entryKey = '' } = issue;
      const [parent] = resolution.parents.get(entryKey) ?? [];
      // A lockfile without `uses:` lists such an entry under the workflow alone.
      const isIndirect = parent && !used.has(entryKey);
      if (issue.finding.category === Category.Stale && isIndirect) {
        continue;
      }
      const [repository = ''] = entryKey.split('@');
      const isShown = parent && !direct.has(repository);
      this.#addChecked(isShown ? withFinding(issue, { parent }) : issue);
    }
  }

  #addChecked(issue: Issue): void {
    // Locking can't repair these: the ref itself has to be looked into.
    if (issue.finding.category === Category.MisleadingSha) {
      this.#report.addBlocking(issue);
    } else {
      this.#report.add(issue);
    }
  }

  /** Reports each `./…` path that a remote composite action uses, once. */
  async compositeLocalUses(problems: readonly ResolveProblem[]): Promise<readonly Issue[]> {
    const { reader, ignoreLocalActions } = this.#context;
    const uses = new Map(
      problems.flatMap((problem) =>
        problem.kind === 'local'
          ? [[JSON.stringify([problem.parent, problem.path]), problem] as const]
          : [],
      ),
    );
    return await Promise.all(
      [...uses.values()].map(async ({ parent, path }) => {
        const isBlocking = !ignoreLocalActions && (await reader.usesRemoteActions(path));
        const container: LocalUseParent = { name: parent };
        return {
          finding: localActionFinding(this.#report.path, path, container, isBlocking),
        };
      }),
    );
  }

  /** Reports refs that look like a commit but lead to another one. */
  async #misleadingShas(live: ReadonlyMap<string, Dependency>): Promise<readonly Issue[]> {
    const { workflow } = this.#report;
    const issues = await Promise.all(
      workflow.actions
        .filter(({ ref }) => isFullSha(ref))
        .map(async (action): Promise<readonly Issue[]> => {
          const sha = live.get(keyOfAction(action))?.sha;
          if (!sha || sha === action.ref) {
            return [];
          }
          // The SHA of an annotated tag object names its commit just as firmly.
          const repository = `${action.owner}/${action.repo}`;
          const peeled = await this.#context.github.peelTag(repository, action.ref);
          if (peeled?.toLowerCase() === sha) {
            return [];
          }
          const finding = {
            category: Category.MisleadingSha,
            severity: 'error',
            workflow: workflow.path,
            detail: `ref ${shortSha(action.ref)} resolves to ${shortSha(sha)} — the ref string looks like a SHA but isn't this commit`,
            remediation: 'investigate — the ref may be a tag named after a SHA, not the SHA itself',
          } as const;
          return [{ ...useIssue(finding, action, action.ref), observedSha: sha }];
        }),
    );
    return issues.flat();
  }

  /** Reports listed entries whose ref now leads to another commit. */
  async #movedRefs(live: ReadonlyMap<string, Dependency>): Promise<readonly Issue[]> {
    const { workflow } = this.#report;
    const { lockfile } = this.#context;
    const issues = await Promise.all(
      (lockfile.workflows.get(workflow.path) ?? []).map(async (key): Promise<readonly Issue[]> => {
        const pin = parsePin(key);
        const current = live.get(key);
        const sha = lockedSha(lockfile, key);
        if (!pin || !current || !sha || isFullSha(pin.ref) || current.sha === sha) {
          return [];
        }
        const action = workflow.actions.find((use) => keyOfAction(use) === key) ?? {
          ...pin,
          path: '',
        };
        const finding = await this.#movedRef(action, sha, current.sha);
        return [
          {
            ...useIssue({ ...finding, workflow: workflow.path }, action, sha),
            observedSha: current.sha,
          },
        ];
      }),
    );
    return issues.flat();
  }

  async #movedRef(
    { owner, repo, ref }: ActionRef,
    locked: string,
    current: string,
  ): Promise<Omit<Finding, 'dependency' | 'workflow'>> {
    const repository = `${owner}/${repo}`;
    const isKept = await attempt(this.#context.github.contains(repository, locked, current));
    if (isKept === true) {
      return movedRefFinding(ref, locked, current);
    }
    if (!isKept) {
      return {
        category: Category.UnreachablePin,
        severity: 'error',
        detail: notInHistoryDetail(locked, repository, ref, current),
        remediation: ACCEPT_MOVED,
      };
    }
    const moved = `ref ${ref} now resolves to ${shortSha(current)}, lockfile pins ${shortSha(locked)}`;
    return isKept.transient
      ? {
          category: Category.AncestryUnknown,
          detail: `${moved} (ancestry check inconclusive: ${briefly(isKept)})`,
          ...retryFields(isKept),
        }
      : {
          category: Category.RepoUnavailable,
          severity: 'error',
          detail: `${moved}, and GitHub refused to compare them: ${briefly(isKept)}`,
          remediation: `use a token that can read ${repository}, then re-run`,
        };
  }

  #addRunOnly(): void {
    const { workflow, issues } = this.#report;
    if (!workflow.actions.length && !issues.length) {
      const category = Category.RunOnly;
      const detail = 'no action references found';
      this.#report.add({
        finding: { category, severity: 'ok', workflow: workflow.path, detail },
      });
    }
  }
}

function movedRefFinding(
  ref: string,
  locked: string,
  current: string,
): Omit<Finding, 'dependency' | 'workflow'> {
  return {
    category: Category.RefMoved,
    severity: 'warning',
    detail: `ref ${ref} now resolves to ${shortSha(current)}, lockfile pins ${shortSha(locked)}`,
    remediation: 'run `gh actions-lock --relock` to refresh the lock entry',
  };
}

/** Fills in what is wrong with a workflow, apart from the pins themselves. */
export async function diagnose(
  report: WorkflowReport,
  needsLookup: boolean,
  context: DiagnosisContext,
): Promise<void> {
  await new Diagnosis(report, context).run(needsLookup);
}

/** Reports each `./…` path that composite actions use in a workflow. */
export async function compositeLocalIssues(
  report: WorkflowReport,
  problems: readonly ResolveProblem[],
  context: DiagnosisContext,
): Promise<readonly Issue[]> {
  return await new Diagnosis(report, context).compositeLocalUses(problems);
}
