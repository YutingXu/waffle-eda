#!/bin/sh
# Prepares a GitHub-hosted Ubuntu 24.04 runner to run scripts/ci/linux-steps.sh directly without
# building the three container stages in scripts/ci/linux.Dockerfile.
#
# Usage: scripts/ci/setup-linux-hosted.sh [base|mcp|webkitgtk|browser]
#   base       pinned Rust (engine/rust-toolchain.toml), pinned Node (install-node.sh), lockfile npm deps
#   mcp        base + libjavascriptcoregtk-4.1-0
#   webkitgtk  base + GTK3, WebKitGTK 4.1, Xvfb, xdotool, dbus-x11, desktop-file-utils, fonts
#   browser    base + fonts + Chrome wrapper (CHROME=$RUNNER_TEMP/chrome-ci)
#
# Exports PATH/env vars into GITHUB_PATH and GITHUB_ENV when running under GitHub Actions.
set -eu

profile=${1:-base}
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
ci=$root/scripts/ci
cache=${ATRIUM_CI_CACHE:-$HOME/.cache/atrium-ci}
rust_cache=${ATRIUM_RUST_CACHE:-$HOME/.cache/atrium-rust}

case "$profile" in
  base|mcp|webkitgtk|browser) ;;
  *) echo "setup-linux-hosted: unknown profile $profile (expected base, mcp, webkitgtk or browser)" >&2; exit 2 ;;
esac

export DEBIAN_FRONTEND=noninteractive

# 1. Pinned Rust toolchain (engine/rust-toolchain.toml) with wasm32-unknown-unknown target.
channel=$(sed -n 's/^channel *= *"\(.*\)".*/\1/p' "$root/engine/rust-toolchain.toml")
[ -n "$channel" ] || { echo "setup-linux-hosted: engine/rust-toolchain.toml has no channel" >&2; exit 2; }
channel_re=$(printf '%s' "$channel" | sed 's/[.[\*^$()+?{|]/\\&/g')
export CARGO_HOME="$rust_cache/cargo"
export RUSTUP_HOME="$rust_cache/rustup"
mkdir -p "$CARGO_HOME" "$RUSTUP_HOME"

rustup_bin=$(command -v rustup || true)
if [ -z "$rustup_bin" ] && [ -x /usr/share/rust/.cargo/bin/rustup ]; then
  rustup_bin=/usr/share/rust/.cargo/bin/rustup
fi
[ -n "$rustup_bin" ] || { echo "setup-linux-hosted: rustup not found on host" >&2; exit 1; }
rustup_dir=$(dirname "$rustup_bin")
if ! "$rustup_bin" toolchain list 2>/dev/null | grep -Eq "^${channel_re}(-|$| )"; then
  "$rustup_bin" toolchain install "$channel" --profile minimal --target wasm32-unknown-unknown --no-self-update
fi
if ! "$rustup_bin" target list --installed --toolchain "$channel" 2>/dev/null | grep -qx "wasm32-unknown-unknown"; then
  "$rustup_bin" target add --toolchain "$channel" wasm32-unknown-unknown
fi
"$rustup_bin" default "$channel" >/dev/null 2>&1 || true

# 2. Pinned Node (SHA-256 verified by scripts/ci/install-node.sh).
node_ver=$(sed -n 's/^NODE_VERSION=//p' "$ci/install-node.sh")
node_dir="$cache/node-$node_ver"
if [ ! -x "$node_dir/bin/node" ]; then
  PREFIX="$node_dir" sh "$ci/install-node.sh"
fi

# 3. Lockfile-pinned test-only npm dependencies (axe-core, linkedom, playwright-core, typescript).
lock_hash=$(sha256sum "$ci/package-lock.json" | cut -c1-12)
ci_node_dir="$cache/ci-node-$lock_hash"
if [ ! -d "$ci_node_dir/node_modules" ] || [ ! -f "$ci_node_dir/.verified-$lock_hash" ]; then
  rm -rf "$ci_node_dir.tmp"
  mkdir -p "$ci_node_dir.tmp"
  cp "$ci/package.json" "$ci/package-lock.json" "$ci_node_dir.tmp/"
  (cd "$ci_node_dir.tmp" && PATH="$node_dir/bin:$PATH" "$node_dir/bin/npm" ci --ignore-scripts --no-audit --no-fund)
  touch "$ci_node_dir.tmp/.verified-$lock_hash"
  rm -rf "$ci_node_dir"
  mv "$ci_node_dir.tmp" "$ci_node_dir"
fi

# 4. System packages required by the chosen profile (matches scripts/ci/linux.Dockerfile).
apt_packages=""
if ! command -v zsh >/dev/null 2>&1; then
  apt_packages="$apt_packages zsh"
fi
case "$profile" in
  mcp)
    apt_packages="$apt_packages libjavascriptcoregtk-4.1-0"
    ;;
  webkitgtk)
    apt_packages="$apt_packages python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1 libjavascriptcoregtk-4.1-0 gir1.2-poppler-0.18 heif-gdk-pixbuf libheif-plugin-libde265 webp-pixbuf-loader shared-mime-info hicolor-icon-theme desktop-file-utils python3-gi-cairo xvfb xauth xdotool dbus-x11 fonts-dejavu-core"
    ;;
  browser)
    apt_packages="$apt_packages fonts-dejavu-core fonts-liberation fonts-inter"
    ;;
esac

if [ -n "$apt_packages" ]; then
  sudo apt-get update -qq
  # shellcheck disable=SC2086
  sudo apt-get install -y --no-install-recommends $apt_packages
fi

# 5. Browser wrapper and deterministic fontconfig (mirrors scripts/ci/linux.Dockerfile).
wrapper_dir="${RUNNER_TEMP:-$cache}"
mkdir -p "$wrapper_dir"
fontconfig_file=""
if [ "$profile" = browser ]; then
  fontconfig_file="$ci/interface-fonts.conf"
elif [ "$profile" = webkitgtk ]; then
  fontconfig_file="$wrapper_dir/fonts-$profile.conf"
  fc_tmp=$(mktemp "$wrapper_dir/fonts-$profile.XXXXXX")
  {
    printf '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">\n<fontconfig>\n'
    printf '  <dir>/usr/share/fonts/truetype/dejavu</dir>\n'
    wrapper_dir_xml=$(printf '%s' "$wrapper_dir" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g')
    printf '  <cachedir>%s/fc-cache</cachedir>\n' "$wrapper_dir_xml"
    printf '  <alias><family>sans-serif</family><prefer><family>DejaVu Sans</family></prefer></alias>\n'
    printf '  <alias><family>system-ui</family><prefer><family>DejaVu Sans</family></prefer></alias>\n'
    printf '  <alias><family>monospace</family><prefer><family>DejaVu Sans Mono</family></prefer></alias>\n'
    printf '</fontconfig>\n'
  } > "$fc_tmp"
  chmod 644 "$fc_tmp"
  mv -f "$fc_tmp" "$fontconfig_file"
fi

chrome_wrapper=""
if [ "$profile" = browser ]; then
  chrome_bin=""
  for candidate in "$(command -v google-chrome || true)" "$(command -v google-chrome-stable || true)" "$(command -v chromium || true)" "$(command -v chromium-browser || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      chrome_bin=$candidate
      break
    fi
  done
  [ -n "$chrome_bin" ] || { echo "setup-linux-hosted: Chrome or Chromium not found on host" >&2; exit 1; }
  chrome_wrapper="$wrapper_dir/chrome-ci"
  chrome_bin_sq=$(printf '%s' "$chrome_bin" | sed "s/'/'\\\\''/g")
  wrapper_tmp=$(mktemp "$wrapper_dir/chrome-ci.XXXXXX")
  printf "#!/bin/sh\nexec '%s' --no-sandbox --disable-dev-shm-usage \"\$@\"\n" "$chrome_bin_sq" > "$wrapper_tmp"
  chmod 755 "$wrapper_tmp"
  mv -f "$wrapper_tmp" "$chrome_wrapper"
  "$chrome_wrapper" --version
  FONTCONFIG_FILE="$fontconfig_file" NODE_PATH="$ci_node_dir/node_modules" "$node_dir/bin/node" "$ci/painted-font.cjs" "$chrome_wrapper" Inter
fi

# 6. Export paths and variables for subsequent workflow steps.
if [ -n "${GITHUB_PATH:-}" ]; then
  printf '%s\n' "$node_dir/bin" "$CARGO_HOME/bin" "$rustup_dir" >> "$GITHUB_PATH"
fi
if [ -n "${GITHUB_ENV:-}" ]; then
  {
    printf 'CARGO_HOME=%s\n' "$CARGO_HOME"
    printf 'RUSTUP_HOME=%s\n' "$RUSTUP_HOME"
    printf 'RUSTUP_TOOLCHAIN=%s\n' "$channel"
    printf 'WAFFLE_CI_NODE_MODULES=%s\n' "$ci_node_dir/node_modules"
    printf 'NODE_PATH=%s\n' "$ci_node_dir/node_modules"
    if [ "$profile" = webkitgtk ]; then
      printf 'WEBKIT_DISABLE_DMABUF_RENDERER=1\n'
      printf 'WEBKIT_DISABLE_COMPOSITING_MODE=1\n'
      printf 'LIBGL_ALWAYS_SOFTWARE=1\n'
    fi
    if [ -n "$fontconfig_file" ]; then
      printf 'FONTCONFIG_FILE=%s\n' "$fontconfig_file"
    fi
    if [ -n "$chrome_wrapper" ]; then
      printf 'CHROME=%s\n' "$chrome_wrapper"
    fi
  } >> "$GITHUB_ENV"
fi
