# Waffle developer guide

Waffle's editor runs in a platform web view. The native hosts provide windows, file access and the bridge to desktop services. The [user guide](docs/README.md) covers editor features and the [contribution guide](CONTRIBUTING.md) describes the clean-room policy and how to propose a change.

## Code conventions

Write editor modules as plain JavaScript. Modules that register a global use a strict-mode IIFE. Keep startup work in `app/index.html` small and load optional modules through `app/lazy.js` when a command or view first needs them. The eager JavaScript budget is 1,050 KB.

A command and its default keys stand in the `commands.json` of the package that owns them; the shell's own are in `app/shell/commands-keymap/commands.json`. After a change there, run `python3 scripts/command_rows.py` and commit `command-rows.js` with it.

Use the [UI library](docs/ui-library.md) for controls, panels and dialogs. The [design notes](docs/design/) describe rendering, connectivity, rules and other subsystems.

The macOS, Linux and Windows hosts live in `native/`. Their navigation policy allows the app in the main frame and the extension sandbox in a subframe. Preserve those boundaries and route writes through the existing edit and permission checks. See [Extensions](docs/extensions.md) and [MCP and CLI](docs/mcp-and-cli.md).

## Project ownership

- Call `WaffleProjectSession.capture(host, options)` before asynchronous work. Check the returned predicate after the last wait, before applying the result. It tracks the session, project, folder and draft. Include `document: true` for a particular document and `revision: true` when edits would invalidate the result. The revisions manager uses `draft: false` to follow draft switches. Use `object: false` for work that reads the project again when it applies: it then survives a refresh of a workspace window, which brings a new project object.
- Use `WaffleProjectSession.holdDraft(host, id)` for an editor that survives Undo and `hold(host, id)` for work owned by the whole open project. Use the session ID because two windows can share a saved project ID and drafts can share document objects. `whenLeft(host, stop)` runs `stop` once when the project or draft in front is left, by any route. Dialogs and tool surfaces already close that way.
- `WaffleProjectSession.command(host)` binds edits to the requesting document. Check `ctx.isCurrent()` after a wait, before showing a dialog or publishing a result. Use `{live: true}` only for tools that re-read their targets after Undo. `ctx.editDocument(doc, fields, fn)` edits one document whichever tab is in front.
- `WaffleRevisionRecord` owns revision identity, validation and the edit lock even before the history UI loads. Keep `draftState(project)` when an operation starts and check it with `sameDraft(kept, project)`. `sameState` compares two kept states and also tells a draft from its release. Use `workingCopies` for the open release and `WaffleRevisionStore` for snapshots and transitions. Folder sessions load revision packs on demand. The [native format](docs/format-2.md#board-revisions) describes how to preserve unavailable revisions.
- `WaffleProjectSelection.resolve` selects a revision and variant per placement from open sources. Its `children` callback supplies direct placements. The placement path distinguishes repeats. For a release, pin each child to a released revision ID and a variant ID or explicit base (`null`). A working view borrows the live documents, so use a snapshot for comparisons across edits.
- Resolve output targets through `WaffleOutputJobs.selection` or its kernel owner `Waffle.boardSelection`. A panel can use several boards. Use `sourceBoards` for checks and each placement's source for output settings. `Waffle.variants.current(project)` resolves the active ID. Pass a name only for an explicit user selection. Omit the variant to use the active selection or pass `null` for the base design.

## Build and test

`tests/project/browser-project-switch.js` exercises delayed commands across copies with identical IDs, document switches and an unchanged control. For project selection changes, `tests/formats/release.cjs` compares cached outputs with fresh releases after independent edits. `tests/schematic/multichannel.cjs` checks population across consumers and `tests/project/variants-revisions.cjs` compares nested placements with their individual BOMs. Run each with Node.

From the repository root, prepare the generated assets before opening the editor or running an individual suite.

```sh
python3 scripts/prepare-assets.py
node tests/run.cjs
python3 scripts/prepare-assets.py --check
scripts/startup-budget.sh --static
```

The core sanity suite (`node tests/run.cjs`) covers the model, connectivity, routing and imports; `scripts/test-jsc.sh` runs the full JS unit suites under JavaScriptCore. For Format Equivalency, `scripts/ci-local.sh equiv` runs the full tier (fetched corpora + mutations), while the offline fast-tier entry points run directly on vendored fixtures (`tests/integration/e2e-fidelity.cjs`, `tests/e2e/census.cjs`, `tests/formats/pour-oracle.cjs`, and `python3 -B tests/e2e/edit-flow.py --tier fast --mutations`); `python3 -B tests/e2e/run.py --tier fast` is the cached-fixture runner limited to PiDP-11 (see [CI](docs/ci.md)). Use `scripts/ci-local.sh` for the macOS checks and `scripts/ci-linux.sh` for the Linux checks. Build commands for each platform are in the [README](README.md#build-from-source). See [CI](docs/ci.md) for the test environment and [AGENTS.md](AGENTS.md) for UI checks.
