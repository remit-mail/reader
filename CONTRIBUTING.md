# Contributing

Thanks for looking. Reader is early and the contribution process is still
taking shape, so this is a stub — expect it to grow.

## Ground rules

- Open an issue before a large change so we can agree on the approach.
- Keep pull requests focused: one change, with a clear description of the
  intent.
- The API and the database schema are generated from TypeSpec in `typespec/`.
  Change the `.tsp` source and regenerate; do not hand-edit generated output.
- Every operation in `typespec/main.tsp` needs these, and the build fails without
  them:
  - `@doc`. Its first sentence is the help of the command.
  - The permission it asks for, in `x-remit-scope`. A space between two asks for
    both. A tool that does the same asks for the same.
  - `@commandName`, or `@notCommand` with the reason.
  - `@toolEffect` unless it is a GET: `Destroy` when it can erase something for
    good or send mail, because that asks first. When only one value of a field
    does that, put `@harmlessWhen` on the field.
  - `@unixTime` on a time that is a number, or a person sees the number.

  Five more shape the assistant's tool. `@toolDescription` is its text, when the
  `@doc` says things only a developer needs. `@toolOpenWorld(true)` says that it
  reaches a server outside this install, such as a guest's mailbox.
  `@toolInputName` gives a header an argument name an assistant can write.
  `@toolIdempotent` says whether a second call changes anything, when the HTTP
  method says otherwise. `@toolPreset` makes several tools of one operation, each
  with a field filled in, such as `disable_person` and `enable_person`. A tool
  that is its operation and nothing more is listed in
  `packages/mcp-server/src/contract-tools.ts`; the rest is written by hand.

  Every operation the server runs needs a tool. When one with another name covers
  it, such as `list_labels` for getting one label, put that name in
  `x-remit-tool`, with a space between two. A test fails for an operation whose
  tool doesn't exist.

  `@notTool` with the reason keeps an operation off both the assistant and the
  command line: the server refuses it to every token, whatever a person approved.
  Use it for anything that proves who somebody is. When a tool that does the same
  is called something else than the operation in snake case, `@toolName` says
  what.
- CI runs build, type-check, and unit tests. Keep them green. A pull request
  that touches only prose skips every check: the jobs show as skipped and `gate`
  still has to pass. Prose is a `.md` file, anything in `docs/`, `LICENSE` or
  `NOTICE`. Touch one other file and everything runs.

## Local setup

```
npm ci
npx tsp compile ./typespec
npm run build --workspaces --if-present
npm test --workspaces --if-present
```

`npm run dev:sqlite` brings the app up from the worktree on the backend it
ships. See the README for the rest of the dev commands.

## The command line

The Rust in `packages/remit-cli` signs in and out, finds, reads, writes, sends
and tidies mail, and saves attachments and a copy of all mail. All its other
commands come from the contract: `make` writes them to `build/rust-client`, and
the crate compiles that as it is. You need [just](https://just.systems) and Rust.

```
make
cd packages/remit-cli
just build
```

CI runs `just lint` and `just test`, and signs the program in at the real server
with `npm run test:command-line -w @remit/mcp-server`.

People install it from the GitHub release `cli`. A merge to `main` that changes the
program or the contract builds it for Linux and macOS, installs it on clean machines, and
then replaces the files of that release. A pull request does the same without the last
step. `cli` stays a pre-release, because running servers look for their update in the
latest release.

## Changing the UI

The components, the web client and the Storybook live in
[remit-mail/reader-ui](https://github.com/remit-mail/reader-ui), which
publishes `@remit/ui` and `@remit/web-client`. A UI change lands there,
ships on a `ui-v*` tag, and reaches this repo when `packages/web` and
`packages/mcp-server` bump their exact pins.

## Reporting bugs and security issues

For ordinary bugs, open an issue with steps to reproduce. For anything with a
security impact, please report it privately rather than in a public issue.

## License

By contributing you agree that your contributions are licensed under the
project's MIT license.
