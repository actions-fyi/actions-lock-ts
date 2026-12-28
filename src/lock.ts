import type { RepoFiles } from './action-scan.ts';
import { freshTagFinding, readCooldown } from './cooldown.ts';
import { dependencyKey } from './dependency.ts';
import { GitHub, type RepositoryIds } from './github.ts';
import { attempt, briefly, LookupError, retryFields, type GitHubClient } from './github-client.ts';
import { Category, isError, keyOfAction, type Finding, type Issue } from './issue.ts';
import { RefusedWriteError, type LockState } from './lock-state.ts';
import { LOCKFILE_PATH, type Lockfile } from './lockfile.ts';
import { serializeLockfile } from './lockfile-writer.ts';
import { unreachableRemediation } from './pin-check.ts';
import { pinKey, splitRepository } from './pin.ts';
import { Planner, type Unresolved, type WorkflowPlan } from './plan.ts';
import {
  applyWrite,
  auditWrite,
  findConflict,
  findNewIds,
  planRepairs,
  type PlannedWrite,
} from './planned-write.ts';
import { migrateLocalUses, rewriteUses } from './rewrite.ts';
import { WorkflowReader, type ScannedWorkflow } from './scan.ts';
import { isFullSha, shortSha } from './text.ts';
import { ownShaFindings, readLockfile, toReport, type Report } from './verify-local.ts';
import {
  examine,
  refuseOnboarding,
  reportFindings,
  type Examination,
  type VerifyOptions,
} from './verify.ts';
import { highestOfFamily, isFullVersion, parseVersion } from './version.ts';
import type { RunMode, WorkflowReport } from './workflow-report.ts';
import { findUses } from './workflow.ts';
import { parseUses } from './uses.ts';

export interface LockOptions extends VerifyOptions {
  /**
   * Whether a ref such as `v4` becomes the full version at its commit, both in
   * the workflow and in the lockfile. On by default.
   */
  readonly narrow?: boolean;
  /** Whether `./…` actions of this repository become `$/…`. Off by default. */
  readonly migrateLocalActions?: boolean;
  /**
   * Whether to replace pins whose commit is no longer in the history of its
   * tag or branch. Includes `relock`.
   */
  readonly acceptMoved?: boolean;
}

export interface LockResult extends Report {
  /**
   * The new content of each file to change, by its path. Undefined means that
   * the file has to be deleted. Empty when `valid` is false.
   */
  readonly changes: ReadonlyMap<string, string | undefined>;
}

/** A write that is ready, or the reason that there is none. */
type Outcome =
  | {
      readonly kind: 'ready';
      readonly write: PlannedWrite;
      readonly state: LockState;
      readonly texts: ReadonlyMap<string, string>;
    }
  | { readonly kind: 'refused' };

const REFUSED: Outcome = { kind: 'refused' };

/**
 * Turns `./…` into `$/…` where this repository has the action, except for the
 * paths in `kept`.
 */
export async function migrate(
  reader: WorkflowReader,
  workflow: ScannedWorkflow,
  kept: ReadonlySet<string> = new Set(),
): Promise<ScannedWorkflow> {
  const own = workflow.localUses.filter(({ path, parent }) => !parent && !kept.has(path));
  const existing = await Promise.all(own.map(({ path }) => reader.hasLocalAction(path)));
  const paths = new Set(own.filter((_, index) => existing[index]).map(({ path }) => path));
  return paths.size
    ? await reader.scanText(workflow.path, migrateLocalUses(workflow.text, paths))
    : workflow;
}

/** Reports an action that can't be locked. */
function unresolvedIssue(unresolved: Unresolved): Issue {
  const { workflow, repository, ref, sha, kind, reason, retryable, parent } = unresolved;
  const { owner, repo } = splitRepository(repository);
  const common = {
    severity: 'error',
    workflow,
    dependency: `${repository}@${ref}`,
    ...(parent && { parent }),
  } as const;
  const entryKey = pinKey(owner, repo, ref);
  if (kind === 'history') {
    const via = parent && ` (used by ${parent})`;
    const detail = `commit ${shortSha(sha)} is not on any tag or branch of ${repository}: it may be a fork or impostor commit served under the upstream name${via}`;
    const remediation = parent
      ? unreachableRemediation(parent, repository)
      : 'use a current upstream tag instead';
    return {
      finding: { ...common, category: Category.UnreachablePin, detail, remediation },
      entryKey,
      sha,
    };
  }
  const category = retryable ? Category.ReachabilityUnknown : Category.RepoUnavailable;
  return {
    finding: { ...common, category, detail: reason, ...(retryable && { retryable }) },
    entryKey,
    sha,
  };
}

function addUnresolved(report: WorkflowReport, unresolved: Unresolved): void {
  const { repository, ref, kind } = unresolved;
  const { owner, repo } = splitRepository(repository);
  const key = pinKey(owner, repo, ref);
  // The commit itself is the problem, so that it has no entry adds nothing.
  report.remove(
    ({ finding, action }) =>
      kind === 'history' &&
      finding.category === Category.NotPinned &&
      Boolean(action && keyOfAction(action) === key),
  );
  report.addBlocking(unresolvedIssue(unresolved));
}

function addAllUnresolved(plans: readonly WorkflowPlan[], unresolved: readonly Unresolved[]): void {
  for (const { report } of plans) {
    unresolved
      .filter(({ workflow }) => workflow === report.path)
      .forEach((problem) => addUnresolved(report, problem));
  }
}

function addRefusal(reports: readonly WorkflowReport[], error: RefusedWriteError): void {
  reports
    .filter(({ path }) => path === error.workflow)
    .forEach((report) =>
      report.addBlocking({
        finding: {
          category: Category.IncompleteLockfile,
          severity: 'error',
          workflow: report.path,
          detail: error.message,
        },
      }),
    );
}

/** Reports that two workflows would lock one key to different commits. */
function addConflict(plans: readonly WorkflowPlan[], key: string): void {
  plans
    .filter(({ entries }) => entries.some((entry) => dependencyKey(entry) === key))
    .forEach(({ report }) =>
      report.addBlocking({
        finding: {
          category: Category.IncompleteLockfile,
          severity: 'error',
          workflow: report.path,
          dependency: key,
          detail: `${key} would be locked at different commits`,
          remediation: 'run `gh actions-lock --relock` to lock every use at its current commit',
        },
      }),
    );
}

async function newIds(
  { state, github }: Examination,
  plans: readonly WorkflowPlan[],
): Promise<ReadonlyMap<string, RepositoryIds> | undefined> {
  const ids = await attempt(findNewIds(state, plans, github));
  if (!(ids instanceof LookupError)) {
    return ids;
  }
  const remediation = 'use a token that can read each repository, then re-run';
  plans.forEach(({ report }) =>
    report.addBlocking({
      finding: {
        category: ids.transient ? Category.ReachabilityUnknown : Category.RepoUnavailable,
        severity: 'error',
        workflow: report.path,
        detail: `could not look up repository IDs: ${briefly(ids)}`,
        remediation,
        ...(ids.transient && retryFields(ids)),
      },
    }),
  );
  return undefined;
}

/** Applies a plan to its workflow. Undefined when a required change can't be made. */
function rewriteWorkflow({ report, rewrites, required }: WorkflowPlan): string | undefined {
  const text = rewriteUses(report.workflow.text, rewrites);
  if (!required.size) {
    return text;
  }
  const left = findUses(text).uses.flatMap(({ value, position }) => {
    const uses = parseUses(value, position);
    return position === 'step' && uses.kind === 'action' ? [keyOfAction(uses.action)] : [];
  });
  const missed = left.find((key) => required.has(key));
  if (!missed) {
    return text;
  }
  report.addBlocking({
    finding: {
      category: Category.RepoRenamed,
      severity: 'error',
      workflow: report.path,
      dependency: missed,
      detail: `required action rewrite for ${missed} cannot update an anchored or aliased \`uses:\` value`,
      remediation: 'change it by hand, then run `gh actions-lock`',
    },
  });
  return undefined;
}

/** Plans the write and holds it to every check. Nothing is written in part. */
async function prepare(
  examination: Examination,
  mode: RunMode,
  options: LockOptions,
): Promise<Outcome> {
  const { state, github, resolver, finder, reports, verified } = examination;
  const context = { github, resolver, finder, state, mode, narrow: options.narrow ?? true };
  const planner = new Planner(context, reports);
  const plans = await Promise.all(
    reports
      // One with an error that no write repairs is planned too, for what the plan finds.
      .filter((report) => !report.isBlocked)
      .filter(({ path }) => options.onboard !== false || state.workflows.has(path))
      .map((report) => planner.plan(report)),
  );
  const conflict = findConflict(plans);
  if (conflict) {
    addConflict(plans, conflict);
    return REFUSED;
  }
  // Told first, because a write that is refused ends the run.
  addAllUnresolved(
    plans,
    plans.flatMap((plan) => plan.unresolved),
  );
  const { repairs, unresolved } = await planRepairs(state, plans, github, finder);
  addAllUnresolved(plans, unresolved);
  const write = { plans, repairs };
  if (!unresolved.length && plans.every((plan) => !plan.unresolved.length)) {
    auditWrite(state, write, verified);
  }
  if (reports.some((report) => report.isUnfixable(mode))) {
    return REFUSED;
  }
  const ids = await newIds(examination, plans);
  if (!ids) {
    return REFUSED;
  }
  const texts = plans.map((plan) => [plan.report.path, rewriteWorkflow(plan)] as const);
  const written = texts.flatMap(([path, text]) =>
    text === undefined ? [] : [[path, text] as const],
  );
  return written.length === texts.length
    ? { kind: 'ready', write, state: applyWrite(state, write, ids), texts: new Map(written) }
    : REFUSED;
}

/** Suggests full versions for the partial ones that workflows still use. */
async function versionRefFindings(
  plans: readonly WorkflowPlan[],
  github: GitHub,
): Promise<readonly Finding[]> {
  const uses = plans.flatMap(({ report, entries }) => {
    const direct = entries.filter(({ isDirect }) => isDirect);
    return [...new Map(direct.map((entry) => [dependencyKey(entry), entry])).values()].map(
      ({ repository, ref }) => ({ workflow: report.path, repository, ref }),
    );
  });
  const findings = await Promise.all(
    uses.map(async ({ workflow, repository, ref }): Promise<readonly Finding[]> => {
      const version = parseVersion(ref);
      if (!version || isFullVersion(version)) {
        return [];
      }
      // A ref such as releases/v4 is often a branch without any tags like it.
      const tags = version.family ? await attempt(github.allTags(repository)) : undefined;
      const names = tags && !(tags instanceof LookupError) ? tags.map(({ name }) => name) : [];
      if (version.family && !highestOfFamily(names, version.family)) {
        return [];
      }
      const name = `${repository}@${ref}`;
      return [
        {
          category: Category.VersionRef,
          severity: 'info',
          workflow,
          dependency: name,
          detail: `${name}: prefer a full semver ref (e.g. v4.2.1) — each patch tag resolves to exactly one commit`,
        },
      ];
    }),
  );
  return findings.flat();
}

async function freshTagFindings(
  plans: readonly WorkflowPlan[],
  github: GitHub,
  days: number,
): Promise<readonly Finding[]> {
  const pinned = plans.flatMap(({ entries }) => entries.filter(({ isKnown }) => !isKnown));
  const tags = new Map(
    pinned.map(({ repository, ref, origin }) => {
      const tag = isFullSha(ref) ? origin : ref;
      return [`${repository.toLowerCase()}@${tag}`, { repository, tag }] as const;
    }),
  );
  const now = Date.now();
  const byRepository = Map.groupBy(
    [...tags.values()].filter(({ tag }) => parseVersion(tag)),
    ({ repository }) => repository.toLowerCase(),
  );
  const findings = await Promise.all(
    [...byRepository].map(async ([repository, group]) => {
      const dates = await attempt(github.releaseDates(repository));
      return dates instanceof LookupError
        ? []
        : group.flatMap(
            ({ repository: name, tag }) =>
              freshTagFinding(name, tag, dates.get(tag) ?? '', days, now) ?? [],
          );
    }),
  );
  return findings.flat();
}

/** Removes what the write settled: every error, and warnings about old uses. */
function dropSettled({ report, rewrites }: WorkflowPlan, state: LockState): void {
  report.remove((issue) => {
    const { finding, action, entryKey = '', sha } = issue;
    const rewrite = action && rewrites.get(keyOfAction(action));
    const settled: Partial<Record<Category, boolean>> = {
      [Category.ShaAsRef]: Boolean(rewrite && !isFullSha(rewrite.ref)),
      [Category.RepoRenamed]: Boolean(rewrite?.repository),
      [Category.RefMoved]: state.pin(entryKey)?.sha !== sha,
    };
    return isError(issue) || (settled[finding.category] ?? false);
  });
}

/** What to lock, and where. */
export interface LockInput {
  readonly files: RepoFiles;
  readonly github: GitHub;
  readonly reader: WorkflowReader;
  readonly workflows: readonly ScannedWorkflow[];
  readonly lockfile: Lockfile;
  readonly options: LockOptions;
  /** Entries to read again, see {@link RunInput.unread}. */
  readonly unread?: ReadonlySet<string>;
  /** Entries to replace, see {@link RunInput.outdated}. */
  readonly outdated?: ReadonlySet<string>;
  /** Repositories each workflow locks besides those in `lockfile`. */
  readonly tracked?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** What a run made of the given workflows. */
export interface LockOutcome {
  readonly findings: readonly Finding[];
  /** The new content. Absent when an error keeps everything as it is. */
  readonly written?: {
    readonly lockfile: Lockfile;
    /** The text of each workflow, by its path. */
    readonly texts: ReadonlyMap<string, string>;
  };
}

/** Locks the given workflows and leaves all others in the lockfile alone. */
export async function lockWorkflows(input: LockInput): Promise<LockOutcome> {
  const { files, github, options, tracked } = input;
  const acceptMoved = options.acceptMoved ?? false;
  const mode = { isReadOnly: false, relock: acceptMoved || (options.relock ?? false), acceptMoved };
  const [examination, cooldown] = await Promise.all([
    examine({ ...input, mode }),
    readCooldown(files),
  ]);
  const { reports, deleted } = examination;
  if (options.onboard === false) {
    reports.forEach((report) => refuseOnboarding(report, tracked?.get(report.path)));
  }
  const outcome = await prepareSafely(examination, mode, options);
  if (outcome.kind === 'refused') {
    reports.forEach((report) => report.restoreAll());
    return { findings: [...cooldown.findings, ...reportFindings(reports)] };
  }

  const { plans } = outcome.write;
  plans.forEach((plan) => dropSettled(plan, outcome.state));
  const notes = await Promise.all([
    options.narrow === false ? [] : versionRefFindings(plans, github),
    freshTagFindings(plans, github, cooldown.days),
  ]);
  return {
    findings: [
      ...cooldown.findings,
      ...deleted.map(deletedFinding),
      ...reportFindings(reports),
      ...notes.flat(),
    ],
    written: { lockfile: outcome.state, texts: outcome.texts },
  };
}

/**
 * Locks every action the workflows use, and everything those use in turn.
 * Entries that already exist keep their commit. The result holds the files to
 * write; when anything is wrong that locking can't repair, there are none.
 *
 * @throws {LockfileError} when the lockfile can't be used.
 * @throws {WorkflowError} when there is no workflow, or the workflows folder
 * holds an action definition.
 */
export async function lock(
  files: RepoFiles,
  client: GitHubClient,
  options: LockOptions = {},
): Promise<LockResult> {
  const reader = new WorkflowReader(files);
  const found = await reader.scan(options.paths);
  const workflows = options.migrateLocalActions
    ? await Promise.all(found.map((workflow) => migrate(reader, workflow)))
    : found;
  const lockfile = await readLockfile(files, options);
  const github = new GitHub(client);
  const input = { files, github, reader, workflows, lockfile, options };
  const { findings, written } = await lockWorkflows(input);
  if (!written) {
    return { ...toReport(findings), changes: new Map() };
  }
  const originals = new Map<string, string | undefined>([
    ...found.map(({ path, text }) => [path, text] as const),
    [LOCKFILE_PATH, await files.read(LOCKFILE_PATH)],
  ]);
  const leftovers = ownShaFindings(written.lockfile, []).map(leftoverFinding);
  const changes = [
    ...written.texts,
    [LOCKFILE_PATH, serializeLockfile(written.lockfile, options)] as const,
  ].filter(([path, text]) => originals.get(path) !== text);
  return { ...toReport([...leftovers, ...findings]), changes: new Map(changes) };
}

/** Like {@link prepare}, but reports a write that would break the lockfile. */
async function prepareSafely(
  examination: Examination,
  mode: RunMode,
  options: LockOptions,
): Promise<Outcome> {
  try {
    return await prepare(examination, mode, options);
  } catch (error) {
    if (!(error instanceof RefusedWriteError)) {
      throw error;
    }
    addRefusal(examination.reports, error);
    return REFUSED;
  }
}

function deletedFinding(workflow: string): Finding {
  return {
    category: Category.StaleWorkflow,
    severity: 'info',
    workflow,
    detail: `pruned stale lockfile entry for deleted workflow ${workflow}`,
  };
}

/** Reports a broken entry that only workflows outside `paths` lead to. */
function leftoverFinding(finding: Finding): Finding {
  const remediation = 'run `gh actions-lock` without a path to repair it';
  return { ...finding, severity: 'warning', remediation };
}
