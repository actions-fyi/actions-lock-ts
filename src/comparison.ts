import { actionFileKey } from './action-scan.ts';
import { repositoryOf } from './checks.ts';
import { isUnreadable } from './diagnose.ts';
import { keyOfAction } from './issue.ts';
import { LockState } from './lock-state.ts';
import type { LockedAction, Lockfile } from './lockfile.ts';
import { parsePin, pinRepository } from './pin.ts';
import type { LocalUse, ScannedWorkflow } from './scan.ts';
import { sorted } from './text.ts';
import type { ActionRef } from './uses.ts';

/** The workflows and the lockfile of one version of a repository. */
export interface Version {
  readonly workflows: ReadonlyMap<string, ScannedWorkflow>;
  readonly lockfile: Lockfile;
}

/** A workflow of the head, split into what the head changed and the rest. */
export interface WorkflowChange {
  /** What the head added or changed. Undefined when there is nothing to lock. */
  readonly changed?: ScannedWorkflow;
  /**
   * What the head added to a workflow that stays out of the lockfile, so that
   * nothing will lock it.
   */
  readonly unlocked?: ScannedWorkflow;
  /** What was the same in the base. Undefined for a new workflow. */
  readonly unchanged?: ScannedWorkflow;
  /** Pins to look at with `changed`: its own, and those it no longer needs. */
  readonly examined: readonly string[];
  /** Pins that stay as they are. */
  readonly kept: readonly string[];
  /** The part of `kept` that the workflow doesn't use, as in the base. */
  readonly unused: readonly string[];
  /** Whether the lockfile lists the workflow, once dropped pins are back. */
  readonly isListed: boolean;
}

/** What the head changed, seen from the base. */
export interface Comparison {
  readonly workflows: ReadonlyMap<string, WorkflowChange>;
  /** Pins of workflows that neither version has. */
  readonly leftovers: ReadonlyMap<string, readonly string[]>;
  /** The entries of both versions. The head's win, for it may have moved them. */
  readonly dependencies: ReadonlyMap<string, LockedAction>;
  /**
   * Entries at an unmoved commit whose recorded uses may be incomplete, because
   * the head uses another folder of them or dropped some.
   */
  readonly unread: ReadonlySet<string>;
}

type Entries = ReadonlyMap<string, LockedAction>;

function describeEntry({ hostname, ref, commit, ownerId, repoId, uses }: LockedAction): string {
  return JSON.stringify([hostname, ref, commit, ownerId, repoId, sorted(uses)]);
}

/** The folders of actions that a version's workflows name, by lockfile key. */
function foldersByKey({ workflows }: Version): ReadonlyMap<string, ReadonlySet<string>> {
  const actions = [...workflows.values()].flatMap((workflow) => workflow.actions);
  return new Map(
    [...Map.groupBy(actions, keyOfAction)].map(([key, group]) => [
      key,
      new Set(group.map(actionFileKey)),
    ]),
  );
}

function parentsByKey(entries: Entries): ReadonlyMap<string, readonly string[]> {
  const pairs = [...entries].flatMap(([parent, { uses }]) =>
    uses.map((child) => [child, parent] as const),
  );
  return new Map(
    [...Map.groupBy(pairs, ([child]) => child)].map(([child, group]) => [
      child,
      group.map(([, parent]) => parent),
    ]),
  );
}

function hasFewerUses(entry: LockedAction | undefined, old: LockedAction | undefined): boolean {
  return Boolean(old?.uses.some((use) => !entry?.uses.includes(use)));
}

/**
 * Puts back the uses that the head dropped from an entry it didn't move. One
 * commit always uses the same actions, so they can only have become fewer when
 * one of its folders isn't used any more.
 */
function restoreUses(base: Version, head: Version): Entries {
  const before = foldersByKey(base);
  const after = foldersByKey(head);
  const parents = parentsByKey(base.lockfile.dependencies);
  const { dependencies } = head.lockfile;
  const isUsedAsBefore = (key: string): boolean =>
    [...(before.get(key) ?? [])].every((folder) => after.get(key)?.has(folder)) &&
    (parents.get(key) ?? []).every(
      (parent) =>
        dependencies.get(parent)?.commit === base.lockfile.dependencies.get(parent)?.commit,
    );
  return new Map(
    [...dependencies].map(([key, entry]) => {
      const old = base.lockfile.dependencies.get(key);
      return old?.commit === entry.commit && hasFewerUses(entry, old) && isUsedAsBefore(key)
        ? [key, { ...entry, uses: sorted(new Set([...entry.uses, ...old.uses])) }]
        : [key, entry];
    }),
  );
}

function repositoryOfKey(key: string): string {
  const pin = parsePin(key);
  return pin ? pinRepository(pin) : '';
}

/**
 * Adds the base's entries to the head's. Those that no workflow lists are only
 * there to be used again, so they must not contradict the head.
 */
function mergeEntries(
  base: Entries,
  head: Entries,
  workflows: Lockfile['workflows'],
): ReadonlyMap<string, LockedAction> {
  const all = new Map([...base, ...head]);
  const state = new LockState({ workflows, dependencies: all });
  const listed = new Set(
    [...workflows.keys()].flatMap((path) => state.closure(path)).map(({ key }) => key),
  );
  const headIds = new Map([...head].map(([key, { repoId }]) => [repositoryOfKey(key), repoId]));
  return new Map(
    [...all].filter(([key, { hostname, repoId }]) => {
      const known = headIds.get(repositoryOfKey(key)) ?? repoId;
      return head.has(key) || listed.has(key) || (!hostname && known === repoId);
    }),
  );
}

/** The given keys, and those of all entries that lead to them. */
export function withParents(entries: Entries, keys: Iterable<string>): ReadonlySet<string> {
  const parents = parentsByKey(entries);
  const found = new Set(keys);
  // A set also visits what is added to it on the way.
  for (const key of found) {
    parents.get(key)?.forEach((parent) => found.add(parent));
  }
  return found;
}

/** The keys of entries that differ from the base, or that use one that does. */
export function changedEntries(base: Entries, merged: Entries): ReadonlySet<string> {
  const changed = [...merged].flatMap(([key, entry]) => {
    const old = base.get(key);
    return old && describeEntry(old) === describeEntry(entry) ? [] : [key];
  });
  return withParents(merged, changed);
}

function without<TValue>(values: readonly TValue[], others: readonly TValue[]): readonly TValue[] {
  const known = new Set(others.map((value) => JSON.stringify(value)));
  return values.filter((value) => !known.has(JSON.stringify(value)));
}

/** The part of a workflow that concerns the actions that `isPart` accepts. */
export function selectActions(
  workflow: ScannedWorkflow,
  isPart: (action: ActionRef) => boolean,
): ScannedWorkflow {
  return {
    ...workflow,
    actions: workflow.actions.filter(isPart),
    ownActions: workflow.ownActions.filter(isPart),
    selfRepositoryActions: workflow.selfRepositoryActions.filter(isPart),
    rewritableActions: workflow.rewritableActions.filter(isPart),
  };
}

type Extras = Pick<
  ScannedWorkflow,
  'localUses' | 'versionedSelfRepositoryUses' | 'selfRepositoryErrors' | 'images'
>;

/** The `./…` actions that are new, or that use an action they didn't use before. */
function newLocalUses(uses: readonly LocalUse[], others: readonly LocalUse[]): readonly LocalUse[] {
  const name = ({ path, parent }: LocalUse): string => JSON.stringify([path, parent]);
  const known = new Map(others.map((use) => [name(use), new Set(use.remoteActions)]));
  return uses.filter((use) => {
    const before = known.get(name(use));
    return !before || use.remoteActions.some((action) => !before.has(action));
  });
}

/** What else a workflow has that `other` doesn't. */
function newExtras(workflow: ScannedWorkflow, other: Extras): Extras {
  return {
    localUses: newLocalUses(workflow.localUses, other.localUses),
    versionedSelfRepositoryUses: without(
      workflow.versionedSelfRepositoryUses,
      other.versionedSelfRepositoryUses,
    ),
    selfRepositoryErrors: without(workflow.selfRepositoryErrors, other.selfRepositoryErrors),
    images: without(workflow.images, other.images),
  };
}

/** What `newExtras` left out. */
function otherExtras(workflow: ScannedWorkflow, extras: Extras): Extras {
  return {
    ...newExtras(workflow, extras),
    localUses: without(workflow.localUses, extras.localUses),
  };
}

const NO_EXTRAS: Extras = {
  localUses: [],
  versionedSelfRepositoryUses: [],
  selfRepositoryErrors: [],
  images: [],
};

function hasContent(workflow: ScannedWorkflow): boolean {
  const { actions, localUses, versionedSelfRepositoryUses, selfRepositoryErrors, images } =
    workflow;
  return [actions, localUses, versionedSelfRepositoryUses, selfRepositoryErrors, images].some(
    ({ length }) => length,
  );
}

interface CompareContext {
  readonly base: Version;
  readonly head: Version;
  readonly workflows: Lockfile['workflows'];
  readonly changedKeys: ReadonlySet<string>;
}

/** The pins a head workflow lists, with those it dropped but still needs. */
function restoredList(
  { base, head }: Pick<CompareContext, 'base' | 'head'>,
  workflow: ScannedWorkflow,
  canLeave: boolean,
): readonly string[] | undefined {
  const own = head.lockfile.workflows.get(workflow.path);
  const before = base.lockfile.workflows.get(workflow.path);
  if (!before || (!own && canLeave)) {
    return own;
  }
  const used = new Set(workflow.actions.map(keyOfAction));
  // What an unreadable workflow uses is unknown, so nothing it had may go.
  const needed = before.filter((key) => isUnreadable(workflow) || used.has(key));
  return [...new Set([...(own ?? []), ...needed])];
}

function compareWorkflow(
  { base, workflows, changedKeys }: CompareContext,
  workflow: ScannedWorkflow,
): WorkflowChange {
  const { path } = workflow;
  const before = base.workflows.get(path);
  const list = workflows.get(path);
  const pins = list ?? [];
  const isListed = Boolean(list);
  const used = new Set(workflow.actions.map(keyOfAction));
  // Nobody can tell whether such a workflow uses the entries that changed.
  const hidesChange =
    isUnreadable(workflow) && pins.some((key) => changedKeys.has(key) && !used.has(key));
  if (hidesChange || workflow.loadError !== undefined) {
    // Nobody can tell either what an edit to such a workflow added.
    const isOlder =
      !hidesChange && before?.loadError !== undefined && before.text === workflow.text;
    const part = isOlder ? { unchanged: workflow } : { changed: workflow };
    return { ...part, examined: [], kept: pins, unused: [], isListed };
  }

  const listed = new Set(pins);
  const listedBefore = new Set(base.lockfile.workflows.get(path));
  const foldersBefore = new Set(before?.actions.map(actionFileKey));
  const keysBefore = new Set(before?.actions.map(keyOfAction));
  const changedUses = new Set(
    workflow.actions
      .filter((action) => {
        const key = keyOfAction(action);
        return (
          !foldersBefore.has(actionFileKey(action)) ||
          listed.has(key) !== listedBefore.has(key) ||
          (listed.has(key) && changedKeys.has(key))
        );
      })
      .map(keyOfAction),
  );
  const isChanged = (action: ActionRef): boolean => changedUses.has(keyOfAction(action));
  const extras = newExtras(workflow, before ?? NO_EXTRAS);

  // A workflow is locked as a whole or not at all: with only some of its
  // actions in the lockfile it would stop working.
  const wasUntracked = before && !isListed && !base.lockfile.workflows.has(path);
  if (wasUntracked && !(workflow.actions.length && workflow.actions.every(isChanged))) {
    const isNew = (action: ActionRef): boolean => !foldersBefore.has(actionFileKey(action));
    const added = { ...selectActions(workflow, isNew), ...extras };
    return {
      ...(hasContent(added) && { unlocked: added }),
      unchanged: {
        ...selectActions(workflow, (action) => !isNew(action)),
        ...otherExtras(workflow, extras),
      },
      examined: [],
      kept: [],
      unused: [],
      isListed,
    };
  }

  const touched = new Set([
    ...workflow.actions.filter((action) => !keysBefore.has(keyOfAction(action))).map(repositoryOf),
    ...(before?.actions ?? []).filter((action) => !used.has(keyOfAction(action))).map(repositoryOf),
  ]);
  const isKept = (key: string): boolean =>
    used.has(key)
      ? !changedUses.has(key)
      : // An older leftover, unless the head changes the action it was for.
        before !== undefined &&
        listedBefore.has(key) &&
        !keysBefore.has(key) &&
        !touched.has(repositoryOfKey(key));

  const selected = selectActions(workflow, isChanged);
  const changed = {
    ...selected,
    ...extras,
    // Neither a line from before nor a version that the head has locked changes.
    rewritableActions: selected.rewritableActions.filter((action) => {
      const key = keyOfAction(action);
      return !keysBefore.has(key) && !listed.has(key);
    }),
  };
  const kept = pins.filter(isKept);
  const isNewlyListed = !isListed && !workflow.actions.length;
  return {
    ...((hasContent(changed) || isNewlyListed) && { changed }),
    ...(before && {
      unchanged: {
        ...selectActions(workflow, (action) => !isChanged(action)),
        ...otherExtras(workflow, extras),
      },
    }),
    examined: pins.filter((key) => !isKept(key)),
    kept,
    unused: isUnreadable(workflow) ? [] : kept.filter((key) => !used.has(key)),
    isListed,
  };
}

/**
 * Finds what the head changed about the actions of a repository.
 *
 * @param canLeave Whether a workflow may leave the lockfile on purpose.
 */
export function compareVersions(base: Version, head: Version, canLeave: boolean): Comparison {
  const restored = [...head.workflows.values()].flatMap((workflow) => {
    const list = restoredList({ base, head }, workflow, canLeave);
    return list ? [[workflow.path, list] as const] : [];
  });
  const leftovers = [...head.lockfile.workflows].filter(
    ([path]) =>
      !head.workflows.has(path) && !base.workflows.has(path) && base.lockfile.workflows.has(path),
  );
  const workflows = new Map([...restored, ...leftovers]);
  const old = base.lockfile.dependencies;
  const dependencies = mergeEntries(old, restoreUses(base, head), workflows);
  const changedKeys = changedEntries(old, dependencies);

  const foldersBefore = foldersByKey(base);
  const unread = [...foldersByKey(head)].flatMap(([key, folders]) => {
    const entry = dependencies.get(key);
    const before = old.get(key);
    const isIncomplete = changedKeys.has(key)
      ? before?.commit === entry?.commit && hasFewerUses(entry, before)
      : [...folders].some((folder) => !foldersBefore.get(key)?.has(folder));
    return entry && isIncomplete ? [key] : [];
  });
  const context = { base, head, workflows, changedKeys };
  return {
    workflows: new Map(
      [...head.workflows].map(([path, workflow]) => [path, compareWorkflow(context, workflow)]),
    ),
    leftovers: new Map(leftovers),
    dependencies,
    unread: new Set(unread),
  };
}
