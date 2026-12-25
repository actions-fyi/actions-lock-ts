import { isFullSha, isHex } from './text.ts';

/**
 * How the library reaches GitHub. An Octokit instance fits with two short
 * functions; see the README. The caller holds the token and retries requests.
 */
export interface GitHubClient {
  /**
   * Sends a REST request such as `GET /repos/{owner}/{repo}` and returns the
   * response body. A `{name}` in the route is filled from the parameters,
   * percent-encoded; the rest of them go to the query string.
   *
   * It must throw an error with the numeric `status` for an error response, and
   * should attach `response.headers`, which tell a rate limit from a refusal.
   */
  rest(route: string, parameters?: Readonly<Record<string, unknown>>): Promise<unknown>;
  /**
   * Sends a GraphQL query and returns its `data`. When the response has
   * `errors`, it must throw an error with `errors` and the partial `data`.
   */
  graphql(query: string, variables?: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export interface GraphQLErrorItem {
  readonly type: string;
  readonly message: string;
  readonly path: readonly unknown[];
}

/** A question GitHub did not answer, or answered with an error. */
export class LookupError extends Error {
  override readonly name = 'LookupError';
  /** Undefined when no response arrived, or for a GraphQL error. */
  readonly status: number | undefined;
  /** Whether the same question may be answered later: an outage or a rate limit. */
  readonly transient: boolean;
  readonly isRateLimited: boolean;
  /** Whether the whole GraphQL query failed, rather than one part of it. */
  readonly isQueryError: boolean;

  constructor(
    message: string,
    fields: {
      readonly status?: number | undefined;
      readonly transient?: boolean;
      readonly isRateLimited?: boolean;
      readonly isQueryError?: boolean;
      readonly cause?: unknown;
    } = {},
  ) {
    super(message, { cause: fields.cause });
    this.status = fields.status;
    this.transient = fields.transient ?? false;
    this.isRateLimited = fields.isRateLimited ?? false;
    this.isQueryError = fields.isQueryError ?? false;
  }
}

/** The ref a `uses:` names does not exist in its repository. */
export class MissingRefError extends LookupError {
  readonly ref: string;

  constructor(repository: string, ref: string) {
    super(describeMissingRef(repository, ref));
    this.ref = ref;
  }
}

export const HttpStatus = {
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  Unprocessable: 422,
  RateLimited: 429,
  ServerError: 500,
} as const;

const STATUS_TEXTS: ReadonlyMap<number, string> = new Map([
  [HttpStatus.Unauthorized, 'Unauthorized'],
  [HttpStatus.Forbidden, 'Forbidden'],
  [HttpStatus.NotFound, 'Not Found'],
  [HttpStatus.Conflict, 'Conflict'],
  [HttpStatus.Unprocessable, 'Unprocessable Entity'],
  [HttpStatus.RateLimited, 'Too Many Requests'],
  [HttpStatus.ServerError, 'Internal Server Error'],
  [502, 'Bad Gateway'],
  [503, 'Service Unavailable'],
  [504, 'Gateway Timeout'],
]);

const GRAPHQL_RATE_LIMITED = 'RATE_LIMITED';
const RETRY_AFTER = 'retry-after';
const REMAINING = 'x-ratelimit-remaining';
const NONE_LEFT = '0';
const SHORT_SHA_LENGTH = 12;

function describeMissingRef(repository: string, ref: string): string {
  if (isFullSha(ref)) {
    return `commit ${ref.slice(0, SHORT_SHA_LENGTH)} does not exist or is not reachable in ${repository}`;
  }
  return isHexName(ref)
    ? `version ${JSON.stringify(ref)} does not resolve — if this is a commit, use the full 40-character SHA`
    : `version ${JSON.stringify(ref)} does not exist`;
}

export function isHexName(ref: string): boolean {
  return Boolean(ref) && isHex(ref);
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

/** Reads a nested field of a response, undefined when any part is missing. */
export function field(value: unknown, ...path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (current, name) => (isRecord(current) ? current[name] : undefined),
    value,
  );
}

export function textField(value: unknown, ...path: readonly string[]): string {
  const found = field(value, ...path);
  return typeof found === 'string' ? found : '';
}

/** Reads a numeric ID. GitHub never uses 0, so it stands for a missing one. */
export function idField(value: unknown, ...path: readonly string[]): number {
  const found = field(value, ...path);
  return typeof found === 'number' && Number.isSafeInteger(found) ? found : 0;
}

export function items(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Reads a header from a `Headers` object or a plain one with lowercase names. */
function header(headers: unknown, name: string): string {
  const get = field(headers, 'get');
  const value: unknown = typeof get === 'function' ? get.call(headers, name) : field(headers, name);
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function isRateLimit(status: number, error: unknown): boolean {
  const headers = field(error, 'response', 'headers') ?? field(error, 'headers');
  return (
    status === HttpStatus.RateLimited ||
    (status === HttpStatus.Forbidden &&
      (Boolean(header(headers, RETRY_AFTER)) || header(headers, REMAINING) === NONE_LEFT))
  );
}

/** Reads the `errors` of a GraphQL response from the error a client throws. */
export function graphqlErrors(error: unknown): readonly GraphQLErrorItem[] {
  return items(field(error, 'errors')).map((item) => ({
    type: textField(item, 'type'),
    message: textField(item, 'message'),
    path: items(field(item, 'path')),
  }));
}

/**
 * Turns an error the client threw into a {@link LookupError}.
 *
 * @throws the error itself when GitHub rejected the credentials, because then
 * no answer in the run can be trusted.
 */
export function toLookupError(error: unknown): LookupError {
  if (error instanceof LookupError) {
    return error;
  }
  const status = field(error, 'status');
  const message = textField(error, 'message') || String(error);
  if (status === HttpStatus.Unauthorized) {
    throw error;
  }
  if (typeof status === 'number') {
    const isRateLimited = isRateLimit(status, error);
    return new LookupError(message, {
      status,
      transient: status >= HttpStatus.ServerError || isRateLimited,
      isRateLimited,
      cause: error,
    });
  }
  const errors = graphqlErrors(error);
  const isLimited = errors.some(({ type }) => type === GRAPHQL_RATE_LIMITED);
  return errors.length
    ? new LookupError(message, {
        transient: isLimited,
        isRateLimited: isLimited,
        isQueryError: !isLimited,
        cause: error,
      })
    : new LookupError(message, { transient: true, cause: error });
}

/** Whether GitHub answered that there is no such thing. */
export function isAbsent(error: unknown): boolean {
  return (
    error instanceof LookupError &&
    (error.status === HttpStatus.NotFound || error.status === HttpStatus.Unprocessable)
  );
}

/** Says briefly why a lookup failed, for the detail of a finding. */
export function briefly(error: LookupError): string {
  return error.status === undefined
    ? error.message
    : `GitHub returned ${error.status} ${STATUS_TEXTS.get(error.status) ?? ''}`.trimEnd();
}

/** Waits for a lookup and returns its failure as a value. */
export async function attempt<TValue>(lookup: Promise<TValue>): Promise<TValue | LookupError> {
  try {
    return await lookup;
  } catch (error) {
    if (error instanceof LookupError) {
      return error;
    }
    throw error;
  }
}

const RETRY = "couldn't verify; re-run";

/** The remediation and flag of a finding about a question left unanswered. */
export function retryFields(error: LookupError): {
  readonly severity: 'error';
  readonly remediation: string;
  readonly retryable: true;
} {
  const advice = error.isRateLimited
    ? 'once the rate limit resets, or use a token with a higher rate limit'
    : 'this check once the GitHub API is reachable';
  return { severity: 'error', remediation: `${RETRY} ${advice}`, retryable: true };
}
