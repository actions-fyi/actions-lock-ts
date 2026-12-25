import type { NestedLocalUse } from './action-scan.ts';
import type { LockedAction, Lockfile } from './lockfile.ts';
import { canonicalRef, formatPin, parsePin, pinKey, recordsOwnSha } from './pin.ts';
import { isFullSha, quote, shortSha, sorted } from './text.ts';
import { formatAction, type ActionRef } from './uses.ts';

/** What a finding is about. The names are the ones `gh actions-lock` reports. */
export const Category = {
  /** An action, or a whole workflow, has no lockfile entry. */
  NotPinned: 'not-pinned',
  /** A workflow file could not be read. */
  InvalidWorkflow: 'invalid-workflow',
  /** An action is pinned to a commit without naming a tag or branch. */
  ShaAsRef: 'sha-as-ref',
  /** The workflow names another ref than the lockfile. */
  RefChanged: 'ref-changed',
  /** The lockfile pins an action the workflow does not use. */
  Stale: 'stale',
  /** A `./…` action, which a lockfile can't cover. */
  LocalAction: 'local-action',
  /** A `$/…` value that carries a ref or can't be followed. */
  InvalidSelfRepositoryRef: 'invalid-self-repository-ref',
  /** An entry uses an action that has no entry of its own. */
  IncompleteLockfile: 'incomplete-lockfile',
} as const;
export type Category = (typeof Category)[keyof typeof Category];

/** Only an `error` makes a report invalid. */
export type Severity = 'ok' | 'info' | 'warning' | 'error';

export interface Finding {
  readonly category: Category;
  readonly severity: Severity;
  /** The workflow's path. Absent when the finding is about the lockfile. */
  readonly workflow?: string;
  /** The action concerned, `owner/repo[/path]@ref`. */
  readonly dependency?: string;
  readonly detail: string;
  readonly remediation?: string;
}

/** A finding, with the lockfile entry it already reports when there is one. */
export interface EntryFinding {
  readonly finding: Finding;
  readonly entryKey?: string;
}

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

type Check = (context: WorkflowContext) => readonly EntryFinding[];

function repositoryOf(action: ActionRef): string {
  return `${action.owner}/${action.repo}`.toLowerCase();
}

function keyOf(action: ActionRef): string {
  return pinKey(action.owner, action.repo, canonicalRef(action.ref));
}

/** Describes a finding about a lockfile entry rather than only about a use. */
function entryFinding(
  finding: Omit<Finding, 'dependency'>,
  repository: string,
  ref: string,
): EntryFinding {
  const dependency = `${repository}@${ref}`;
  return { finding: { ...finding, dependency }, entryKey: `${repository.toLowerCase()}@${ref}` };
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
        !listedKeys.has(keyOf(action)) &&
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
    return [entryFinding(finding, `${action.owner}/${action.repo}`, pin.ref)];
  });

/**
 * Leaves out each action that a `$/…` action also uses. Other repositories can
 * run such an action without this lockfile, so a SHA there is its only pin.
 */
function rewritableActions(workflow: WorkflowUse): readonly ActionRef[] {
  const held = new Set(
    workflow.selfRepositoryActions.map((action) =>
      isFullSha(action.ref) ? action.ref : keyOf(action),
    ),
  );
  return workflow.actions.filter((action) => !held.has(action.ref) && !held.has(keyOf(action)));
}

const checkShaAsRef: Check = ({ workflow }) =>
  rewritableActions(workflow)
    .filter((action) => isFullSha(action.ref))
    .map((action) =>
      entryFinding(
        {
          category: Category.ShaAsRef,
          severity: 'warning',
          workflow: workflow.path,
          detail: 'pinned to a bare SHA without a symbolic ref — weakens supply-chain traceability',
          remediation: `pin to a tag instead: https://github.com/${repositoryOf(action)}/releases`,
        },
        `${action.owner}/${action.repo}`,
        action.ref,
      ),
    );

const checkRefChanged: Check = ({ workflow, pinsByRepository }) =>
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
    return [entryFinding(finding, `${action.owner}/${action.repo}`, action.ref)];
  });

const checkStale: Check = ({ workflow, pins, usesByKey }) =>
  pins
    .filter(({ key }) => !usesByKey.has(key))
    .map(({ key, repository, ref }) =>
      entryFinding(
        {
          category: Category.Stale,
          severity: 'error',
          workflow: workflow.path,
          detail: `lockfile pins ${key} but no uses: in this workflow references it`,
          remediation: 'run `gh actions-lock` to prune the unused entry',
        },
        repository,
        ref,
      ),
    );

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
export function checkWorkflow(workflow: WorkflowUse, lockfile: Lockfile): readonly EntryFinding[] {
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
      workflow.actions.toReversed().map((action) => [keyOf(action), action] as const),
    ),
  };
  return CHECKS.flatMap((check) => check(context));
}

/** Reports a `./…` action, which runs whatever the workspace then holds. */
export function localActionFinding(
  workflow: string,
  path: string,
  nested: NestedLocalUse | undefined,
  usesRemoteActions: boolean,
): Finding {
  const common = { category: Category.LocalAction, workflow } as const;
  if (!usesRemoteActions) {
    const parent = nested ? ` used by ${nested.parent}` : '';
    return {
      ...common,
      severity: 'warning',
      detail: `cannot follow workspace-local action ${path}${parent}`,
    };
  }
  const subject = nested ? `${path} (in ${nested.file})` : path;
  const fix = nested
    ? `Change it to $/${path.slice('./'.length)} in ${nested.file}, or pass --ignore-local-actions to keep ./.`
    : "Pass --migrate-local-actions to lock this repo's copy as $/, or --ignore-local-actions to keep ./.";
  return {
    ...common,
    severity: 'error',
    detail: `${subject} runs whatever is in the workspace, so the lockfile can't cover it or the actions it uses; they'll fail when the lockfile is enforced. ${fix}`,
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
    const { where, remediation } = locateEntry(workflow, parentsByKey.get(key)?.[0]);
    return [
      {
        category: Category.NotPinned,
        severity: 'error',
        ...(workflow && { workflow }),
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
