import type { LockedAction, Lockfile } from './lockfile.ts';
import { Category, keyOfAction, type Finding, type Issue } from './issue.ts';
import { formatPin, parsePin, recordsOwnSha, splitCommit } from './pin.ts';
import { isFullSha, quote, shortSha, sorted } from './text.ts';
import { formatAction, type ActionRef } from './uses.ts';

/** A workflow with the actions it uses, itself or through `$/…` actions. */
export interface WorkflowUse {
  readonly path: string;
  /** Full SHAs are lowercase, as in lockfile keys. */
  readonly actions: readonly ActionRef[];
  /** The part of `actions` that `$/…` actions use. */
  readonly selfRepositoryActions: readonly ActionRef[];
}

interface LockedPin {
  readonly key: string;
  readonly repository: string;
  readonly ref: string;
}

interface WorkflowContext {
  readonly workflow: WorkflowUse;
  readonly lockfile: Lockfile;
  /** Undefined when the lockfile does not list the workflow. */
  readonly listed: readonly string[] | undefined;
  readonly pins: readonly LockedPin[];
  readonly pinsByRepository: ReadonlyMap<string, readonly LockedPin[]>;
  readonly listedKeys: ReadonlySet<string>;
  /** The first use of each lockfile key. */
  readonly usesByKey: ReadonlyMap<string, ActionRef>;
}

type Check = (context: WorkflowContext) => readonly Issue[];

export function repositoryOf(action: ActionRef): string {
  return `${action.owner}/${action.repo}`.toLowerCase();
}

/** The commit locked for a key. Empty when it has no entry. */
export function lockedSha(lockfile: Lockfile, key: string): string {
  return splitCommit(lockfile.dependencies.get(key)?.commit ?? '').hex;
}

/** Describes a finding about a lockfile entry that a workflow uses. */
export function useIssue(
  finding: Omit<Finding, 'dependency'>,
  { owner, repo, ref }: ActionRef,
  sha: string,
): Issue {
  const action = { owner, repo, path: '', ref };
  const dependency = `${owner}/${repo}@${ref}`;
  return { finding: { ...finding, dependency }, entryKey: keyOfAction(action), sha, action };
}

const checkUntracked: Check = ({ workflow, listed }) =>
  listed || workflow.actions.length
    ? []
    : [
        {
          finding: {
            category: Category.NotPinned,
            severity: 'error',
            workflow: workflow.path,
            detail: 'workflow has no lockfile entry',
            remediation: 'run `gh actions-lock` to add it',
          },
        },
      ];

// The backend looks a full SHA up by its own key, so a SHA that is locked only
// under its tag is still missing. Other refs are left to checkRefChanged.
const checkNotPinned: Check = ({ workflow, listedKeys, pinsByRepository }) =>
  workflow.actions
    .filter(
      (action) =>
        !listedKeys.has(keyOfAction(action)) &&
        (isFullSha(action.ref) || !pinsByRepository.has(repositoryOf(action))),
    )
    .map((action) => {
      const path = action.path && `/${action.path}`;
      return {
        finding: {
          category: Category.NotPinned,
          severity: 'error',
          workflow: workflow.path,
          dependency: formatAction(action),
          detail: `used in workflow but not pinned in lockfile (${repositoryOf(action)}${path}@${action.ref})`,
          remediation: 'pin with `gh actions-lock`',
        },
        action,
        isTracked: pinsByRepository.has(repositoryOf(action)),
      };
    });

const checkOwnShaRef: Check = ({ workflow, lockfile, listed = [], usesByKey }) =>
  listed.flatMap((key) => {
    const pin = parsePin(key);
    const entry = lockfile.dependencies.get(key);
    const action = usesByKey.get(key);
    if (!pin || !entry || !action || !recordsOwnSha(pin, entry.ref)) {
      return [];
    }
    const finding = {
      category: Category.NotPinned,
      severity: 'error',
      workflow: workflow.path,
      detail: `lock entry for ${key} records ref ${shortSha(entry.ref)}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
      remediation: 'run `gh actions-lock` to record the tag or branch this commit came from',
    } as const;
    const issue = useIssue(finding, action, splitCommit(entry.commit).hex);
    return [{ ...issue, isTracked: true, needsNewEntry: true }];
  });

/**
 * Leaves out each action that a `$/…` action also uses. Other repositories can
 * run such an action without this lockfile, so a SHA there is its only pin.
 */
export function rewritableActions(workflow: WorkflowUse): readonly ActionRef[] {
  const held = new Set(
    workflow.selfRepositoryActions.map((action) =>
      isFullSha(action.ref) ? action.ref : keyOfAction(action),
    ),
  );
  return workflow.actions.filter(
    (action) => !held.has(action.ref) && !held.has(keyOfAction(action)),
  );
}

const checkShaAsRef: Check = ({ workflow, lockfile, listedKeys }) =>
  rewritableActions(workflow)
    .filter((action) => isFullSha(action.ref))
    .map((action) =>
      useIssue(
        {
          category: Category.ShaAsRef,
          severity: 'warning',
          workflow: workflow.path,
          detail: 'pinned to a bare SHA without a symbolic ref — weakens supply-chain traceability',
          remediation: `pin to a tag instead: https://github.com/${repositoryOf(action)}/releases`,
        },
        action,
        (listedKeys.has(keyOfAction(action)) && lockedSha(lockfile, keyOfAction(action))) ||
          action.ref,
      ),
    );

const checkRefChanged: Check = ({ workflow, lockfile, pinsByRepository }) =>
  workflow.actions.flatMap((action) => {
    const candidates = pinsByRepository.get(repositoryOf(action)) ?? [];
    const [first] = candidates;
    if (!first || isFullSha(action.ref) || candidates.some(({ ref }) => ref === action.ref)) {
      return [];
    }
    const finding = {
      category: Category.RefChanged,
      severity: 'error',
      workflow: workflow.path,
      detail: `workflow uses ref ${quote(action.ref)} but lockfile pins ${quote(first.ref)}`,
      remediation: 're-run `gh actions-lock` to refresh the lockfile, or revert the uses: line',
    } as const;
    return [useIssue(finding, action, lockedSha(lockfile, first.key))];
  });

const checkStale: Check = ({ workflow, lockfile, pins, usesByKey }) =>
  pins
    .filter(({ key }) => !usesByKey.has(key))
    .map(({ key }) => ({
      finding: {
        category: Category.Stale,
        severity: 'error',
        workflow: workflow.path,
        dependency: key,
        detail: `lockfile pins ${key} but no uses: in this workflow references it`,
        remediation: 'run `gh actions-lock` to prune the unused entry',
      },
      entryKey: key,
      sha: lockedSha(lockfile, key),
    }));

interface Edge {
  readonly parent: string | undefined;
  readonly child: string;
}

/** Follows recorded `uses:` from the roots to every key that has no entry. */
export function findMissingEntries(
  dependencies: ReadonlyMap<string, LockedAction>,
  roots: readonly string[],
): readonly Edge[] {
  const missing: Edge[] = [];
  const visited = new Set<string>();
  const stack: Edge[] = roots.toReversed().map((child) => ({ parent: undefined, child }));
  for (let edge = stack.pop(); edge; edge = stack.pop()) {
    const { child } = edge;
    if (visited.has(child)) {
      continue;
    }
    visited.add(child);
    const entry = dependencies.get(child);
    if (!entry) {
      missing.push(edge);
      continue;
    }
    stack.push(...entry.uses.toReversed().map((use) => ({ parent: child, child: use })));
  }
  return missing;
}

const checkGraph: Check = ({ workflow, lockfile, pins, usesByKey }) => {
  const roots = pins.map(({ key }) => key).filter((key) => usesByKey.has(key));
  return findMissingEntries(lockfile.dependencies, roots).map(({ parent, child }) => {
    const key = parent ?? child;
    return {
      finding: {
        category: Category.IncompleteLockfile,
        severity: 'error',
        workflow: workflow.path,
        dependency: key,
        detail: `lock graph is incomplete: ${parent ?? 'the workflow'} uses ${child}, which has no dependencies entry`,
        remediation: "run `gh actions-lock --relock` to rebuild the workflow's lock graph",
      },
      entryKey: key,
      sha: lockedSha(lockfile, key),
    };
  });
};

const CHECKS: readonly Check[] = [
  checkUntracked,
  checkNotPinned,
  checkOwnShaRef,
  checkShaAsRef,
  checkRefChanged,
  checkStale,
  checkGraph,
];

/** Compares one workflow with the lockfile. */
export function checkWorkflow(workflow: WorkflowUse, lockfile: Lockfile): readonly Issue[] {
  const listed = lockfile.workflows.get(workflow.path);
  const pins = (listed ?? []).flatMap((key) => {
    const pin = parsePin(key);
    return pin
      ? [{ key: formatPin(pin), repository: `${pin.owner}/${pin.repo}`, ref: pin.ref }]
      : [];
  });
  const context: WorkflowContext = {
    workflow,
    lockfile,
    listed,
    pins,
    pinsByRepository: Map.groupBy(pins, ({ repository }) => repository),
    listedKeys: new Set(pins.map(({ key }) => key)),
    // Reversed, so that the first of several uses is the one that stays.
    usesByKey: new Map(
      workflow.actions.toReversed().map((action) => [keyOfAction(action), action] as const),
    ),
  };
  return CHECKS.flatMap((check) => check(context));
}

/** What contains a `./…` value, when that is not the workflow itself. */
export interface LocalUseParent {
  /** The `$/…` action or the remote action, `owner/repo@ref`. */
  readonly name: string;
  /** The action file, when it is in this repository. */
  readonly file?: string;
}

const LOCAL_FIXES = {
  workflow:
    "Pass --migrate-local-actions to lock this repo's copy as $/, or --ignore-local-actions to keep ./.",
  remote: 'Pass --ignore-local-actions to keep ./.',
} as const;

/** Reports a `./…` action, which runs whatever the workspace then holds. */
export function localActionFinding(
  workflow: string,
  path: string,
  parent: LocalUseParent | undefined,
  isBlocking: boolean,
): Finding {
  const common = {
    category: Category.LocalAction,
    workflow,
    ...(parent && { parent: parent.name }),
  } as const;
  if (!isBlocking) {
    return {
      ...common,
      severity: 'warning',
      detail: `cannot follow workspace-local action ${path}${parent ? ` used by ${parent.name}` : ''}`,
    };
  }
  const container = parent && (parent.file ?? parent.name);
  const fix = parent?.file
    ? `Change it to $/${path.slice('./'.length)} in ${parent.file}, or pass --ignore-local-actions to keep ./.`
    : LOCAL_FIXES[parent ? 'remote' : 'workflow'];
  return {
    ...common,
    severity: 'error',
    detail: `${path}${container ? ` (in ${container})` : ''} runs whatever is in the workspace, so the lockfile can't cover it or the actions it uses; they'll fail when the lockfile is enforced. ${fix}`,
  };
}

/** Adds `value` under `key`, for each pair, and sorts each list. */
function groupSorted(pairs: readonly (readonly [string, string])[]): ReadonlyMap<string, string[]> {
  const groups = Map.groupBy(pairs, ([key]) => key);
  return new Map([...groups].map(([key, group]) => [key, sorted(group.map(([, value]) => value))]));
}

/**
 * Reports entries that record their own SHA as their ref and that no workflow
 * finding reports, such as one that only another entry uses.
 */
export function checkUnreportedOwnShaEntries(
  lockfile: Lockfile,
  reported: ReadonlySet<string>,
): readonly Finding[] {
  const workflowsByKey = groupSorted(
    [...lockfile.workflows].flatMap(([path, keys]) => keys.map((key) => [key, path] as const)),
  );
  const parentsByKey = groupSorted(
    [...lockfile.dependencies].flatMap(([parent, { uses }]) =>
      uses.map((key) => [key, parent] as const),
    ),
  );
  return sorted(lockfile.dependencies.keys()).flatMap((key) => {
    const pin = parsePin(key);
    const entry = lockfile.dependencies.get(key);
    if (!pin || !entry || !recordsOwnSha(pin, entry.ref) || reported.has(key)) {
      return [];
    }
    const workflow = workflowsByKey.get(key)?.[0];
    const parent = parentsByKey.get(key)?.[0];
    const { where, remediation } = locateEntry(workflow, parent);
    return [
      {
        category: Category.NotPinned,
        severity: 'error',
        ...(workflow && { workflow }),
        ...(!workflow && parent && { parent }),
        dependency: key,
        detail: `lock entry for ${key}, ${where}, records ref ${shortSha(pin.ref)}, a commit SHA rather than the tag or branch it was taken from; the Actions backend rejects this pin`,
        remediation,
      },
    ];
  });
}

const RERECORD =
  'run `gh actions-lock` without workflow paths to record the tag or branch this commit came from';

function locateEntry(
  workflow: string | undefined,
  parent: string | undefined,
): { readonly where: string; readonly remediation: string } {
  if (workflow) {
    return { where: `in ${workflow}`, remediation: RERECORD };
  }
  return parent
    ? {
        where: `used by ${parent}`,
        remediation: `${RERECORD}; if none contains it, upgrade or replace ${parent}`,
      }
    : { where: 'used by no workflow', remediation: 'run `gh actions-lock` to drop it' };
}
