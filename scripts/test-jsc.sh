#!/bin/zsh
# Runs standalone suites under macOS's built-in JavaScriptCore.
# Usage: scripts/test-jsc.sh [name ...]   (no names = every module test that runs without Node-only APIs)
# Pass arguments to one suite after -- to also print its output.
# WAFFLE_SHARD=K/N runs every Nth suite from the Kth on; suites asked for by name all run. WAFFLE_ASSETS_READY=1 when prepare-assets.py has run
# (two runs side by side must not write them under each other).
root=${0:A:h:h}
jsc=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
[[ -x $jsc ]] || { print -u2 "JavaScriptCore's jsc was not found; use: node tests/run.cjs"; exit 2; }
# JavaScriptCore reads TZ only at start, so suites cannot pin it themselves (tests/support/utc.cjs).
export TZ=UTC
[[ -n ${WAFFLE_ASSETS_READY:-} ]] || python3 -B "$root/scripts/prepare-assets.py" || exit 2
names=()
while (( $# )) && [[ $1 != -- ]]; do names+=("$1"); shift; done
if (( $# )); then
  shift
  (( ${#names} == 1 )) || { print -u2 "Select one suite before --"; exit 2; }
fi
suite_paths=$(python3 -B "$root/tests/support/suite-paths.py" jsc "${names[@]}") || exit 2
test_paths=("${(@f)suite_paths}")
if [[ -n ${WAFFLE_SHARD:-} ]] && (( ! $#names )); then
  k=${WAFFLE_SHARD%/*} n=${WAFFLE_SHARD#*/} shard=()
  [[ $WAFFLE_SHARD == <1->/<1-> ]] && (( k <= n )) || { print -u2 "test-jsc: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)"; exit 2; }
  for (( i = k; i <= $#test_paths; i += n )); do shard+=($test_paths[i]); done
  test_paths=($shard)
fi
fail=0
# ATRIUM_ENGINE=js|wasm forces the JS fallbacks or the Rust/WebAssembly kernels (app/engine-core.js).
engine=(); [[ ${ATRIUM_ENGINE:-} == (js|wasm) ]] && engine=(-e "globalThis.ATRIUM_ENGINE=\"$ATRIUM_ENGINE\"")
# Walk the checkout once in Node and hand the same sorted basename inventory to every
# JavaScriptCore suite. The shim can read this named file. It still refuses to
# enumerate a real directory, including app/.
inventory_prelude=()
resolver=$root/tests/support/app-source-paths.cjs
if [[ -f "$resolver" && -d "$root/app" ]]; then
  app_inventory=$(mktemp)
  trap 'rm -f "$app_inventory"' EXIT
  node -e '
    const {inventoryFrom} = require(process.argv[1]);
    const rows = [...inventoryFrom()].sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
    process.stdout.write(JSON.stringify(rows));
  ' "$resolver" >"$app_inventory" || exit 2
  inventory_prelude=(-e "globalThis.ATRIUM_APP_SOURCE_INVENTORY_FILE=\"$app_inventory\"")
fi
for test_path in $test_paths; do
  n=${test_path:t:r}
  [[ $n == jsc-shim || $n == run ]] && continue
  # These suites exercise host APIs beyond the JSC shim. The Node inventory runs them.
  case $n in
    apricot-native-pidp-scopes) reason="writes and reopens physical project, model and retained-source files in a Node temporary directory" ;;
    ai) reason="requires Node filesystem writes and a child process" ;;
    import-worker|job-host|agent-draft|assembly-worker|worker-clients|cancel-import|analysis-jobs|release-jobs|engine-calls|live-pour-worker|live-pour-solvers|live-pour-messages|live-pour-packed|drc-worker-packed|copper-text-preference|pour-scoped-random) reason="requires Node worker threads" ;;
    altium-flex-boards) reason="reads downloaded boards from the home directory (the Node inventory runs it where they are present)" ;;
    raw-words) reason="lists app/ with fs.readdirSync (the Node suites and the static step run it)" ;;
    counted-nouns) reason="lists mcp/ with fs.readdirSync (the Node suites and the static step run it)" ;;
    copper-truth) reason="reads downloaded boards from the home directory and waits for scripts with Node timers (the Node inventory runs it)" ;;
    pour-partition-pool|pour-worker-source) reason="requires Node structuredClone transfers and node:vm (the Node inventory runs it)" ;;
    agent-workbench) reason="opens a PDF with PDF.js, which needs AbortSignal and a module worker (the Node inventory runs it)" ;;
    diff-worker) reason="requires URL to place diff-worker.js beside diff.js (the Node inventory runs it)" ;;
    drc-hosts) reason="runs each host in its own Node vm context and child process (the Node inventory runs it)" ;;
    cursor-ownership|journal-owner) reason="walks app/ with fs.readdirSync to scan the sources (the Node inventory runs it)" ;;
    revision-fidelity) reason="walks the Format 2 fixtures with fs.readdirSync (the Node inventory runs it)" ;;
    module-closure|silent-fallbacks|guarded-edits|code-size|headless-code) reason="lists mcp/ and tests/ with fs.readdirSync (the Node suites and the static step run it)" ;;
    layer-direction|shell-direction|kernel-levels) reason="parses all of app/ (the Node suites and the static step run it)" ;;
    links) reason="requires Node's v8 and vm to expose gc (the Node inventory runs it)" ;;
    drop-receiver) reason="requires Web Crypto, which the JavaScriptCore shell lacks (the Node inventory runs it)" ;;
    revision-lock) reason="requires Node child processes (the Node inventory runs it)" ;;
    format-2-model) reason="uses Node zlib to open its packed fixture (the Node inventory runs it)" ;;
    browser-analysis-dialogs|browser-view3d-editing|browser-held-keys|browser-frame-focus|browser-keep-focus|browser-key-texts|browser-set-keys|browser-shortcuts-dialog|browser-tool-commands|browser-two-windows) reason="requires Node, Playwright and Chromium (the Node inventory runs it)" ;;
    altium-links) reason="requires URL to check link addresses (the Node inventory runs it)" ;;
    history-lifecycle) reason="requires URL to place diff-worker.js beside project-history-data.js (the Node inventory runs it)" ;;
    integration-browser|browser-extension-dialogs|browser-held-part-scripts|collab-pair-browser|collab-remote-scope-browser|palette-actions.browser|browser-apricot-readonly|browser-apricot-native-query|browser-import-export-target|browser-butter-ai|butter-macros-browser|browser-butter-ai-ui|browser-butter-query-ui|browser-butter-macros-ui|browser-butter-links-ui|browser-links-open|butter-intel-ui-shared|browser-library-drag|browser-owner-layers|browser-route-no-op|browser-scripting-console|browser-step-worker|browser-agent-draft|browser-schematic-worker|browser-sheet-net-colours|browser-wire-finish|browser-net-tags|browser-object-locks|browser-lock-scope|browser-active-bar|browser-board-connectivity-lazy|browser-plane-planner-lazy|browser-polygon-actions|browser-live-tools|browser-live-commands|browser-state-follows|browser-settings-follow|browser-command-edits|browser-panel-edits|browser-board-cutouts|browser-bus-reroute|browser-pour-cutout|browser-waffle-icon|browser-keepout-restrictions|browser-stackup-field-solver|browser-rules-query-ui|browser-annotate-quick|browser-section9-ui|browser-tool-live-design|browser-tool-surface|browser-tool-window|browser-consumers-wait-for-members|browser-mcad-saved|browser-mcad-enclosure|browser-drc-bodies|browser-kicad-models|browser-assembly|browser-assembly-findings|browser-eco-scope|browser-mcad-ownership|browser-board-transform|browser-property-edits|browser-folder-outside-change|browser-folder-blocks|browser-accessible-names|browser-project-prompts|browser-pcb-dialogs|browser-checks-dialogs|browser-history-dialogs|browser-pcb-tool-dialogs|browser-commit-hosts|browser-commit-loading|browser-collab-settle|browser-live-equals-cold-open|browser-project-name-agrees|browser-release-saved|browser-revision-assets|browser-release-session|browser-drafts|browser-drafts-switch|browser-recover-folder|browser-drafts-given-up|browser-work-scope|browser-command-targets|browser-project-name-first-save) reason="requires Node, Playwright and Chromium" ;;
    browser-format-2-git|browser-butter-history) reason="requires Node child processes, Playwright, Chromium, Python 3 and Git (runs in Chromium CI)" ;;
    browser-dialog-geometry|browser-dialog-safe-area|browser-titlebar-safe-area|browser-surface-motion|browser-workbench-spatial|browser-dock-beta|browser-ui-gallery|browser-ui-snapshots) reason="requires Node and real Chromium layout, focus and animations" ;;
    browser-gpu-pour-lod) reason="runs in the GPU CI step with Node, Playwright and hardware WebGL2" ;;
    browser-damage-pages|browser-pour-damage|browser-profile) reason="requires Node, Playwright and Chromium (runs in the Chromium CI step)" ;;
    browser-catalogue-commands|browser-damaged-json|browser-detached-commands|browser-dialog-refresh|browser-silent-press) reason="requires Node, Playwright and Chromium (a group of tests/integration-browser.cjs runs it)" ;;
    browser-declared-edits-*) reason="requires Node, Playwright and Chromium (the declared-edits browser group)" ;;
    native-palette-extension-detail) reason="requires Node to build and drive the macOS AppKit/WKWebView harness" ;;
    window-workspace) reason="requires Web Crypto's crypto.randomUUID, which WKWebView has and the JavaScriptCore shell lacks (the Node inventory runs it)" ;;
    pour-prep-release) reason="requires Node's v8 and vm to expose gc for its release checks (the Node inventory runs it)" ;;
    pour-compact-copper) reason="requires Node's v8 and vm to expose gc (the Node inventory runs it)" ;;
    pour-freed-rings|pour-area-solvers) reason="names each kept map from the app's files with Node's fs to report what still reaches a freed ring (the Node inventory runs it)" ;;
    pour-area-shapes|drc-feature-table) reason="requires Node's v8 and vm to expose gc for its release checks (the Node inventory runs it)" ;;
    drc-pours-work) reason="requires Node's inspector to count what a check allocates, and file names in a stack (the Node inventory runs it)" ;;
    insights-si-kept) reason="requires Node's v8 to write a heap snapshot for its memory checks (the Node inventory runs it)" ;;
    folder-project-arrival) reason="requires Node's v8 to expose gc and process.memoryUsage for its memory checks (the Node inventory runs it)" ;;
    copper-editor-edits|folder-worker-loss|folder-drafts-large|board-worker-loss|design-worker-loss|tile-worker-loss|holdings-rebuild) reason="requires Node worker threads (the Node inventory runs it)" ;;
    shared-store) reason="runs each window in its own Node vm context (the Node inventory runs it)" ;;
    board-variant-defaults) reason="uses Node zlib to read the outputs it checks (the Node inventory runs it)" ;;
    design-worker-near) reason="requires Node's v8 and vm to expose gc and process.memoryUsage for its memory checks (the Node inventory runs it)" ;;
    design-worker-packed) reason="requires Node's v8 and vm to run the worker in its own global and to expose gc (the Node inventory runs it)" ;;
    whole-rows) reason="lists the workers' files with a Python child process (the Node inventory runs it)" ;;
    post-quantum) reason="compares with the OpenSSL inside Node (the Node inventory runs it)" ;;
    collab-transport) reason="requires Web Crypto for authenticated encryption and signatures (the Node job runs it)" ;;
    collab-crypto-pq) reason="requires Web Crypto and compression streams for v6 post-quantum crypto (the Node job runs it)" ;;
    collab-pair) reason="requires Web Crypto and compression streams (the Node job runs it)" ;;
    collab-resilience) reason="runs each editor in its own Node vm context (the Node job runs it)" ;;
    custom-keys) reason="uses Node zlib and vm to run Waffle 0.8.7's key map beside this one (the Node inventory runs it)" ;;
    notebook-foreign) reason="uses Node zlib to independently verify retained PNG bytes" ;;
    odb-output|odb-profile-conformance) reason="uses Node zlib to independently verify ODB++ gzip and tar bytes (runs in the Node suites)" ;;
    notebook-font-assets) reason="uses the Node crypto digest to verify the asset provider" ;;
    ratchet) reason="requires Node child processes and Git (the Node inventory runs it)" ;;
    revision-performance) reason="requires Node child processes and process CPU and memory measurements" ;;
    add-existing-live|collab-session|folder-project-editor|folder-save-every-field|integration|library-ui|library-sources-ui|revision-geometry|revision-ui|selection-edit|workbench|cohesion-ui|doc-views|doc-tabs-ui|live-operations|live-operations-more|track-slide-ui) reason="requires the Node LinkeDOM test environment" ;;
    sch-restore-ui|wire-edit-ui) reason="requires Node, LinkeDOM and the external Level.Shifter.SchDoc fixture" ;;
    source-copy-ui) reason="requires Node, LinkeDOM and the external Level.Shifter.SchDoc and qfsae-0.PcbDoc fixtures" ;;
    *) reason= ;;
  esac
  if [[ -n $reason ]]; then print "SKIP  $n: $reason"; continue; fi
  # Per-test time limit (JSC_TEST_TIMEOUT seconds, default 180) so one hung suite cannot block the run.
  test_args=("$@")
  # The standalone JavaScriptCore shell can read files but cannot enumerate a real directory.
  [[ $n == motion ]] && test_args+=(--css-files "$root"/app/**/*.css(N.))
  out=$(perl -e 'alarm shift; exec @ARGV' ${JSC_TEST_TIMEOUT:-180} $jsc $engine $inventory_prelude $root/tests/jsc-shim.js -- "$root/$test_path" $test_args 2>&1); rc=$?
  (( $# )) && print -r -- "$out"
  completed= failure= reported_exit=
  for line in "${(@f)out}"; do
    case $line in
      "SHIM-OK $n.cjs") completed=1 ;;
      SHIM-FAIL*) [[ -n $failure ]] || failure=$line ;;
      "SHIM-EXIT 0") reported_exit= ;;
      "SHIM-EXIT "*) reported_exit=${line#SHIM-EXIT } ;;
    esac
  done
  if (( rc == 142 )); then failure="timed out after ${JSC_TEST_TIMEOUT:-180}s"
  elif (( rc != 0 )) && [[ -z $failure ]]; then failure="JavaScriptCore exited with status $rc"; fi
  if [[ -n $completed && -z $failure && -z $reported_exit ]]; then print "ok    $n"
  else
    detail=${failure:-${reported_exit:-"test did not finish"}}
    print -r -- "FAIL  $n: ${detail[1,160]}"; fail=1
  fi
done
exit $fail
