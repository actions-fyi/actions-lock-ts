import { expect, test } from 'vitest';
import { GitHub } from '../src/github.ts';
import { Resolver } from '../src/resolver.ts';
import { FakeGitHub, type FakeRepository } from './fake-github.ts';
import { composite } from './support.ts';

function action(manifest: string, id: number): FakeRepository {
  return {
    id,
    commits: { a: { files: { 'action.yml': manifest } } },
    tags: { v1: 'a' },
    branches: { main: 'a' },
  };
}

/** Actions `o/a0` to `o/a<count - 1>`, each of which uses the next one. */
function chain(count: number): Readonly<Record<string, FakeRepository>> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => {
      const uses = index + 1 < count ? [`o/a${index + 1}@v1`] : [];
      return [`o/a${index}`, action(composite(...uses), index + 1)];
    }),
  );
}

async function resolve(repositories: Readonly<Record<string, FakeRepository>>) {
  const github = new FakeGitHub({ repositories });
  const start = { owner: 'o', repo: 'a0', path: '', ref: 'v1' };
  const resolution = await new Resolver(new GitHub(github), [], []).resolve([start]);
  return { ...resolution, requests: github.requests };
}

test.each([
  [10, []],
  [11, [{ kind: 'too-deep' }]],
])('follows %i levels of actions', async (count, expected) => {
  const { problems, dependencies } = await resolve(chain(count));
  expect(problems).toEqual(expected);
  expect(dependencies).toHaveLength(10);
});

test('reads actions that use each other once', async () => {
  const { problems, dependencies, requests } = await resolve({
    'o/a0': action(composite('o/a1@v1'), 1),
    'o/a1': action(composite('o/a0@v1', 'O/A1@v1'), 2),
  });
  expect(problems).toEqual([]);
  expect(dependencies).toHaveLength(2);
  expect(requests).toHaveLength(2);
});

test('reports the actions that GitHub does not have', async () => {
  const { problems, dependencies } = await resolve({
    'o/a0': action(composite('o/gone@v1', './here', '$/there@v1'), 1),
  });
  expect(dependencies).toHaveLength(1);
  expect(problems.map(({ kind }) => kind)).toEqual(['local', 'versioned', 'lookup']);
});
