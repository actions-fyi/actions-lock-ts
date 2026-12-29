# actions-lock-ts

Reads, checks and writes GitHub Actions lockfiles (`.github/workflows/actions.lock`) in TypeScript. It gives the same results as [`gh actions-lock`](https://github.com/github/gh-actions-lock), and uses no Node.js APIs, so it also runs in Cloudflare Workers.

To keep the lockfile of a repository correct without writing code, see [Actions Lock Bot](https://lock.actions.fyi), a GitHub App built on this library.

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

## Update only what a change needs

`lock` brings the whole lockfile up to date. For a pull request that is too much: a lockfile makes sure that the code you reviewed is the code that runs, so the update should hold nothing that the pull request didn't ask for. `lockChanges` compares two versions of a repository, and returns only the update that the changes between them call for:

```ts
import { lockChanges } from '@actions-fyi/actions-lock';

const { valid, findings, older, changes } = await lockChanges(base, head, github);
```

`base` and `head` read files like `files` above. For a pull request, `base` is the commit that its branch started from, not the current state of the target branch. `changes` holds the files to change in `head`.

- An action that the head adds, or whose version it changes, gets an entry, along with the actions it uses in turn. The other actions of the same workflow are left alone, and their lines too.
- An action that is still used keeps its commit. When the head dropped its entry, the entry comes back from the base, even if the tag has moved since.
- An entry that the head added or changed itself is checked with GitHub, and has to be at the commit that its tag or branch names now. If it is at an older one, `changes` replaces it and a `pin-outdated` warning says so. That also happens when the tag or branch moved after the head was locked, which is mostly the case for branches. An action that `uses:` names by its commit SHA is not affected.
- If an entry has another commit than in the base for the same version, that is a `pin-moved` warning.
- Entries that nothing uses any more are removed.
- Errors that the base had already are in `older`. They don't make the result invalid and aren't repaired. `lockChanges` finds them without asking GitHub, so it does not notice when an unchanged pin has become unreachable. `verify` does.
- A workflow that the lockfile leaves out stays out, unless all its actions are new. Locking only some of its actions would break it. So an action or a version that the head adds there is an error, until the head locks the whole workflow with `gh actions-lock <path>`. With `onboard: false` it is only pointed out. When neither version has a lockfile, there is nothing to do.

The head's lockfile is right when `valid` is true and `changes` is empty.

`lockChanges` takes the options of `lock`, except for `paths`, `relock` and `acceptMoved`. `narrow` and `migrateLocalActions` only change lines that are new.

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
