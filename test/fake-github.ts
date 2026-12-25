import { createHash } from 'node:crypto';
import { buildSchema, graphql, GraphQLError } from 'graphql';
import type { GitHubClient } from '../src/github-client.ts';

/** A commit of a made-up repository. Files default to a JavaScript action. */
export interface FakeCommit {
  /** The name of the commit before this one. */
  readonly parent?: string;
  readonly files?: Readonly<Record<string, string>>;
}

export interface FakeRepository {
  /** A number that both the repository's and its owner's ID derive from. */
  readonly id: number;
  /** Commits by a short name. One that no ref leads to is like a fork's. */
  readonly commits: Readonly<Record<string, FakeCommit>>;
  /** The commit name of each tag. */
  readonly tags?: Readonly<Record<string, string>>;
  /** Tags that are annotated, so that a tag object lies in between. */
  readonly annotated?: readonly string[];
  /** The commit name of each branch. The first is the default one. */
  readonly branches: Readonly<Record<string, string>>;
  readonly protectedBranches?: readonly string[];
  /** Publication date of the releases, by tag. */
  readonly releases?: Readonly<Record<string, string>>;
}

export interface FakeFailure {
  /** What the request starts with, such as `GET /repos/a/b/compare`, or `graphql`. */
  readonly request: string;
  readonly status: number;
}

/** Everything the made-up GitHub has. */
export interface FakeWorld {
  readonly repositories: Readonly<Record<string, FakeRepository>>;
  /** The current name of each renamed repository, by its old name. */
  readonly renamed?: Readonly<Record<string, string>>;
  readonly failures?: readonly FakeFailure[];
}

export interface FakeResponse {
  readonly status: number;
  readonly body: unknown;
}

interface FoundCommit {
  readonly sha: string;
  readonly files: Readonly<Record<string, string>>;
}

const OWNER_ID_OFFSET = 1000;
const JAVASCRIPT_ACTION = 'name: Example\nruns:\n  using: node24\n  main: index.js\n';
const NOT_FOUND: FakeResponse = { status: 404, body: { message: 'Not Found' } };

const SCHEMA = buildSchema(`
  scalar GitObjectID
  interface GitObject { oid: GitObjectID! }
  type TreeEntry { oid: GitObjectID! object: GitObject }
  type Commit implements GitObject { oid: GitObjectID! file(path: String!): TreeEntry }
  type Tag implements GitObject { oid: GitObjectID! }
  type Blob implements GitObject { oid: GitObjectID! text: String isTruncated: Boolean! }
  type Ref { name: String! }
  interface RepositoryOwner { login: String! }
  type Organization implements RepositoryOwner { login: String! databaseId: Int }
  type User implements RepositoryOwner { login: String! databaseId: Int }
  type Repository {
    nameWithOwner: String!
    databaseId: Int
    owner: RepositoryOwner!
    object(oid: GitObjectID, expression: String): GitObject
    ref(qualifiedName: String!): Ref
  }
  type Query { repository(owner: String!, name: String!): Repository }
`);

/** The SHA of a named commit, the same in every run. */
export function shaOf(repository: string, commit: string): string {
  return createHash('sha1').update(`${repository.toLowerCase()} ${commit}`).digest('hex');
}

/** The SHA of the tag object of an annotated tag. */
export function tagObjectOf(repository: string, tag: string): string {
  return shaOf(repository, `tag object ${tag}`);
}

/** Answers questions about one repository. */
class Repository {
  readonly name: string;
  readonly fake: FakeRepository;

  constructor(name: string, fake: FakeRepository) {
    this.name = name;
    this.fake = fake;
  }

  sha(commit: string): string {
    return shaOf(this.name, commit);
  }

  commit(sha: string): FoundCommit | undefined {
    const found = Object.entries(this.fake.commits).find(([name]) => this.sha(name) === sha);
    return found && { sha, files: found[1].files ?? { 'action.yml': JAVASCRIPT_ACTION } };
  }

  history(sha: string): readonly string[] {
    const { commits } = this.fake;
    const names: string[] = [];
    let name = Object.keys(commits).find((candidate) => this.sha(candidate) === sha);
    while (name) {
      names.push(this.sha(name));
      name = commits[name]?.parent;
    }
    return names;
  }

  /** What a full ref name points at. */
  ref(qualified: string): { readonly sha: string; readonly type: string } | undefined {
    const tag = qualified.startsWith('refs/tags/') ? qualified.slice('refs/tags/'.length) : '';
    const branch = qualified.startsWith('refs/heads/') ? qualified.slice('refs/heads/'.length) : '';
    if (tag && this.fake.annotated?.includes(tag)) {
      return { sha: tagObjectOf(this.name, tag), type: 'tag' };
    }
    const commit = tag ? this.fake.tags?.[tag] : this.fake.branches[branch];
    return commit === undefined ? undefined : { sha: this.sha(commit), type: 'commit' };
  }

  /** Follows a tag object to its commit. */
  peel(sha: string): string {
    const tag = this.fake.annotated?.find((name) => tagObjectOf(this.name, name) === sha);
    const commit = tag && this.fake.tags?.[tag];
    return commit ? this.sha(commit) : sha;
  }

  /** Resolves a commit expression as git does: a full name, a SHA, a tag, a branch. */
  resolve(expression: string): FoundCommit | undefined {
    const name = expression.replace('^{commit}', '');
    const candidates = [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`];
    const ref = candidates.map((candidate) => this.ref(candidate)).find(Boolean);
    return this.commit(this.peel(name.toLowerCase())) ?? (ref && this.commit(this.peel(ref.sha)));
  }

  named(refs: Readonly<Record<string, string>>): readonly { name: string; sha: string }[] {
    return Object.entries(refs).map(([name, commit]) => ({ name, sha: this.sha(commit) }));
  }
}

function graphqlRepository(repository: Repository): Readonly<Record<string, unknown>> {
  const { id } = repository.fake;
  const commitObject = ({ sha, files }: FoundCommit): unknown => ({
    __typename: 'Commit',
    oid: sha,
    file: ({ path }: { readonly path: string }) => {
      const text = files[path];
      const oid = sha;
      return text === undefined
        ? null
        : { oid, object: { __typename: 'Blob', oid, text, isTruncated: false } };
    },
  });
  return {
    nameWithOwner: repository.name,
    databaseId: id,
    owner: {
      __typename: 'Organization',
      login: repository.name.split('/')[0],
      databaseId: id + OWNER_ID_OFFSET,
    },
    object: ({ oid, expression }: { readonly oid?: string; readonly expression?: string }) => {
      if (oid && repository.peel(oid) !== oid) {
        return { __typename: 'Tag', oid };
      }
      const found = oid ? repository.commit(oid) : repository.resolve(expression ?? '');
      return found ? commitObject(found) : null;
    },
    ref: ({ qualifiedName }: { readonly qualifiedName: string }) =>
      repository.ref(qualifiedName) ? { name: qualifiedName } : null,
  };
}

type Route = readonly [
  pattern: RegExp,
  answer: (repository: Repository, match: readonly string[], query: URLSearchParams) => unknown,
];

function page<TValue>(values: readonly TValue[], query: URLSearchParams): readonly TValue[] {
  const size = Number(query.get('per_page') ?? 30);
  const start = (Number(query.get('page') ?? 1) - 1) * size;
  return values.slice(start, start + size);
}

/** Each pattern matches the part of a path after `/repos/{owner}/{repo}`. */
const ROUTES: readonly Route[] = [
  [
    // The repository itself. Matches ""; rejects "/tags".
    // https://regex101.com/?flavor=javascript&regex=%5E%24&flags=gm&testString=%0A%2Ftags
    /^$/,
    ({ name, fake }) => ({
      id: fake.id,
      full_name: name,
      default_branch: Object.keys(fake.branches)[0],
      owner: { id: fake.id + OWNER_ID_OFFSET, login: name.split('/')[0] },
    }),
  ],
  [
    // A list of tags. Matches "/tags"; rejects "/tags/v4".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Ftags%24&flags=gm&testString=%2Ftags%0A%2Ftags%2Fv4
    /^\/tags$/,
    (repository, _, query) =>
      page(repository.named(repository.fake.tags ?? {}), query).map(({ name, sha }) => ({
        name,
        commit: { sha },
      })),
  ],
  [
    // A list of branches. Matches "/branches"; rejects "/branches/main".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fbranches%24&flags=gm&testString=%2Fbranches%0A%2Fbranches%2Fmain
    /^\/branches$/,
    (repository, _, query) => {
      const isProtected = (name: string): boolean =>
        repository.fake.protectedBranches?.includes(name) ?? false;
      const all = repository
        .named(repository.fake.branches)
        .map(({ name, sha }) => ({ name, commit: { sha }, protected: isProtected(name) }));
      return page(query.get('protected') ? all.filter((branch) => branch.protected) : all, query);
    },
  ],
  [
    // One ref, which may contain slashes. Matches "/git/ref/tags/v4" → ("tags/v4"); rejects "/git/refs".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fgit%5C%2Fref%5C%2F%28.%2B%29%24&flags=gm&testString=%2Fgit%2Fref%2Ftags%2Fv4%0A%2Fgit%2Frefs
    /^\/git\/ref\/(.+)$/,
    (repository, [, ref = '']) => {
      const object = repository.ref(`refs/${ref}`);
      return object && { ref: `refs/${ref}`, object };
    },
  ],
  [
    // The branches that start with a text. Matches "/git/matching-refs/heads/v" → ("v"); rejects "/git/matching-refs/tags/v".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fgit%5C%2Fmatching-refs%5C%2Fheads%5C%2F%28.%2A%29%24&flags=gm&testString=%2Fgit%2Fmatching-refs%2Fheads%2Fv%0A%2Fgit%2Fmatching-refs%2Ftags%2Fv
    /^\/git\/matching-refs\/heads\/(.*)$/,
    (repository, [, prefix = '']) =>
      repository
        .named(repository.fake.branches)
        .filter(({ name }) => name.startsWith(prefix))
        .map(({ name, sha }) => ({ ref: `refs/heads/${name}`, object: { sha, type: 'commit' } })),
  ],
  [
    // One tag object. Matches "/git/tags/0a1b" → ("0a1b"); rejects "/git/tags/".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fgit%5C%2Ftags%5C%2F%28.%2B%29%24&flags=gm&testString=%2Fgit%2Ftags%2F0a1b%0A%2Fgit%2Ftags%2F
    /^\/git\/tags\/(.+)$/,
    (repository, [, sha = '']) =>
      repository.peel(sha) === sha
        ? undefined
        : { sha, object: { sha: repository.peel(sha), type: 'commit' } },
  ],
  [
    // One commit object. Matches "/git/commits/0a1b" → ("0a1b"); rejects "/commits/0a1b".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fgit%5C%2Fcommits%5C%2F%28.%2B%29%24&flags=gm&testString=%2Fgit%2Fcommits%2F0a1b%0A%2Fcommits%2F0a1b
    /^\/git\/commits\/(.+)$/,
    (repository, [, sha = '']) => {
      const commit = repository.commit(sha);
      return commit && { sha: commit.sha };
    },
  ],
  [
    // The commit of a ref or SHA. Matches "/commits/refs/tags/v4" → ("refs/tags/v4"); rejects "/git/commits/0a1b".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fcommits%5C%2F%28.%2B%29%24&flags=gm&testString=%2Fcommits%2Frefs%2Ftags%2Fv4%0A%2Fgit%2Fcommits%2F0a1b
    /^\/commits\/(.+)$/,
    (repository, [, ref = '']) => {
      const commit = repository.resolve(ref);
      return commit && { sha: commit.sha };
    },
  ],
  [
    // A comparison of two commits. Matches "/compare/0a...1b" → ("0a", "1b"); rejects "/compare/0a..1b".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Fcompare%5C%2F%28.%2B%29%5C.%5C.%5C.%28.%2B%29%24&flags=gm&testString=%2Fcompare%2F0a...1b%0A%2Fcompare%2F0a..1b
    /^\/compare\/(.+)\.\.\.(.+)$/,
    (repository, [, base = '', head = '']) => {
      const baseHistory = repository.history(base);
      const headHistory = repository.history(head);
      const common = headHistory.find((sha) => baseHistory.includes(sha));
      const ahead = headHistory.indexOf(common ?? '');
      const behind = baseHistory.indexOf(common ?? '');
      const status = `${ahead > 0 ? 'ahead' : ''}${behind > 0 ? 'behind' : ''}` || 'identical';
      return (
        common && {
          status: status === 'aheadbehind' ? 'diverged' : status,
          ahead_by: ahead,
          behind_by: behind,
          merge_base_commit: { sha: common },
        }
      );
    },
  ],
  [
    // A list of releases. Matches "/releases"; rejects "/releases/latest".
    // https://regex101.com/?flavor=javascript&regex=%5E%5C%2Freleases%24&flags=gm&testString=%2Freleases%0A%2Freleases%2Flatest
    /^\/releases$/,
    ({ fake }) =>
      Object.entries(fake.releases ?? {}).map(([tag, published]) => ({
        tag_name: tag,
        published_at: published,
        immutable: false,
      })),
  ],
];

// The path of a repository's REST request. Matches "/repos/a/b/tags" → ("a/b", "/tags"); rejects "/user".
// https://regex101.com/?flavor=javascript&regex=%5E%5C%2Frepos%5C%2F%28%5B%5E%2F%5D%2B%5C%2F%5B%5E%2F%5D%2B%29%28.%2A%29%24&flags=gm&testString=%2Frepos%2Fa%2Fb%2Ftags%0A%2Fuser
const REPOSITORY_PATH = /^\/repos\/([^/]+\/[^/]+)(.*)$/;

/** A made-up GitHub that answers the requests of both tools. */
export class FakeGitHub implements GitHubClient {
  readonly #world: FakeWorld;
  /** Every request so far, such as `GET /repos/a/b/tags` or `graphql`. */
  readonly requests: string[] = [];

  constructor(world: FakeWorld) {
    this.#world = world;
  }

  #repository(asked: string): Repository | undefined {
    const find = (names: Readonly<Record<string, unknown>>, name: string): string | undefined =>
      Object.keys(names).find((other) => other.toLowerCase() === name.toLowerCase());
    const { repositories, renamed = {} } = this.#world;
    const old = find(repositories, asked) ? undefined : find(renamed, asked);
    const name = find(repositories, old ? (renamed[old] ?? '') : asked);
    const fake = name && repositories[name];
    return fake ? new Repository(name, fake) : undefined;
  }

  #failure(request: string): FakeResponse | undefined {
    this.requests.push(request);
    const failure = this.#world.failures?.find((other) => request.startsWith(other.request));
    return failure && { status: failure.status, body: { message: 'made-up failure' } };
  }

  /** Answers `GET` for a path below the API's root. */
  get(path: string, query: URLSearchParams): FakeResponse {
    const failure = this.#failure(`GET ${path}`);
    if (failure) {
      return failure;
    }
    const [, name = '', rest = ''] = REPOSITORY_PATH.exec(path) ?? [];
    const repository = this.#repository(name);
    if (!repository) {
      return NOT_FOUND;
    }
    const [body] = ROUTES.flatMap(([pattern, answer]) => {
      const match = pattern.exec(rest);
      return match ? [answer(repository, match, query)] : [];
    });
    return body ? { status: 200, body } : NOT_FOUND;
  }

  /** Runs a GraphQL query, and answers with the whole response body. */
  async query(
    source: string,
    variableValues: Readonly<Record<string, unknown>>,
  ): Promise<FakeResponse> {
    const failure = this.#failure('graphql');
    if (failure) {
      return failure;
    }
    const rootValue = {
      repository: ({ owner, name }: { readonly owner: string; readonly name: string }) => {
        const repository = this.#repository(`${owner}/${name}`);
        if (!repository) {
          const message = `Could not resolve to a Repository with the name '${owner}/${name}'.`;
          throw new GraphQLError(message, { extensions: { type: 'NOT_FOUND' } });
        }
        return graphqlRepository(repository);
      },
    };
    const result = await graphql({ schema: SCHEMA, source, rootValue, variableValues });
    const errors = result.errors?.map(({ message, path, extensions }) => ({
      message,
      path,
      type: extensions['type'],
    }));
    return { status: 200, body: { data: result.data, ...(errors && { errors }) } };
  }

  async rest(route: string, parameters: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
    const [method = '', template = ''] = route.split(' ');
    const used = Object.keys(parameters).filter((name) => template.includes(`{${name}}`));
    const path = used.reduce(
      (current, name) => current.replace(`{${name}}`, () => String(parameters[name])),
      template,
    );
    const query = new URLSearchParams(
      Object.entries(parameters)
        .filter(([name]) => !used.includes(name))
        .map(([name, value]) => [name, String(value)]),
    );
    if (method !== 'GET') {
      throw new Error(`unexpected request: ${route}`);
    }
    return readBody(this.get(path, query));
  }

  async graphql(
    query: string,
    variables: Readonly<Record<string, unknown>> = {},
  ): Promise<unknown> {
    const body = readBody(await this.query(query, variables)) as {
      // The shape that query() above returns.
      readonly data: unknown;
      readonly errors?: readonly { readonly message: string }[];
    };
    if (body.errors) {
      const [first] = body.errors;
      throw Object.assign(new Error(first?.message), { data: body.data, errors: body.errors });
    }
    return body.data;
  }
}

function readBody({ status, body }: FakeResponse): unknown {
  if (status !== 200) {
    throw Object.assign(new Error(`HTTP ${status}`), { status });
  }
  return body;
}
