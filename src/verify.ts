import type { RepoFiles } from './action-scan.ts';
import { diagnose, isUnreadable, splitByEntry } from './diagnose.ts';
import { dependencyKey } from './dependency.ts';
import { GitHub } from './github.ts';
import { repositoryOf } from './checks.ts';
import type { GitHubClient } from './github-client.ts';
import { imageIssues } from './images.ts';
import { Category, keyOfAction, type Finding, type Issue } from './issue.ts';
import { hasUsableOrigin, LockState } from './lock-state.ts';
import {
  homeHostOf,
  LOCKFILE_PATH,
  LockfileError,
  LockfileErrorCode,
  type Lockfile,
} from './lockfile.ts';
import { checkPins } from './pin-check.ts';
import { RefFinder } from './ref-finder.ts';
import { Resolver } from './resolver.ts';
import { WorkflowReader, type ScannedWorkflow } from './scan.ts';
import { sorted } from './text.ts';
import { formatAction } from './uses.ts';
import {
  ownShaFindings,
  readLockfile,
  toReport,
  type Report,
  type VerifyLocalOptions,
} from './verify-local.ts';
import { withFinding, WorkflowReport, type RunMode } from './workflow-report.ts';

export interface VerifyOptions extends VerifyLocalOptions {
  /** Whether to look up every action again, to find refs that have moved. */
  readonly relock?: boolean;
  /**
   * Whether a workflow or action without an entry is an error. When false, it
   * is only pointed out.
   */
  readonly onboard?: boolean;
}

/** What a run knows before it asks GitHub anything. */
export interface RunInput {
  readonly github: GitHub;
  readonly lockfile: Lockfile;
  readonly reader: WorkflowReader;
  readonly workflows: readonly ScannedWorkflow[];
  readonly options: VerifyOptions;
  readonly mode: RunMode;
  /**
   * Entries whose action files are read again at the locked commit, because a
   * folder is used that may name other actions than the recorded ones.
   */
  readonly unread?: ReadonlySet<string>;
  /** Entries to replace with what their tag or branch names now. */
  readonly outdated?: ReadonlySet<string>;
}

/** What a run found out about the workflows and their pins. */
export interface Examination {
  readonly state: LockState;
  readonly github: GitHub;
  readonly resolver: Resolver;
  readonly finder: RefFinder;
  readonly reports: readonly WorkflowReport[];
  /** Workflows in the lockfile that no longer exist. */
  readonly deleted: readonly string[];
  /** The commits this run resolved and found genuine. */
  readonly verified: ReadonlySet<string>;
}

function rejectOtherHosts(state: LockState, homeHost: string): void {
  for (const [key, { hostname = homeHost }] of state.dependencies) {
    if (hostname !== homeHost) {
      throw new LockfileError(
        `${LOCKFILE_PATH}: ${key} is locked on ${hostname}, but only actions on ${homeHost} can be looked up`,
        LockfileErrorCode.OtherHost,
      );
    }
  }
}

/** Compares workflows and lockfile with each other, and with GitHub. */
export async function examine(input: RunInput): Promise<Examination> {
  const { github, lockfile, reader, workflows, options, mode } = input;
  const { unread = new Set(), outdated = new Set() } = input;
  const state = new LockState(lockfile);
  const existing = new Set(workflows.map(({ path }) => path));
  const deleted = options.paths
    ? []
    : sorted([...state.workflows.keys()].filter((path) => !existing.has(path)));
  if (!mode.isReadOnly && deleted.length && !workflows.some(isUnreadable)) {
    state.removeWorkflows(
      (path) => existing.has(path),
      workflows.flatMap(({ actions }) => actions),
    );
  }
  rejectOtherHosts(state, homeHostOf(options));

  const usable = state
    .allDependencies()
    .filter(
      (dependency) => hasUsableOrigin(dependency) && !outdated.has(dependencyKey(dependency)),
    );
  const resolver = new Resolver(
    github,
    mode.relock ? [] : usable,
    // A name that is in use already stays, even if the repository has a new one.
    workflows.flatMap(({ actions, selfRepositoryActions }) => [
      ...selfRepositoryActions,
      ...actions.filter((action) => {
        const key = keyOfAction(action);
        return unread.has(key) || outdated.has(key);
      }),
    ]),
    unread,
  );
  const reports = workflows.map(
    (workflow) => new WorkflowReport(workflow, state.dependenciesOf(workflow.path)),
  );
  const pending = workflows.filter(
    (workflow) =>
      !isUnreadable(workflow) &&
      workflow.actions.length &&
      (mode.relock || splitByEntry(workflow, state).unrecorded.length),
  );
  // Resolved together, so that the workflows share requests.
  await resolver.resolve(pending.flatMap(({ actions }) => actions));
  const needsLookup = new Set(pending.map(({ path }) => path));
  const context = {
    lockfile: state,
    github,
    resolver,
    reader,
    ignoreLocalActions: options.ignoreLocalActions ?? false,
  };
  await Promise.all(
    reports.map((report) => diagnose(report, needsLookup.has(report.path), context)),
  );
  const { verified } = await checkPins(reports, needsLookup, state, mode, context);
  return {
    state,
    github,
    resolver,
    finder: new RefFinder(github, usable),
    reports,
    deleted,
    verified,
  };
}

const ONBOARD_FIRST = 'onboard it first with `gh actions-lock` (without --no-onboard)';

export function refuseIssue(issue: Issue): Issue {
  const subject = issue.action ? formatAction(issue.action) : 'workflow';
  return withFinding(issue, {
    category: Category.OnboardingRequired,
    severity: 'info',
    detail: `${subject} has no lockfile entry; --no-onboard refuses to add new workflows or actions`,
    remediation: ONBOARD_FIRST,
  });
}

/**
 * Turns missing entries into a note, and keeps the run from adding them.
 *
 * @param tracked Repositories that the workflow locks, besides those that its
 * findings already tell.
 */
export function refuseOnboarding(
  report: WorkflowReport,
  tracked: ReadonlySet<string> = new Set(),
): void {
  const isNew = (issue: Issue): boolean =>
    issue.finding.category === Category.NotPinned &&
    !issue.isTracked &&
    !(issue.action && tracked.has(repositoryOf(issue.action))) &&
    !issue.isUnfixable &&
    (Boolean(issue.action) || !report.workflow.actions.length);
  const refused = report.issues.filter(isNew);
  const keys = new Set(refused.flatMap(({ action }) => (action ? [keyOfAction(action)] : [])));
  report.remove(isNew);
  report.add(...refused.map(refuseIssue));
  report.actions = report.actions.filter((action) => !keys.has(keyOfAction(action)));
}

export function reportFindings(reports: readonly WorkflowReport[]): readonly Finding[] {
  return reports.flatMap(({ path, issues, images }) =>
    [...issues, ...imageIssues(path, images)].map(({ finding }) => finding),
  );
}

/**
 * Checks the lockfile like `verifyLocal`, and asks GitHub whether every pin is
 * genuine: that the repository is still the locked one, and that the locked
 * commit is still in the history of its tag or branch.
 *
 * @throws {LockfileError} when the lockfile can't be used.
 * @throws {WorkflowError} when there is no workflow, or the workflows folder
 * holds an action definition.
 */
export async function verify(
  files: RepoFiles,
  client: GitHubClient,
  options: VerifyOptions = {},
): Promise<Report> {
  const reader = new WorkflowReader(files);
  const workflows = await reader.scan(options.paths);
  const mode = { isReadOnly: true, relock: options.relock ?? false, acceptMoved: false };
  const lockfile = await readLockfile(files, options);
  const github = new GitHub(client);
  const input = { github, lockfile, reader, workflows, options, mode };
  const { state, reports, deleted } = await examine(input);
  // Nothing is written, so what a write would have settled still stands.
  reports.forEach((report) => report.restoreAll());
  if (options.onboard === false) {
    reports.forEach((report) => refuseOnboarding(report));
  }
  const issues = reports.flatMap((report) => report.issues);
  const deletedFindings = deleted.map((workflow): Finding => ({
    category: Category.StaleWorkflow,
    severity: 'info',
    workflow,
    detail: `lockfile records deleted workflow ${workflow} — run \`gh actions-lock\` to prune it`,
  }));
  return toReport([
    ...deletedFindings,
    ...ownShaFindings(state, issues),
    ...reportFindings(reports),
  ]);
}
