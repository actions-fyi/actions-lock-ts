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
  findValue,
  parseYaml,
  rawValue,
  readMapping,
  readSequence,
  readText,
  resolveAlias,
  YamlError,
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
}

const USES = 'uses';
const COMPOSITE = 'composite';

function stepMappings(steps: YamlNode | undefined): readonly YamlNode[] {
  return steps?.kind === 'sequence'
    ? steps.items.map(resolveAlias).filter((step) => step.kind === 'mapping')
    : [];
}

function usesOf(owner: YamlNode, position: UsesPosition): readonly FoundUse[] {
  const node = findValue(owner, USES);
  const value = node ? rawValue(node).trim() : '';
  return value ? [{ value, position }] : [];
}

function jobStepUses(job: YamlNode): readonly FoundUse[] {
  return stepMappings(findValue(job, 'steps')).flatMap((step) => [
    ...usesOf(step, 'step'),
    // A `parallel:` group is a flat list of steps, not a nested one.
    ...stepMappings(findValue(step, 'parallel')).flatMap((inner) => usesOf(inner, 'step')),
  ]);
}

/**
 * Collects `uses:` from the only places GitHub Actions reads it. Anywhere else,
 * such as in `env:` or `with:`, the key is ordinary data.
 */
function findUses(root: YamlNode): readonly FoundUse[] {
  const compositeSteps = stepMappings(findValue(findValue(root, 'runs'), 'steps'));
  const jobsNode = findValue(root, 'jobs');
  const jobs =
    jobsNode?.kind === 'mapping' ? jobsNode.entries.map(({ value }) => resolveAlias(value)) : [];
  return [
    ...compositeSteps.flatMap((step) => usesOf(step, 'step')),
    ...jobs.flatMap((job) => [...usesOf(job, 'job'), ...jobStepUses(job)]),
  ];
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

  build(): WorkflowScan {
    return {
      actions: [...this.#actions.values()],
      localPaths: [...this.#localPaths],
      selfRepositoryActions: [...this.#selfRepositoryActions],
      versionedSelfRepositoryUses: [...this.#versioned],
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
  const root = parseWorkflowYaml(text);
  const found = root ? findUses(root) : [];
  rejectExpressions(found.map(({ value }) => value));

  const builder = new ScanBuilder();
  found.forEach((use) => builder.add(use));
  return builder.build();
}

function parseWorkflowYaml(text: string): YamlNode | undefined {
  try {
    const { root } = parseYaml(text);
    return root && resolveAlias(root);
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

/**
 * Reads the step-level `uses:` values of an action definition. Only a composite
 * action has any.
 *
 * @throws {WorkflowError} when the content is not an action definition.
 */
export function readActionUses(text: string): readonly string[] {
  try {
    const document = parseYaml(text);
    if (!document.root) {
      return [];
    }
    const runsNode = readMapping(document, document.root).get('runs');
    const runs = runsNode && readMapping(document, runsNode);
    const using = runs?.get('using');
    const steps = runs?.get('steps');
    const values = (steps ? readSequence(document, steps) : []).map((step) => {
      const uses = readMapping(document, step).get(USES);
      return ((uses && readText(document, uses)) ?? '').trim();
    });
    if (!using || readText(document, using) !== COMPOSITE) {
      return [];
    }
    rejectExpressions(values);
    return values.filter(Boolean);
  } catch (cause) {
    if (cause instanceof YamlError) {
      throw new WorkflowError(describeYamlError(cause), { cause });
    }
    throw cause;
  }
}
