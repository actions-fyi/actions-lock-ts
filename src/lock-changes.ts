import type { RepoFiles } from './action-scan.ts';
import {
  changedEntries,
  compareVersions,
  selectActions,
  withParents,
  type Comparison,
  type Version,
} from './comparison.ts';
import { GitHub } from './github.ts';
import { attempt, LookupError, type GitHubClient } from './github-client.ts';
import { Category, isError, keyOfAction, type Finding } from './issue.ts';
import { lockWorkflows, migrate, type LockOptions, type LockResult } from './lock.ts';
import { LockState } from './lock-state.ts';
import {
  homeHostOf,
  LOCKFILE_PATH,
  LockfileError,
  parseLockfile,
  type Lockfile,
} from './lockfile.ts';
import { serializeLockfile } from './lockfile-writer.ts';
import { parsePin, pinRepository, splitCommit } from './pin.ts';
import { selfRepositoryIssues, WorkflowReader, type ScannedWorkflow } from './scan.ts';
import { isFullSha, shortSha } from './text.ts';
import { formatAction, type ActionRef } from './uses.ts';
import {
  localActionIssues,
  ownShaFindings,
  readLockfile,
  toReport,
  verifyWorkflow,
} from './verify-local.ts';
import { refuseIssue } from './verify.ts';

/** `relock` and `acceptMoved` are missing: they change pins for another reason. */
export type ChangeOptions = Omit<LockOptions, 'paths' | 'relock' | 'acceptMoved'>;

export interface ChangeResult extends LockResult {
  /**
   * Errors that the head didn't cause. They are found without asking GitHub,
   * don't make the result invalid, and stay as they are.
   */
  readonly older: readonly Finding[];
}

const EMPTY: Lockfile = { workflows: new Map(), dependencies: new Map() };

/**
 * Names the part of a workflow's pins that a run must not touch. It can't be
 * the path of a workflow, which ends in `.yml` or `.yaml`.
 */
function keptName(path: string): string {
  return `${path} (unchanged)`;
}

function byPath(workflows: readonly ScannedWorkflow[]): ReadonlyMap<string, ScannedWorkflow> {
  return new Map(workflows.map((workflow) => [workflow.path, workflow]));
}

/** The base's lockfile. One that can't be used holds no reviewed pins. */
async function readBaseLockfile(files: RepoFiles, options: ChangeOptions): Promise<Lockfile> {
  try {
    return await readLockfile(files, options);
  } catch (error) {
    if (error instanceof LockfileError) {
      return EMPTY;
    }
    throw error;
  }
}

function ownLocalPaths(workflow: ScannedWorkflow | undefined): ReadonlySet<string> {
  return new Set(workflow?.localUses.filter(({ parent }) => !parent).map(({ path }) => path) ?? []);
}

/** A tag or branch that names another commit than the head's entry for it. */
interface OutdatedPin {
  readonly commit: string;
  /** What the ref names now. Empty when GitHub did not say. */
  readonly current: string;
}

/**
 * Finds the entries that the head added or moved, but not to the commit that
 * their tag or branch names now. A commit that was never in the ref's history
 * is left to the check of every pin, which rejects it.
 */
async function findOutdated(
  github: GitHub,
  base: Lockfile,
  { dependencies }: Comparison,
  homeHost: string,
): Promise<ReadonlyMap<string, OutdatedPin>> {
  const pins = [...dependencies].flatMap(([key, { commit, hostname = homeHost }]) => {
    const pin = parsePin(key);
    const isReviewed = base.dependencies.get(key)?.commit.toLowerCase() === commit.toLowerCase();
    // A commit SHA in `uses:` says itself what runs, so it can't be outdated.
    return !pin || isFullSha(pin.ref) || isReviewed || hostname !== homeHost
      ? []
      : [{ key, repository: pinRepository(pin), sha: splitCommit(commit).hex, ref: pin.ref }];
  });
  const states = await github.checkPins(pins);
  const found = await Promise.all(
    pins.map(async ({ key, repository, sha }, index) => {
      const state = states[index];
      if (state?.status !== 'found') {
        // Without an answer the pin is not trusted, so the run asks again.
        return state?.status === 'failed' ? [[key, { commit: sha, current: '' }] as const] : [];
      }
      const { hasCommit, refCommit: current } = state.facts;
      if (!hasCommit || !current || current.toLowerCase() === sha.toLowerCase()) {
        return [];
      }
      const isInHistory = await attempt(github.contains(repository, sha, current));
      return isInHistory instanceof LookupError || isInHistory
        ? [[key, { commit: sha, current }] as const]
        : [];
    }),
  );
  return new Map(found.flat());
}

/** Points out the outdated pins. They are errors as long as they are in use. */
function outdatedPins(
  outdated: ReadonlyMap<string, OutdatedPin>,
  lockfile: Lockfile,
): readonly Finding[] {
  const used = usedEntries(lockfile);
  return [...outdated].flatMap(([dependency, { commit, current }]) => {
    const entry = used.get(dependency);
    if (!entry || !current) {
      return [];
    }
    const isReplaced = splitCommit(entry.commit).hex.toLowerCase() !== commit.toLowerCase();
    return [
      {
        category: Category.PinOutdated,
        severity: isReplaced ? 'warning' : 'error',
        dependency,
        detail: `${dependency} was locked to ${shortSha(commit)}, but its tag or branch names ${shortSha(current)} now`,
        remediation: 'lock a new or changed pin to the current commit',
      } as const,
    ];
  });
}

/** Reports what the head added to workflows that the lockfile leaves out. */
function unlockedIssues(
  { workflows }: Comparison,
  { ignoreLocalActions = false, onboard = true }: ChangeOptions,
): readonly Finding[] {
  const issues = [...workflows].flatMap(([workflow, { unlocked }]) =>
    unlocked
      ? [
          ...selfRepositoryIssues(unlocked),
          ...localActionIssues(unlocked, ignoreLocalActions),
          ...unlocked.actions.map((action) => {
            const issue = {
              finding: {
                category: Category.NotPinned,
                severity: 'error',
                workflow,
                dependency: formatAction(action),
                detail: `${formatAction(action)} is new here, but the lockfile leaves this workflow out, so nothing locks the action`,
                remediation: `run \`gh actions-lock ${workflow}\` to lock the whole workflow, or leave the action out`,
              },
              action,
            } as const;
            return onboard ? issue : refuseIssue(issue);
          }),
        ]
      : [],
  );
  return issues.map(({ finding }) => finding);
}

/**
 * The lockfile for a run, in which the pins that must stay have their own list.
 * `renewed` are entries that the run must not take as they are.
 */
function splitLockfile(
  { workflows, leftovers, dependencies }: Comparison,
  renewed: ReadonlySet<string>,
): Lockfile {
  const lists = [...workflows].flatMap(([path, { changed, examined, kept, isListed }]) => {
    if (!changed) {
      return isListed ? [[path, kept] as const] : [];
    }
    const used = new Set(changed.actions.map(keyOfAction));
    // An action without a pin is looked up, so one to read again gets none.
    const known = examined.filter((key) => !(renewed.has(key) && used.has(key)));
    return [
      ...(isListed ? [[path, known] as const] : []),
      ...(kept.length ? [[keptName(path), kept] as const] : []),
    ];
  });
  return { workflows: new Map([...lists, ...leftovers]), dependencies };
}

/**
 * Puts the lists that {@link splitLockfile} made together again. A pin that
 * nothing uses goes once its entry differs from the base: nothing checks it.
 */
function joinLockfile(
  { workflows, leftovers }: Comparison,
  { workflows: lists, dependencies }: Lockfile,
  base: Lockfile,
): Lockfile {
  const changed = changedEntries(base.dependencies, dependencies);
  const joined = [...workflows].flatMap(([path, { unused }]) => {
    const own = lists.get(path);
    const kept = lists.get(keptName(path));
    const dropped = new Set(unused.filter((key) => changed.has(key)));
    const keys = new Set([...(own ?? []), ...(kept ?? [])]);
    return own || kept ? [[path, [...keys].filter((key) => !dropped.has(key))] as const] : [];
  });
  const left = [...leftovers].map(
    ([path, keys]) => [path, keys.filter((key) => !changed.has(key))] as const,
  );
  return { workflows: new Map([...joined, ...left]), dependencies };
}

function repositoriesOf(keys: readonly string[]): ReadonlySet<string> {
  return new Set(
    keys.flatMap((key) => {
      const pin = parsePin(key);
      return pin ? [pinRepository(pin)] : [];
    }),
  );
}

/** Errors in the parts of the workflows that the head didn't change. */
function olderErrors(
  { workflows }: Comparison,
  { workflows: lists, dependencies }: Lockfile,
  ignoreLocalActions: boolean,
): readonly Finding[] {
  const parts = [...workflows].flatMap(([path, { unchanged, changed, kept, isListed }]) => {
    const present = new Set(lists.get(path));
    const own = new Set(kept);
    // A new action can bring the pin that an older one lacked.
    const isOlder = (action: ActionRef): boolean =>
      own.has(keyOfAction(action)) || !present.has(keyOfAction(action));
    const list = changed || isListed ? kept.filter((key) => present.has(key)) : undefined;
    return unchanged ? [{ path, unchanged: selectActions(unchanged, isOlder), list }] : [];
  });
  const lockfile = new LockState({
    workflows: new Map(parts.flatMap(({ path, list }) => (list ? [[path, list] as const] : []))),
    dependencies,
  });
  lockfile.removeUnused();
  const issues = parts.flatMap(({ unchanged }) =>
    verifyWorkflow(unchanged, lockfile, ignoreLocalActions),
  );
  return [
    ...ownShaFindings(lockfile, issues),
    ...issues.filter(isError).map(({ finding }) => finding),
  ];
}

/** The lockfile's entries that some workflow leads to. */
function usedEntries(lockfile: Lockfile): Lockfile['dependencies'] {
  const state = new LockState(lockfile);
  state.removeUnused();
  return state.dependencies;
}

/** Whether the head has entries for nothing. A later change could trust them. */
function addsUnused(base: Lockfile, head: Lockfile): boolean {
  const used = usedEntries(head);
  return [...head.dependencies].some(
    ([key, { commit }]) => !used.has(key) && base.dependencies.get(key)?.commit !== commit,
  );
}

/** Points out the actions that are locked to another commit than in the base. */
function movedPins(base: Lockfile, lockfile: Lockfile): readonly Finding[] {
  return [...usedEntries(lockfile)].flatMap(([dependency, { commit }]) => {
    const before = base.dependencies.get(dependency)?.commit;
    if (!before || before === commit) {
      return [];
    }
    const [now, then] = [commit, before].map((text) => splitCommit(text).hex);
    return [
      {
        category: Category.PinMoved,
        severity: 'warning',
        dependency,
        detail: `${dependency} is now locked to commit ${now} instead of ${then}, although its version is the same`,
        remediation: 'review what changed between these commits',
      } as const,
    ];
  });
}

/** Writes a lockfile, unless no reader would take it. */
function render(lockfile: Lockfile, options: ChangeOptions): string | undefined | LockfileError {
  try {
    const text = serializeLockfile(lockfile, options);
    if (text !== undefined) {
      parseLockfile(text, options);
    }
    return text;
  } catch (error) {
    if (error instanceof LockfileError) {
      return error;
    }
    throw error;
  }
}

async function scan(reader: WorkflowReader): Promise<ReadonlyMap<string, ScannedWorkflow>> {
  return byPath(await reader.scanAll());
}

/** Turns the `./…` actions that the base doesn't have into `$/…`. */
async function migrateNew(
  reader: WorkflowReader,
  workflows: Version['workflows'],
  before: Version['workflows'],
): Promise<Version['workflows']> {
  return byPath(
    await Promise.all(
      [...workflows.values()].map((workflow) =>
        migrate(reader, workflow, ownLocalPaths(before.get(workflow.path))),
      ),
    ),
  );
}

/**
 * Updates the lockfile of `head`, but only as far as the changes since `base`
 * call for it: a lockfile makes sure that the code that was reviewed is the
 * code that runs, so an update must not bring in anything else.
 *
 * An action that the head adds, or whose version it changes, is locked with
 * all it uses. An entry that the head writes itself has to be at the commit that
 * its tag or branch names now, or it is replaced. One that is still used keeps its commit, and gets it back from
 * the base when the head dropped it. What nothing uses any more is removed. A
 * workflow that the lockfile left out before stays out, and can't get new
 * actions until all of it is locked.
 *
 * @throws {LockfileError} when the head's lockfile can't be used.
 */
export async function lockChanges(
  base: RepoFiles,
  head: RepoFiles,
  client: GitHubClient,
  options: ChangeOptions = {},
): Promise<ChangeResult> {
  const texts = await Promise.all([base, head].map((files) => files.read(LOCKFILE_PATH)));
  if (texts.every((text) => text === undefined)) {
    return { valid: true, findings: [], older: [], changes: new Map() };
  }

  const reader = new WorkflowReader(head);
  const [before, original, baseLockfile, headLockfile] = await Promise.all([
    scan(new WorkflowReader(base)),
    scan(reader),
    readBaseLockfile(base, options),
    readLockfile(head, options),
  ]);
  const workflows = options.migrateLocalActions
    ? await migrateNew(reader, original, before)
    : original;
  const comparison = compareVersions(
    { workflows: before, lockfile: baseLockfile },
    { workflows, lockfile: headLockfile },
    options.onboard === false,
  );

  const github = new GitHub(client);
  const outdated = await findOutdated(github, baseLockfile, comparison, homeHostOf(options));
  // Whatever uses an outdated entry is read again, to find its new one.
  const renewed = new Set([
    ...comparison.unread,
    ...withParents(comparison.dependencies, outdated.keys()),
  ]);
  const start = splitLockfile(comparison, renewed);
  const parts = [...comparison.workflows.values()].flatMap(({ changed }) => changed ?? []);
  const { findings, written } = parts.length
    ? await lockWorkflows({
        files: head,
        github,
        reader,
        workflows: parts,
        lockfile: start,
        options: { ...options, paths: parts.map(({ path }) => path) },
        unread: new Set([...renewed].filter((key) => !outdated.has(key))),
        outdated: new Set(outdated.keys()),
        tracked: new Map(
          [...comparison.workflows].map(([path, { examined, kept }]) => [
            path,
            repositoriesOf([...examined, ...kept]),
          ]),
        ),
      })
    : { findings: [], written: { lockfile: start, texts: new Map<string, string>() } };

  const lockfile = joinLockfile(comparison, written?.lockfile ?? start, baseLockfile);
  const text = render(lockfile, options);
  const isBroken = text instanceof LockfileError;
  const report = toReport([
    // Only a part of the workflow was looked at, so it can seem to use nothing.
    ...findings.filter(
      ({ category, workflow = '' }) =>
        category !== Category.RunOnly || !workflows.get(workflow)?.actions.length,
    ),
    ...unlockedIssues(comparison, options),
    ...outdatedPins(outdated, written ? lockfile : headLockfile),
    ...movedPins(baseLockfile, lockfile),
    ...(isBroken
      ? [
          {
            category: Category.IncompleteLockfile,
            severity: 'error',
            detail: `refusing to write the lockfile: ${text.message}`,
          } as const,
        ]
      : []),
  ]);
  const older = olderErrors(comparison, lockfile, options.ignoreLocalActions ?? false);
  if (!written || isBroken || !report.valid) {
    return { ...report, older, changes: new Map() };
  }

  const tracked = [...workflows.values()].filter(({ path }) => lockfile.workflows.has(path));
  const newTexts = new Map([
    ...tracked.map(({ path, text: migrated }) => [path, migrated] as const),
    ...written.texts,
  ]);
  // Its form alone is no reason to write a lockfile again.
  const isNewLockfile =
    text !== serializeLockfile(headLockfile, options) || addsUnused(baseLockfile, headLockfile);
  return {
    ...report,
    older,
    changes: new Map([
      ...[...newTexts].filter(([path, content]) => original.get(path)?.text !== content),
      ...(isNewLockfile ? [[LOCKFILE_PATH, text] as const] : []),
    ]),
  };
}
