import { isDockerUse, readImage, type ContainerImage } from './images.ts';
import {
  formatAction,
  hasSelfRepositoryVersion,
  isExpressionUse,
  isSelfRepositoryUse,
  isYamlFile,
  parseUses,
  type ActionRef,
  type UsesPosition,
} from './uses.ts';
import {
  findEntry,
  parseYaml,
  rawValue,
  readMapping,
  readSequence,
  readText,
  resolveAlias,
  YamlError,
  type MappingEntry,
  type YamlDocument,
  type YamlNode,
} from './yaml.ts';

/** The `uses:` values of one workflow, sorted by what they refer to. */
export interface WorkflowScan {
  /** Remote actions, which the lockfile pins. */
  readonly actions: readonly ActionRef[];
  /** Workspace paths, `./…`, other than reusable workflows. */
  readonly localPaths: readonly string[];
  /** Step-level `$/…` actions, whose own `uses:` need scanning. */
  readonly selfRepositoryActions: readonly string[];
  /** `$/…@ref` values, which are never valid. */
  readonly versionedSelfRepositoryUses: readonly string[];
  /** Container images that are not pinned by digest. */
  readonly images: readonly ContainerImage[];
  /** What is wrong with each value the Actions backend rejects. */
  readonly problems: readonly string[];
}

/** A workflow or action file that can't be read as one. */
export class WorkflowError extends Error {
  override readonly name = 'WorkflowError';
}

interface FoundUse {
  readonly value: string;
  readonly position: UsesPosition;
  /** The value as written, which may be an alias. */
  readonly node: YamlNode;
}

const USES = 'uses';
const COMPOSITE = 'composite';

/** The kinds of steps, which differ in where a step list may be nested. */
const StepRole = { Composite: 'composite', Job: 'job', Parallel: 'parallel' } as const;
type StepRole = (typeof StepRole)[keyof typeof StepRole];

/**
 * Collects `uses:` from the only places GitHub Actions reads it. Anywhere else,
 * such as in `env:` or `with:`, the key is ordinary data.
 *
 * Aliases can repeat a node so often that a small file would take minutes to
 * read, so each node is read once per role.
 */
class UsesFinder {
  readonly #document: YamlDocument;
  readonly images: ContainerImage[] = [];
  readonly #jobs = new Set<YamlNode>();
  readonly #steps: Readonly<Record<StepRole, Set<YamlNode>>> = {
    composite: new Set(),
    job: new Set(),
    parallel: new Set(),
  };

  constructor(document: YamlDocument) {
    this.#document = document;
  }

  find(): readonly FoundUse[] {
    const root = this.#fields(this.#document.root);
    const runs = this.#fields(root.get('runs'));
    const jobs = this.#entries(root.get('jobs'));
    return [
      ...this.#stepList(runs.get('steps'), StepRole.Composite),
      ...jobs.flatMap(({ key, value }) =>
        this.#job(resolveAlias(value), `job ${rawValue(resolveAlias(key))}`),
      ),
    ];
  }

  /** Reads a mapping strictly. Anything else has no fields, as in GitHub's tool. */
  #fields(node: YamlNode | undefined): ReadonlyMap<string, YamlNode> {
    const mapping = node && resolveAlias(node);
    return mapping?.kind === 'mapping' ? readMapping(this.#document, mapping) : new Map();
  }

  /** Every entry of a mapping, also one with a null key, which has no name. */
  #entries(node: YamlNode | undefined): readonly MappingEntry[] {
    const mapping = node && resolveAlias(node);
    this.#fields(mapping);
    return mapping?.kind === 'mapping' ? mapping.entries : [];
  }

  #job(job: YamlNode, name: string): readonly FoundUse[] {
    if (this.#jobs.has(job)) {
      return [];
    }
    this.#jobs.add(job);
    const fields = this.#fields(job);
    const steps = this.#stepList(fields.get('steps'), StepRole.Job);
    const services = this.#entries(fields.get('services')).map(
      ({ key, value }) =>
        [this.#container(value), `${name} service ${rawValue(resolveAlias(key))}`] as const,
    );
    const images: readonly (readonly [value: string, where: string])[] = [
      ...steps.flatMap(({ value }) => (isDockerUse(value) ? [[value, name] as const] : [])),
      [this.#container(fields.get('container')), `${name} container`],
      ...services,
    ];
    this.images.push(...images.flatMap(([value, where]) => readImage(value, where) ?? []));
    return [...usesOf(fields, 'job'), ...steps];
  }

  /** Reads the image of a container: a name, or a mapping with `image:`. */
  #container(node: YamlNode | undefined): string {
    const container = node && resolveAlias(node);
    const image = container?.kind === 'mapping' ? findEntry(container, 'image')?.value : container;
    return image ? rawValue(resolveAlias(image)) : '';
  }

  #stepList(node: YamlNode | undefined, role: StepRole): readonly FoundUse[] {
    const seen = this.#steps[role];
    const list = node && resolveAlias(node);
    if (list?.kind !== 'sequence' || seen.has(list)) {
      return [];
    }
    seen.add(list);
    return list.items.flatMap((item) => {
      const step = resolveAlias(item);
      if (seen.has(step)) {
        return [];
      }
      seen.add(step);
      const fields = this.#fields(step);
      const uses = usesOf(fields, 'step');
      // A `parallel:` group is a flat list of steps, not a nested one.
      return role === StepRole.Job
        ? [...uses, ...this.#stepList(fields.get('parallel'), StepRole.Parallel)]
        : uses;
    });
  }
}

function usesOf(
  fields: ReadonlyMap<string, YamlNode>,
  position: UsesPosition,
): readonly FoundUse[] {
  const node = fields.get(USES);
  const value = node ? rawValue(resolveAlias(node)).trim() : '';
  return node && value ? [{ value, position, node }] : [];
}

function rejectExpressions(values: readonly string[]): void {
  const expressions = values.filter(isExpressionUse);
  if (expressions.length) {
    throw new WorkflowError(`\`uses:\` can't contain an expression: ${expressions.join(', ')}`);
  }
}

function describeYamlError(error: YamlError): string {
  const line = error.position ? `line ${error.position.line}: ` : '';
  return `${line}${error.message}`;
}

/** Collects values once each, in the order they were first added. */
class ScanBuilder {
  readonly #actions = new Map<string, ActionRef>();
  readonly #localPaths = new Set<string>();
  readonly #selfRepositoryActions = new Set<string>();
  readonly #versioned = new Set<string>();
  readonly #problems = new Set<string>();

  add({ value, position }: FoundUse): void {
    if (hasSelfRepositoryVersion(value)) {
      this.#versioned.add(value);
      return;
    }
    if (isSelfRepositoryUse(value)) {
      if (position === 'step') {
        this.#selfRepositoryActions.add(value);
      }
      return;
    }
    const uses = parseUses(value, position);
    if (uses.kind === 'action') {
      const key = formatAction(uses.action);
      this.#actions.set(key, this.#actions.get(key) ?? uses.action);
    }
    // A local reusable workflow is a workflow file, so it is checked as one.
    if (uses.kind === 'local' && !isYamlFile(value)) {
      this.#localPaths.add(value);
    }
    if (uses.kind === 'invalid') {
      this.#problems.add(uses.message);
    }
  }

  build(images: readonly ContainerImage[]): WorkflowScan {
    return {
      actions: [...this.#actions.values()],
      localPaths: [...this.#localPaths],
      selfRepositoryActions: [...this.#selfRepositoryActions],
      versionedSelfRepositoryUses: [...this.#versioned],
      images,
      problems: [...this.#problems],
    };
  }
}

/**
 * Finds the `uses:` values of a workflow.
 *
 * @throws {WorkflowError} when the content is not YAML, or has a `uses:` with
 * an expression, for which GitHub Actions rejects the whole file.
 */
export function scanWorkflow(text: string): WorkflowScan {
  const { uses, images } = findUses(text);
  rejectExpressions(uses.map(({ value }) => value));

  const builder = new ScanBuilder();
  uses.forEach((use) => builder.add(use));
  return builder.build(images);
}

/** Finds every `uses:` of a workflow with its place in the text. */
export function findUses(text: string): {
  readonly uses: readonly FoundUse[];
  readonly images: readonly ContainerImage[];
} {
  try {
    const finder = new UsesFinder(parseYaml(text));
    return { uses: finder.find(), images: finder.images };
  } catch (cause) {
    if (cause instanceof YamlError) {
      throw new WorkflowError(`parsing workflow YAML: ${describeYamlError(cause)}`, { cause });
    }
    throw cause;
  }
}

/**
 * Whether the content defines an action rather than a workflow: it has a
 * top-level `runs` and no `jobs`. Content that can't be read is neither.
 */
export function isActionDefinition(text: string): boolean {
  try {
    const document = parseYaml(text);
    const fields = document.root && readMapping(document, document.root);
    return Boolean(fields?.has('runs') && !fields.has('jobs'));
  } catch (error) {
    if (error instanceof YamlError) {
      return false;
    }
    throw error;
  }
}

/** What an action definition says it runs. */
interface ActionDefinition {
  /** The value of `runs.using`, as written. */
  readonly using: string;
  /** The `uses:` value of each step that has one. */
  readonly uses: readonly string[];
  /** The value of `runs.image`. */
  readonly image: string;
}

function readActionDefinition(document: YamlDocument): ActionDefinition {
  const text = (node: YamlNode | undefined): string =>
    ((node && readText(document, node)) ?? '').trim();
  const runsNode = document.root && readMapping(document, document.root).get('runs');
  const runs = runsNode && readMapping(document, runsNode);
  const steps = runs?.get('steps');
  // Aliases can repeat one step many times; it only has to be read once.
  const uniqueSteps = new Set((steps ? readSequence(document, steps) : []).map(resolveAlias));
  const values = [...uniqueSteps].map((step) => text(readMapping(document, step).get(USES)));
  const using = runs?.get('using');
  return {
    using: (using && readText(document, using)) ?? '',
    uses: values.filter(Boolean),
    image: text(runs?.get('image')),
  };
}

function rethrowYamlError(cause: unknown): never {
  if (cause instanceof YamlError) {
    throw new WorkflowError(describeYamlError(cause), { cause });
  }
  throw cause;
}

/**
 * Reads the step-level `uses:` values of an action definition. Only a composite
 * action has any.
 *
 * @throws {WorkflowError} when the content is not an action definition.
 */
export function readActionUses(text: string): readonly string[] {
  try {
    const { using, uses } = readActionDefinition(parseYaml(text));
    if (using !== COMPOSITE) {
      return [];
    }
    rejectExpressions(uses);
    return uses;
  } catch (cause) {
    return rethrowYamlError(cause);
  }
}

const DOCKER = 'docker';

/** What the action file of a remote action leads to. */
export interface ActionManifest {
  /** The `uses:` values of a composite action. */
  readonly uses: readonly string[];
  /** The image of a Docker action: a reference or the path of a Dockerfile. */
  readonly image: string;
}

/**
 * Reads the action file of a remote action. Unlike in this repository, anchors
 * are not supported there.
 *
 * @throws {WorkflowError} when a composite action can't be read. Any other
 * action has nothing to lock, so its syntax does not matter here.
 */
export function readActionManifest(text: string): ActionManifest {
  try {
    const document = parseYaml(text);
    if (document.firstAnchor) {
      const { line } = document.position(document.firstAnchor);
      throw new YamlError(`YAML anchors and aliases are not supported (line ${line})`);
    }
    const { using, uses, image } = readActionDefinition(document);
    const kind = using.toLowerCase();
    return { uses: kind === COMPOSITE ? uses : [], image: kind === DOCKER ? image : '' };
  } catch (cause) {
    if (cause instanceof YamlError && !text.toLowerCase().includes(COMPOSITE)) {
      return { uses: [], image: '' };
    }
    return rethrowYamlError(cause);
  }
}
