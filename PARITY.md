# Differences from the Go tool

The reference is [`gh actions-lock`](https://github.com/github/gh-actions-lock) as of 2026-12-02, with version 0.0.6 of the [`actions-lockfile`](https://github.com/github/actions-lockfile) parser. Where the two disagree about the content of a lockfile, the Go tool is right and this library has a bug, unless the difference is listed here.

Each `expected.lock` in `test/fixtures/lockfiles` was written by the Go code from the `input.lock` beside it. To update one, load `input.lock` with the Go tool's `LoadStateAt` and call `Save`.

`test/fixtures/scenarios.json` holds what the Go tool did in each scenario of `test/scenarios`, against a made-up GitHub. To record it again, build the Go tool and run:

```sh
node scripts/record-scenarios.ts <path to gh-actions-lock>
```

## Content that only the Go tool accepts

Two YAML parsers can read unusual content differently, and a check that misses a `uses:` is worse than one that refuses a file. So this library refuses:

- Quoted text that continues on a less indented line, and content after a `...` line.
- Some malformed YAML that the Go parser tolerates.
- Explicit tags such as `!!str`, and merge keys (`<<`), in a lockfile.
- Anchors that are used again (`*name`) in a lockfile, because a small file could then stand for a huge one.
- Merge keys in a workflow or action file. GitHub Actions does not support them.
- Repeated keys in the parts of a workflow that lead to a `uses:`. The Go tool checks only the first one.
- Carriage returns without a line feed, control characters, and the line breaks U+0085, U+2028 and U+2029.
- Workflow and action files larger than 1 MiB. The Go tool has this limit only for lockfiles.
- Owner and repository IDs above 2^53 - 1, which JavaScript numbers can't hold exactly.
- `$/` paths that leave the repository and enter it again, such as `$/../name/action`. A library that reads files through an interface does not know the name of the folder.
- GitHub Enterprise Server hosts. Only `github.com` and `ghe.com` tenants are supported.

A `./` action whose file only the Go tool can read is a warning here and can be an error there.

## Content that only this library accepts

A few kinds of malformed YAML, such as a tab after `- `. In comparisons on generated files, both tools found the same `uses:` values in every workflow that both accepted.

## Looking up and locking

Safer results:

- A pin that a workflow lists without an entry is locked again. The Go tool stops with "missing SHA for …".
- An action file on GitHub that mentions `composite` but can't be read is an error. Otherwise the actions it uses would go missing without notice.
- A folder of a repository that is already locked at the same ref is read at the locked commit. The Go tool reads what the ref points at now, so it can record actions that the locked commit does not use. The entry also stays at its commit when the repository was renamed.
- A `uses:` with a YAML anchor, an alias or escapes is never edited, because the edit could change other steps. If it has to change, because the repository was renamed, the result is a `repo-renamed` error.
- Only a real comment behind a value is removed with the old version, and line endings are kept.
- A verified pin is not narrowed to a tag with an `@` in its name, which no `uses:` could name.

The same result however it is written or run:

- Repository names are compared without regard to case everywhere. The Go tool can lose a `uses` relation when two files spell a name differently.
- When entries of one repository record different IDs, `repo-replaced` always names the same one. The Go tool's choice varies between runs.

Findings:

- Problems of an entry that another workflow has locked are reported for every workflow that uses it.
- Refused writes, two entries that would get the same name, invalid files and invalid `$/` refs are findings. The Go tool stops with an error for some of them.
- `repo-renamed` and `ref-moved` warnings are left out when the run itself settled them.
- `version-ref` names its action in `dependency`. `run-only` is also reported with `relock`.
- An entry on another host than `homeHost` throws a `LockfileError` with the code `other-host`.

## Only in this library

`lockChanges` has no counterpart in the Go tool, which always looks at whole workflows. For a base without errors, it writes the same lockfile as `lock`, with these exceptions:

- It leaves alone what the head didn't change: it doesn't narrow or migrate an older line, and doesn't ask GitHub about an older pin.
- When the head uses another folder of a locked action, it reads what that folder uses. `lock` stops with `incomplete-lockfile`, because the recorded uses lack it. If the folders in use have changed, uses that none of them has are removed.
- Pins that the head dropped come back from the base. `lock` looks them up again.
- An action that the head has locked at a partial version stays there.
- An entry that the head added or moved to an older commit than its tag or branch names now is replaced. `lock` keeps every commit in the ref's history, which its README names as a limitation. Here the base tells which entries were there before.
- A new action in a workflow that the lockfile leaves out is an error. `lock` would add the workflow.

The categories `pin-moved` and `pin-outdated` are its own as well.

## Messages

- YAML syntax errors, wrong shapes, repeated keys, missing action files and newer lockfile formats are worded differently.
- When a file has several errors, another one may be reported first.

- The advice to try again names no time, and the age of a release has a single unit.
- A missing action of the repository itself is described without a path on disk.

Otherwise findings use the same categories, severities and wording as the Go tool.

## Left out

- The `confidence`, `required_by` and `doc_url` fields of a finding.
- Protection against symbolic links. The caller provides the files and has to handle links.
- Retries, and other ways to sign in after GitHub refused a request. The caller's client can do both.
- Looking up actions on another host than the repository's own.
- `--fail-on-warning`, and the cooldown in the user's own settings. Only the repository's Dependabot configuration is read.
- The terminal interface, and everything that uses a local `git` or `gh`.

`serializeLockfile` returns `undefined` where the Go tool deletes the file.
