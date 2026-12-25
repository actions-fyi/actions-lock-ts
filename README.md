# actions-lock-ts

Reads, checks and writes GitHub Actions lockfiles (`.github/workflows/actions.lock`) in TypeScript. It gives the same results as [`gh actions-lock`](https://github.com/github/gh-actions-lock), and uses no Node.js APIs, so it also runs in Cloudflare Workers.

The library does not resolve tags and branches through GitHub yet, so it can't create a lockfile for new actions. It is not published to npm.

## Check a repository

`verifyLocal` compares every workflow with the lockfile. It reads files through an object that you provide, so they can come from a disk, an API or memory:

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

Only findings with severity `error` make a report invalid. The check never asks GitHub whether a locked commit is genuine.

`list` and `read` must not follow symbolic links out of the repository.

## Read and write a lockfile

```ts
import { parseLockfile, serializeLockfile } from '@actions-fyi/actions-lock';

const lockfile = parseLockfile(text);
const written = serializeLockfile(lockfile);
```

`parseLockfile` reads formats v0.0.1 to v0.0.3. It throws a `LockfileError` for anything else; its `code` is `future-version` when a newer tool wrote the file, which should then be left alone.

`serializeLockfile` writes format v0.0.3, byte for byte as `gh actions-lock` does. It leaves out entries that no workflow uses, and returns `undefined` when the lockfile should be deleted.

For a repository on a `ghe.com` tenant, pass `{ homeHost: 'octocorp.ghe.com' }` to all three functions.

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
