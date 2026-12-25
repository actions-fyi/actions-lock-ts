import { hasControlCharacters } from './text.ts';

/** A repository action, `owner/repo[/path]@ref`, as a workflow names it. */
export interface ActionRef {
  readonly owner: string;
  readonly repo: string;
  /** The folder inside the repository, such as `save` in `actions/cache/save`. */
  readonly path: string;
  readonly ref: string;
}

/** Where a `uses:` appears. Only a job can call a reusable workflow. */
export type UsesPosition = 'step' | 'job';

export type Uses =
  | { readonly kind: 'empty' }
  /** A remote action, which the lockfile pins. */
  | { readonly kind: 'action'; readonly action: ActionRef }
  /** A `./` path in the runner's workspace. */
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'docker'; readonly image: string }
  /** A value with `${{ }}`, which GitHub Actions rejects. */
  | { readonly kind: 'expression'; readonly text: string }
  /** A `$/` path in the repository that defines the workflow. */
  | { readonly kind: 'self-repository'; readonly path: string }
  | { readonly kind: 'reusable-workflow'; readonly action: ActionRef }
  /** A value the Actions backend rejects. `message` says why. */
  | { readonly kind: 'invalid'; readonly message: string };

export const LOCAL_PREFIX = './';
export const SELF_REPOSITORY_PREFIX = '$/';
const DOCKER_PREFIX = 'docker://';
const EXPRESSION_START = '${';
const WORKFLOWS_PREFIX = '.github/workflows/';
const YAML_EXTENSIONS: readonly string[] = ['.yml', '.yaml'];
const RELATIVE_SEGMENTS: readonly string[] = ['.', '..'];
const NAME_CHARACTERS: ReadonlySet<string> = new Set(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.',
);

const Problem = {
  Malformed: 'is not an action reference the Actions backend accepts',
  ExtraAt: 'has more than one @; the Actions backend expects {owner}/{repo}[/path]@ref',
  WorkflowInStep:
    'is a reusable workflow; reusable workflows should be referenced at the top-level `jobs.<job_id>.uses` key, not within steps',
} as const;
type Problem = (typeof Problem)[keyof typeof Problem];

export function isYamlFile(path: string): boolean {
  return YAML_EXTENSIONS.some((extension) => path.endsWith(extension));
}

function isValidSegment(segment: string): boolean {
  return (
    Boolean(segment) &&
    !RELATIVE_SEGMENTS.includes(segment) &&
    [...segment].every((char) => NAME_CHARACTERS.has(char))
  );
}

/** Splits `owner/repo[/path]@ref`, for actions and reusable workflows alike. */
function splitReference(text: string): ActionRef | undefined {
  const at = text.indexOf('@');
  if (at < 0 || hasControlCharacters(text)) {
    return undefined;
  }
  const segments = text.slice(0, at).split('/');
  const ref = text.slice(at + 1);
  const [owner, repo, ...path] = segments;
  if (!owner || !repo || !segments.every(isValidSegment) || !ref || ref.includes(':')) {
    return undefined;
  }
  return { owner, repo, path: path.join('/'), ref };
}

function invalid(text: string, problem: Problem): Uses {
  return { kind: 'invalid', message: `uses: ${text} ${problem}` };
}

function classifyReference(text: string, position: UsesPosition): Uses {
  const action = splitReference(text);
  if (!action) {
    return invalid(text, Problem.Malformed);
  }
  if (!action.path.startsWith(WORKFLOWS_PREFIX) || !isYamlFile(action.path)) {
    return { kind: 'action', action };
  }
  if (action.path.slice(WORKFLOWS_PREFIX.length).includes('/')) {
    return invalid(text, Problem.Malformed);
  }
  return position === 'job'
    ? { kind: 'reusable-workflow', action }
    : invalid(text, Problem.WorkflowInStep);
}

type Rule = readonly [
  test: (text: string) => boolean,
  classify: (text: string, position: UsesPosition) => Uses,
];

// The first rule that applies decides, so their order matters.
const RULES: readonly Rule[] = [
  [(text) => !text, () => ({ kind: 'empty' })],
  [(text) => text.startsWith(LOCAL_PREFIX), (path) => ({ kind: 'local', path })],
  [
    (text) => text.startsWith(DOCKER_PREFIX),
    (text) => ({ kind: 'docker', image: text.slice(DOCKER_PREFIX.length).trim() }),
  ],
  [(text) => text.includes(EXPRESSION_START), (text) => ({ kind: 'expression', text })],
  [
    (text) => text.startsWith(SELF_REPOSITORY_PREFIX),
    (path) => ({ kind: 'self-repository', path }),
  ],
  [(text) => text.split('@').length > 2, (text) => invalid(text, Problem.ExtraAt)],
];

/** Says what a `uses:` value refers to. */
export function parseUses(value: string, position: UsesPosition = 'step'): Uses {
  const text = value.trim();
  const rule = RULES.find(([test]) => test(text));
  return (rule?.[1] ?? classifyReference)(text, position);
}

/** `owner/repo[/path]`, as written. */
export function actionName(action: ActionRef): string {
  const repository = `${action.owner}/${action.repo}`;
  return action.path ? `${repository}/${action.path}` : repository;
}

/** `owner/repo[/path]@ref`, as written. */
export function formatAction(action: ActionRef): string {
  return `${actionName(action)}@${action.ref}`;
}

export function isSelfRepositoryUse(value: string): boolean {
  return value.trim().startsWith(SELF_REPOSITORY_PREFIX);
}

/**
 * Whether a `$/` value carries an `@ref`. That is always an error: `$/` means
 * the repository at the commit that is running.
 */
export function hasSelfRepositoryVersion(value: string): boolean {
  return isSelfRepositoryUse(value) && value.includes('@');
}

/** Whether GitHub Actions rejects the file for an expression in this value. */
export function isExpressionUse(value: string): boolean {
  // `$/…@${{ }}` is reported as a versioned `$/` instead, which says more.
  return value.includes(EXPRESSION_START) && !hasSelfRepositoryVersion(value);
}
