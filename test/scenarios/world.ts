import { shaOf, type FakeRepository, type FakeWorld } from '../fake-github.ts';
import { composite, workflow } from '../support.ts';

const DOCKER_ACTION = 'name: Docker\nruns:\n  using: docker\n  image: docker://alpine:3.19\n';

/** Repositories for every situation that the scenarios need. */
export const REPOSITORIES = {
  'actions/checkout': {
    id: 1,
    commits: {
      first: {},
      second: { parent: 'first' },
      third: { parent: 'second' },
      // A fork's commit, which GitHub serves under the upstream name as well.
      impostor: { parent: 'first' },
    },
    tags: { v4: 'second', 'v4.1.0': 'first', 'v4.2.1': 'second', v5: 'third', 'v5.0.0': 'third' },
    branches: { main: 'third' },
  },
  'actions/cache': {
    id: 2,
    commits: {
      first: {
        files: {
          'action.yml': 'runs:\n  using: node24\n  main: index.js\n',
          'restore/action.yml': 'runs:\n  using: node24\n  main: index.js\n',
          'save/action.yaml': composite('actions/checkout@v4'),
        },
      },
    },
    tags: { v4: 'first', 'v4.0.0': 'first' },
    branches: { main: 'first' },
  },
  'acme/composite': {
    id: 3,
    commits: {
      first: { files: { 'action.yml': composite('actions/checkout@v4', 'acme/leaf@v1') } },
      second: {
        parent: 'first',
        files: { 'action.yml': composite('acme/leaf@v1') },
      },
    },
    tags: { v1: 'first', 'v1.0.0': 'first', 'v2.0.0': 'second' },
    branches: { main: 'second' },
  },
  'acme/leaf': {
    id: 4,
    commits: { first: { files: { 'action.yaml': DOCKER_ACTION } } },
    tags: { v1: 'first' },
    branches: { main: 'first' },
  },
  'acme/tools': {
    id: 5,
    commits: {
      first: { files: { 'lint/action.yml': composite('acme/leaf@v1') } },
      second: { parent: 'first', files: { 'lint/action.yml': composite('acme/leaf@v1') } },
    },
    tags: { 'lint/v1': 'second', 'lint/v1.0.0': 'first', 'lint/v1.1.0': 'second' },
    branches: { main: 'second' },
  },
  'acme/annotated': {
    id: 6,
    commits: { first: {}, second: { parent: 'first' } },
    tags: { v1: 'second', 'v1.0.0': 'first', 'v1.0.1': 'second' },
    annotated: ['v1', 'v1.0.1'],
    branches: { main: 'second' },
  },
  'acme/new-name': {
    id: 7,
    commits: { first: {} },
    tags: { v1: 'first', 'v1.0.0': 'first' },
    branches: { main: 'first' },
  },
  'acme/forced': {
    id: 8,
    commits: { lost: {}, base: {}, current: { parent: 'base' } },
    tags: { v1: 'current', 'v1.0.0': 'current' },
    branches: { main: 'current' },
  },
  'acme/branches': {
    id: 9,
    commits: { first: {}, second: { parent: 'first' }, release: { parent: 'first' } },
    branches: { main: 'second', 'releases/v1': 'release' },
    protectedBranches: ['main'],
  },
  'acme/prerelease': {
    id: 10,
    commits: { first: {}, second: { parent: 'first' } },
    tags: { v2: 'second', 'v2.0.0-beta.1': 'second', 'v1.0.0': 'first' },
    branches: { main: 'second' },
  },
  'acme/nested-sha': {
    id: 11,
    commits: {
      first: {
        files: {
          'action.yml': composite(`actions/checkout@${shaOf('actions/checkout', 'second')}`),
        },
      },
    },
    tags: { v1: 'first' },
    branches: { main: 'first' },
  },
  'acme/uses-impostor': {
    id: 12,
    commits: {
      first: {
        files: {
          'action.yml': composite(`actions/checkout@${shaOf('actions/checkout', 'impostor')}`),
        },
      },
    },
    tags: { v1: 'first' },
    branches: { main: 'first' },
  },
  'acme/own-actions': {
    id: 13,
    commits: {
      first: {
        files: {
          'action.yml': composite('$/sub', 'acme/leaf@v1'),
          'sub/action.yml': composite('actions/checkout@v4'),
          'local/action.yml': composite('./sub'),
        },
      },
    },
    tags: { v1: 'first' },
    branches: { main: 'first' },
  },
  'acme/broken': {
    id: 14,
    commits: { first: { files: { 'action.yml': composite('acme/missing@v1') } } },
    tags: { v1: 'first' },
    branches: { main: 'first' },
  },
  'acme/reusable': {
    id: 15,
    commits: { first: { files: { '.github/workflows/build.yml': workflow('actions/cache@v4') } } },
    tags: { v1: 'first', 'v1.0.0': 'first' },
    branches: { main: 'first' },
  },
} as const satisfies Readonly<Record<string, FakeRepository>>;

export const WORLD: FakeWorld = {
  repositories: REPOSITORIES,
  renamed: { 'acme/old-name': 'acme/new-name' },
};
