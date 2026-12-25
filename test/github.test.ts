import { describe, expect, test, vi } from 'vitest';
import { lock, verify, type GitHubClient } from '../src/index.ts';
import { GitHub } from '../src/github.ts';
import { attempt, LookupError, toLookupError } from '../src/github-client.ts';
import { FakeGitHub, shaOf, type FakeWorld } from './fake-github.ts';
import { repository, workflow, WORKFLOW_PATH } from './support.ts';

const WORLD: FakeWorld = {
  repositories: {
    'octo/tool': { id: 1, commits: { a: {} }, tags: { v1: 'a' }, branches: { main: 'a' } },
  },
};

/** An error as a GitHub client throws it for a response. */
function httpError(status: number, headers: unknown = {}): Error {
  return Object.assign(new Error('refused'), { status, response: { headers } });
}

function graphqlError(type: string, path: readonly unknown[] = []): Error {
  return Object.assign(new Error('refused'), { errors: [{ type, message: 'refused', path }] });
}

/** A client that gives every request the same error. */
function failing(error: Error): GitHubClient {
  const fail = async (): Promise<never> => {
    throw error;
  };
  return { rest: fail, graphql: fail };
}

describe('toLookupError', () => {
  test.each([
    ['no response', new Error('socket closed'), { transient: true, isRateLimited: false }],
    ['an outage', httpError(502), { transient: true, isRateLimited: false }],
    ['a refusal', httpError(403), { transient: false, isRateLimited: false }],
    ['too many requests', httpError(429), { transient: true, isRateLimited: true }],
    [
      'a spent rate limit',
      httpError(403, { 'x-ratelimit-remaining': '0' }),
      { transient: true, isRateLimited: true },
    ],
    [
      'a secondary rate limit in a Headers object',
      httpError(403, new Headers({ 'Retry-After': '60' })),
      { transient: true, isRateLimited: true },
    ],
    [
      'a rate limit of GraphQL',
      graphqlError('RATE_LIMITED'),
      { transient: true, isRateLimited: true, isQueryError: false },
    ],
    [
      'a refused query',
      graphqlError('MAX_NODE_LIMIT_EXCEEDED'),
      { transient: false, isQueryError: true },
    ],
  ])('recognizes %s', (_, error, expected) => {
    expect(toLookupError(error)).toMatchObject(expected);
  });

  test('passes rejected credentials on', () => {
    const error = httpError(401);
    expect(() => toLookupError(error)).toThrow(error);
  });
});

describe('GitHub.actionFiles', () => {
  const requests = Array.from({ length: 8 }, () => ({
    repository: 'octo/tool',
    path: '',
    ref: 'v1',
  }));

  test('splits a query that GitHub finds too expensive', async () => {
    const fake = new FakeGitHub(WORLD);
    const query = vi.fn<GitHubClient['graphql']>(async (source, variables) => {
      if (source.includes('a2:')) {
        throw graphqlError('MAX_NODE_LIMIT_EXCEEDED');
      }
      return await fake.graphql(source, variables);
    });
    const github = new GitHub({ rest: fake.rest.bind(fake), graphql: query });
    const files = await github.actionFiles(requests);
    const commit = shaOf('octo/tool', 'a');
    expect(files).toEqual(requests.map(() => expect.objectContaining({ commit })));
    expect(query).toHaveBeenCalledTimes(7);
  });

  test('does not split a query for an outage', async () => {
    const query = vi.fn<GitHubClient['graphql']>().mockRejectedValue(httpError(502));
    const github = new GitHub({ rest: query, graphql: query });
    const files = await github.actionFiles(requests);
    expect(files.every((file) => file instanceof LookupError && file.transient)).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
  });

  test('sends at most four requests at a time', async () => {
    const fake = new FakeGitHub(WORLD);
    let running = 0;
    let most = 0;
    const github = new GitHub({
      rest: fake.rest.bind(fake),
      graphql: async (source, variables) => {
        running++;
        most = Math.max(most, running);
        await new Promise((resolve) => {
          setTimeout(resolve, 1);
        });
        running--;
        return await fake.graphql(source, variables);
      },
    });
    await github.actionFiles(Array.from({ length: 200 }, () => requests[0] ?? expect.fail()));
    expect(most).toBe(4);
  });
});

test('GitHub asks each question once, but asks again after a failure', async () => {
  const fake = new FakeGitHub(WORLD);
  const rest = vi
    .fn<GitHubClient['rest']>(fake.rest.bind(fake))
    .mockRejectedValueOnce(httpError(502));
  const github = new GitHub({ rest, graphql: fake.graphql.bind(fake) });
  expect(await attempt(github.recentTags('octo/tool'))).toBeInstanceOf(LookupError);
  const [first, second] = await Promise.all([
    github.recentTags('octo/tool'),
    github.recentTags('Octo/Tool'),
  ]);
  expect(first).toBe(second);
  expect(rest).toHaveBeenCalledTimes(2);
});

describe('lock and verify', () => {
  const files = repository({ [WORKFLOW_PATH]: workflow('octo/tool@v1') });

  test.each([
    ['is unreachable', new Error('socket closed'), 'once the GitHub API is reachable'],
    ['limits the rate', httpError(429), 'once the rate limit resets'],
  ])('writes nothing and says to try again when GitHub %s', async (_, error, advice) => {
    const { valid, changes, findings } = await lock(files, failing(error));
    expect({ valid, size: changes.size }).toEqual({ valid: false, size: 0 });
    expect(findings).toContainEqual(
      expect.objectContaining({ retryable: true, remediation: expect.stringContaining(advice) }),
    );
  });

  test.each([
    ['lock', lock],
    ['verify', verify],
  ])('%s rejects when GitHub rejects the credentials', async (_, run) => {
    const { changes } = await lock(files, new FakeGitHub(WORLD));
    const locked = repository({
      [WORKFLOW_PATH]: changes.get(WORKFLOW_PATH) ?? workflow('octo/tool@v1'),
      '.github/workflows/actions.lock': changes.get('.github/workflows/actions.lock') ?? '',
    });
    const error = httpError(401);
    await expect(run(locked, failing(error))).rejects.toBe(error);
  });
});
