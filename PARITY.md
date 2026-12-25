# Differences from the Go tool

The reference is [`gh actions-lock`](https://github.com/github/gh-actions-lock) as of 2026-12-02, with version 0.0.6 of the [`actions-lockfile`](https://github.com/github/actions-lockfile) parser. Where the two disagree about the content of a lockfile, the Go tool is right and this library has a bug, unless the difference is listed here.

Each `expected.lock` in `test/fixtures/lockfiles` was written by the Go code from the `input.lock` beside it. To update one, load `input.lock` with the Go tool's `LoadStateAt` and call `Save`.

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

## Messages

- YAML syntax errors, wrong shapes, repeated keys, missing action files and newer lockfile formats are worded differently.
- When a file has several errors, another one may be reported first.

Findings use the same categories, severities and wording as the Go tool.

## Left out

- `--ignore-local-actions`, and checking only some workflows.
- The `confidence`, `required_by` and `doc_url` fields of a finding.
- Protection against symbolic links. The caller provides the files and has to handle links.
- Everything that needs GitHub: resolving refs, and checking that a locked commit belongs to its ref.
- Rewriting workflows.

`serializeLockfile` returns `undefined` where the Go tool deletes the file.
