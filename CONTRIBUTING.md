# Contributing

This guide is for working on the repository: checking changes, writing docs and cutting releases. To use the library, start with the [quick start](docs/quick-start.md).

## Set up

Use Node.js 26 (see `.nvmrc`) and pnpm 12.15.0 (see `packageManager`). The published packages support Node.js 24 and later.

```sh
pnpm install --frozen-lockfile
```

Run the install once at the root. The packages and examples share the root lockfile. Build before running examples, browser tests or the docs check. The build writes a `dist/` directory in each package. Each package has its own README and inherits the root LICENSE when pnpm packs it.

## Check your changes

```sh
pnpm check
pnpm test:package
git diff --check
```

- `pnpm check` builds once, then runs lint, Knip, type checking, the main test suites and the docs check.
- Use `pnpm typecheck` for TypeScript alone. `pnpm test` builds before running the suites. Run `pnpm build` first when testing one file with `node --test`.
- `pnpm test:package` packs all six packages, runs publint on the tarballs and checks installed dependencies, runtime and types in temporary projects.
- Lint warnings, unused lint exceptions and Knip findings all fail. Keep any lint exception next to the line it covers, with a reason.
- Knip also checks exports. Public entrypoint exports are API even if nothing in the repository calls them.

After building the library, run the example checks with the same commands as CI:

```sh
pnpm --filter './examples/*' --fail-if-no-match check
pnpm --filter './examples/*' --fail-if-no-match lint
pnpm --filter './examples/*' --fail-if-no-match --workspace-concurrency=1 test
```

Use `pnpm --dir examples/text-editor test` to run one example. Root `pnpm knip` checks all workspaces.

The Rich Text browser test also runs in CI. To run it locally after building and installing the example dependencies:

```sh
pnpm --dir examples/rich-editor install:browser
pnpm --dir examples/rich-editor test:browser
```

The test uses Chromium's DevTools Protocol to check that candidates stay local, confirmation submits one batch, and cancellation submits none. It also edits [tables](docs/prosemirror.md#tables) with an input method, the mouse and the clipboard. Use the [Rich Text example](examples/README.md#rich-text-editor) to verify the native input method and candidate window on your platform.

### Review breaking changes

[Before 1.0](docs/upgrading.md#compatibility-before-10), keep one clear API. Remove obsolete paths when changing it. Skip aliases, compatibility layers and migrations by default. Mark breaking changes with `!` or `BREAKING CHANGE:` and describe who is affected. For example, a new required method can break a hand-written mock even when existing calls still work.

The CI summary lists added, removed and changed public declarations on pull requests. For example, adding `flushLocal()` to `SyncClient` shows up under `@articollab/sync` even though its index only re-exports the interface. To compare locally, install and build both checkouts, then run `pnpm api:diff ../base` with the path to the base checkout.

The report is advisory. It compares declarations directly, so a change inside a referenced helper type can go unnoticed. Review the effect on callers even when the report is empty.

For a protocol or storage change, test how the current build handles pending edits and rejects unsupported input. If a change intentionally breaks an old case, update the test to cover the new behavior. Check that a failed restore leaves the original draft available for recovery.

After building, run `node --test test/sync-releases.test.ts test/sync-actions.test.ts`. The published 0.25 pair checks that mismatched clients and servers refuse registration in both directions over HTTP and WebSocket. The action tests check that pending work survives a refusal and is sent once after reconnecting to a matching server. Keep these cases focused on specific regressions.

### Find the relevant tests

- Collections, transactions and callbacks: `runtime.test.ts`, `list.test.ts`, `text.test.ts`, `text-marks.test.ts`, `text-blocks.test.ts`, `text-observe.test.ts`, `map.test.ts`, `counter.test.ts`, `payload.test.ts`.
- Wire decoding, checkpoints, history and retries: `wire.test.ts`, `client-checkpoint.test.ts`, `history.test.ts`, `retry.test.ts` and the `*-resume` suites.
- Undo, outcomes and events: `undo.test.ts`, `settled.test.ts`, `transform-event.test.ts`, `discard.test.ts`.
- Sync: the `sync-*` suites, including `sync-websocket.test.ts` and `sync-presence.test.ts`.
- Server persistence: `server-log.test.ts` and `sync-server-store.test.ts`. The Postgres store runs on PGlite; set `ARTICOLLAB_POSTGRES_URL` to also run it through node-postgres against a real server, including the lock across connections.
- Change events: `reconciliation-change.test.ts` compares every server change event with a full comparison of the visible state.

Tests with `seed=` in their names make random edits. CI runs the same few seeds on every change, and [Nightly fuzz](.github/workflows/fuzz.yml) runs new ones. To repeat a seed that failed there:

```sh
FUZZ_SEEDS=1 FUZZ_FROM=20042 node --test --test-name-pattern="seed=" test/interleaving.test.ts
```

`FUZZ_SEEDS` is how many seeds to run and `FUZZ_FROM` the first one. Without the name pattern, a test also checks that its seeds together exercised everything, which one seed may not. After fixing a bug that a seed found, add a test with the few edits that show it: a change to the random edits gives the seed other ones.

### Test every small run

[`exhaustive.test.ts`](test/exhaustive.test.ts) makes every run of up to three edits by two writers on a small List, Text, Map or table: each choice of edits, of who makes them, and of when each writer receives the other's commits. After every step it compares the writer's view with [`model.ts`](test/fixtures/model.ts), which applies the rules of [Concurrent edits](docs/concurrency.md) in the simplest way. A failure lists the steps that lead to it, and the runs with the fewest edits come first.

With three edits, CI leaves out refused edits, commits that are not decoded from JSON, and copies restored from checkpoints. The nightly workflow includes them.

[Tables](docs/tables.md) have fewer edits to choose from, but more in a run. For example, text could end up in the wrong cell only after four edits: two writers start one cell, one of them starts another, and the other joins the two paragraphs. CI makes up to four edits of empty cells, three with undo, and two of the rest. The nightly workflow makes one or two more. Capital letters are typed only in column `a` and small ones only in column `b`, so a letter in the wrong cell fails the test, and so does one that is gone although nobody deleted it.

To run the nightly version, for example of tables:

```sh
EXHAUSTIVE=all node --test --test-name-pattern="Table:|[Cc]ells?:" test/exhaustive.test.ts
```

When you add an operation, add it to the model and an edit that makes it to the test. The model must not use code from the core.

### Test sync in every order

[`sync-exhaustive.test.ts`](test/sync-exhaustive.test.ts) runs two real `connectSync()` clients and a real host over HTTP, HTTP with an event stream, and WebSocket. The network, the stores and the timers are the test's own, so it decides when each request, answer, push, save and timer happens. It makes every run that departs from the usual order once: one thing happens early or late, a request or an answer is lost, a request arrives twice or long after its writer gave up, a save fails, a writer's access changes early, a page closes, or a tab or the host ends at once.

After every step it checks what the documentation promises. For example:

- The host accepts a batch, and shows a commit to anyone, only once it is saved.
- An edit stays in its writer's view, and `flushLocal()` and `close()` save it.
- A client is `idle` only when the host has saved its edits.
- A writer that may only read submits nothing. Once it may edit again, it sends what waited.
- When two writers claim the same item with an [action](docs/actions.md), one gets it, and each hears what the host decided, or `unknown` if the host no longer keeps that commit.
- Within 400 steps every edit is there once, and everyone has them all.

The nightly workflow makes the runs that depart twice. To do the same, for one connection at a time:

```sh
EXHAUSTIVE=all node --test --test-name-pattern="WebSocket:" test/sync-exhaustive.test.ts
```

A failure lists the steps that lead to it. Those marked with `*` depart from the usual order.

### Check the TLA+ models

CI runs the bounded TLA+ models on every change. To run them locally, use Java 11 or later. The script downloads TLC on the first run.

```sh
pnpm models:check
```

- [Lease](test/tla/Lease.tla) explores three Postgres pool stores writing up to four entries to one document. Only the current holder can write, including after a timeout, release or takeover. Compaction preserves the history even before a reply arrives. The script checks that removing `FOR UPDATE` or checking only the epoch allows a stale write. [Postgres tests](test/sync-server-store.test.ts) check the ordering assumptions against a real database.
- [GroupCommit](test/tla/GroupCommit.tla) explores three writers with one batch each, retries in groups of up to three requests, failed saves and restarts. A successful reply requires a saved commit. A failed save also fails retries in that group, while a retry of an earlier saved commit still succeeds. Comparing with the sequence before each request instead of the group start must break this guarantee. [Handler tests](test/sync-group-commit.test.ts) exercise HTTP and socket requests.

These models check safety within their bounds. They assume atomic database writes and serialized groups. They do not establish eventual progress or verify the TypeScript implementation. Keep the models and the corresponding tests in sync with changes to the protocol.

## Write documentation

```sh
pnpm build
pnpm docs:check
pnpm docs:serve
```

Open `http://127.0.0.1:5566/articollab/`, or run `pnpm docs:serve 0` for any free port. Restart the preview after editing. `docs:check` checks Markdown structure, links and anchors, then type-checks and runs the quick start example against the built packages.

GitHub Pages serves the static files in `docs/` after CI checks them. When writing user pages:

- Give each page one job: teach a task, explain an idea or list exact rules. Exact rules belong in the reference.
- Show an example, then say what it did.
- Use short sentences and plain words. Define a term before using it.
- Put a limit next to the action it limits.
- Leave out progress reports, test counts and release status.

List the scoped packages an example imports. Pin matching versions when an example depends on a particular release. For features only on `main`, link to [the workspace instructions](docs/quick-start.md#run-the-development-build).

## Benchmarks

The benchmark builds the packages. Collection workloads run in separate worker processes. Save JSON results outside the repository, and compare two runs on the same machine before drawing conclusions. There is no latency target in CI.

| Command | Measures |
| --- | --- |
| `pnpm bench` | Local edits, sync, receive, snapshots and heap for List and Text at 1,000 to 50,000 elements |
| `pnpm bench --catch-up` | HTTP requests and elapsed time to acknowledge 100 offline edits and receive 100 remote commits at simulated round trips of 0 and 100 ms |
| `pnpm bench --busy-document` | Write queue, saves, checkpoint size, recovery time and retained heap for 512 writes to one document with 1, 8 and 32 writers |
| `pnpm bench --prosemirror` | A keystroke in a ProseMirror editor at 5,000 and 50,000 characters, written locally and received by another writer |
| `pnpm bench --prosemirror --fragmented-paste` | A keystroke into a long paste with deletions at the end or scattered throughout |
| `pnpm bench --list-move` | Moving an element locally and receiving the move, each with and without an observer |
| `pnpm bench --extended` | Fragmented Text up to 100,000 code points, and server submission with large history |
| `pnpm bench --checkpoint-storage` | Server checkpoint size and save/restore time as JSON, gzip and Brotli |
| `pnpm bench --concurrent` | The resolver's `concurrent` helpers on fragmented Text of 10,000 and 100,000 code points, with up to 1,000 retained commits concurrent with the batch |
| `pnpm bench --yjs` | Articollab and Yjs on the same fragmented Text: a local insertion, receiving a replacement, restoring, retained heap and saved size |
| `pnpm bench --profile-remote-replace <dir>` | CPU profiles of receiving a remote Text replacement, written to an existing directory |

Add `--smoke` for a quick run with tiny fixtures. For a JSON report, build first so the build output stays out of the report.

```sh
pnpm build
node --expose-gc scripts/bench.ts --prosemirror --fragmented-paste --json > /tmp/fragmented-paste.json
```

The catch-up benchmark starts at `connectSync` with an in-memory checkpoint and ends when `sync()` finishes. Each side increments a different Counter. The in-process HTTP transport delays each request and response by half the round-trip time. Push, polling and disk saves are off. After one warm-up without delay, the report shows the median of three fresh runs per setting. Every run checks both counters and the empty pending queue. Use the request counts to distinguish network waits from local work.

The busy-document benchmark prepares one Counter increment per batch. Each writer submits one batch at a time over in-process HTTP without requesting commits back. Half the writers start one event loop turn later so requests can arrive during a save. Each save serializes the entire checkpoint to JSON and waits 5 ms. Write time runs through the last response. The waiting count and p95 wait cover submission authorization through entry into the resolver, including earlier writes in the same group.

Recovery parses the last saved JSON, decodes it and creates a server. Retained bytes estimate the change in heap after garbage collection with that server alive. This signed estimate can be noisy and does not measure peak memory. After one warm-up with the most writers, each column shows the median of three runs. Use `--json` to see individual samples.

The fragmented-paste benchmark keeps the visible text and deleted ID counts the same in both fixtures. Each sample starts from a fresh editor pair on happy-dom. It times the local dispatch and the peer receiving the commit separately. Setup, server submission, and the original writer's acknowledgement happen outside the timed intervals.

## Maintain the vendored map and reconciliation shortcuts

[`hamt.ts`](packages/core/src/vendor/hamt.ts) is a typed subset of [hamt_plus](https://github.com/mattbierner/hamt_plus) at `b8845c7343fdde3966f875d732248fec597cf538`. Keep its source revision, adaptations and MIT notice. When you update it, run `hamt.test.ts` and compare benchmarks, including heap.

`receive()` skips full comparisons in a few safe cases; each is commented in [`runtime.ts`](packages/core/src/runtime.ts). They rely on these facts:

- Replay records fixed IDs, deletes keep tombstones, and nothing undeletes or replays an intent.
- With no replay conflict on either side, only the commit's target IDs can change what is visible.
- With no pending work or replay conflict, a move that is the only operation on its List path changes only the moved element's position. Operations on other paths can share the remote commit. A List observer uses that move only when its baseline matches the transition.
- An element's marks depend only on the mark list and known order. With equal mark lists, only inserted elements need their marks read; with equal content, only elements inside marks that one side lacks. Any Text mark, paragraph attribute, embed or embed value in a commit makes that Text compare in full, and so do different paragraph attribute maps. A state made from another by paragraph attribute changes alone remembers which paragraphs changed, so comparing the two reads only those.

- `text/set` is a same-ID replacement: it changes an embed's value but not its element. It is safe only because it, like `text/embed`, makes its Text compare in full; keep it that way.

Adding undelete, other same-ID Text replacement or intent-based replay breaks these facts: revisit the shortcuts first. After changing one, run `reconciliation-change.test.ts`, the observe tests and the receive benchmarks.

## CI

| Workflow | Runs on |
| --- | --- |
| [CI](.github/workflows/verify.yml) | Pushes to `main`, pull requests and manual runs |
| [Validation](.github/workflows/checks.yml) | Called by CI and Release. Runs full checks on Node.js 26, with tests, type checking and package consumer tests also on Node.js 24. |
| [Nightly fuzz](.github/workflows/fuzz.yml) | Every night, on new seeds, and manual runs |
| [Deploy documentation](.github/workflows/docs.yml) | Called by CI on `main` when `PAGES_ENABLED=true` |
| [Release](.github/workflows/release.yml) | Pushed `v*` tags |
| [Update starters](.github/workflows/templates.yml) | A successful Release run, or a manual run with a version |

The full validation job checks GitHub Actions workflow files with actionlint. Run `actionlint` from the repository root to check workflow changes locally.

Approve workflow runs from forks only after reviewing them. Update starters opens pull requests with `GITHUB_TOKEN`, so allow GitHub Actions to create pull requests in the repository's Actions settings. For the docs site, set Pages to deploy from GitHub Actions and set `PAGES_ENABLED=true`.

## Release

For the first scoped release, establish the `@articollab` organization on npmjs.com or obtain publishing access to it. Use an authenticated first publish for each new package before configuring trusted publishing. Coordinate that first release separately from the automatic tag workflow.

After the packages exist, configure trusted publishing for each one. For example, using npm 11.15.0 or later:

```sh
npm trust github @articollab/core --repo EastSun5566/articollab --file release.yml --allow-publish
```

Use the same repository and filename for Sync, React, ProseMirror, Tiptap and CodeMirror. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

### Publish with a tag

1. **Prepare.** Start from a clean `main` that matches `origin/main`, with tags fetched. Run all checks above and identify breaking changes for the changelog. For a release candidate, use the [deployment and recovery checklist](docs/upgrading.md#rehearse-a-release-candidate).
2. **Preview.** `pnpm release --release-as <version> --dry-run` shows the version, CHANGELOG and tag. It changes nothing.
3. **Write the version and CHANGELOG without committing.**

   ```sh
   pnpm release --release-as <version> --skip.commit --skip.tag
   ```

   The tool reads the version from `packages/core/package.json` and updates all six package manifests and the root CHANGELOG. The generated CHANGELOG lists only commits marked as breaking (`!` or `BREAKING CHANGE:`) under BREAKING CHANGES. Add any other breaking change by hand, and fix entries whose wording is out of date. Drop fixes to features that are new in this release: users of the previous release never had those bugs.
4. **Commit and tag, signed.**

   ```sh
   git commit -S -am "chore(release): <version>"
   git tag -s v<version> -m "v<version>"
   ```

5. **Push `main`, wait for CI, then push only the tag.** Do not use `--follow-tags`.

   ```sh
   git push origin main
   git push origin v<version>
   ```

Pushing the tag starts the Release workflow. It publishes to npm through trusted publishing (OIDC): `vX.Y.Z` goes to `latest` and `vX.Y.Z-beta.N` to `beta`. The tag must match all six versions and point into `main`. CI builds, packs and dry-runs every package before publishing in dependency order.

### Resume a partial release

If publishing stops, read the failed run to find the last attempted upload. Check all six versions and dist-tags in npm. Wait until the last attempted version is visible on its intended dist-tag.

Run **Release** from `main` with the existing tag and the last package whose upload was attempted. For example, if Core is the only attempted package:

```sh
gh workflow run release.yml --ref main -f tag=vX.Y.Z -f published_through=core
```

Use `published_through=none` only when the run log confirms that uploads never started.

The workflow builds from the tag and checks that `main` differs only in the release workflow, its tests and this guide. It checks the published tarballs and dist-tags through the last attempted package, then checks that the remaining versions are absent before publishing them. Each upload happens once. Registry checks allow up to 15 minutes of waiting per package. Keep the original tag and run a new dispatch when resuming.

### Update the starters

The starters in `templates/` install Articollab from npm with their own lockfiles. After a stable release publishes, the **Update starters** workflow pins their `@articollab/*` dependencies to the exact release version, updates their lockfiles and opens a pull request. It starts CI on that pull request, which checks, tests and builds each starter. Beta releases leave the starters alone.

If the starters need code changes for the release, push them to that pull request. To make the same change by hand, run:

```sh
node scripts/update-templates.ts <version>
```

To open the pull request again, delete its `chore/templates-articollab-<version>` branch if it still exists, then run the workflow with the version:

```sh
gh workflow run templates.yml --ref main -f version=<version>
```

### Test saved data

`test/saved-data.test.ts` checks snapshots, checkpoints, server logs and pending edits using examples from published releases. Keep one example per distinct case. For example, 0.19 adds refusal reasons and 0.21 adds pending actions. A version bump alone needs no new file.

To reproduce a new case, generate a fixture with the published package and add its version to the test. Keep existing fixtures and their schemas unchanged.

```sh
npm install --prefix /tmp/articollab-saved @articollab/core@<version>
node scripts/saved-data.ts /tmp/articollab-saved/node_modules/@articollab/core
```
