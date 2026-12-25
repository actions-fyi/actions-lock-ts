import { compositeLocalIssues, type DiagnosisContext } from './diagnose.ts';
import type { ActionFile } from './github.ts';
import { briefly, LookupError, retryFields } from './github-client.ts';
import type { ContainerImage } from './images.ts';
import { Category, keyOfAction, type Finding, type Issue } from './issue.ts';
import type { LockedPin, LockState } from './lock-state.ts';
import { readComposite, type ResolveProblem } from './resolver.ts';
import { shortSha } from './text.ts';
import { actionName, type ActionRef } from './uses.ts';
import type { WorkflowReport } from './workflow-report.ts';

/** One action of a locked repository: its entry and its folder. */
export interface LockedActionFile {
  readonly key: string;
  readonly path: string;
}

/** Something wrong with an action file, before it is tied to a workflow. */
type FileProblem = Omit<Finding, 'workflow'>;

/** What a locked action's file says, compared with its entry. */
interface FileReading {
  readonly pin: LockedPin;
  readonly problems: readonly FileProblem[];
  readonly uses: readonly LockedActionFile[];
  readonly images: readonly ContainerImage[];
  readonly local: readonly ResolveProblem[];
}

function fileId({ key, path }: LockedActionFile): string {
  return `${key} ${path}`;
}

/** Names a locked commit, whatever key it is locked under. */
export function lockedCommitId({ repository, sha }: Pick<LockedPin, 'repository' | 'sha'>): string {
  return `${repository.toLowerCase()} ${sha.toLowerCase()}`;
}

function fileName({ repository, ref }: LockedPin, path: string): string {
  return `${repository}${path && `/${path}`}@${ref}`;
}

function omittedUse(pin: LockedPin, name: string, use: ActionRef): FileProblem {
  return {
    category: Category.IncompleteLockfile,
    severity: 'error',
    dependency: `${use.owner}/${use.repo}@${use.ref}`,
    parent: pin.key,
    detail: `${name} at locked commit ${shortSha(pin.sha)} uses ${actionName(use)}@${use.ref}, but its lockfile entry ${pin.key} does not record it`,
    remediation: 'restore the edge from version control, or run `gh actions-lock --relock`',
  };
}

function compareFile(
  state: LockState,
  pin: LockedPin,
  path: string,
  file: ActionFile | LookupError,
): FileReading {
  const name = fileName(pin, path);
  const nothing = { pin, problems: [], uses: [], images: [], local: [] };
  const problem = {
    category: Category.IncompleteLockfile,
    severity: 'error',
    dependency: name,
  } as const;
  const failed = `could not read locked manifest ${name} at ${shortSha(pin.sha)}`;
  if (file instanceof LookupError) {
    const detail = `${failed}: ${briefly(file)}`;
    const category = Category.ReachabilityUnknown;
    return { ...nothing, problems: [{ ...problem, category, detail, ...retryFields(file) }] };
  }
  if (file.manifest.status === 'missing') {
    const detail = `${name} has no action.yml, action.yaml or Dockerfile at locked commit ${shortSha(pin.sha)}`;
    const remediation =
      'point `uses:` at an action that exists at that commit, then run `gh actions-lock --relock`';
    return file.hasDockerfile
      ? nothing
      : { ...nothing, problems: [{ ...problem, detail, remediation }] };
  }
  const composite =
    file.manifest.status === 'found' ? readComposite(file.manifest.text, pin, name) : undefined;
  if (!composite || composite.isUnreadable) {
    const detail = `${failed}, so it is unknown which actions it uses`;
    const remediation = `upgrade or replace ${pin.key}`;
    return { ...nothing, problems: [{ ...problem, detail, remediation }] };
  }
  const uses = composite.uses.map(({ action }) => ({ action, key: keyOfAction(action) }));
  const isRecorded = (key: string): boolean => key === pin.key || pin.entry.uses.includes(key);
  return {
    pin,
    problems: uses
      .filter(({ key }) => !isRecorded(key))
      .map(({ action }) => omittedUse(pin, name, action)),
    uses: uses
      .filter(({ key }) => isRecorded(key) && state.dependencies.has(key))
      .map(({ action, key }) => ({ key, path: action.path })),
    images: composite.images,
    local: composite.problems.filter(({ kind }) => kind === 'local'),
  };
}

/** The action files that locked entries lead to, each read once per run. */
export class LockedActionFiles {
  readonly #context: DiagnosisContext;
  readonly #state: LockState;
  readonly #readings = new Map<string, FileReading>();

  constructor(context: DiagnosisContext, state: LockState) {
    this.#context = context;
    this.#state = state;
  }

  /** Reads the given files and those of every action they use. */
  async read(roots: readonly LockedActionFile[]): Promise<void> {
    let level = roots;
    while (level.length) {
      const wanted = [...new Map(level.map((file) => [fileId(file), file])).values()].flatMap(
        (file) => {
          const pin = this.#readings.has(fileId(file)) ? undefined : this.#state.pin(file.key);
          return pin ? [{ file, pin }] : [];
        },
      );
      const files = await this.#context.github.actionFiles(
        wanted.map(({ file, pin }) => ({
          repository: pin.repository,
          path: file.path,
          ref: pin.sha,
        })),
      );
      const readings = wanted.map(({ file, pin }, index) => {
        const result = files[index] ?? new LookupError('no result');
        const reading = compareFile(this.#state, pin, file.path, result);
        this.#readings.set(fileId(file), reading);
        return reading;
      });
      level = readings.flatMap(({ uses }) => uses);
    }
  }

  /**
   * Reports what is wrong with the files a workflow leads to. A commit in
   * `rejected` has a finding already, so what it says does not matter.
   */
  async report(
    report: WorkflowReport,
    roots: readonly LockedActionFile[],
    rejected: ReadonlySet<string>,
  ): Promise<void> {
    const queue = [...roots];
    const seen = new Set<string>();
    for (const file of queue) {
      const id = fileId(file);
      const reading = seen.has(id) ? undefined : this.#readings.get(id);
      seen.add(id);
      if (!reading || rejected.has(lockedCommitId(reading.pin))) {
        continue;
      }
      queue.push(...reading.uses);
      const { problems, images, local, pin } = reading;
      problems.forEach((problem) =>
        report.addBlocking({
          finding: { ...problem, workflow: report.path },
          entryKey: pin.key,
          sha: pin.sha,
        }),
      );
      report.images = [...report.images, ...images];
      report.add(...(await this.#newLocalIssues(report, local)));
    }
  }

  async #newLocalIssues(
    report: WorkflowReport,
    problems: readonly ResolveProblem[],
  ): Promise<readonly Issue[]> {
    const known = new Set(report.issues.map(({ finding }) => finding.detail));
    const issues = await compositeLocalIssues(report, problems, this.#context);
    return issues.filter(({ finding }) => !known.has(finding.detail));
  }
}
