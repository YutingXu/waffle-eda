#!/bin/zsh
# macOS CI: exactly the steps .github/workflows/ci.yml runs on the self-hosted macOS runner, so a
# local run and CI stay identical. Needs Xcode command-line tools, python3 and Google Chrome (or
# Chromium; set CHROME=...). No Node needed: JS suites run under the system JavaScriptCore.
#
# Usage: scripts/ci-local.sh [step ...]     (no steps = all, in this order)
#   jsc      scripts/test-jsc.sh; fails only on suites not in tests/known-failures.txt
#            (includes the Format Equivalency fast tier, tests/integration/e2e-fidelity.cjs, on the vendored PiDP-11 board)
#   equiv    Format Equivalency, full tier (alias: e2e): uses the pinned Node (installed like typecheck's)
#            1. Import-to-output pipeline: tests/e2e/run.py --fetch --mutations (pinned Altium and KiCad
#               corpora fetched outside the checkout; import -> model vs an independent reader -> outputs vs
#               the original tool's files -> render -> native round trip; known failures in
#               tests/e2e/known-failures.json; self-test tests/e2e/test-gates.cjs). Offline fast tier:
#               tests/integration/e2e-fidelity.cjs (vendored PiDP-11); run.py --tier fast is PiDP-11 from the cache.
#            2. Pour oracle: tests/formats/pour-oracle.cjs --require-corpus (repours PiDP-11 and the fetched
#               corpora against the copper fills stored by the source tools). Fast tier omits --require-corpus.
#            3. Edit round-trip: tests/e2e/edit-flow.py --mutations (fast tier by default on the vendored KiCad,
#               Altium, and Eagle boards: import -> MCP edits -> save back as KiCad, Eagle, and Altium source
#               copy -> independent readers -> outputs; known defects in tests/e2e/edit-known-failures.json).
#               Full tier (--tier full --fetch) runs the same corpora and is not gated yet.
#            4. Source census: tests/e2e/census.cjs --tier full (vendored KiCad, Altium, Eagle, and EasyEDA boards and
#               KiCad, Altium, EasyEDA, and OrCAD schematics, and the cached corpora; fails on any field neither held nor
#               reported, and on a reported loss nobody has agreed to; known in tests/e2e/census-known-failures.json and census-reported.json).
#            5. Equivalency mutation self-test: --mutations in run.py / edit-flow.py (run in equiv);
#               census rule suites (tests/formats/census-altium-rules.cjs, eagle-census-rules.cjs,
#               easyeda-census-rules.cjs, census-kicad-rules.cjs, census-kicad-sch-rules.cjs,
#               census-altium-sch-rules.cjs, census-orcad-rules.cjs) and census-round-trip.cjs run under the JS unit suites (scripts/test-jsc.sh / node).
#            WAFFLE_E2E_PRIVATE=/folder adds a local private corpus (never printed or committed).
#   mcp      tests/automation/mcp.py, mcp_runner.py, headless-parity.py, eco-e2e.py
#            the generated contract suite (mcp-contract.py; --full adds every in-range value)
#            and the feature MCP suites (diff, review, MCAD, authoring, bus route, generic parts, symbol wizard, fab parity, collab relay, Git security, model types, ngspice,
#            Butter commands and transport, design queries, notebook calculations)
#   static   CSS tokens, UI library lint, CI suite coverage (tests/maintenance/ci-suites.py), module closure, silent fallbacks, guarded edits, code size, layer direction, shell direction, kernel levels and headless code (tests/core/module-closure.cjs,
#            silent-fallbacks.cjs, guarded-edits.cjs, code-size.cjs, layer-direction.cjs, shell-direction.cjs, kernel-levels.cjs and headless-code.cjs in one process with the pinned Node; their baselines may not grow since origin/main),
#            reachability, shortcuts, startup budget, generated assets and Git hygiene,
#            extension registry publisher, VS Code schema/viewer and typecheck
#            (scripts/typecheck.sh: tsc over types/baseline.json; installs the pinned Node and
#            TypeScript under ~/.cache/atrium-ci on first use)
#   swift    typecheck native/macos, build the universal ad hoc signed app (scripts/build-mac.sh)
#            into a scratch folder, native/tests/*.py
#   windows  cross-build the Windows host: its shared-core tests, then the portable zip
#            (scripts/build-windows.sh), with a pinned .NET 8 SDK installed in user space
#            (scripts/ci/install-dotnet.sh; DOTNET=/path/to/dotnet to use another)
#   harness  native/tests/macos-harness/run.sh (needs a logged-in GUI session; runs in the background unless
#            HARNESS_FOREGROUND=1, see run.sh), signed update and rollback with a temporary identity
#   click    tests/support/click-through-cold-test.py, then scripts/click-through.sh pcb and schematic (warm + cold passes)
#   perf     scripts/perf-canvas.sh, scripts/perf-pour.sh (tiled live repour budgets), scripts/perf-view-feel.sh (no blank zoom
#            frames, part-drag work per move), then scripts/perf-ui.sh (UI-shell p95 budgets) and scripts/perf-sch.sh
#            (30-sheet schematic budgets) and scripts/perf-sch.sh --board (idle on the 25.6k-object board, Efficiency
#            mode) and --board pours (small edits on it with ten poured polygons); the last five skipped without a browser
#   gpu      GPU board renderer (app/shell/canvas-host/canvas-gpu.js): the pixel test against the 2D renderer in Chrome with
#            its GPU (scripts/gpu-pixels.sh) and in WKWebView (native/tests/macos-harness/gpu-pixels.sh,
#            needs a logged-in GUI session), geometry on each moving frame, isolated WebKit GPU-process recovery, and then click-through
#            pcb with Renderer: GPU. The self-hosted job requires hardware for the retained copper
#            and allocation lifecycle test. Local machines without WebGL2 can skip it explicitly.
#   rust     Rust/WebAssembly kernels: cargo test, app/engine-core.js is a bit-for-bit fresh build
#            (scripts/build-engine.py --check), then the equivalence suites with ATRIUM_ENGINE=wasm
#            and =js. The pinned toolchain is installed in user space (scripts/ci/install-rust.sh;
#            CARGO=/path/to/cargo to use another).
# WAFFLE_SHARD=K/N runs the Kth of N parts of jsc and mcp.
# Every step runs to the end; the exit status is 1 when any check failed.
root=${0:A:h:h}
cd $root || exit 2
steps=("$@"); (( $#steps )) || steps=(jsc equiv rust mcp static swift windows harness click perf gpu)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/atrium-ci.XXXXXX"); trap 'rm -rf $scratch' EXIT HUP INT TERM
export PYTHONDONTWRITEBYTECODE=1
fail=0 summary=()
shard=${WAFFLE_SHARD:-1/1} mcp_seen=0
[[ $shard == <1->/<1-> ]] && (( ${shard%/*} <= ${shard#*/} )) || { print -u2 "invalid WAFFLE_SHARD=$shard (expected K/N)"; exit 2; }
gh=${GITHUB_ACTIONS:-}
run() { # run LABEL CMD...
  local label=$1; shift
  [[ $step == mcp ]] && (( mcp_seen++ % ${shard#*/} != ${shard%/*} - 1 )) && return 0
  [[ -n $gh ]] && print "::group::$label" || print -r -- "--- $label"
  local t0=$SECONDS; "$@"; local rc=$?
  [[ -n $gh ]] && print "::endgroup::"
  if (( rc == 0 )); then summary+=("PASS  $label ($((SECONDS - t0))s)")
  else summary+=("FAIL  $label (exit $rc, $((SECONDS - t0))s)"); fail=1
    [[ -n $gh ]] && print "::error::$label failed (exit $rc)"; fi
  return 0
}
jsc_known() {
  python3 tests/jsc-runner.py || return 1
  # Two halves side by side, each line shown as it comes: a run that is cut off still tells how far it got.
  local half k=${shard%/*} n=${shard#*/}
  for half in $k $((k + n)); do
    { WAFFLE_ASSETS_READY=1 WAFFLE_SHARD=$half/$((2 * n)) scripts/test-jsc.sh; (( $? < 2 )) || print "FAIL  test-jsc: half $half did not start"; } |
      tee $scratch/jsc.$half &
  done
  wait
  cat $scratch/jsc.<-> > $scratch/jsc.log
  python3 scripts/ci/check-results.py jsc $scratch/jsc.log
}
# $NODE, else the pinned Node (installed under ~/.cache/atrium-ci on first use).
pinned_node() {
  local node=${NODE:-} ver
  if [[ -z $node ]]; then
    ver=$(sed -n 's/^NODE_VERSION=//p' scripts/ci/install-node.sh)
    node=${ATRIUM_CI_CACHE:-$HOME/.cache/atrium-ci}/node-$ver/bin/node
    [[ -x $node ]] || PREFIX=${node:h:h} sh scripts/ci/install-node.sh >&2 || return 1
  fi
  print -r -- $node
}
# Ensure the lockfile-pinned CI npm packages (playwright-core, typescript, etc.) exist in the cache.
ensure_ci_node_modules() {
  local node cache=${ATRIUM_CI_CACHE:-$HOME/.cache/atrium-ci} lock_hash dir npm
  node=$(pinned_node) || return 1
  lock_hash=$(shasum -a 256 scripts/ci/package-lock.json | cut -c1-12)
  dir=$cache/ci-node-$lock_hash
  if [[ ! -d $dir/node_modules/playwright-core ]]; then
    rm -rf "$dir.tmp" && mkdir -p "$dir.tmp" || return 1
    cp scripts/ci/package.json scripts/ci/package-lock.json "$dir.tmp/" || return 1
    npm=${node:h}/npm; [[ -x $npm ]] || npm=npm
    (cd "$dir.tmp" && PATH="${node:h}:$PATH" "$npm" ci --ignore-scripts --no-audit --no-fund >&2) || { rm -rf "$dir.tmp"; return 1; }
    rm -rf "$dir" && mv "$dir.tmp" "$dir" || return 1
  fi
  print -r -- "$dir/node_modules"
}
typecheck_pinned() {
  local node; node=$(pinned_node) || return 1
  PATH="${node:h}:$PATH" scripts/typecheck.sh
}
# The ratchet checks given, in one process (one parse of app/). In a Git checkout their
# baselines may not have grown since origin/main; without a merge base (a shallow clone) that fails.
app_script_checks() {
  local node since=(); node=$(pinned_node) || return 1
  [[ -e .git ]] && since=(--since-main) || print "SKIP baseline growth since origin/main: source archive"
  $node tests/support/ratchet.cjs $since "$@"
}
e2e_full() {
  local node rc=0
  node=$(pinned_node) || return 1
  # The gates' own self-test (also in node tests/run.cjs): checks, BOM header aliases, limit bounds.
  $node tests/e2e/test-gates.cjs || rc=$?
  python3 tests/e2e/run.py --node $node --fetch --mutations || rc=$?
  # Repour the fetched boards against the fill their tools stored (tests/formats/pour-oracle.cjs).
  $node tests/formats/pour-oracle.cjs --require-corpus || rc=$?
  # Edit the vendored boards through the MCP server, save back, read every saved file independently.
  python3 tests/e2e/edit-flow.py --node $node --mutations || rc=$?
  # Everything each vendored source file holds is held by the import, reported, or declared outside (tests/e2e/census.cjs).
  $node tests/e2e/census.cjs --tier full || rc=$?
  return $rc
}
rust_build() {
  local cargo=${CARGO:-}
  if [[ -z $cargo ]]; then
    export CARGO_HOME=${CARGO_HOME:-$HOME/.cache/atrium-rust/cargo} RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.cache/atrium-rust/rustup}
    cargo=$(scripts/ci/install-rust.sh) || return 1
  fi
  CARGO=$cargo python3 scripts/build-engine.py --check
}
gpu_harness() {
  native/tests/macos-harness/gpu-pixels.sh $scratch/gpu-pixels   # app bundle: ~/Library/Caches (not /tmp or /var)
}
gpu_pour_lod() {
  local node_bin ci_modules
  local -a args
  [[ -n $gh ]] && args+=(--require-hardware)
  node_bin=$(pinned_node) || {
    [[ -n $gh ]] && { print -u2 "GPU pour regression requires Node"; return 1; }
    print "SKIP browser-gpu-pour-lod: Node is unavailable."
    return 0
  }
  ci_modules=$(ensure_ci_node_modules) || return 1
  NODE_PATH="${NODE_PATH:+$NODE_PATH:}$root/scripts/ci/node_modules:$ci_modules" \
    "$node_bin" tests/canvas/browser-gpu-pour-lod.cjs "${args[@]}"
}
gpu_schematic() {
  local node_bin ci_modules
  node_bin=$(pinned_node) || {
    [[ -n $gh ]] && { print -u2 "GPU schematic regression requires Node"; return 1; }
    print "SKIP browser-gpu-schematic: Node is unavailable."
    return 0
  }
  ci_modules=$(ensure_ci_node_modules) || return 1
  NODE_PATH="${NODE_PATH:+$NODE_PATH:}$root/scripts/ci/node_modules:$ci_modules" \
    "$node_bin" tests/canvas/browser-gpu-schematic.cjs
}
perf_view_feel() {
  local node_bin ci_modules
  if [[ -n $gh ]]; then
    node_bin=$(pinned_node) || return 1
    ci_modules=$(ensure_ci_node_modules) || return 1
    PATH="${node_bin:h}:$PATH" NODE_PATH="${NODE_PATH:+$NODE_PATH:}$root/scripts/ci/node_modules:$ci_modules" \
      scripts/perf-view-feel.sh --skip-if-no-browser
  else
    scripts/perf-view-feel.sh --skip-if-no-browser
  fi
}
rust_equivalence() { local m; for m in wasm js; do ATRIUM_ENGINE=$m scripts/test-jsc.sh engine engine-pour pour-fuzz pour-fuzz-board drc-equivalence connectivity || return 1; done; }
pinned() { local node; node=$(pinned_node) || return 1; $node "$@"; }
swift_typecheck() {
  xcrun swiftc -typecheck -swift-version 5 -target arm64-apple-macos13.0 -module-cache-path $scratch/swift-cache \
    native/macos/main.swift native/macos/FolderTransactions.swift native/macos/FolderWatch.swift native/macos/ProjectWrites.swift native/macos/HostState.swift native/macos/ExternalTools.swift native/macos/AgentTools.swift native/macos/LanRelay.swift native/macos/SshTunnel.swift native/macos/NotebookMedia.swift native/macos/NotebookFolderMedia.swift native/macos/Updater.swift
}
folder_transactions() {
  xcrun swiftc -O -swift-version 5 -module-cache-path "$scratch/swift-cache" \
    native/macos/FolderTransactions.swift native/tests/folder-transaction/main.swift -o "$scratch/folder-transaction" &&
    python3 native/tests/folder-transaction/macos.py "$scratch/folder-transaction"
}
# One list of host-message cases (native/tests/host-conformance) against the macOS store, the Linux backend
# and the browser suites' double here, and against the Windows host in the windows group.
host_conformance() {
  local pinned=${ATRIUM_CI_CACHE:-$HOME/.cache/atrium-ci}/node-$(sed -n 's/^NODE_VERSION=//p' scripts/ci/install-node.sh)/bin/node
  local node=${NODE:-$pinned}
  [[ -x $node ]] || node=$(command -v node) || { node=$pinned; PREFIX=${pinned:h:h} sh scripts/ci/install-node.sh >&2 || return 1; }
  python3 -B native/tests/host-conformance/run.py --only macos,linux,double --require macos,linux,double \
    --swift-driver "$scratch/folder-transaction" --node=$node
}
windows_conformance() {
  local dotnet=${DOTNET:-}
  [[ -n $dotnet ]] || dotnet=$(scripts/ci/install-dotnet.sh) || return 1
  DOTNET=$dotnet python3 -B native/tests/host-conformance/run.py --only windows --require windows
}
# run.sh can exit 0 although the harness printed FAIL lines ("RESULT 3 failed"), so judge its output.
harness() {
  local -x HARNESS_INSTALL=${scratch:A}/installed HARNESS_OUT=${scratch:A}/build
  HARNESS_UPDATE_BUILD=1 native/tests/macos-harness/run.sh $scratch/harness | tee $scratch/harness.log
  local rc=${pipestatus[1]}
  (( rc == 0 )) && grep -q '^RESULT ok' $scratch/harness.log && ! grep -q '^FAIL' $scratch/harness.log || return 1
  HARNESS_REUSE_APP=1 HARNESS_SUITE=field-text native/tests/macos-harness/run.sh $scratch/field-text || return 1
  HARNESS_REUSE_APP=1 HARNESS_SUITE=legacy-folder native/tests/macos-harness/run.sh $scratch/legacy-folder || return 1
  sh native/tests/updater/run.sh --host "$HARNESS_INSTALL/WaffleHarness.app"
}
windows_build() {
  local dotnet=${DOTNET:-}
  [[ -n $dotnet ]] || dotnet=$(scripts/ci/install-dotnet.sh) || return 1
  DOTNET=$dotnet scripts/build-windows.sh $scratch/dist-windows && ls $scratch/dist-windows/Waffle-*-windows.zip
}
build_app() {
  scripts/build-mac.sh $scratch/dist && test -x $scratch/dist/Waffle.app/Contents/MacOS/Waffle &&
  lipo -archs $scratch/dist/Waffle.app/Contents/MacOS/Waffle && codesign --verify --strict $scratch/dist/Waffle.app &&
  for f in mcp/*.py mcp/*.js; do cmp -s $f $scratch/dist/Waffle.app/Contents/Resources/$f || { print -u2 "app bundle lacks $f"; return 1; }; done
}

python3 -B scripts/prepare-assets.py || exit 2

for step in $steps; do
  case $step in
    jsc)     run "test-jsc vs tests/known-failures.txt" jsc_known ;;
    equiv|e2e) run "Format Equivalency, full tier (fetched corpora, pour oracle, edit flow, census, mutations)" e2e_full ;;
    mcp)     # Datasheets read PDFs in Node 24; the runner's own may be older.
             node=$(pinned_node) && path=(${node:h} $path)
             for test_path in tests/automation/mcp.py tests/automation/mcp_runner.py tests/automation/headless-parity.py tests/integration/eco-e2e.py tests/formats/compat-mcp.py tests/project/mcp-source-save.py tests/history/mcp_diff.py tests/history/mcp_review.py tests/formats/mcad-mcp.py tests/automation/mcp-authoring.py tests/automation/mcp-locks.py tests/automation/mcp-followers.py tests/automation/mcp-contract.py tests/automation/agent-tool-list.py tests/checks/query-where-mcp.py tests/checks/query-tool-mcp.py tests/automation/mcp-ab.py tests/automation/mcp-signals.py tests/automation/mcp-flex.py tests/automation/assembly-mcp.py tests/pcb/mcp-bus-route.py tests/library/mcp-generic-parts.py tests/library/mcp-symbol-wizard.py tests/formats/altium-fab-parity-mcp.py tests/project/collab-relay.py tests/project/security-git.py tests/automation/security-proposals.py tests/maintenance/types-model.py tests/notebook/notebook-media-license.py tests/analysis/si-ngspice.py tests/automation/butter-ai-mcp.py tests/automation/butter-macros-mcp.py tests/automation/butter-transport.py tests/automation/mcp-bridge-and-transplant.py tests/automation/mcp-butter-numeric.py tests/checks/butter-query-mcp.py tests/checks/query-lint-and-render-mcp.py tests/checks/apricot-query-cross-cli.py tests/checks/apricot-rule-scope-merge.py tests/editor/butter-motion-mcp.py tests/notebook/notebook-mcp.py tests/notebook/calculation-output.py tests/notebook/calculation-query-cli.py; do run "tests/${test_path##*/}" python3 "$test_path"; done
             run "batch DRC parity in CLI and MCP" python3 -B tests/checks/mcp-drc-parity.py
             run "native compatibility corpus in CLI and MCP" python3 tests/formats/mcp-format-2.py
             run "Butter commands of every feature in CLI and MCP" python3 tests/automation/butter-acceptance.py
             run "Slides vector PDF and presenter state in MCP" python3 tests/notebook/butter-slides.py
             run "ODB++ opt-in and native output routes" python3 tests/formats/butter-odb.py
             run "Butter tables on the native MCP transport" python3 -B tests/automation/mcp-butter-tables.py
             run "native project Git snapshots" python3 tests/formats/format-2-git.py
             run "plain Git and Waffle document merges" python3 tests/formats/format-2-document-merge.py ;;
    static)  if [[ -e .git ]]; then
               run "tracked source roots" python3 -B scripts/check-source-roots.py
               run "retired documentation links" python3 -B tests/maintenance/retired-doc-links.py
             else
               print "SKIP tracked source roots: source archive"
             fi
             run "public tree privacy tests" python3 -B tests/maintenance/public-tree.py
             run "tests/maintenance/css-tokens.py" python3 tests/maintenance/css-tokens.py
             run "UI library lint" python3 -B tests/maintenance/ui-library-lint.py
             run "single geometry owner" python3 -B tests/maintenance/single-owner.py
             run "async suites end in the shared helper" python3 -B tests/maintenance/async-suites.py
             run "direct Chrome launches use the mock keychain" python3 -B tests/maintenance/chrome-launch-flags.py
             run "every suite runs in CI or is listed as manual" python3 -B tests/maintenance/ci-suites.py
             run "module closure, silent fallbacks, guarded edits, code size, layer direction, shell direction, kernel levels and headless code (tests/support/ratchet.cjs)" app_script_checks tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs tests/core/guarded-edits.cjs tests/core/code-size.cjs tests/core/layer-direction.cjs tests/core/shell-direction.cjs tests/core/kernel-levels.cjs tests/core/headless-code.cjs
             run "tests/editor/dialog-inventory.py" python3 tests/editor/dialog-inventory.py
             run "reachability --check" python3 scripts/reachability.py --check
             run "release version mirrors" python3 -B scripts/release-version.py --check
             run "gen-shortcuts --check" python3 scripts/gen-shortcuts.py --check
             run "Apricot palette budget evaluator" python3 -B tests/editor/test-apricot-palette-budget.py
             run "generated files are outside Git" python3 scripts/prepare-assets.py --check-untracked
             run "generated app assets" python3 scripts/prepare-assets.py --check
             run "clean worker build" python3 tests/maintenance/generated-assets.py
             run "i18n-extract tests" python3 tests/maintenance/i18n-extract.py
             run "counted nouns" app_script_checks tests/maintenance/counted-nouns.cjs
             run "raw words" app_script_checks tests/maintenance/raw-words.cjs
             run "startup-budget --static" scripts/startup-budget.sh --static
             run "compat-guard --check" python3 scripts/compat-guard.py --check
             run "independent native format reader" python3 tests/formats/format-2-independent-reader.py
             run "generate collaboration installers" python3 scripts/gen-collab-launch.py
             run "gen-collab-launch --check" python3 scripts/gen-collab-launch.py --check
             run "tests/project/collab-server-kit.py" python3 tests/project/collab-server-kit.py
             run "gen-extension-api --check" python3 scripts/gen-extension-api.py --check
             run "extension registry publisher" python3 -B tests/extensions/registry-entry.py
             run "gen-schema --check" python3 integrations/vscode/scripts/gen-schema.py --check
             run "bundle-viewer --check" python3 integrations/vscode/scripts/bundle-viewer.py --check
             run "typecheck (tsc --noEmit, types/baseline.json)" typecheck_pinned
             # After typecheck, which installs the pinned Node that offered.cjs runs on.
             run "host message interface" python3 -B native/tests/host-conformance/interface.py
             run "host conformance ratchet" python3 -B native/tests/host-conformance/run.py --ratchet ;;
    swift)   run "swift typecheck native/macos" swift_typecheck
             run "macOS folder transaction and conflict recovery" folder_transactions
             run "macOS Install update (throwaway signing identity)" sh native/tests/updater/run.sh
             run "host conformance: macOS, Linux backend, browser double" host_conformance
             run "build-mac.sh (universal, ad hoc)" build_app
             run "native/tests/project_journal.py" env WAFFLE_SKIP_WINDOWS=1 python3 native/tests/project_journal.py
             for t in git_head host_state source_copies project_archive import_save_exports external_tools agent_tools lan_relay power_saver self_update tool-window unix_writev; do run "native/tests/$t.py" python3 native/tests/$t.py; done
             run "links of a figure in WebKit" pinned native/tests/figure-webkit.cjs
             run "Linux host window router without a display" python3 -B tests/native-bridge/window-workspace-gtk-routing.py
             run "Linux host shortcut offer without a display" python3 -B tests/native-bridge/gtk-shortcut-offer.py
             run "History source revisions through the native reader" python3 -B tests/real-history/source_test.py ;;
    windows) run "Windows host: core tests + cross-built package" windows_build
             run "host conformance: Windows host" windows_conformance ;;
    harness) run "macos-harness" harness
             run "macOS component move, Edit menu Undo/Redo and durable reopen" native/tests/macos-harness/component-undo.sh "$scratch/component-undo"
             run "macOS saves and recovery without Git" python3 native/tests/folder-transaction/git-independent-desktop.py
             run "Slides second native WKWebView" python3 tests/notebook/slides-presenter-native.py ;;
    click)   run "click-through cold pass with a worker started as a frame reports" python3 -B tests/support/click-through-cold-test.py
             run "click-through pcb" scripts/click-through.sh pcb
             run "click-through schematic" scripts/click-through.sh schematic ;;
    perf)    run "perf-canvas" scripts/perf-canvas.sh
             run "perf-pour" scripts/perf-pour.sh
             run "perf-view-feel" perf_view_feel
             run "perf-ui" scripts/perf-ui.sh --skip-if-no-browser
             run "perf-sch" scripts/perf-sch.sh --skip-if-no-browser
             run "perf-sch board idle" scripts/perf-sch.sh --board --skip-if-no-browser
             run "perf-sch board edits with pours" scripts/perf-sch.sh --board pours --skip-if-no-browser ;;
    gpu)     run "gpu-pixels (Chrome, GPU vs 2D)" scripts/gpu-pixels.sh --skip-if-no-webgl
             run "Retained copper LOD and GPU allocation recovery" gpu_pour_lod
             run "GPU infinite schematic canvas parity and benchmark" gpu_schematic
             run "gpu-pixels (WKWebView, GPU vs 2D)" gpu_harness
             run "Board geometry through zoom in WKWebView" native/tests/macos-harness/zoom-geometry.sh "$scratch/zoom-geometry"
             run "WebKit GPU-process recovery" native/tests/macos-harness/gpu-restart.sh "$scratch/gpu-restart"
             run "click-through pcb, Renderer: GPU" env RENDERER=gpu scripts/click-through.sh pcb ;;
    rust)    run "Rust kernels: cargo test + reproducible engine-core.js" rust_build
             run "Rust kernels: equivalence, ATRIUM_ENGINE=wasm and js" rust_equivalence ;;
    *) print -u2 "unknown step $step (jsc equiv e2e rust mcp static swift windows harness click perf gpu)"; exit 2 ;;
  esac
done
print "\n=== macOS CI summary"; print -l -- $summary
exit $fail
