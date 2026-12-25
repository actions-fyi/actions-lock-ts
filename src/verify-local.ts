import { ActionReader, type NestedLocalUse, type RepoFiles } from './action-scan.ts';
import {
  Category,
  checkUnreportedOwnShaEntries,
  checkWorkflow,
  localActionFinding,
  type EntryFinding,
  type Finding,
} from './checks.ts';
import { LOCKFILE_PATH, parseLockfile, type Lockfile, type LockfileOptions } from './lockfile.ts';
import { canonicalRef } from './pin.ts';
import { sorted } from './text.ts';
import { formatAction, isYamlFile, type ActionRef } from './uses.ts';
import { isActionDefinition, scanWorkflow, WorkflowError } from './workflow.ts';

const WORKFLOWS_DIRECTORY = '.github/workflows';

export interface Report {
  /** False when any finding is an error. */
  readonly valid: boolean;
  readonly findings: readonly Finding[];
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
  options: LockfileOptions = {},
): Promise<Report> {
  const workflows = await readWorkflows(files);
  const lockfileText = await files.read(LOCKFILE_PATH);
  const lockfile: Lockfile =
    lockfileText === undefined
      ? { workflows: new Map(), dependencies: new Map() }
      : parseLockfile(lockfileText, options);

  const actions = new ActionReader(files);
  const results: EntryFinding[] = [];
  for (const { path, text } of workflows) {
    results.push(...(await verifyWorkflow(path, text, lockfile, actions)));
  }

  const reported = new Set(
    results.flatMap(({ finding, entryKey }) =>
      entryKey && finding.severity === 'error' ? [entryKey] : [],
    ),
  );
  const findings = [
    ...checkUnreportedOwnShaEntries(lockfile, reported),
    ...results.map(({ finding }) => finding),
  ];
  return { valid: findings.every(({ severity }) => severity !== 'error'), findings };
}

interface WorkflowFile {
  readonly path: string;
  /** Undefined when the file vanished after it was listed. */
  readonly text: string | undefined;
}

async function readWorkflows(files: RepoFiles): Promise<readonly WorkflowFile[]> {
  const names = sorted(await files.list(WORKFLOWS_DIRECTORY)).filter(isYamlFile);
  if (!names.length) {
    throw new WorkflowError(`no workflow files found in ${WORKFLOWS_DIRECTORY}/`);
  }
  const workflows = await Promise.all(
    names.map(async (name) => {
      const path = `${WORKFLOWS_DIRECTORY}/${name}`;
      return { path, text: await files.read(path) };
    }),
  );
  const action = workflows.find(({ text }) => text !== undefined && isActionDefinition(text));
  if (action) {
    throw new WorkflowError(
      `${action.path} is an action file, not a workflow: composite actions can't carry their own lockfile yet, so lock the workflows that use it instead`,
    );
  }
  return workflows;
}

function unreadableWorkflow(workflow: string, reason: string): EntryFinding {
  return {
    finding: {
      category: Category.InvalidWorkflow,
      severity: 'error',
      workflow,
      detail: `could not parse workflow: ${reason}`,
    },
  };
}

async function verifyWorkflow(
  path: string,
  text: string | undefined,
  lockfile: Lockfile,
  reader: ActionReader,
): Promise<readonly EntryFinding[]> {
  if (text === undefined) {
    return [unreadableWorkflow(path, 'reading workflow: the file does not exist')];
  }
  try {
    const own = scanWorkflow(text);
    const nested = await reader.scan(own.selfRepositoryActions);
    // An unreadable reference fails the workflow: skipping it would report the
    // rest as fully covered.
    const problems = new Set([...own.problems, ...nested.problems]);
    if (problems.size) {
      return [unreadableWorkflow(path, [...problems].join('\n'))];
    }

    const versioned = new Set([
      ...own.versionedSelfRepositoryUses,
      ...nested.versionedSelfRepositoryUses,
    ]);
    const localUses: readonly (readonly [string, NestedLocalUse | undefined])[] = [
      ...own.localPaths.map((local) => [local, undefined] as const),
      ...nested.localUses.map((use) => [use.path, use] as const),
    ];
    const localFindings = await Promise.all(
      localUses.map(async ([local, use]) =>
        localActionFinding(path, local, use, await reader.localUsesRemoteActions(local)),
      ),
    );
    const selfRepositoryActions = nested.actions.map(withCanonicalRef);
    const workflow = {
      path,
      actions: uniqueActions([...own.actions.map(withCanonicalRef), ...selfRepositoryActions]),
      selfRepositoryActions,
    };
    return [
      ...selfRepositoryFindings(path, [...versioned], nested.errors),
      ...localFindings.map((finding) => ({ finding })),
      ...checkWorkflow(workflow, lockfile),
    ];
  } catch (error) {
    if (error instanceof WorkflowError) {
      return [unreadableWorkflow(path, error.message)];
    }
    throw error;
  }
}

function withCanonicalRef(action: ActionRef): ActionRef {
  return { ...action, ref: canonicalRef(action.ref) };
}

function uniqueActions(actions: readonly ActionRef[]): readonly ActionRef[] {
  return [...new Map(actions.map((action) => [formatAction(action), action])).values()];
}

function selfRepositoryFindings(
  workflow: string,
  versioned: readonly string[],
  errors: readonly string[],
): readonly EntryFinding[] {
  const common = {
    category: Category.InvalidSelfRepositoryRef,
    severity: 'error',
    workflow,
  } as const;
  const versionedFindings: readonly Finding[] = versioned.length
    ? [
        {
          ...common,
          detail: `self repository actions must not carry an @ref: ${versioned.join(', ')}`,
          remediation: 'drop the `@ref` suffix — `$/…` always resolves to the running ref',
        },
      ]
    : [];
  const errorFindings: readonly Finding[] = errors.map((detail) => ({
    ...common,
    detail,
    remediation: 'fix the `$/…` action path so its dependencies can be inspected',
  }));
  return [...versionedFindings, ...errorFindings].map((finding) => ({ finding }));
}
