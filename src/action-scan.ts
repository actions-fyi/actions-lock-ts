import { isDockerUse, readImage, type ContainerImage } from './images.ts';
import { keyOfAction } from './issue.ts';
import {
  formatAction,
  hasSelfRepositoryVersion,
  isSelfRepositoryUse,
  LOCAL_PREFIX,
  parseUses,
  SELF_REPOSITORY_PREFIX,
  type ActionRef,
} from './uses.ts';
import { readActionUses, WorkflowError } from './workflow.ts';

/** Read access to one commit of a repository. Paths start at its root. */
export interface RepoFiles {
  /**
   * Names of the files directly in a directory, without folders. Empty when
   * the directory does not exist.
   */
  list(directory: string): Promise<readonly string[]>;
  /** A file's text, or undefined when there is no such file. */
  read(path: string): Promise<string | undefined>;
}

/** A `./…` value inside an in-repository `$/…` action. */
export interface NestedLocalUse {
  readonly path: string;
  /** The `$/…` action that contains it. */
  readonly parent: string;
  /** The parent's action file. */
  readonly file: string;
}

/** What the `$/…` actions of a workflow use, directly or through each other. */
export interface ActionScan {
  readonly actions: readonly ActionRef[];
  /** The action files that name each action, by {@link actionFileKey}. */
  readonly files: ReadonlyMap<string, readonly string[]>;
  readonly localUses: readonly NestedLocalUse[];
  readonly images: readonly ContainerImage[];
  readonly versionedSelfRepositoryUses: readonly string[];
  readonly problems: readonly string[];
  /** Why an action could not be read. */
  readonly errors: readonly string[];
}

interface ActionFile {
  readonly path: string;
  readonly uses: readonly string[];
}

const ACTION_FILE_NAMES: readonly string[] = ['action.yml', 'action.yaml'];
const MAX_DEPTH = 100;

/** Names an action whatever the spelling of its repository. */
export function actionFileKey(action: ActionRef): string {
  return JSON.stringify([keyOfAction(action), action.path]);
}

/** Resolves `.` and `..` in a path. Undefined when it leaves the repository. */
export function normalizePath(path: string): string | undefined {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') {
      if (!segments.length) {
        return undefined;
      }
      segments.pop();
    } else if (segment && segment !== '.') {
      segments.push(segment);
    }
  }
  return segments.join('/');
}

function join(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name;
}

/** Reads in-repository action files, each at most once. */
export class ActionReader {
  readonly #files: RepoFiles;
  readonly #cache = new Map<string, Promise<ActionFile>>();

  constructor(files: RepoFiles) {
    this.#files = files;
  }

  async #read(directory: string): Promise<ActionFile> {
    const cached = this.#cache.get(directory) ?? this.#load(directory);
    this.#cache.set(directory, cached);
    return await cached;
  }

  async #load(directory: string): Promise<ActionFile> {
    for (const name of ACTION_FILE_NAMES) {
      const path = join(directory, name);
      const text = await this.#files.read(path);
      if (text === undefined) {
        continue;
      }
      try {
        return { path, uses: readActionUses(text) };
      } catch (cause) {
        if (cause instanceof WorkflowError) {
          throw new WorkflowError(`parsing ${name}: ${cause.message}`, { cause });
        }
        throw cause;
      }
    }
    throw new WorkflowError('there is no action.yml or action.yaml');
  }

  /** Follows step-level `$/…` values to every remote action they reach. */
  async scan(roots: readonly string[]): Promise<ActionScan> {
    const actions = new Map<string, ActionRef>();
    const files = new Map<string, Set<string>>();
    const localUses = new Map<string, NestedLocalUse>();
    const images: ContainerImage[] = [];
    const versioned = new Set<string>();
    const problems = new Set<string>();
    const errors: string[] = [];

    const visited = new Set(roots);
    let level = [...visited];
    for (let depth = 0; level.length; depth++) {
      const next: string[] = [];
      for (const parent of level) {
        if (depth > MAX_DEPTH) {
          errors.push(
            `self repository action recursion exceeded max depth ${MAX_DEPTH} at ${parent}`,
          );
          continue;
        }
        const directory = normalizePath(parent.slice(SELF_REPOSITORY_PREFIX.length));
        if (directory === undefined) {
          errors.push(`refusing to read self repository action outside repo root: ${parent}`);
          continue;
        }
        const file = await this.#tryRead(directory);
        if (file instanceof WorkflowError) {
          errors.push(`can't inspect self repository action ${parent}: ${file.message}`);
          continue;
        }
        for (const value of file.uses) {
          if (hasSelfRepositoryVersion(value)) {
            versioned.add(value);
            continue;
          }
          if (isSelfRepositoryUse(value)) {
            if (!visited.has(value)) {
              visited.add(value);
              next.push(value);
            }
            continue;
          }
          const image = isDockerUse(value) && readImage(value, parent);
          if (image) {
            images.push(image);
          }
          const uses = parseUses(value);
          if (uses.kind === 'action') {
            const key = formatAction(uses.action);
            actions.set(key, actions.get(key) ?? uses.action);
            const fileKey = actionFileKey(uses.action);
            files.set(fileKey, (files.get(fileKey) ?? new Set()).add(file.path));
          }
          if (uses.kind === 'local') {
            localUses.set(JSON.stringify([value, parent]), {
              path: value,
              parent,
              file: file.path,
            });
          }
          if (uses.kind === 'invalid') {
            problems.add(uses.message);
          }
        }
      }
      level = next;
    }

    return {
      actions: [...actions.values()],
      files: new Map([...files].map(([key, paths]) => [key, [...paths]])),
      localUses: [...localUses.values()],
      images,
      versionedSelfRepositoryUses: [...versioned],
      problems: [...problems],
      errors,
    };
  }

  /** Whether the repository has a readable action at a `./…` path. */
  async hasLocalAction(path: string): Promise<boolean> {
    const directory = normalizePath(path.slice(LOCAL_PREFIX.length));
    if (directory === undefined) {
      return false;
    }
    const texts = await Promise.all(
      ACTION_FILE_NAMES.map((name) => this.#files.read(join(directory, name))),
    );
    return texts.some((text) => text !== undefined);
  }

  /**
   * The remote actions that the action at a `./…` path uses, itself or through
   * other `./…` actions. An action that can't be read counts as using none: the
   * workspace may hold something else at run time.
   */
  async remoteActionsOfLocal(path: string): Promise<readonly string[]> {
    const found = new Set<string>();
    const visited = new Set<string>();
    const pending = [path];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const directory = normalizePath(next.slice(LOCAL_PREFIX.length));
      if (directory === undefined || visited.has(directory)) {
        continue;
      }
      visited.add(directory);
      const file = await this.#tryRead(directory);
      const uses = file instanceof WorkflowError ? [] : file.uses.map((use) => parseUses(use));
      uses.forEach((use) => use.kind === 'action' && found.add(formatAction(use.action)));
      pending.push(...uses.flatMap((use) => (use.kind === 'local' ? [use.path] : [])));
    }
    return [...found];
  }

  /** Separates a bad action file, which is a finding, from a failed read. */
  async #tryRead(directory: string): Promise<ActionFile | WorkflowError> {
    try {
      return await this.#read(directory);
    } catch (error) {
      if (error instanceof WorkflowError) {
        return error;
      }
      throw error;
    }
  }
}
