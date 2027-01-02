#!/bin/sh
# One Linux CI step, run either inside a container started by scripts/ci-linux.sh (defaults:
# /src, /work, /out, /opt/ci-node/node_modules) or directly on a GitHub-hosted Ubuntu runner
# (override with WAFFLE_CI_SRC, WAFFLE_CI_WORK, WAFFLE_CI_OUT, WAFFLE_CI_NODE_MODULES,
# WAFFLE_CI_INPLACE=1, CHROME, WAFFLE_SKIP_PERF=1, WAFFLE_SKIP_GPU=1, WAFFLE_RATCHET_SINCE_MAIN=1).
# Usage: linux-steps.sh STEP
#   node       Node suites that do not need the Chromium image (known failures filtered)
#   mcp        MCP tests, headless parity and the ECO end-to-end flow (JavaScriptCore-GTK and Node)
#   static     design tokens, module closure, silent fallbacks, guarded edits, shortcuts doc, eager-JS budget, generated bundles, VS Code schema,
#              type check (scripts/typecheck.sh, TypeScript from the image's lockfile install)
#   native     Python syntax of the Linux host, MCP and scripts; native/tests/*.py
#   webkitgtk  WebKitGTK web view boots the editor; native/linux/waffle.py starts and stays up;
#              the WebKit UI probes (native/tests/linux-harness/ui.py) with real X input
#   deb        build the .deb into $out_dir and inspect it (native/tests/debian_package.py)
#   deb-install  test the package rename, install the package from $out_dir and run the commands
#   editing-suite (alias: soak)  quick-fix retention and the five-minute editing suite (Chromium image)
#   rust       cargo test and the reproducible build check of app/engine-core.js (rust image)
#   browser-suites       reachability, click-through, optional perf-*, gpu-pixels, standalone Chromium suites
#   browser-integration  integration-browser and palette-actions.browser vs tests/known-failures.txt
#   browser              both browser-suites and browser-integration (used by scripts/ci-linux.sh)
set -u
step=${1:?usage: linux-steps.sh STEP}
src_dir=${WAFFLE_CI_SRC:-/src}
work_dir=${WAFFLE_CI_WORK:-/work}
out_dir=${WAFFLE_CI_OUT:-/out}
node_modules_dir=${WAFFLE_CI_NODE_MODULES:-/opt/ci-node/node_modules}
export HOME="$work_dir/home" GIT_CONFIG_NOSYSTEM=1 PYTHONDONTWRITEBYTECODE=1 TMPDIR="$work_dir/tmp"
mkdir -p "$HOME" "$TMPDIR"
chmod 755 "$TMPDIR" 2>/dev/null || true
git config --global user.name "Waffle CI" 2>/dev/null
git config --global user.email "ci@invalid" 2>/dev/null
git config --global init.defaultBranch main 2>/dev/null
if [ "${WAFFLE_CI_INPLACE:-0}" = 1 ]; then
  cd "$src_dir" || exit 2
else
  rm -rf "$work_dir/waffle"
  cp -R "$src_dir" "$work_dir/waffle" && cd "$work_dir/waffle" || exit 2
  [ "$step" = deb-install ] && chmod -R a+rX "$work_dir/waffle" 2>/dev/null || true
fi
[ -d "$node_modules_dir" ] && [ ! -e node_modules ] && ln -s "$node_modules_dir" node_modules
fail=0
shard_idx=0 shard_total=0 shard_seen=0
if [ -n "${WAFFLE_SHARD:-}" ]; then
  case "$WAFFLE_SHARD" in
    */*) ;;
    *) echo "linux-steps: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)" >&2; exit 2 ;;
  esac
  shard_idx=${WAFFLE_SHARD%%/*}
  shard_total=${WAFFLE_SHARD#*/}
  case "$shard_idx" in ''|0*|*[!0-9]*) echo "linux-steps: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)" >&2; exit 2 ;; esac
  case "$shard_total" in ''|0*|*[!0-9]*) echo "linux-steps: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)" >&2; exit 2 ;; esac
  if [ "$shard_idx" -gt "$shard_total" ]; then
    echo "linux-steps: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected 1<=K<=N)" >&2; exit 2
  fi
fi
run() { # run LABEL CMD...: prints a header, runs, records failure without stopping the step
  label=$1; shift
  if [ "$step" = browser-suites ] && [ "$shard_total" -gt 1 ]; then
    shard_seen=$((shard_seen + 1))
    [ $(( ((shard_seen - 1) % shard_total) + 1 )) -eq "$shard_idx" ] || return 0
  fi
  echo "::group::$label"
  "$@"; rc=$?
  echo "::endgroup::"
  if [ $rc -eq 0 ]; then echo "PASS  $label"; else echo "FAIL  $label (exit $rc)"; fail=1; fi
}

installed_native_open() (
    work=$(mktemp -d "$TMPDIR/waffle-native-open.XXXXXX") || exit 1
    trap 'rm -rf "$work"' EXIT HUP INT TERM
    loose="$work/loose"
    indexed="$work/indexed"
    workshop=tests/fixtures/format-2/workshop
    mkdir -p "$loose" "$indexed" "$work/tmp" "$work/runtime" || exit 1
    chmod 700 "$work/runtime" || exit 1
    cp "$workshop/Board.wpcb" "$workshop/Sensor.wsch" "$workshop/Assembly.wdraw" \
       "$workshop/Panel.wpanel" "$workshop/libraries/Sense pad.wlib" "$loose/" || exit 1
    cp -R "$workshop/." "$indexed/" || exit 1
    chown -R nobody:nogroup "$work" || exit 1
    open_member() {
        runuser -u nobody -- env "TMPDIR=$work/tmp" "XDG_RUNTIME_DIR=$work/runtime" \
            WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1 \
            dbus-run-session -- xvfb-run -a -s '-screen 0 1380x860x24' \
            python3 native/tests/linux-harness/durable-open.py "$@"
    }
    result=0
    for file in "$loose"/*; do open_member "$file" || result=1; done
    open_member "$indexed/Sensor.wsch" --indexed || result=1
    exit "$result"
)

case $step in
  deb-install) ;;
  *) python3 -B scripts/prepare-assets.py || exit 2 ;;
esac

case $step in
  rust)
    cargo --version
    run "Rust kernels: cargo test + reproducible engine-core.js" python3 scripts/build-engine.py --check ;;
  node)
    node --version
    SKIP="integration-browser browser-extension-dialogs palette-actions.browser browser-bus-reroute collab-pair-browser collab-remote-scope-browser browser-format-2-git browser-apricot-readonly browser-apricot-native-query browser-import-export-target browser-dialog-geometry browser-dialog-safe-area browser-titlebar-safe-area browser-surface-motion browser-workbench-spatial browser-dock-beta browser-links-open browser-pour-damage browser-object-locks browser-lock-scope browser-active-bar browser-schematic-worker browser-sheet-net-colours browser-board-connectivity-lazy browser-plane-planner-lazy browser-butter-ai-ui browser-butter-ai browser-butter-history browser-butter-links-ui browser-butter-macros-ui browser-butter-query-ui browser-library-drag browser-owner-layers browser-route-no-op browser-scripting-console browser-step-worker browser-agent-draft browser-tool-live-design browser-tool-surface browser-tool-window browser-ui-gallery browser-ui-snapshots browser-windows-caption browser-wire-finish browser-net-tags browser-polygon-actions browser-live-tools browser-live-commands browser-state-follows browser-settings-follow browser-command-edits browser-command-targets browser-panel-edits browser-board-transform browser-property-edits browser-gpu-pour-lod browser-gpu-schematic browser-board-cutouts browser-pour-cutout browser-waffle-icon browser-keepout-restrictions browser-stackup-field-solver browser-rules-query-ui browser-annotate-quick browser-project-name-first-save browser-folder-outside-change browser-folder-blocks browser-accessible-names browser-project-prompts browser-pcb-dialogs browser-checks-dialogs browser-history-dialogs browser-pcb-tool-dialogs browser-section9-ui browser-declared-edits-board browser-declared-edits-board2 browser-declared-edits-library browser-declared-edits-library2 browser-declared-edits-rules browser-declared-edits-rules2 browser-declared-edits-schematic browser-declared-edits-shell browser-declared-edits-shell2 butter-macros-browser math-sheet-performance browser-commit-hosts browser-commit-loading browser-collab-settle browser-live-equals-cold-open browser-project-name-agrees browser-release-saved browser-revision-assets browser-drafts browser-drafts-switch browser-recover-folder browser-drafts-given-up browser-work-scope browser-eco-scope browser-mcad-ownership browser-consumers-wait-for-members browser-analysis-dialogs browser-view3d-editing browser-frame-focus browser-held-keys browser-keep-focus browser-key-texts browser-set-keys browser-shortcuts-dialog browser-tool-commands browser-two-windows browser-profile browser-release-session browser-catalogue-commands browser-damage-pages browser-damaged-json browser-detached-commands browser-dialog-refresh browser-held-part-scripts browser-silent-press ${NODE_SKIP:-} browser-mcad-saved browser-mcad-enclosure"
    # This shard's suites run as two halves side by side: one after another they take longer than the step may.
    # Each line is shown as it comes, so a run that is cut off still tells how far it got.
    k=${shard_idx#0} n=${shard_total#0}
    for half in "${k:-1}" "$((${k:-1} + ${n:-1}))"; do
      { WAFFLE_ASSETS_READY=1 WAFFLE_SHARD=$half/$((2 * ${n:-1})) SKIP=$SKIP scripts/ci/node-suites.sh; [ $? -lt 2 ] || echo "FAIL  node-suites: half $half did not start"; } |
        while IFS= read -r line; do printf '%s\n' "$line" >&3; printf '[half %s] %s\n' "$half" "$line"; done 3> "$work_dir/node.half$half" &
    done
    wait
    cat "$work_dir"/node.half* > "$work_dir/node.log"
    run "node suites vs tests/known-failures.txt" python3 scripts/ci/check-results.py node "$work_dir/node.log" ;;
  mcp)
    run "tests/automation/mcp.py" python3 tests/automation/mcp.py
    run "tests/automation/mcp_runner.py" python3 tests/automation/mcp_runner.py
    run "tests/automation/headless-parity.py" python3 tests/automation/headless-parity.py
    run "tests/integration/eco-e2e.py" python3 tests/integration/eco-e2e.py
    run "tests/formats/compat-mcp.py" python3 tests/formats/compat-mcp.py
    run "batch DRC parity in CLI and MCP" python3 -B tests/checks/mcp-drc-parity.py
    run "native compatibility corpus in CLI and MCP" python3 tests/formats/mcp-format-2.py
    run "ODB++ opt-in and native output routes" python3 tests/formats/butter-odb.py
    run "Slides in CLI and MCP" python3 tests/automation/butter-acceptance.py --feature slides
    run "Slides vector PDF and presenter state in MCP" python3 tests/notebook/butter-slides.py
    run "Butter tables on the native MCP transport" python3 -B tests/automation/mcp-butter-tables.py
    run "native project Git snapshots" python3 tests/formats/format-2-git.py
    run "plain Git and Waffle document merges" python3 tests/formats/format-2-document-merge.py
    run "tests/project/mcp-source-save.py" python3 tests/project/mcp-source-save.py
    run "native/tests/import_save_exports.py" python3 native/tests/import_save_exports.py
    for test_path in tests/history/mcp_diff.py tests/history/mcp_review.py tests/formats/mcad-mcp.py tests/automation/mcp-authoring.py tests/automation/mcp-locks.py tests/automation/mcp-followers.py tests/automation/agent-tool-list.py tests/checks/query-where-mcp.py tests/checks/query-tool-mcp.py tests/automation/mcp-ab.py tests/automation/mcp-signals.py tests/automation/mcp-flex.py tests/automation/assembly-mcp.py tests/pcb/mcp-bus-route.py tests/library/mcp-generic-parts.py tests/library/mcp-symbol-wizard.py tests/formats/altium-fab-parity-mcp.py tests/project/collab-relay.py tests/project/security-git.py tests/automation/security-proposals.py tests/maintenance/types-model.py tests/analysis/si-ngspice.py; do run "tests/${test_path##*/}" python3 "$test_path"; done ;;
  static)
    ratchet_flag=
    [ "${WAFFLE_RATCHET_SINCE_MAIN:-0}" = 1 ] && ratchet_flag=--since-main
    if [ -d .git ]; then
      run "tracked source roots" python3 -B scripts/check-source-roots.py
      run "retired documentation links" python3 -B tests/maintenance/retired-doc-links.py
      run "generated files are outside Git" python3 scripts/prepare-assets.py --check-untracked
    else
      echo "SKIP container source roots: worktrees are checked on the host"
    fi
    run "public tree privacy tests" python3 -B tests/maintenance/public-tree.py
    run "tests/maintenance/css-tokens.py" python3 tests/maintenance/css-tokens.py
    run "UI library lint" python3 -B tests/maintenance/ui-library-lint.py
    run "single geometry owner" python3 -B tests/maintenance/single-owner.py
    run "async suites end in the shared helper" python3 -B tests/maintenance/async-suites.py
    run "direct Chrome launches use the mock keychain" python3 -B tests/maintenance/chrome-launch-flags.py
    run "every suite runs in CI or is listed as manual" python3 -B tests/maintenance/ci-suites.py
    # shellcheck disable=SC2086
    run "module closure, silent fallbacks, guarded edits, code size, layer direction, shell direction, kernel levels and headless code (tests/support/ratchet.cjs)" node tests/support/ratchet.cjs $ratchet_flag tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs tests/core/guarded-edits.cjs tests/core/code-size.cjs tests/core/layer-direction.cjs tests/core/shell-direction.cjs tests/core/kernel-levels.cjs tests/core/headless-code.cjs
    run "tests/editor/dialog-inventory.py" python3 tests/editor/dialog-inventory.py
    run "release version mirrors" python3 -B scripts/release-version.py --check
    run "gen-shortcuts --check" python3 scripts/gen-shortcuts.py --check
    run "Apricot palette budget evaluator" python3 -B tests/editor/test-apricot-palette-budget.py
    run "generated app assets" python3 scripts/prepare-assets.py --check
    run "clean worker build" python3 tests/maintenance/generated-assets.py
    run "i18n-extract tests" python3 tests/maintenance/i18n-extract.py
    # shellcheck disable=SC2086
    run "counted nouns" node tests/support/ratchet.cjs $ratchet_flag tests/maintenance/counted-nouns.cjs
    run "raw words" node tests/maintenance/raw-words.cjs
    run "startup-budget --static" zsh scripts/startup-budget.sh --static
    run "compat-guard --check" python3 scripts/compat-guard.py --check
    run "independent native format reader" python3 tests/formats/format-2-independent-reader.py
    run "generate collaboration installers" python3 scripts/gen-collab-launch.py
    run "gen-collab-launch --check" python3 scripts/gen-collab-launch.py --check
    run "tests/project/collab-server-kit.py" python3 tests/project/collab-server-kit.py
    run "gen-extension-api --check" python3 scripts/gen-extension-api.py --check
    run "extension registry publisher" python3 -B tests/extensions/registry-entry.py
    run "gen-schema --check" python3 integrations/vscode/scripts/gen-schema.py --check
    run "bundle-viewer --check" python3 integrations/vscode/scripts/bundle-viewer.py --check
    run "host message interface" python3 -B native/tests/host-conformance/interface.py
    run "host conformance ratchet" python3 -B native/tests/host-conformance/run.py --ratchet
    run "typecheck (tsc --noEmit, types/baseline.json)" sh scripts/typecheck.sh ;;
  native)
    run "python syntax" python3 -m compileall -q -x '/(target|node_modules)/' native mcp scripts tests
    run "waffle.py imports" python3 -c "import importlib.util as u; s=u.spec_from_file_location('waffle','native/linux/waffle.py'); m=u.module_from_spec(s); s.loader.exec_module(m); assert callable(m.main)"
    run "waffle.py --version" python3 native/linux/waffle.py --version
    run "standalone native member recovery" python3 native/tests/folder-transaction/linux-standalone.py
    run "Revision packs survive interruption during a folder save" python3 -B tests/formats/revision-pack-journal.py
    run "host conformance: Linux backend and browser double" python3 -B native/tests/host-conformance/run.py --only linux,double --require linux,double
    run "native/tests/lan_relay.py" python3 native/tests/lan_relay.py --target linux
    run "native/tests/project_journal.py" env WAFFLE_SKIP_WINDOWS=1 python3 native/tests/project_journal.py
    for t in git_head host_state source_copies external_tools agent_tools power_saver self_update tool-window unix_writev; do run "native/tests/$t.py" python3 native/tests/$t.py; done ;;
  webkitgtk)
    export WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1
    run "WebKitGTK web view smoke" xvfb-run -a -s "-screen 0 1440x900x24" python3 scripts/ci/webkitgtk-smoke.py
    run "GTK3 native editor startup" xvfb-run -a -s "-screen 0 1440x900x24" python3 native/tests/linux-harness/gdk-startup.py
    run "Mouse thumb buttons in the native editor" xvfb-run -a -s "-screen 0 1380x860x24" python3 native/tests/linux-harness/thumb-buttons.py
    # The real host: it must still be running after 20 s (timeout's 124) without a traceback.
    echo "::group::waffle.py under Xvfb"
    xvfb-run -a -s "-screen 0 1440x900x24" timeout 20 python3 native/linux/waffle.py > "$work_dir/host.log" 2>&1; rc=$?
    cat "$work_dir/host.log"; echo "::endgroup::"
    if [ $rc -eq 124 ] && ! grep -q Traceback "$work_dir/host.log"; then echo "PASS  waffle.py stays up under Xvfb"
    else echo "FAIL  waffle.py stays up under Xvfb (exit $rc)"; fail=1; fi
    run "WebKitGTK restart after a crash" dbus-run-session -- xvfb-run -a -s "-screen 0 1380x860x24" timeout 300 python3 native/tests/linux-harness/restart.py
    # UI probes shared with the macOS harness: menus, context menus (right-click), Ctrl/Alt+click
    # net highlight, dialogs, CSS and tokens, all with real X input events. No window manager, so
    # the window sits at (0, 0) and page coordinates are screen coordinates.
    run "WebKitGTK UI probes" xvfb-run -a -s "-screen 0 1380x860x24" python3 native/tests/linux-harness/ui.py "$work_dir/ui"
    [ -d "$out_dir" ] && [ -w "$out_dir" ] && cp -R "$work_dir/ui/shots" "$out_dir/ui-shots" 2>/dev/null
    # GTK backing scale is fixed when creating the WebView. Each launch has its own profile.
    for scale in 1 2; do
      field_work="$work_dir/ui/field-text-$scale"
      run "WebKitGTK field text at ${scale}x" env UI_ONLY=field-text GDK_SCALE="$scale" UI_TIMEOUT=90 \
        XDG_DATA_HOME="$field_work/data" XDG_CACHE_HOME="$field_work/cache" XDG_CONFIG_HOME="$field_work/config" \
        xvfb-run -a -s "-screen 0 $((1380 * scale))x$((860 * scale))x24" python3 native/tests/linux-harness/ui.py "$field_work"
      [ -d "$out_dir/ui-shots" ] && [ -w "$out_dir/ui-shots" ] && cp -R "$field_work/shots" "$out_dir/ui-shots/field-text-$scale" 2>/dev/null
    done
    : ;;
  deb)
    deb=$(python3 -B scripts/build-deb.py --filename) || exit 2
    mkdir -p "$out_dir"
    run "build-deb.py" python3 scripts/build-deb.py --output "$out_dir/$deb"
    run "native/tests/debian_package.py" python3 native/tests/debian_package.py "$out_dir/$deb" ;;
  deb-install)
    deb=$(python3 -B scripts/build-deb.py --filename) || exit 2
    run "Debian package rename and collision handling" python3 native/tests/debian_package.py --upgrade "$out_dir/$deb"
    run "dpkg -i" dpkg -i "$out_dir/$deb"
    run "installed waffle --version" waffle --version
    run "installed waffle-mcp starts" sh -c 'waffle-mcp --help >/dev/null 2>&1 || test $? -le 2'
    run "desktop file" desktop-file-validate /usr/share/applications/org.waffle.editor.desktop
    run "installed GTK native document Open" installed_native_open ;;
  editing-suite|soak)
    export CHROME="${CHROME:-/usr/local/bin/chromium-ci}"
    "$CHROME" --version
    run "cached quick-fix lifetime and actions" node --expose-gc --no-concurrent-recompilation tests/checks/insights-fix-lifetime.js
    run "five-minute editing suite" node tests/editor/browser-editing-soak.js --ci --report "$work_dir/editing-suite.json"
    if [ -d "$out_dir" ] && [ -f "$work_dir/editing-suite.json" ]; then
      cp "$work_dir/editing-suite.json" "$out_dir/checkpoints.json" || fail=1
    fi ;;
  browser|browser-suites|browser-integration)
    export CHROME="${CHROME:-/usr/local/bin/chromium-ci}"
    "$CHROME" --version
    if [ "$step" != browser-integration ]; then
    run "reachability --check" python3 scripts/reachability.py --check
    run "click-through cold pass with a worker started as a frame reports" python3 -B tests/support/click-through-cold-test.py
    run "click-through pcb" zsh scripts/click-through.sh pcb
    run "click-through schematic" zsh scripts/click-through.sh schematic
    if [ "${WAFFLE_SKIP_PERF:-0}" != 1 ]; then
      run "perf-canvas" zsh scripts/perf-canvas.sh
      run "perf-pour" zsh scripts/perf-pour.sh
      run "perf-ui" zsh scripts/perf-ui.sh --skip-if-no-browser
      run "perf-sch" zsh scripts/perf-sch.sh --skip-if-no-browser
      run "perf-sch board idle" zsh scripts/perf-sch.sh --board --skip-if-no-browser
      run "perf-sch board edits with pours" zsh scripts/perf-sch.sh --board pours --skip-if-no-browser
    fi
    if [ "${WAFFLE_SKIP_GPU:-0}" != 1 ]; then
      run "gpu-pixels (GPU vs 2D)" zsh scripts/gpu-pixels.sh --skip-if-no-webgl
    fi
    run "Geometry through zoom in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/canvas/browser-zoom-geometry.js
    run "Canvas and minimap repaint pages in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/canvas/browser-damage-pages.cjs
    run "Poured copper repaints equal a full paint in Chromium (Efficiency off)" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/canvas/browser-pour-damage.cjs --efficiency off
    run "Poured copper repaints equal a full paint in Chromium (Efficiency always)" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/canvas/browser-pour-damage.cjs --efficiency always
    # Together these measure what the suite measures without options.
    for part in "light --windows full" "light --windows small --part 1/2" "light --windows small --part 2/2" dark touch; do
      # shellcheck disable=SC2086
      run "Dialog geometry in Chromium: $part" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-dialog-geometry.cjs --jobs 8 --profile $part
    done
    run "Every control the dialog fixtures open has an accessible name, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-accessible-names.cjs
    run "Dialog safe area and Footprint Editor quick add in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-dialog-safe-area.cjs
    run "Dialog, menu and popover motion in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/ui/browser-surface-motion.cjs
    run "Document tabs and workbench motion in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-workbench-spatial.cjs
    run "Docks, Messages columns, pane resizing and tab drop zones in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-dock-beta.cjs
    run "Messages panel status wrapping and recovery in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-messages-status.js
    run "Tool surfaces: dock, float, reuse and lifecycle in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/ui/browser-tool-surface.cjs
    run "Tool windows: tear-off, dock-back and move events in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/ui/browser-tool-window.cjs
    run "The eight CAD tools follow the live design in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/ui/browser-tool-live-design.cjs
    run "The drawing keeps the keyboard after a click on the frame, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-frame-focus.cjs
    run "Held keys, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-held-keys.cjs
    run "Panels keep their focus as they redraw, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-keep-focus.cjs
    run "Texts name the key that works, in Chromium" timeout "$((2 * ${NODE_TEST_TIMEOUT:-300}))" node tests/editor/browser-key-texts.cjs
    run "The keys of each key set, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-set-keys.cjs
    run "Keyboard Shortcuts dialog, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-shortcuts-dialog.cjs
    run "Tool commands, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-tool-commands.cjs
    run "Two windows share keys and settings, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-two-windows.cjs
    run "Shared surface focus and motion in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-motion-contract.js
    run "Keyboard project, export, Undo and tutorial motion in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-rare-motion.js
    run "Collaboration pairing and local-network consent in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/collab-pair-browser.cjs
    run "A remote live-session edit re-checks only what it touched, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/collab-remote-scope-browser.cjs
    run "format 2 Git folder history in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-format-2-git.cjs
    run "widget and extension first use in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-widget-demand.js
    run "Apricot Preview saved notebook artwork and editing in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-apricot-readonly.cjs
    run "Apricot Preview saved design queries in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/checks/browser-apricot-native-query.cjs
    run "Fabrication rule UUIDs through native save in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/checks/browser-fab-rule-ids.js
    run "Slides live design context in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-butter-slides.js
    run "ODB++ 25,600-object export in a Chromium worker" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-odb-worker.js
    run "Accessible first Save in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-import-save-view.js
    run "Palette appearance and platform shortcuts in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-palette-view.js
    run "Foreign import recovery in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-foreign-drafts.js
    run "An import over the row limit keeps no exact values in drafts, saves or exports, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-import-omitted.js
    run "Leave-project prompts, cancels and recovery copy in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-leave-project.js
    run "Clean opens stay saved; derived folder changes are saved, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-clean-open.js
    run "Project switches tell change-only views, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-project-switch.js
    run "First Save and Save As name an untitled project after its folder, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-project-name-first-save.cjs
    run "Outside folder changes install new parts with their definitions; PDFs wait for every member, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-folder-outside-change.cjs
    run "Layout blocks of a project folder are saved and opened again, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-folder-blocks.cjs
    run "Extension, keymap, macro, script and AI dialogs do their job through their controls, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/extensions/browser-extension-dialogs.cjs
    run "Teardrops, Length tuning properties' Enter and the layer-set and class choosers' keys, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/pcb/browser-pcb-dialogs.cjs
    run "Checks dialogs: fixes, waivers, testpoints, rule sets, project options, rules editor and calculation, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/checks/browser-checks-dialogs.cjs
    run "The prompts that guard work do what their buttons say, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-project-prompts.cjs
    run "One edit gives one result through every host, in Chromium" timeout "${NODE_BROWSER_GROUP_TIMEOUT:-900}" node tests/automation/browser-commit-hosts.cjs
    run "An edit that brings content in loads what follows it, in Chromium" timeout "${NODE_BROWSER_GROUP_TIMEOUT:-900}" node tests/automation/browser-commit-loading.cjs
    run "Two editors of a live session settle to one design, in Chromium" timeout "${NODE_BROWSER_GROUP_TIMEOUT:-900}" node tests/project/browser-collab-settle.cjs
    run "After outside changes the open window equals a fresh open of the folder, in Chromium" timeout "${NODE_BROWSER_GROUP_TIMEOUT:-900}" node tests/project/browser-live-equals-cold-open.cjs
    run "Chosen, stored and shown project names agree, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-project-name-agrees.cjs
    run "The profiler finds slow, stuck, lost and cancelled work and names nothing of the project, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-profile.cjs
    run "Draft revisions survive saving and reopening in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-drafts.cjs
    run "Switching drafts in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-drafts-switch.cjs
    run "File > Recover lists and opens the drafts of project folders after a crash, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-recover-folder.cjs
    run "A draft whose work was given up in a later window is offered again, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-drafts-given-up.cjs
    run "Work stays with the project and draft it was opened on, action by action, in Chromium" timeout "${NODE_BROWSER_GROUP_TIMEOUT:-900}" node tests/project/browser-work-scope.cjs
    run "ECO scope follows the chosen board in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/schematic/browser-eco-scope.cjs
    run "MCAD actions stay with the original board in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-mcad-ownership.cjs
    run "Saved projects keep their 3D models in outputs and checks in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-mcad-saved.cjs
    run "A saved enclosure is checked and shown again in a fresh window, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-mcad-enclosure.cjs
    run "A released revision survives Save all and a fresh window, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-release-saved.cjs
    run "Released revisions keep staged assets and unknown members, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-revision-assets.cjs
    run "A release in the background: progress, one worker, cancel at every step, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-release-session.cjs
    run "Whole-project commands wait for every sheet and definition, in Chromium" timeout "${NODE_BROWSER_GROUP_TIMEOUT:-900}" node tests/project/browser-consumers-wait-for-members.cjs
    run "Multi-project window support in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-multi-project.js
    run "A closed project is released in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-close-releases-project.js
    run "Remembered foreign export targets in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-import-export-target.cjs
    run "Browser source picker and remembered export in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-import-source-picker.js
    run "Apricot Preview Labs on file and HTTP in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-preview-labs.js
    run "Butter table authoring, clipboard and viewport" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-butter-tables.js
    run "Rich notes pan without paragraph layout in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/canvas/browser-rich-note-pan.js
    run "Constraint and Testpoint Managers in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/checks/browser-section9-ui.cjs
    run "Connection preview gestures in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/connection-preview/browser.cjs
    run "Connection preview hover cards in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/connection-preview/hover-cards.cjs
    run "Drop targets and transfer status in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-butter-drop-ui.js
    run "Approved media drop, staging and Undo in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-butter-drop.js
    run "Motion developer extension in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-butter-motion-ui.js
    run "Palette extension providers, forms and equations in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-palette-extensions.js
    run "Personal palette items and Preferences targets in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/editor/browser-palette-personal.js
    run "PowerPoint export read independently in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/extensions/browser-pptx-export.js
    run "ODB++ output card in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-butter-odb-ui.js
    run "Gerber Viewer Mode without a project in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/formats/browser-gerber-viewer-mode.js
    run "History dock pager, preview and restore in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/history/browser-butter-visual-history-ui.js
    run "Windows list states in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/native-bridge/browser-butter-windows-ui.js
    run "Datasheet reader in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-butter-datasheets-ui.js
    run "Slides panel in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-butter-slides-ui.js
    run "Table editor in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-butter-tables-ui.js
    run "Drawing, image, page and equation dialogs in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-documents-dialogs.js
    run "Mentions in notes and reviews in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-mentions.js
    run "Rich notes input, Markdown and inline TeX in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-rich-notes.js
    run "Sheet Overview navigation in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/notebook/browser-sheet-overview.js
    run "Saved views panel in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-butter-saved-views-ui.js
    run "Folder schematic closure on demand in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-folder-schematic.js
    run "Links open from every opener in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-links-open.cjs
    run "Saved views capture, Undo and vector PDF in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/project/browser-saved-views.js
    run "Rules and netlist views on a dense design in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/schematic/browser-rules-netlist.js
    run "Pours refill and repour on the page without Worker and under CSP worker-src none, in Chromium" timeout "${NODE_TEST_TIMEOUT:-300}" node tests/workers/browser-worker-fallback.js
    fi
    if [ "$step" != browser-suites ]; then
      if [ -n "${WAFFLE_INTEGRATION_GROUPS:-}" ]; then
        for grp in $WAFFLE_INTEGRATION_GROUPS; do
          run "integration-browser ($grp)" node tests/integration-browser.cjs --executable "$CHROME" --group "$grp"
        done
        if [ "${WAFFLE_INCLUDE_PALETTE:-0}" = 1 ]; then
          scripts/ci/node-suites.sh palette-actions.browser > "$work_dir/browser.log"; cat "$work_dir/browser.log"
          run "palette-actions.browser vs tests/known-failures.txt" python3 scripts/ci/check-results.py node "$work_dir/browser.log"
        fi
      else
        # Last: it runs for the longest, and where the step runs out of time the checks above have reported.
        scripts/ci/node-suites.sh integration-browser palette-actions.browser > "$work_dir/browser.log"; cat "$work_dir/browser.log"
        run "browser suites vs tests/known-failures.txt" python3 scripts/ci/check-results.py node "$work_dir/browser.log"
      fi
    fi ;;
  *) echo "unknown step $step" >&2; exit 2 ;;
esac
exit $fail
