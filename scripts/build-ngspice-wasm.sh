#!/usr/bin/env bash
# Reproducible local build script for the optional embedded ngspice WebAssembly runtime.
# See docs/design/spice-models.md §10 and THIRD_PARTY_NOTICES.md before shipping a binary.
#
# License hygiene (verified against ngspice COPYING):
#   - Core: Modified BSD (3-clause) -> INCLUDED
#   - maths/sparse: MIT-style       -> INCLUDED
#   - maths/KLU: LGPLv2             -> EXCLUDED (--disable-klu)
#   - osdi: MPL-2.0 / dynamic code  -> EXCLUDED (--disable-osdi, also required for sandbox safety)
#   - tclspice: LGPLv2              -> EXCLUDED
#   - xspice/icm/table: GPLv2+      -> EXCLUDED (no --enable-xspice or strip icm/table)
#   - frontend/numparam: LGPLv2+    -> REQUIRED for .param; ship ngspice.wasm as a replaceable asset
#                                      and update THIRD_PARTY_NOTICES.md with source correspondence.
#
# Runtime sandbox constraints:
#   - MEMFS only (no NODEFS / IDBFS / rawfs / network).
#   - Outputs extensions/spice/ngspice.wasm and extensions/spice/ngspice-wasm-glue.js.
#   - After building, run `python3 scripts/prepare-assets.py` to bundle the asset into the extension.

set -euo pipefail

NGSPICE_TAG="${NGSPICE_TAG:-ngspice-43}"
NGSPICE_URL="${NGSPICE_URL:-https://sourceforge.net/projects/ngspice/files/ng-spice-rework/43/ngspice-43.tar.gz/download}"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${ROOT_DIR}/extensions/spice"
WORK_DIR="${WORK_DIR:-$(mktemp -d)}"

if ! command -v emcc >/dev/null 2>&1; then
  echo "error: emcc (Emscripten SDK) is required to build ngspice.wasm." >&2
  echo "Install emsdk (https://emscripten.org) and re-run this script." >&2
  exit 1
fi

echo "Building ${NGSPICE_TAG} to WebAssembly (MEMFS-only) in ${WORK_DIR}..."
cd "${WORK_DIR}"

if [ -n "${NGSPICE_SRC:-}" ] && [ -d "${NGSPICE_SRC}" ]; then
  cp -R "${NGSPICE_SRC}" src
else
  curl -fsSL "${NGSPICE_URL}" -o ngspice.tar.gz
  mkdir -p src
  tar -xzf ngspice.tar.gz -C src --strip-components=1
fi

cd src
emconfigure ./configure \
  --disable-debug \
  --disable-openmp \
  --disable-klu \
  --disable-osdi \
  --disable-xspice \
  --disable-cider \
  --disable-adms \
  --without-x \
  --without-readline \
  --with-ngshared=no \
  CFLAGS="-O2 -DNGSPICE_WASM_MEMFS=1"

emmake make -j"$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)" \
  LDFLAGS="-O2 -sWASM=1 -sMODULARIZE=1 -sEXPORT_NAME=createNgspiceModule -sENVIRONMENT=worker,web -sFILESYSTEM=1 -sFORCE_FILESYSTEM=1 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=268435456 -sEXPORTED_RUNTIME_METHODS=FS,callMain"

cp src/ngspice "${OUT_DIR}/ngspice-wasm-raw.js"
cp src/ngspice.wasm "${OUT_DIR}/ngspice.wasm"

cat > "${OUT_DIR}/ngspice-wasm-glue.js" <<'EOF'
"use strict";
const createNgspiceModule = require("./ngspice-wasm-raw.js");
exports.createNgspice = async function ({wasmBinary}) {
  return {
    async runBatch(deckText, args) {
      let stdout = "", stderr = "";
      const mod = await createNgspiceModule({
        wasmBinary,
        noInitialRun: true,
        print: s => { stdout += s + "\n"; },
        printErr: s => { stderr += s + "\n"; }
      });
      const argv = args || ["-n", "-b", "-r", "/deck.raw", "/deck.cir"];
      const rIdx = argv.indexOf("-r");
      const rawPath = (rIdx >= 0 && argv[rIdx + 1]) ? argv[rIdx + 1] : "/deck.raw";
      const deckPath = argv[argv.length - 1] || "/deck.cir";
      mod.FS.writeFile(deckPath, deckText);
      let exitCode = 0;
      try { exitCode = mod.callMain(argv) | 0; }
      catch (e) { exitCode = typeof e?.status === "number" ? e.status : 1; }
      let rawBytes = null;
      try { rawBytes = mod.FS.readFile(rawPath); } catch {}
      return {exitCode, stdout, stderr, rawBytes};
    }
  };
};
EOF

echo "Wrote ${OUT_DIR}/ngspice.wasm and ${OUT_DIR}/ngspice-wasm-glue.js."
echo "Next: update THIRD_PARTY_NOTICES.md and run python3 scripts/prepare-assets.py."
