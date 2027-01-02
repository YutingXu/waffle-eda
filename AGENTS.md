# Instructions for coding agents

These rules apply to every agent and tool. The [user guide](docs/README.md) covers editor features and [CONTRIBUTING.md](CONTRIBUTING.md) describes the clean-room policy.

## Work as asked

- **Do the task that was asked, at the size it was asked, then stop.** "Review this pull request" is narrow, "audit" or "fix everything" is wide. Inside the request, be complete.
- Open a GitHub issue for anything unrelated that you find. Closing an issue or commenting on one needs the owner's yes.
- Decide small questions yourself and list what you decided. Ask only about real choices, once, with your recommendation.
- Ask before you change a settled design, drop behaviour, or change what a user sees. Show pictures of the options, labelled A, B, C, with the one you recommend.
- Fix a fault that can lose work or damage copper now. Do not leave it for a later rework.
- When behaviour is unclear, follow what Altium documents and cite it. Say so when it documents nothing.
- Releases, tags, version changes and signing need the owner's own words. All work lands on `main`. There are no backports.

## Before you change code

1. **Find the root cause, and check whether it is systemic.** A local fault gets a local fix. A shared fault is fixed once, in the owner, for every place that shares it.
2. **Map every caller first.** Most faults that reviews find are a case the author did not think of, so walk this list:
   - *Ways in:* mouse, menu, key, palette, Properties, List panel, MCP, script, extension, Undo and Redo, import, second window, detached window.
   - *Objects:* pads with a shape per layer, slots, unplated and single-layer holes, vias of a part, locked objects, unions, channels, both sides, rigid-flex regions, copper without a net, imported copper without a pour.
   - *Documents:* several boards, a panel, an empty sheet, a board without a stored layer stack, a project saved by an older version.
3. **Reuse the owner.** Search for the module that already owns the subject and read what it returns before you call it. Some owners: `WaffleQueryFields`, `WaffleResolvedLand`, `WaffleViaStack`, `WafflePCBAppearance`, `WaffleSignals`, `WaffleSpatial`, `WaffleCopper`, `WaffleLayers`, `WaffleBoardEdit`, `WaffleFindings`, `WaffleJobs`, `WaffleProjectSession`.
4. Put the change in the part that owns the subject: pour behaviour in the pour engine, not in the feature that noticed the fault.

## Architecture

`app/` has four layers. A file may use its own layer and the ones above it in this table, never the ones below.

| Layer | Holds |
|---|---|
| `shared` | Helpers that know nothing about a design: parsers, encodings, constants |
| `kernel` | The design, what it means, how it changes, and the services every feature needs |
| `shell` | The window: canvas, commands, UI library, loading, workers, extension host |
| `packages` | Features. Each can be left out or replaced |

"Kernel" always means `app/kernel`. Think of it as a small operating system for a circuit design. Code belongs there only if one of these is true:

- it guards a promise that must hold whichever packages are installed;
- it is what lets packages be added and replaced;
- it is a single truth that two packages must agree on.

The kernel has eight levels. **Calls go down or stay on the level, never up.**

| Level | Name | Holds | Where |
|---|---|---|---|
| 7 | Calls | The API for extensions, scripts and MCP | `runtime/{atrium-api,api-calls}.js` |
| 6 | Services | Session, findings, work after an edit, jobs, crash recovery, what is held in memory | `jobs/`, `faults/`, `findings/`, `holdings/`, `runtime/project-session.js` |
| 5 | Commit | The one way to change a design: permission, change, locks, followers, revision, undo record, and proposals | `transactions/`, `model/board-edit.js` |
| 4 | Format | Files, saved revisions, which boards a project selects | `format2/`, `model/revision-store.js`, `records/table-format.js` |
| 3 | Meaning | Geometry, copper, hierarchy, signals, net ties, counterparts, edit summaries, project rules | `geometry/`, `model/{hierarchy,signals,net-ties,counterparts}.js`, `transactions/edit-summary.js`, `records/project-rules.js` |
| 2 | Data | The model, layers, packed rows, record types | rest of `model/`, `records/` |
| 1 | Journal | What changed, and since when | `journal/` |
| 0 | Ground | The trace, and the bytes and hashes of source files. Knows nothing above it | `trace/`, `format2/source-file.js` |

- **The kernel decides and records. It does not wait.** It names no engine, package, timer, worker or page element. The shell drives it and packages register with it.
- Scheduling, crash handling, memory, profiling and call tracing are kernel services. Do not build a private one in a package.
- Some older code still calls upward. Do not add to it. The way out is to move what both sides need down, or to let the upper side register or hand in a value.
- **Keep page code out of headless code.** A script that MCP or a worker loads may not use the UI, preferences, browser storage or the DOM. Put that part in the feature's `-ui.js`, or let the caller pass the value in.
- The design rule check and the live refill keep separate workers on purpose.
- Write editor modules as plain JavaScript; globals use a strict-mode IIFE. Keep startup work in `app/index.html` small and load optional modules through `app/lazy.js` (`scripts/startup-budget.sh --static`). Commands and default keys live in each package's `commands.json` (`app/shell/commands-keymap/commands.json` for the shell); after editing one, run `python3 scripts/command_rows.py` and `python3 scripts/gen-shortcuts.py`.
- The macOS, Linux and Windows hosts live in `native/`. Keep the app in the main frame and the extension sandbox in its subframe, routing writes through the existing edit and permission checks ([Extensions](docs/extensions.md), [MCP and CLI](docs/mcp-and-cli.md)).

## Project ownership

- Call `WaffleProjectSession.capture(host, options)` before asynchronous work and check the returned predicate after the last wait, before applying the result (`document: true`, `revision: true`, `draft: false` to follow draft switches, `object: false` when re-reading the project). Use `holdDraft(host, id)` for editors that survive Undo, `hold(host, id)` for project-wide work, and `whenLeft(host, stop)` to close when the active project or draft is left.
- Use `WaffleProjectSession.command(host)` to bind edits to the requesting document (`ctx.isCurrent()`, `ctx.editDocument(doc, fields, fn)`; pass `{live: true}` only for tools that re-read targets after Undo). Call `WaffleNavHost.putMoveBack()` before reading the whole board during a held move.
- `WaffleRevisionRecord` owns revision identity, validation and the edit lock (`draftState`, `sameDraft`, `sameState`, `workingCopies`); `WaffleRevisionStore` owns snapshots and transitions ([format 2 revisions](docs/format-2.md#board-revisions)).
- Use `WaffleProjectSelection.resolve` for placement revisions and variants, `Waffle.boardSelection` / `WaffleOutputJobs.selection` for output targets, and `Waffle.variants.current(project)` (returns the active variant object, or `null` for the base design).

## While you change code

- **Write the least code that does it.** One code path, not two: full and incremental, single and batch, UI and headless share one core. Delete the old path in the same change. Leave no unused option, duplicate helper, stale test or comment that repeats the code.
- **After every wait, check that the project, draft, document and inputs are still the ones you started with.** Handle cancel, close, a second start and a lost worker. A late answer must not touch pending writes, the unsaved mark or Undo.
- **Never fail in silence, and never report success after a refusal.** Name the object. Say what was left out and why. MCP must not answer ok for work it skipped.
- **One user action is one undo step, one rule check and one refill, by every way in.** What the app can do, MCP can do.
- **Keep it smooth.** Long work leaves the main thread, shows progress and can be cancelled. Existing paths do not get slower. Measure on a large board with many pours and nets.
- **Cut memory by holding less, never by adding a cap first.** Count the page and all its workers together.
- Old files, settings and stored results open unchanged. Do not rewrite them on open or guess what the user meant.
- Keep stored IDs apart from display names. Never find a thing by its visible text.
- Do not add design notes or plans to the repository unless asked. When your change makes a document wrong, correct it in the same change.

## UI

- Build every piece of UI from the [UI library](docs/ui-library.md) in `app/shell/ui/` (lazy builders in `WaffleUIKit`). Do not invent controls or repaint a component in feature CSS. If something is missing, add it to the library, the gallery (`app/shell/ui/gallery.js`) and the docs in the same change.
- The same thing looks and behaves the same everywhere. If a shared part is wrong, fix the part, not the one screen.
- **Alignment is exact.** One height for each kind of row, text and icons on the same lines. Measure it. One pixel off is a fault.
- The [settled rules](docs/ui-library.md#settled-rules) change only with the owner's approval.
- Feature stylesheets hold only layout the library does not provide. Aim for under 30 lines.
- Walk every changed surface by keyboard and by touch. The first stop is not destructive, focus never falls to the page, and every control has a name.
- Look at the gallery (`app/index.html#ui-gallery`) in light, dark and touch.

## Test

- **Run only the tests that target the change.** Full suites are for a release. Find the tests by searching: every suite that loads, stubs or names what you changed, in `tests`, `mcp`, `native` and `scripts`.
- Reproduce a fault through its real consumer first, and keep that as a test. Prove the test by taking the change out and seeing it fail. For a cache or an index, compare with a rebuild.
- Compare with `main`, not with your memory. Keep, fix or state every difference. Before you call a failure old or a slowdown load, run `main` side by side.
- Read the program's own result and exit code, not a pipe's.
- If `node` is missing, install the pinned one with `scripts/ci/install-node.sh`.
- Run app and browser tests in the background. Do not take the owner's screen or keyboard.
- Core sanity checks run with `node tests/run.cjs`; platform build commands are in [README.md](README.md#build-from-source) and runner details (`scripts/ci-local.sh`, `scripts/ci-linux.sh`, `scripts/test-jsc.sh`) are in [docs/ci.md](docs/ci.md). Note that `scripts/ci-local.sh` omits Chromium integration and dialog geometry suites, and Node-only suites need a named skip under `scripts/test-jsc.sh`.

Before you hand over, merge current `main` into the branch and run on the result:

```sh
python3 scripts/prepare-assets.py             # first, in a new checkout
sh scripts/typecheck.sh
node tests/support/ratchet.cjs --since-main tests/core/{module-closure,silent-fallbacks,guarded-edits,code-size,layer-direction,shell-direction,kernel-levels,headless-code}.cjs
python3 -B tests/maintenance/single-owner.py
```

Baselines of these checks may only shrink. Then add what fits the change:

| If you changed | Run |
|---|---|
| A test suite, added or moved | `python3 -B tests/maintenance/async-suites.py`, `python3 -B tests/maintenance/ci-suites.py`, and `scripts/test-jsc.sh NAME` |
| Visible text | `python3 -B scripts/i18n-extract.py --check` |
| A `commands.json` | `python3 scripts/command_rows.py --check`, `python3 scripts/gen-shortcuts.py --check` |
| An MCP tool, its text or arguments | `python3 -B scripts/agent-tool-list.py --check` (writes the list of the agent in the app without `--check`), `python3 -B tests/automation/agent-tool-list.py`, `python3 -B tests/automation/mcp-contract.py` |
| Format 2 code | `python3 scripts/compat-guard.py --check` |
| Code that loads at start | `scripts/startup-budget.sh --static` |
| A dialog | `python3 -B tests/editor/dialog-inventory.py --json`, `node tests/editor/browser-dialog-geometry.cjs` |
| UI or CSS | `python3 -B tests/maintenance/css-tokens.py`, `python3 -B tests/maintenance/ui-library-lint.py`, `node tests/ui/browser-ui-gallery.cjs`, `node tests/ui/browser-ui-kit.js`, `node tests/editor/browser-no-quirks.js` |
| How a screen looks | `node tests/ui/browser-ui-snapshots.cjs --out DIR` on both, then `--compare` |
| Editor behaviour | `node tests/integration-browser.cjs --step NAME` (`--list-steps` shows them) |

## Review and merge

- **Nothing merges without an independent review.** The reviewer tries to break the change from another caller, a second window or an interrupted operation. After the fixes, a second look checks the fixes and does not start a new hunt.
- Put review fixes in the same pull request. Keep few pull requests open and group small ones.
- "Green" means reviewed and the targeted local tests pass on the merged state. Do not wait for GitHub CI.
- The owner approves merges, by name or by batch. Read every comment and review again right before merging.
- Commit as the configured git user, never under a placeholder. Check the commit authors before a squash merge.
- Keep private designs out of code, tests, commits, issues and pull requests: no names, figures or ratios. Check a design's licence before you add it.

## Work beside others

- Several agents work here at once. Use your own worktree, and leave other worktrees and the main checkout alone. Stop only processes you started, by process ID.
- Keep to your area. Hand other findings to whoever owns them.
- When you delegate, give the same invariant, the exact base commit, the real consumers to test, and what done looks like.
- Say what a long run is and how long it should take. Do not go quiet, and do not wait in a loop for a quiet machine.

## Report

- Say in plain words, without being asked: what is done, whether it is reviewed, whether it is merged, what is left, and what you need from the owner.
- Name the thing, what it means for the user, and what you recommend. Explain a technical word the first time. Leave out what needs nothing from the reader.
- For a fault, say whether it is new or was always there.
- Write only what you ran and saw. List what was not run. Correct the pull request text after later commits.
