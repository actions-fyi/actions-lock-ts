import { ActionReader, type RepoFiles } from './action-scan.ts';
import { rewritableActions, type LocalUseParent, type WorkflowUse } from './checks.ts';
import type { ContainerImage } from './images.ts';
import { Category, keyOfAction, type Issue } from './issue.ts';
import { canonicalRef } from './pin.ts';
import { findFixedUses } from './rewrite.ts';
import { sorted } from './text.ts';
import { formatAction, isYamlFile, type ActionRef } from './uses.ts';
import { isActionDefinition, scanWorkflow, WorkflowError } from './workflow.ts';

const WORKFLOWS_DIRECTORY = '.github/workflows';

/** A `./…` action, which runs whatever the workspace then holds. */
export interface LocalUse {
  readonly path: string;
  readonly parent?: LocalUseParent;
  /** The actions that the checked-in copy uses, which would need a pin. */
  readonly remoteActions: readonly string[];
}

/** Everything a workflow and the `$/…` actions it uses refer to. */
export interface ScannedWorkflow extends WorkflowUse {
  readonly text: string;
  /** Why the workflow can't be read. Nothing else is known about it then. */
  readonly loadError?: string;
  /** The actions the workflow itself names. */
  readonly ownActions: readonly ActionRef[];
  /**
   * The actions that may be rewritten: no `$/…` action names them, and YAML
   * does not repeat them elsewhere in the file.
   */
  readonly rewritableActions: readonly ActionRef[];
  /** The `$/…` action files that name each action. */
  readonly actionFiles: ReadonlyMap<string, readonly string[]>;
  readonly localUses: readonly LocalUse[];
  readonly versionedSelfRepositoryUses: readonly string[];
  /** Why a `$/…` action can't be read. */
  readonly selfRepositoryErrors: readonly string[];
  readonly images: readonly ContainerImage[];
}

/** Reads the workflows of one commit of a repository. */
export class WorkflowReader {
  readonly #files: RepoFiles;
  readonly #actions: ActionReader;

  constructor(files: RepoFiles) {
    this.#files = files;
    this.#actions = new ActionReader(files);
  }

  /**
   * Scans every workflow, or only those at `paths`.
   *
   * @throws {WorkflowError} when there is no workflow, a path is not a
   * workflow's, or the workflows folder holds an action definition.
   */
  async scan(paths?: readonly string[]): Promise<readonly ScannedWorkflow[]> {
    return await Promise.all((await this.#list(paths)).map((path) => this.scanFile(path)));
  }

  /**
   * Scans every workflow, also when there is none. A file that is no workflow
   * counts as one that can't be read.
   */
  async scanAll(): Promise<readonly ScannedWorkflow[]> {
    const names = sorted(await this.#files.list(WORKFLOWS_DIRECTORY)).filter(isYamlFile);
    return await Promise.all(
      names.map(async (name) => {
        const path = `${WORKFLOWS_DIRECTORY}/${name}`;
        try {
          return await this.scanFile(path);
        } catch (error) {
          if (error instanceof WorkflowError) {
            return unreadable(path, '', error.message);
          }
          throw error;
        }
      }),
    );
  }

  async #list(paths: readonly string[] | undefined): Promise<readonly string[]> {
    const names = sorted(await this.#files.list(WORKFLOWS_DIRECTORY)).filter(isYamlFile);
    const all = names.map((name) => `${WORKFLOWS_DIRECTORY}/${name}`);
    const unknown = paths?.find((path) => !all.includes(path));
    if (unknown !== undefined) {
      throw new WorkflowError(`${unknown} is not a workflow file in ${WORKFLOWS_DIRECTORY}/`);
    }
    if (!all.length) {
      throw new WorkflowError(`no workflow files found in ${WORKFLOWS_DIRECTORY}/`);
    }
    return paths ? all.filter((path) => paths.includes(path)) : all;
  }

  async scanFile(path: string): Promise<ScannedWorkflow> {
    const text = await this.#files.read(path);
    if (text === undefined) {
      return unreadable(path, '', 'reading workflow: the file does not exist');
    }
    return await this.scanText(path, text);
  }

  async scanText(path: string, text: string): Promise<ScannedWorkflow> {
    if (isActionDefinition(text)) {
      throw new WorkflowError(
        `${path} is an action file, not a workflow: composite actions can't carry their own lockfile yet, so lock the workflows that use it instead`,
      );
    }
    try {
      return await this.#scanWorkflow(path, text);
    } catch (error) {
      if (error instanceof WorkflowError) {
        return unreadable(path, text, error.message);
      }
      throw error;
    }
  }

  async #scanWorkflow(path: string, text: string): Promise<ScannedWorkflow> {
    const own = scanWorkflow(text);
    const nested = await this.#actions.scan(own.selfRepositoryActions);
    // An unreadable reference fails the workflow: skipping it would report the
    // rest as fully covered.
    const problems = new Set([...own.problems, ...nested.problems]);
    if (problems.size) {
      return unreadable(path, text, [...problems].join('\n'));
    }
    const localUses = await Promise.all(
      [
        ...own.localPaths.map((local) => ({ path: local })),
        ...nested.localUses.map((use) => ({
          path: use.path,
          parent: { name: use.parent, file: use.file },
        })),
      ].map(async (use) => ({
        ...use,
        remoteActions: await this.#actions.remoteActionsOfLocal(use.path),
      })),
    );
    const ownActions = own.actions.map(withCanonicalRef);
    const selfRepositoryActions = nested.actions.map(withCanonicalRef);
    const fixed = findFixedUses(text);
    const uses = {
      path,
      actions: uniqueActions([...ownActions, ...selfRepositoryActions]),
      selfRepositoryActions,
    };
    return {
      ...uses,
      text,
      ownActions,
      rewritableActions: rewritableActions(uses).filter(
        (action) => !fixed.has(keyOfAction(action)),
      ),
      actionFiles: nested.files,
      localUses,
      versionedSelfRepositoryUses: [
        ...new Set([...own.versionedSelfRepositoryUses, ...nested.versionedSelfRepositoryUses]),
      ],
      selfRepositoryErrors: nested.errors,
      images: [...own.images, ...nested.images],
    };
  }

  /** Whether the checked-in action at a `./…` path uses remote actions. */
  async usesRemoteActions(path: string): Promise<boolean> {
    return Boolean((await this.#actions.remoteActionsOfLocal(path)).length);
  }

  async hasLocalAction(path: string): Promise<boolean> {
    return await this.#actions.hasLocalAction(path);
  }
}

function unreadable(path: string, text: string, loadError: string): ScannedWorkflow {
  return {
    path,
    text,
    loadError,
    actions: [],
    ownActions: [],
    selfRepositoryActions: [],
    rewritableActions: [],
    actionFiles: new Map(),
    localUses: [],
    versionedSelfRepositoryUses: [],
    selfRepositoryErrors: [],
    images: [],
  };
}

function withCanonicalRef(action: ActionRef): ActionRef {
  return { ...action, ref: canonicalRef(action.ref) };
}

function uniqueActions(actions: readonly ActionRef[]): readonly ActionRef[] {
  return [...new Map(actions.map((action) => [formatAction(action), action])).values()];
}

/** Reports the `$/…` values of a workflow that GitHub Actions rejects. */
export function selfRepositoryIssues({
  path: workflow,
  versionedSelfRepositoryUses: versioned,
  selfRepositoryErrors: errors,
}: ScannedWorkflow): readonly Issue[] {
  const common = {
    category: Category.InvalidSelfRepositoryRef,
    severity: 'error',
    workflow,
  } as const;
  const versionedFindings = versioned.length
    ? [
        {
          ...common,
          detail: `self repository actions must not carry an @ref: ${versioned.join(', ')}`,
          remediation: 'drop the `@ref` suffix — `$/…` always resolves to the running ref',
        },
      ]
    : [];
  const errorFindings = errors.map((detail) => ({
    ...common,
    detail,
    remediation: 'fix the `$/…` action path so its dependencies can be inspected',
  }));
  return [...versionedFindings, ...errorFindings].map((finding) => ({ finding }));
}
