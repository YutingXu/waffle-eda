# Instructions for coding agents

Read [HANDOFF.md](HANDOFF.md) for the code conventions, the startup budget and the verification commands.

## Feature freeze until 0.9.0

From 2026-12-13 until 0.9.0 is cut, `main` takes fixes, polish, tests, performance and memory work, and refactor steps. 0.9.0 is the release where the refactor lands; 0.8.x builds keep shipping until then.

- **Do not start new features.** That means no new commands, panels, file formats, MCP tools or roadmap items that have not started.
- **One exception:** a rework of an existing feature that future-proofs the product, such as moving it onto one owner or one schema. Say in the pull request why it qualifies.
- **Polish what you touch.** A change leaves its files smaller or clearer than it found them: no duplicated helpers, parallel code paths, unused options or filler.
- **If you are unsure whether something is a feature, ask the owner before writing it.**

## Code & modularity

- **Query the existing owner; never re-list or re-derive.** Before writing any table, geometry/layer helper, or index, search the codebase for the module that already owns it (`WaffleQueryFields`, `WaffleResolvedLand`, `WaffleViaStack`, `WafflePCBAppearance`, `WaffleSignals`, `WaffleSpatial`, etc.) and read its actual return shape before calling it.
- **One code path, not two.** Do not duplicate full vs. incremental, single vs. batch, or UI vs. headless logic; share one core helper and wrap it thinly.
- **Keep page code out of headless code.** A script that MCP or a worker loads may not gain uses of the UI, preferences, browser storage or the DOM. Put that part in the feature's `-ui.js`, or let the caller pass the value in. `tests/core/headless-code.cjs` checks this, and `tests/core/layer-direction.cjs` keeps shared and kernel code from using the shell or a package. Their baselines may only shrink.
- **Keep feature CSS minimal.** Feature stylesheets should only hold layout geometry not provided by `app/shell/ui/`; aim for <30 lines for a dialog or widget.
- **Self-debloat before finishing.** After each feature's tests pass and before committing, re-read your own diff (`git diff`) and delete duplicated helpers, unused options, parallel maps, and dead branches. Test through the real downstream consumer (e.g. `WaffleDesignQuery.compile`, `Waffle.validate`, `WaffleSelectPopup`), not just your new parser/helper.

## Project state and review

- Before delegating or changing project state, identify the kernel owner and trace its callers in the editor, workers and headless hosts. Give subagents the same invariant, the exact PR base and the real consumers to test. Verify each layer on its own, with optional packages still unloaded.
- Keep stored IDs distinct from display names. Capture the session and draft before asynchronous work. Stage changes and recheck ownership and local edits after the last await, before publishing to either the worker or the editor. A stale completion must preserve pending writes, the dirty flag and Undo.
- **Identify the whole issue first, then fix it systemically.** Before changing code, find the root cause and every place that shares it: other callers, bypasses and async gaps. Fix it once in the owner, not symptom by symptom.
- Reproduce the failure through a consumer and keep a regression in CI. Exercise success and refusal, then reopen saved state where relevant. For caches or indexes, compare outputs with a rebuild and measure work on a large project. Run `python3 -B tests/maintenance/single-owner.py`.
- Reviewers should try to break the invariant from another caller, including a second window or an interrupted operation. Report what ran, remaining failures and untested paths.

## UI

- Build every piece of UI from the [UI library](docs/ui-library.md). This includes buttons, fields, selects, chips, badges, rows, sections, panels, notices, empty states, progress and dialogs. The library lives in `app/shell/ui/`. The lazy builders are in `WaffleUIKit`.
- Do not invent controls or repaint a library component in feature CSS. If something is missing, add it to the library, to the gallery (`app/shell/ui/gallery.js`) and to the docs in the same change.
- Settled designs and the [settled rules](docs/ui-library.md#settled-rules) change only with the user's approval. These rules include soft-fill buttons, no boxes inside boxes, compact dialogs, one accent colour and no browser quirks.
- Look at the living gallery at `app/index.html#ui-gallery` in light, dark and touch.

## Checks for UI changes

```sh
python3 -B tests/maintenance/css-tokens.py
python3 -B tests/maintenance/ui-library-lint.py
node tests/ui/browser-ui-gallery.cjs
node tests/ui/browser-ui-snapshots.cjs --app <base>/app --out /tmp/before   # on the base commit, then:
node tests/ui/browser-ui-snapshots.cjs --out /tmp/after --compare /tmp/before
node tests/editor/browser-no-quirks.js
node tests/integration-browser.cjs
```
