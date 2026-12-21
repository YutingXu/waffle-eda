# Waffle developer guide

Waffle's editor runs in a platform web view. The native hosts provide windows, file access and the bridge to desktop services. The [user guide](docs/README.md) covers editor features and the [contribution guide](CONTRIBUTING.md) describes the clean-room policy and how to propose a change.

## Code conventions

Write editor modules as plain JavaScript. Modules that register a global use a strict-mode IIFE. Keep startup work in `app/index.html` small and load optional modules through `app/lazy.js` when a command or view first needs them. The eager JavaScript budget is 1,050 KB.

Use the [UI library](docs/ui-library.md) for controls, panels and dialogs. The [design notes](docs/design/) describe rendering, connectivity, rules and other subsystems.

The macOS, Linux and Windows hosts live in `native/`. Their navigation policy allows the app in the main frame and the extension sandbox in a subframe. Preserve those boundaries and route writes through the existing edit and permission checks. See [Extensions](docs/extensions.md) and [MCP and CLI](docs/mcp-and-cli.md).

## Project ownership

Use `WaffleProjectSession.capture(host, options)` to get a predicate that checks the original session, project and draft. Include `document: true` for a document target and `revision: true` for work that depends on unchanged edits. Call it again before applying the result.

`WaffleRevisionRecord` owns revision identity and the edit lock even before the history UI loads. Use `workingCopies` for the open release and `WaffleRevisionStore` for snapshots and transitions. `Waffle.variants.current(project)` resolves the active ID. Pass a name only for an explicit user selection. `WaffleProjectSelection.resolve` resolves revisions and variants for each placement in a project tree.

## Build and test

From the repository root, prepare the generated assets before opening the editor or running an individual suite.

```sh
python3 scripts/prepare-assets.py
node tests/run.cjs
python3 scripts/prepare-assets.py --check
scripts/startup-budget.sh --static
```

The core sanity suite (`node tests/run.cjs`) covers the model, connectivity, routing and imports; `scripts/test-jsc.sh` runs the full JS unit suites under JavaScriptCore. For Format Equivalency, `scripts/ci-local.sh equiv` runs the full tier (fetched corpora + mutations), while the offline fast-tier entry points run directly on vendored fixtures (`tests/integration/e2e-fidelity.cjs`, `tests/e2e/census.cjs`, `tests/formats/pour-oracle.cjs`, and `python3 -B tests/e2e/edit-flow.py --tier fast --mutations`); `python3 -B tests/e2e/run.py --tier fast` is the cached-fixture runner limited to PiDP-11 (see [CI](docs/ci.md)). Use `scripts/ci-local.sh` for the macOS checks and `scripts/ci-linux.sh` for the Linux checks. Build commands for each platform are in the [README](README.md#build-from-source). See [CI](docs/ci.md) for the test environment and [AGENTS.md](AGENTS.md) for UI checks.
