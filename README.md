# actions-lock-ts

Reads, checks and writes GitHub Actions lockfiles (`.github/workflows/actions.lock`) in TypeScript. It gives the same results as [`gh actions-lock`](https://github.com/github/gh-actions-lock), and uses no Node.js APIs, so it also runs in Cloudflare Workers.

```sh
npm install @actions-fyi/actions-lock
```

## Create or update a lockfile

`lock` looks up the actions of every workflow on GitHub, with the actions they use themselves, and returns the files to change. It writes nothing itself.

```ts
import { Octokit } from 'octokit';
import { lock, type GitHubClient } from '@actions-fyi/actions-lock';

const octokit = new Octokit({ auth: token });
const github: GitHubClient = {
  rest: async (route, parameters) => (await octokit.request(route, parameters)).data,
  graphql: async (query, variables) => await octokit.graphql(query, variables),
};

const { valid, findings, changes } = await lock(files, github);
for (const [path, content] of changes) {
  // `content` is the new text of the file, or undefined when it has to be deleted.
}
```

`files` reads the repository, as described [below](#check-a-repository). Any other GitHub client works as well, if it meets the two requirements that the comments of `GitHubClient` describe. The library sends at most four requests at a time and asks nothing twice, but it does not limit how many it sends: a workflow with thousands of actions needs thousands. When you lock repositories that you don't trust, count the requests in your client.

A run is all or nothing. If one finding is an error that `lock` can't repair, `valid` is false and `changes` is empty.

A locked pin stays as it is while it is valid. These options change that:

| Option                | Effect                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `narrow: false`       | Keeps a ref such as `v4`. By default it becomes the full version at the same commit, such as `v4.2.1`, in the workflow too. |
| `relock`              | Looks up every action again and moves the pins to where their refs point now.                                               |
| `acceptMoved`         | Like `relock`, and also replaces pins whose commit is no longer in the history of their ref.                                |
| `migrateLocalActions` | Turns `./…` actions of the repository into `$/…`.                                                                           |
| `onboard: false`      | Refuses to add workflows and actions that have no entry yet.                                                                |
| `paths`               | Handles only the given workflows.                                                                                           |

## Check a repository

`verify(files, github)` makes the same checks and changes nothing. It finds workflows and lockfiles that disagree, commits that don't belong to the locked repository, and refs that have moved.

A finding with `retryable: true` means that GitHub did not answer, so the same check may pass later. When GitHub rejects the credentials, `lock` and `verify` throw the client's own error.

`verifyLocal` does the part that needs no requests. It reads files through an object that you provide, so they can come from a disk, an API or memory:

```ts
import { verifyLocal } from '@actions-fyi/actions-lock';

const files = new Map([
  ['.github/workflows/ci.yml', 'jobs: { test: { steps: [{ uses: actions/checkout@v4 }] } }'],
]);

const report = await verifyLocal({
  list: async (directory) =>
    [...files.keys()]
      .filter((path) => path.startsWith(`${directory}/`))
      .map((path) => path.slice(directory.length + 1)),
  read: async (path) => files.get(path),
});

report.valid; // false
report.findings[0]?.category; // 'not-pinned'
```

Only findings with severity `error` make a report invalid. `verifyLocal` can't tell whether a locked commit is genuine.

`list` and `read` must not follow symbolic links out of the repository.

## Read and write a lockfile

```ts
import { parseLockfile, serializeLockfile } from '@actions-fyi/actions-lock';

const lockfile = parseLockfile(text);
const written = serializeLockfile(lockfile);
```

`parseLockfile` reads formats v0.0.1 to v0.0.3. It throws a `LockfileError` for anything else; its `code` is `future-version` when a newer tool wrote the file, which should then be left alone.

`serializeLockfile` writes format v0.0.3, byte for byte as `gh actions-lock` does. It leaves out entries that no workflow uses, and returns `undefined` when the lockfile should be deleted.

For a repository on a `ghe.com` tenant, pass `{ homeHost: 'octocorp.ghe.com' }` to every function that takes options.

## Read a workflow

`scanWorkflow(text)` returns the `uses:` values of a workflow by kind. `parseUses(value)` says what a single value refers to.

## Differences from the Go tool

[PARITY.md](PARITY.md) lists every known difference and its reason.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm format
```
