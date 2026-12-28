import type { RepoFiles } from './action-scan.ts';
import { checkUnreportedOwnShaEntries, checkWorkflow, localActionFinding } from './checks.ts';
import { Category, isError, type Finding, type Issue } from './issue.ts';
import { LOCKFILE_PATH, parseLockfile, type Lockfile, type LockfileOptions } from './lockfile.ts';
import { selfRepositoryIssues, WorkflowReader, type ScannedWorkflow } from './scan.ts';

export interface Report {
  /** False when any finding is an error. */
  readonly valid: boolean;
  readonly findings: readonly Finding[];
}

export interface VerifyLocalOptions extends LockfileOptions {
  /** Paths of the workflows to check. All of them when absent. */
  readonly paths?: readonly string[];
  /** Whether a `./…` action that uses remote actions is only a warning. */
  readonly ignoreLocalActions?: boolean;
}

export function toReport(findings: readonly Finding[]): Report {
  return { valid: findings.every(({ severity }) => severity !== 'error'), findings };
}

/** Reads the lockfile. One that does not exist is an empty one. */
export async function readLockfile(files: RepoFiles, options: LockfileOptions): Promise<Lockfile> {
  const text = await files.read(LOCKFILE_PATH);
  return text === undefined
    ? { workflows: new Map(), dependencies: new Map() }
    : parseLockfile(text, options);
}

/** Reports entries that record their own SHA, unless an error already does. */
export function ownShaFindings(lockfile: Lockfile, issues: readonly Issue[]): readonly Finding[] {
  const reported = new Set(issues.filter(isError).flatMap(({ entryKey }) => entryKey ?? []));
  return checkUnreportedOwnShaEntries(lockfile, reported);
}

export function localActionIssues(
  { path, localUses }: ScannedWorkflow,
  ignoreLocalActions: boolean,
): readonly Issue[] {
  return localUses.map((use) => ({
    finding: localActionFinding(
      path,
      use.path,
      use.parent,
      Boolean(use.remoteActions.length) && !ignoreLocalActions,
    ),
  }));
}

/**
 * Checks that the lockfile covers every action the workflows use, from the
 * repository's files alone. It never asks GitHub whether a pin is genuine.
 *
 * @throws {LockfileError} when the lockfile can't be used.
 * @throws {WorkflowError} when there is no workflow, or the workflows folder
 * holds an action definition.
 */
export async function verifyLocal(
  files: RepoFiles,
  options: VerifyLocalOptions = {},
): Promise<Report> {
  const workflows = await new WorkflowReader(files).scan(options.paths);
  const lockfile = await readLockfile(files, options);
  const issues = workflows.flatMap((workflow) =>
    verifyWorkflow(workflow, lockfile, options.ignoreLocalActions ?? false),
  );
  return toReport([...ownShaFindings(lockfile, issues), ...issues.map(({ finding }) => finding)]);
}

/** Checks one workflow without asking GitHub. */
export function verifyWorkflow(
  workflow: ScannedWorkflow,
  lockfile: Lockfile,
  ignoreLocalActions: boolean,
): readonly Issue[] {
  if (workflow.loadError !== undefined) {
    return [
      {
        finding: {
          category: Category.InvalidWorkflow,
          severity: 'error',
          workflow: workflow.path,
          detail: `could not parse workflow: ${workflow.loadError}`,
        },
      },
    ];
  }
  return [
    ...selfRepositoryIssues(workflow),
    ...localActionIssues(workflow, ignoreLocalActions),
    ...checkWorkflow(workflow, lockfile),
  ];
}
