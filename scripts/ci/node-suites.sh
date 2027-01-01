#!/bin/sh
# Runs Node suites and registered Python harness checks, one process per suite, printing
# "ok    name" or "FAIL  name: diagnostic (exit N)" like scripts/test-jsc.sh.
# The inventory exits 1 on any failure. CI filters known failures with scripts/ci/check-results.py node LOG.
# Usage: scripts/ci/node-suites.sh [name ...]   Env: NODE_TEST_TIMEOUT seconds per suite (default 300)
#        SKIP="name ..." suites to leave out (integration-browser runs in the browser image).
#        WAFFLE_SHARD=K/N runs every Nth suite from the Kth on; suites asked for by name all run.
#        WAFFLE_ASSETS_READY=1 when prepare-assets.py has run (two runs side by side must not write them under each other).
#        ATRIUM_TEST_FIXTURES=/directory for the three UI suites using external Altium files.
fixture_dir=${ATRIUM_TEST_FIXTURES:-}
case $fixture_dir in ""|/*) ;; *) fixture_dir="$PWD/$fixture_dir" ;; esac
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root" || exit 2
command -v node >/dev/null || { echo "node not found" >&2; exit 2; }
[ -n "${WAFFLE_ASSETS_READY:-}" ] || python3 -B "$root/scripts/prepare-assets.py" || exit 2
suite_paths=$(python3 -B "$root/tests/support/suite-paths.py" node "$@") || exit 2

# live-operations and live-operations-more hold half of the ways each. The quarters (PART) of a half run side by side,
# each with the limit.
run_live_operations() {
  live_suite=$1; shift
  parts_dir=$(mktemp -d) || return 1
  part_pids='' parts_result=0 parts_late=''
  for part in "$@"; do
    PART=$part/4 timeout "${NODE_TEST_TIMEOUT:-300}" node "$live_suite" > "$parts_dir/$part" 2>&1 & part_pids="$part_pids $!:$part"
  done
  for pid in $part_pids; do
    wait "${pid%:*}" && continue
    parts_result=$?
    # The pair a stopped part was in (it prints each as it begins) goes last.
    [ "$parts_result" -ne 124 ] || parts_late="${parts_late:+$parts_late; }part ${pid#*:}, $(grep '^[0-9]* s: ' "$parts_dir/${pid#*:}" | tail -n 1)"
  done
  cat "$parts_dir"/*; rm -r "$parts_dir"
  [ -z "$parts_late" ] || echo "$parts_late"
  return "$parts_result"
}

shard_idx=0 shard_total=0 shard_seen=0
if [ -n "${WAFFLE_SHARD:-}" ] && [ $# -eq 0 ]; then
  case "$WAFFLE_SHARD" in
    */*) ;;
    *) echo "node-suites: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)" >&2; exit 2 ;;
  esac
  shard_idx=${WAFFLE_SHARD%%/*}
  shard_total=${WAFFLE_SHARD#*/}
  case "$shard_idx" in ''|0*|*[!0-9]*) echo "node-suites: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)" >&2; exit 2 ;; esac
  case "$shard_total" in ''|0*|*[!0-9]*) echo "node-suites: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected K/N)" >&2; exit 2 ;; esac
  if [ "$shard_idx" -gt "$shard_total" ]; then
    echo "node-suites: invalid WAFFLE_SHARD=$WAFFLE_SHARD (expected 1<=K<=N)" >&2; exit 2
  fi
fi

fail=0
while IFS= read -r f <&3; do
  [ -n "$f" ] || continue
  n=${f##*/}
  n=${n%.*}
  case " ${SKIP:-} " in *" $n "*) continue ;; esac
  if [ "$shard_total" -gt 1 ]; then
    shard_seen=$((shard_seen + 1))
    [ $(( ((shard_seen - 1) % shard_total) + 1 )) -eq "$shard_idx" ] || continue
  fi
  case $f in native/tests/*) n=native-$n ;; esac
  if [ "$n" = native-palette-extension-detail ] && [ "$(uname -s)" != Darwin ]; then
    echo "SKIP  $n: requires the macOS AppKit/WKWebView harness"
    continue
  fi
  case $n in
    sch-restore-ui|wire-edit-ui) required_fixtures="Level.Shifter.SchDoc" ;;
    source-copy-ui) required_fixtures="Level.Shifter.SchDoc qfsae-0.PcbDoc" ;;
    *) required_fixtures= ;;
  esac
  missing=
  for fixture in $required_fixtures; do
    if [ -z "$fixture_dir" ] || [ ! -f "$fixture_dir/$fixture" ]; then
      missing="${missing:+$missing and }$fixture"
    fi
  done
  if [ -n "$missing" ]; then
    echo "SKIP  $n: set ATRIUM_TEST_FIXTURES to a directory containing $missing"
    continue
  fi
  # integration-browser takes the browser from CHROME (the Linux browser image sets it) and limits each step itself.
  # It runs for long, so its output also goes to stderr as it arrives: a run that is cut off still shows what failed.
  # The indent keeps those lines out of the inventory where a caller logs both streams.
  if [ -n "$required_fixtures" ]; then
    out=$(timeout "${NODE_TEST_TIMEOUT:-300}" node "$f" --fixtures "$fixture_dir" 2>&1); rc=$?
  elif [ "$n" = integration-browser ]; then
    out=$({ node "$f" ${CHROME:+--executable "$CHROME"} 2>&1; echo "exit $?"; } |
      while IFS= read -r line; do printf '%s\n' "$line"; printf '    %s\n' "$line" >&2; done)
    rc=${out##*exit }; out=${out%exit *}
  elif [ "$n" = live-operations ]; then
    out=$(run_live_operations "$f" 1 3 2>&1); rc=$?
  elif [ "$n" = live-operations-more ]; then
    out=$(run_live_operations "$f" 2 4 2>&1); rc=$?
  else
    case $f in
      *.py) set -- python3 -B "$f" ;;
      *) set -- node "$f" ;;
    esac
    out=$(timeout "${NODE_TEST_TIMEOUT:-300}" "$@" 2>&1); rc=$?
  fi
  case $rc in
    0) echo "ok    $n"; continue ;;
    124)
      detail="timed out after ${NODE_TEST_TIMEOUT:-300}s; last: $(printf '%s\n' "$out" | awk 'NF {last = $0} END {print substr(last, 1, 240)}')" ;;
    *)
      detail=$(printf '%s\n' "$out" | sed -n 's/^FAIL \([0-9]* of [0-9]* steps: \)/\1/p')   # integration-browser names its failed steps
      [ -n "$detail" ] || detail=$(printf '%s\n' "$out" | awk '
        NF && first == "" {first = $0}
        tolower($0) ~ /^[[:space:]]*((error|[[:alpha:]][[:alnum:]_.]*error)([[:space:]]+\[[^]]+\])?:|fail([[:space:]:]|$)|[[:alnum:]_.]+:[[:space:]]*timeout[[:space:]])/ {
          cause = $0; exit
        }
        END {print substr(cause != "" ? cause : first, 1, 160)}
      ')
      detail=${detail:-no diagnostic output} ;;
  esac
  printf 'FAIL  %s: %s (exit %s)\n' "$n" "$detail" "$rc"
  fail=1
done 3<<SUITE_PATHS
$suite_paths
SUITE_PATHS
exit $fail
