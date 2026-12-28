import { chunk, Limiter, Memo } from './async.ts';
import {
  attempt,
  field,
  graphqlErrors,
  HttpStatus,
  idField,
  isAbsent,
  isRecord,
  items,
  LookupError,
  MissingRefError,
  textField,
  toLookupError,
  type GitHubClient,
  type GraphQLErrorItem,
} from './github-client.ts';
import { isAcceptedRefName, splitRepository } from './pin.ts';

/** An action's folder in a repository, at a tag, branch or commit. */
export interface ActionFileRequest {
  readonly repository: string;
  readonly path: string;
  readonly ref: string;
}

export interface ActionFile {
  /** The repository's current name, which differs from the asked one after a rename. */
  readonly repository: string;
  readonly commit: string;
  /** The text of `action.yml` or `action.yaml`. */
  readonly manifest: ManifestText;
  readonly hasDockerfile: boolean;
}

/** A file that exists but that GitHub does not return whole is `unreadable`. */
export type ManifestText =
  | { readonly status: 'found'; readonly text: string }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' };

/** A pinned commit to check, with the tag or branch it was recorded from. */
export interface PinCheck {
  readonly repository: string;
  readonly sha: string;
  /** Empty when there is none. */
  readonly ref: string;
}

export interface PinFacts {
  /** The repository's current name. */
  readonly name: string;
  readonly ownerId: number;
  readonly repoId: number;
  readonly hasCommit: boolean;
  /** The commit the ref points at now. Empty when the ref does not exist. */
  readonly refCommit: string;
  readonly isTag: boolean;
}

export type PinState =
  | { readonly status: 'found'; readonly facts: PinFacts }
  | { readonly status: 'repository-missing' }
  | { readonly status: 'failed'; readonly error: LookupError };

export interface RepositoryIds {
  readonly ownerId: number;
  readonly repoId: number;
}

export interface NamedCommit {
  readonly name: string;
  readonly sha: string;
}

export interface Branch extends NamedCommit {
  readonly isProtected: boolean;
}

interface GitRef {
  readonly sha: string;
  readonly type: string;
}

interface AliasResult {
  readonly value: unknown;
  readonly errors: readonly GraphQLErrorItem[];
}

const PAGE_SIZE = 100;
const RELEASE_PAGE_SIZE = 30;
const MAX_PROTECTED_PAGES = 3;
const ACTION_FILE_BATCH = 20;
const PIN_BATCH = 6;
/** Cloudflare Workers allow six connections at a time, and the caller needs some. */
const CONCURRENCY = 4;
const RELEASE_BRANCH_PREFIXES: readonly string[] = ['v', 'release'];

const NOT_FOUND = 'NOT_FOUND';
const TAGS = 'tags/';
const HEADS = 'heads/';
const COMMIT = 'commit';
const TAG = 'tag';

const ACTION_FILE_FIELDS: readonly string[] = ['yml', 'yaml', 'docker', 'dockerLower'];
const PIN_FIELDS: readonly string[] = ['commit', 'tag', 'head', 'tagRef', 'headRef'];

function isMissing(value: unknown): boolean {
  return value === null || value === undefined;
}

function parseNamedCommits(value: unknown): readonly NamedCommit[] {
  return items(value).map((item) => ({
    name: textField(item, 'name'),
    sha: textField(item, 'commit', 'sha'),
  }));
}

/** Leaves out errors that only say that an optional part does not exist. */
function firstRealError(
  errors: readonly GraphQLErrorItem[],
  isOptional: (path: readonly unknown[]) => boolean,
): LookupError | undefined {
  const error = errors.find(({ type, path }) => !(type === NOT_FOUND && isOptional(path)));
  return error && new LookupError(error.message);
}

function readManifestText(value: unknown): ManifestText {
  const blobs = ['yml', 'yaml'].map((name) => field(value, name, 'object'));
  const blob = blobs.find((candidate) => !isMissing(candidate));
  if (isMissing(blob)) {
    return { status: 'missing' };
  }
  const text = field(blob, 'text');
  return typeof text === 'string' && !field(blob, 'isTruncated')
    ? { status: 'found', text }
    : { status: 'unreadable' };
}

function parseActionFile(
  { repository, ref }: ActionFileRequest,
  { value, errors }: AliasResult,
): ActionFile | LookupError {
  if (isMissing(value)) {
    return new LookupError('repository not found or not accessible');
  }
  const error = firstRealError(
    errors,
    ([, object, name]) => object === 'object' && ACTION_FILE_FIELDS.includes(String(name)),
  );
  if (error) {
    return error;
  }
  const commit = textField(value, 'object', 'oid');
  if (!commit) {
    return new MissingRefError(repository, ref);
  }
  const object = field(value, 'object');
  return {
    repository: currentName(repository, textField(value, 'nameWithOwner')),
    commit,
    manifest: readManifestText(object),
    hasDockerfile: ['docker', 'dockerLower'].some((name) => !isMissing(field(object, name))),
  };
}

/** Keeps the spelling that was asked for when only the case differs. */
function currentName(asked: string, name: string): string {
  return !name || name.toLowerCase() === asked.toLowerCase() ? asked : name;
}

function parsePinState({ value, errors }: AliasResult): PinState {
  if (isMissing(value)) {
    const isGone =
      !errors.length || errors.some(({ type, path }) => type === NOT_FOUND && !path[1]);
    return isGone
      ? { status: 'repository-missing' }
      : { status: 'failed', error: new LookupError(errors[0]?.message ?? '') };
  }
  const error = firstRealError(errors, ([, name]) => PIN_FIELDS.includes(String(name)));
  if (error) {
    return { status: 'failed', error };
  }
  // The expression would also resolve a name that is no ref, so only a ref
  // with that exact name counts. A tag hides a branch of the same name, even
  // when the tag does not lead to a commit.
  const isTag = !isMissing(field(value, 'tagRef'));
  const isBranch = !isMissing(field(value, 'headRef'));
  const branchCommit = isBranch ? textField(value, 'head', 'oid') : '';
  return {
    status: 'found',
    facts: {
      name: textField(value, 'nameWithOwner'),
      ownerId: idField(value, 'owner', 'databaseId'),
      repoId: idField(value, 'databaseId'),
      hasCommit: Boolean(textField(value, 'commit', 'oid')),
      refCommit: isTag ? textField(value, 'tag', 'oid') : branchCommit,
      isTag,
    },
  };
}

/** One repository's part of a query, whose variables end in its number. */
interface QueryPart {
  readonly repository: string;
  readonly fields: string;
  readonly variables: Readonly<Record<string, { readonly type: string; readonly value: string }>>;
}

const TEXT = 'String!';
const OBJECT_ID = 'GitObjectID!';

function actionFilePart({ repository, path, ref }: ActionFileRequest, index: number): QueryPart {
  const folder = path && `${path}/`;
  const file = (name: string): string => `${name}: file(path: $${name}${index})`;
  const text = '{ object { ... on Blob { text isTruncated } } }';
  return {
    repository,
    fields: `nameWithOwner object(expression: $ref${index}) { ... on Commit { oid ${file('yml')} ${text} ${file('yaml')} ${text} ${file('docker')} { oid } ${file('dockerLower')} { oid } } }`,
    variables: {
      ref: { type: TEXT, value: `${ref}^{commit}` },
      yml: { type: TEXT, value: `${folder}action.yml` },
      yaml: { type: TEXT, value: `${folder}action.yaml` },
      docker: { type: TEXT, value: `${folder}Dockerfile` },
      dockerLower: { type: TEXT, value: `${folder}dockerfile` },
    },
  };
}

function pinPart({ repository, sha, ref }: PinCheck, index: number): QueryPart {
  const base = {
    repository,
    fields: `nameWithOwner databaseId owner { ... on Organization { databaseId } ... on User { databaseId } } commit: object(oid: $oid${index}) { oid }`,
    variables: { oid: { type: OBJECT_ID, value: sha } },
  };
  if (!isAcceptedRefName(ref)) {
    return base;
  }
  return {
    repository,
    fields: `${base.fields} tag: object(expression: $tag${index}) { oid } head: object(expression: $head${index}) { oid } tagRef: ref(qualifiedName: $tagRef${index}) { name } headRef: ref(qualifiedName: $headRef${index}) { name }`,
    variables: {
      ...base.variables,
      tag: { type: TEXT, value: `refs/tags/${ref}^{commit}` },
      head: { type: TEXT, value: `refs/heads/${ref}^{commit}` },
      tagRef: { type: TEXT, value: `refs/tags/${ref}` },
      headRef: { type: TEXT, value: `refs/heads/${ref}` },
    },
  };
}

function buildQuery(parts: readonly QueryPart[]): {
  readonly query: string;
  readonly variables: Readonly<Record<string, string>>;
} {
  const variables = parts.flatMap(({ repository, variables: own }, index) => {
    const { owner, repo } = splitRepository(repository);
    const all = { owner: { type: TEXT, value: owner }, name: { type: TEXT, value: repo }, ...own };
    return Object.entries(all).map(([name, variable]) => ({
      ...variable,
      name: `${name}${index}`,
    }));
  });
  const declarations = variables.map(({ name, type }) => `$${name}: ${type}`).join(', ');
  const body = parts.map(
    ({ fields }, index) =>
      `a${index}: repository(owner: $owner${index}, name: $name${index}) { ${fields} }`,
  );
  return {
    query: `query(${declarations}) { ${body.join(' ')} }`,
    variables: Object.fromEntries(variables.map(({ name, value }) => [name, value])),
  };
}

function pinId({ repository, sha, ref }: PinCheck): string {
  return JSON.stringify([repository.toLowerCase(), sha, ref]);
}

/**
 * The questions the library asks GitHub. Each is asked at most once per run,
 * and questions about many actions share a query.
 */
export class GitHub {
  readonly #client: GitHubClient;
  readonly #limiter = new Limiter(CONCURRENCY);
  readonly #repositories = new Memo<unknown>();
  readonly #tagPages = new Memo<readonly NamedCommit[]>();
  readonly #branches = new Memo<readonly Branch[]>();
  readonly #refs = new Memo<GitRef | undefined>();
  readonly #mergeBases = new Memo<string | LookupError>();
  readonly #pins = new Map<string, PinState>();
  readonly #ids = new Map<string, RepositoryIds>();

  constructor(client: GitHubClient) {
    this.#client = client;
  }

  async #get(route: string, repository: string, parameters = {}): Promise<unknown> {
    try {
      return await this.#limiter.run(() =>
        this.#client.rest(`GET /repos/{owner}/{repo}${route}`, {
          ...splitRepository(repository),
          ...parameters,
        }),
      );
    } catch (error) {
      throw toLookupError(error);
    }
  }

  /** Like #get, but undefined when GitHub says that there is no such thing. */
  async #find(route: string, repository: string, parameters = {}): Promise<unknown> {
    const found = await attempt(this.#get(route, repository, parameters));
    if (found instanceof LookupError && !isAbsent(found)) {
      throw found;
    }
    return found instanceof LookupError ? undefined : found;
  }

  /**
   * Asks about several repositories in one query. When GitHub refuses the
   * whole query, for example for its cost, each half is asked on its own.
   */
  async #query<TInput>(
    inputs: readonly TInput[],
    build: (input: TInput, index: number) => QueryPart,
  ): Promise<readonly (AliasResult | LookupError)[]> {
    const { query, variables } = buildQuery(inputs.map(build));
    try {
      const data = await this.#limiter.run(() => this.#client.graphql(query, variables));
      return inputs.map((_, index) => ({ value: field(data, `a${index}`), errors: [] }));
    } catch (cause) {
      const error = toLookupError(cause);
      const errors = graphqlErrors(cause);
      if (error.isQueryError && errors.every(({ path }) => path.length)) {
        const data = field(cause, 'data') ?? field(cause, 'response', 'data');
        return inputs.map((_, index) => ({
          value: field(data, `a${index}`),
          errors: errors.filter(({ path }) => path[0] === `a${index}`),
        }));
      }
      if (!error.isQueryError || inputs.length === 1) {
        return inputs.map(() => error);
      }
      const middle = Math.floor(inputs.length / 2);
      return [
        ...(await this.#query(inputs.slice(0, middle), build)),
        ...(await this.#query(inputs.slice(middle), build)),
      ];
    }
  }

  async #batched<TInput, TOutput>(
    inputs: readonly TInput[],
    size: number,
    build: (input: TInput, index: number) => QueryPart,
    parse: (input: TInput, result: AliasResult) => TOutput,
  ): Promise<readonly (TOutput | LookupError)[]> {
    const results = await Promise.all(
      chunk(inputs, size).map(async (batch) => {
        const answers = await this.#query(batch, build);
        return batch.map((input, index) => {
          const answer = answers[index] ?? new LookupError('no result');
          return answer instanceof LookupError ? answer : parse(input, answer);
        });
      }),
    );
    return results.flat();
  }

  /** Reads action files, each result in the place of its request. */
  async actionFiles(
    requests: readonly ActionFileRequest[],
  ): Promise<readonly (ActionFile | LookupError)[]> {
    return await this.#batched(requests, ACTION_FILE_BATCH, actionFilePart, parseActionFile);
  }

  /** Looks up what GitHub knows about pinned commits, in the given order. */
  async checkPins(pins: readonly PinCheck[]): Promise<readonly PinState[]> {
    const missing = pins.filter((pin) => !this.#pins.has(pinId(pin)));
    const answers = await this.#batched(missing, PIN_BATCH, pinPart, (_, result) =>
      parsePinState(result),
    );
    missing.forEach((pin, index) => {
      const answer = answers[index] ?? new LookupError('no result');
      const state: PinState =
        answer instanceof LookupError ? { status: 'failed', error: answer } : answer;
      this.#pins.set(pinId(pin), state);
      if (state.status === 'found') {
        this.#rememberIds(pin.repository, state.facts);
      }
    });
    return pins.map(
      (pin) =>
        this.#pins.get(pinId(pin)) ?? { status: 'failed', error: new LookupError('no result') },
    );
  }

  #rememberIds(repository: string, { ownerId, repoId }: RepositoryIds): void {
    if (ownerId && repoId) {
      this.#ids.set(repository.toLowerCase(), { ownerId, repoId });
    }
  }

  async #repository(repository: string): Promise<unknown> {
    return await this.#repositories.get(repository.toLowerCase(), () => this.#get('', repository));
  }

  /** @throws {LookupError} when the repository can't be read. */
  async repositoryIds(repository: string): Promise<RepositoryIds> {
    const known = this.#ids.get(repository.toLowerCase());
    if (known) {
      return known;
    }
    const found = await this.#repository(repository);
    const ids = { ownerId: idField(found, 'owner', 'id'), repoId: idField(found, 'id') };
    if (!ids.ownerId || !ids.repoId) {
      throw new LookupError(`GitHub returned no IDs for ${repository}`);
    }
    this.#rememberIds(repository, ids);
    return ids;
  }

  /** The name of the default branch. Empty when the repository can't be read. */
  async defaultBranch(repository: string): Promise<string> {
    const found = await attempt(this.#repository(repository));
    return found instanceof LookupError ? '' : textField(found, 'default_branch');
  }

  async #tagPage(repository: string, page: number): Promise<readonly NamedCommit[]> {
    return await this.#tagPages.get(`${repository.toLowerCase()} ${page}`, async () =>
      parseNamedCommits(await this.#get('/tags', repository, { per_page: PAGE_SIZE, page })),
    );
  }

  /** The first page of tags, which covers most repositories. */
  async recentTags(repository: string): Promise<readonly NamedCommit[]> {
    return await this.#tagPage(repository, 1);
  }

  async allTags(repository: string): Promise<readonly NamedCommit[]> {
    const tags: NamedCommit[] = [];
    for (let page = 1; ; page++) {
      const found = await this.#tagPage(repository, page);
      tags.push(...found);
      if (found.length < PAGE_SIZE) {
        return tags;
      }
    }
  }

  async #branchPages(
    repository: string,
    parameters: Readonly<Record<string, unknown>>,
    lastPage: number,
  ): Promise<readonly Branch[]> {
    const branches: Branch[] = [];
    for (let page = 1; page <= lastPage; page++) {
      const found = items(
        await this.#get('/branches', repository, { ...parameters, per_page: PAGE_SIZE, page }),
      );
      branches.push(
        ...parseNamedCommits(found).map((branch, index) => ({
          ...branch,
          isProtected: Boolean(field(found[index], 'protected') || parameters['protected']),
        })),
      );
      if (found.length < PAGE_SIZE) {
        break;
      }
    }
    return branches;
  }

  async allBranches(repository: string): Promise<readonly Branch[]> {
    return await this.#branches.get(`all ${repository.toLowerCase()}`, () =>
      this.#branchPages(repository, {}, Number.POSITIVE_INFINITY),
    );
  }

  /**
   * Protected branches and those named like a release, the likely homes of a
   * published commit. A failed lookup is ignored, since all branches follow.
   */
  async likelyBranches(repository: string): Promise<readonly Branch[]> {
    return await this.#branches.get(`likely ${repository.toLowerCase()}`, async () => {
      const groups = await Promise.all([
        attempt(this.#branchPages(repository, { protected: true }, MAX_PROTECTED_PAGES)),
        ...RELEASE_BRANCH_PREFIXES.map((prefix) =>
          attempt(this.#matchingBranches(repository, prefix)),
        ),
      ]);
      const branches = groups.flatMap((group) => (group instanceof LookupError ? [] : group));
      return [...new Map(branches.toReversed().map((branch) => [branch.name, branch])).values()];
    });
  }

  async #matchingBranches(repository: string, prefix: string): Promise<readonly Branch[]> {
    const found = await this.#get('/git/matching-refs/{ref}', repository, {
      ref: `${HEADS}${prefix}`,
    });
    return items(found).flatMap((item) => {
      const ref = textField(item, 'ref');
      const sha = textField(item, 'object', 'sha');
      const start = `refs/${HEADS}`;
      return ref.startsWith(start) && sha
        ? [{ name: ref.slice(start.length), sha, isProtected: false }]
        : [];
    });
  }

  async #ref(repository: string, ref: string): Promise<GitRef | undefined> {
    return await this.#refs.get(`${repository.toLowerCase()} ${ref}`, async () => {
      const found = await this.#find('/git/ref/{ref}', repository, { ref });
      // GitHub can answer with refs that only start with the name.
      const sha = textField(found, 'object', 'sha');
      return textField(found, 'ref') === `refs/${ref}` && sha
        ? { sha, type: textField(found, 'object', 'type') }
        : undefined;
    });
  }

  async hasTag(repository: string, name: string): Promise<boolean> {
    return Boolean(await this.#ref(repository, `${TAGS}${name}`));
  }

  /** The head of a branch, undefined when it doesn't exist or can't be read. */
  async branch(repository: string, name: string): Promise<Branch | undefined> {
    const found = name ? await attempt(this.#ref(repository, `${HEADS}${name}`)) : undefined;
    return found && !(found instanceof LookupError)
      ? { name, sha: found.sha, isProtected: false }
      : undefined;
  }

  /**
   * The commit that `uses: owner/repo@name` runs: a tag's, else a branch's.
   * Undefined when the name leads to no commit.
   */
  async namedCommit(repository: string, name: string): Promise<string | undefined> {
    if (!isAcceptedRefName(name)) {
      return undefined;
    }
    const tag = await this.#ref(repository, `${TAGS}${name}`);
    const ref = tag ?? (await this.#ref(repository, `${HEADS}${name}`));
    if (ref?.type !== TAG) {
      return ref?.type === COMMIT ? ref.sha : undefined;
    }
    const commit = await this.#find('/commits/{ref}', repository, { ref: `refs/${TAGS}${name}` });
    return textField(commit, 'sha') || undefined;
  }

  async #mergeBase(repository: string, base: string, head: string): Promise<string | LookupError> {
    const basehead = `${base}...${head}`.toLowerCase();
    return await this.#mergeBases.get(`${repository.toLowerCase()} ${basehead}`, async () => {
      // A page past the first leaves out the changed files, which can be large.
      const found = await attempt(
        this.#get('/compare/{basehead}', repository, { basehead, per_page: 1, page: 2 }),
      );
      // A failure is kept, so that two checks of one pin can't disagree.
      return found instanceof LookupError ? found : textField(found, 'merge_base_commit', 'sha');
    });
  }

  /**
   * Whether `head` contains the commit `sha`.
   *
   * @throws {LookupError} when GitHub did not say.
   */
  async contains(repository: string, sha: string, head: string): Promise<boolean> {
    if (sha.toLowerCase() === head.toLowerCase()) {
      return true;
    }
    const base = await this.#mergeBase(repository, sha, head);
    if (!(base instanceof LookupError)) {
      return base.toLowerCase() === sha.toLowerCase();
    }
    if (isAbsent(base) || base.status === HttpStatus.Conflict) {
      return false;
    }
    throw base;
  }

  /**
   * The commit an annotated tag object leads to. Undefined for anything but a
   * tag object, and when GitHub did not say.
   */
  async peelTag(repository: string, sha: string): Promise<string | undefined> {
    const variables = { ...splitRepository(repository), oid: sha, expression: `${sha}^{commit}` };
    try {
      const data = await this.#limiter.run(() => this.#client.graphql(PEEL_QUERY, variables));
      const found = field(data, 'repository');
      return textField(found, 'object', '__typename') === 'Tag'
        ? textField(found, 'peeled', 'oid') || undefined
        : undefined;
    } catch (error) {
      // An unproven tag object is reported as a mismatch, which is safe.
      toLookupError(error);
      return undefined;
    }
  }

  /** When each recent release was published, by tag. */
  async releaseDates(repository: string): Promise<ReadonlyMap<string, string>> {
    const found = await this.#get('/releases', repository, { per_page: RELEASE_PAGE_SIZE });
    return new Map(
      items(found)
        .filter(isRecord)
        .map((release) => [textField(release, 'tag_name'), textField(release, 'published_at')]),
    );
  }
}

const PEEL_QUERY =
  'query($owner: String!, $repo: String!, $oid: GitObjectID!, $expression: String!) { repository(owner: $owner, name: $repo) { object(oid: $oid) { __typename } peeled: object(expression: $expression) { ... on Commit { oid } } } }';
