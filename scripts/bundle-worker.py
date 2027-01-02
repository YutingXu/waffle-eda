#!/usr/bin/env python3
"""Build the classic-script registry and offline workers. --check verifies the assets."""
import argparse
import json
import re
from pathlib import Path
import sys
from asset_files import write_asset

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
sys.path.insert(0, str(ROOT / "mcp"))
from board_runner import resolve
from agent_tool_list import engine_modules

# The headless runner supplies the dependency order for the same serializers and readers.
# Each worker loads the journal itself, before the modules that read it.
# These optional accelerators and PDF display assets have JS/data-only paths in a worker.
OMIT = {"kernel/journal/fixed-journal.js", "engine-core.js", "shared/pdf-fonts/vendor/dejavu-sans.js", "shared/pdf-fonts/pdf.js", "shared/geometry-graphics/path-record.js",
        "shell/prefs-theme-i18n/theme.js"}   # the page's preferences come with the work (release-session.js settings, drc-worker.js)
FRAMEWORK = ("translator-table.js", "shell/project-io-staging/translator-registry.js", "translator-worker-modules.js", "packages/translator-worker/translators.js")
ADAPTERS = ("packages/translator-worker/translator-provenance.js", "packages/translator-worker/translator-adapters.js", "packages/translator-worker/translator-exports.js", "packages/translator-worker/translator-manufacturing.js")
# What the worker of the Assembly tab loads: with the first call, and with the first that needs it (assembly-jobs.js needs).
ASSEMBLY = {"assembly-jobs": ("findings", "waivers", "assembly-findings", "assembly-jobs"), "assembly-fit": ("assembly-fit", "mcad-step", "panel"),
            "assembly-step": ("assembly-step", "mcad-step"),
            "assembly-release": ("assembly-release", "calculations", "assembly-fit", "assembly-step", "mcad-step", "odb")}
NATIVE_OPEN = (".waffle", ".wpcb", ".wsch", ".wlib", ".wdraw", ".wpanel")
CAM_OPEN = (
    ".gbr", ".gtl", ".gbl", ".gts", ".gbs", ".gto", ".gbo", ".gtp", ".gbp", ".gko",
    ".gm1", ".gm2", ".gm3", ".gm4", ".gm5", ".gm6", ".gm7", ".gm8", ".gm9", ".gml",
    ".gd1", ".gd2", ".gp1", ".gp2",
    ".g1", ".g2", ".g3", ".g4", ".g5", ".g6", ".g7", ".g8", ".g9",
    ".drl", ".xln", ".ncd",
)
FOLDER_WORKER = (
    "kernel/trace/kernel-host.js", "shared/encoding-crypto/base64.js", "shared/encoding-crypto/order-keys.js", "shared/geometry-graphics/geometry.js", "shared/encoding-crypto/sha256.js", "kernel/format2/source-file.js", "shared/encoding-crypto/uuid-v7.js", "kernel/geometry/copper.js", "kernel/geometry/resolved-geometry-curves.js", "kernel/geometry/board-shape-core.js", "kernel/model/layers.js", "kernel/format2/format-2-codec.js", "kernel/format2/format-2-upgrades.js", "kernel/format2/format-2-units.js", "kernel/format2/format-2-values.js", "kernel/records/link-record.js", "kernel/format2/format-2-model.js",
    "shell/project-io-staging/folder-project-engine.js", "folder-worker-modules.js", "kernel/format2/format-2-closure.js", "kernel/format2/import-sidecars.js", "kernel/format2/format-2-models.js", "kernel/records/design-query-record.js", "kernel/records/datasheet-record.js",
    "shared/parsers/notebook-image-format.js", "kernel/records/notebook.js", "kernel/records/table-data.js", "kernel/records/table-format.js",
    "kernel/records/revision-record.js", "kernel/model/revision-store.js", "packages/translator-worker/translator-provenance.js", "shared/encoding-crypto/zip.js", "shell/project-io-staging/project-archive.js", "shared/encoding-crypto/vendor/zipjs-deflate.js",
)


CALCULATIONS = ("packages/calculations/calculation-intent.js", "packages/calculations/calculation-core.js", "shared/engineering-constants/preferred-values.js", "packages/calculations/calculation-helpers.js", "packages/calculations/calculation-graph.js", "packages/calculations/calculation-worker.js")


def source_literal(source):
    """A worker's source as a JavaScript string literal of ASCII whose value has no character above U+00FF.
    Each such character becomes a \\uXXXX escape (a pair beyond the BMP; one written after a backslash, an
    identity escape, becomes the escape itself), which means the same in strings, regular expressions,
    templates and identifiers and nothing in comments. V8 and JavaScriptCore then hold the page's string
    and the worker's script at one byte per character: one arrow in a comment would make them two."""
    def escape(m):
        c = ord(m.group(3))
        if c > 0xFFFF:
            c -= 0x10000
            return m.group(1) + "\\u%04x\\u%04x" % (0xD800 + (c >> 10), 0xDC00 + (c & 0x3FF))
        return m.group(1) + "\\u%04x" % c
    return json.dumps(re.sub(r"(?<!\\)((?:\\\\)*)(\\?)([^\x00-\xff])", escape, source), ensure_ascii=True)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

def packaged(scripts, generated=None):
    # Execute modules on demand without eval or dynamic code under the desktop CSP.
    generated = generated or {}
    functions = []
    for name in scripts:
        source = generated[name] if name in generated else (ROOT if name.startswith("mcp/") else APP).joinpath(name).read_text(encoding="utf-8")
        if name == "shared/encoding-crypto/vendor/cfb.min.js":
            source += "\nglobalThis.CFB = CFB;\n"  # The classic vendor script declares a global var.
        functions.append(encoded(name) + ": function () {\n" + source + "\n}")
    return ",\n".join(functions)


def drc_files():
    """The files of the design rule and refill workers' bundle: the DOM-free rule modules the headless runner uses, and the DFM check."""
    names = [path.relative_to(APP).as_posix() for _, path in resolve(["drc", "drc-fixes", "polygon-pour"]) if APP in path.parents]
    return list(dict.fromkeys(["kernel/trace/kernel-host.js", "kernel/journal/fixed-journal.js", *(name for name in names if name not in OMIT), "shell/workbench/nav-common.js", "kernel/transactions/edit-summary.js", "packages/drc/drc-certs.js",
                               "packages/drc/drc-online-wide.js", "packages/drc/drc-online.js", "packages/drc/finding-table.js", "packages/dfm-dfa/dfm.js", "packages/mcad-dxf/part-models.js", "packages/drc/drc-bodies.js", "packages/drc/drc-worker.js", "packages/pcb-pours/live-pour-worker.js"]))


def refill_files():
    """The files the refill worker loads (packages/pcb-pours/live-pour-worker.js load, ensureServices). It is no bundle."""
    names = (path.relative_to(APP).as_posix() for _, path in resolve(["polygon-pour"]) if APP in path.parents)
    return list(dict.fromkeys(["kernel/trace/kernel-host.js", "kernel/journal/fixed-journal.js", *(name for name in names if name not in OMIT), "packages/pcb-routing/length-tuning.js", "packages/pcb-pours/live-pour-worker.js"]))


def design_files():
    """The files the design worker loads, by the path literals of its source, its manifest and the query modules' list."""
    lists = ("shell/loader-workers/design-worker.js", "design-worker-modules.js", "packages/query/design-query-worker-modules.js")
    text = "".join((APP / name).read_text(encoding="utf-8") for name in lists)
    return list(dict.fromkeys([
        "design-worker-modules.js",
        *re.findall(r'"(?:\.\./)*([a-z][a-z0-9-]*(?:/[a-z0-9-]+)*/[a-zA-Z0-9_.-]+\.js)"', text),
    ]))


def build():
    table = json.loads((APP / "translators.json").read_text(encoding="utf-8"))
    roots = {"source-copy", "altium-io", "library-harvest", "library-sources", "import-formats", "frame-conversion", "notebook-output", "notebook", "calculations", "math", "sheet-widgets", "table-visual", "design-jobs", "revision-store", "part-models", "gerber-components"}
    for row in table:
        for direction in ("import", "export"):
            if row[direction]:
                roots.update(row["modules"][direction])
    dependencies = {}
    for root, names in sorted({**{root: (root,) for root in roots}, **ASSEMBLY}.items()):
        files = (path.relative_to(APP).as_posix() for _, path in resolve(names) if APP in path.parents)
        dependencies[root] = [file for file in files if file not in OMIT]
    # The workers of the design (a release, extensions' engine calls) and of the Assembly tab speak the page's language.
    for root, jobs in (("design", "design-jobs"), ("assembly-jobs", "assembly-jobs")):
        dependencies[root] = list(dict.fromkeys(["kernel/trace/kernel-host.js", "shell/prefs-theme-i18n/i18n-core.js", *dependencies.pop(jobs)]))
    # The agent's draft: the MCP server's own dispatcher and what its tools need. Its pictures read the outlines of text back,
    # which a browser's Path2D cannot tell, so the recording one goes first.
    dependencies["agent-draft"] = [name for name in (path.relative_to(APP).as_posix() if APP in path.parents else "mcp/" + path.name
                                                     for _, path in resolve(["path-record", *engine_modules(), "agent-draft"]))
                                   if name == "shared/geometry-graphics/path-record.js" or name not in OMIT]
    # PDF pages are drawn by the page (print.js needs its fonts and images), or not at all in the release of a product.
    for root in ("design", "assembly-release"):
        dependencies[root].remove("packages/fab-outputs/print.js")
    generated = {
        "translator-table.js": "// Generated from translators.json by scripts/bundle-worker.py.\n"
                               "globalThis.WaffleTranslatorTable = " + encoded(table) + ";\n",
        "translator-worker-modules.js": "// Generated from translator roots and their headless module dependencies.\n"
                                       "globalThis.WaffleTranslatorWorkerModules = " + encoded(dependencies) + ";\n",
    }
    names = dict.fromkeys(["kernel/trace/kernel-host.js", "kernel/journal/fixed-journal.js", *FRAMEWORK, *(file for files in dependencies.values() for file in files), *ADAPTERS])
    bootstrap = "globalThis.WaffleEmbeddedTranslatorScripts = {\n" + packaged(names, generated) + "\n};\n"
    bootstrap += (APP / "packages/translator-worker/import-worker.js").read_text(encoding="utf-8")
    generated["worker-source.js"] = ("// Generated by scripts/bundle-worker.py. Edit the individual translator sources.\n"
                                     "globalThis.WaffleImportWorkerSource = " + source_literal(bootstrap) + ";\n")
    # Only a conversion that adopts or certifies copper needs this source on an opaque file origin.
    # Opening and editing a native folder can continue to start the smaller project worker.
    copper_scripts = ["translator-worker-modules.js", *(name for name in dependencies["polygon-pour"] if name not in FOLDER_WORKER)]
    copper_worker = '"use strict";\nglobalThis.WaffleFolderCopperScripts = {\n' + packaged(copper_scripts, generated) + "\n};\n"
    generated["folder-copper-worker-source.js"] = (
        "// Generated by scripts/bundle-worker.py. Edit the individual folder worker sources.\n"
        "globalThis.WaffleFolderCopperWorkerSource = " + source_literal(copper_worker) + ";\n")
    folder_worker = ('"use strict";\nconst packaged = Object.assign({\n' + packaged(FOLDER_WORKER, generated) + "\n}, globalThis.WaffleFolderCopperScripts);\n"
                     "const loaded = new Set(), norm = p => { const o = []; for (const s of p.split('/')) if (s && s !== '.') s === '..' ? o.pop() : o.push(s); return o.join('/'); };\n"
                     "const cur = ['shell/loader-workers'];\n"
                     "globalThis.importScripts = (...files) => {\n"
                     "  for (const supplied of files) {\n"
                     "    const file = (supplied.startsWith('./') || supplied.startsWith('../')) ? norm((cur[cur.length - 1] ? cur[cur.length - 1] + '/' : '') + supplied) : norm(supplied);\n"
                     "    if (loaded.has(file)) continue;\n"
                     "    if (!Object.hasOwn(packaged,file)) throw Error('Unknown folder worker module: ' + file);\n"
                     "    loaded.add(file);\n"
                     "    const slash = file.lastIndexOf('/');\n"
                     "    cur.push(slash >= 0 ? file.slice(0, slash) : '');\n"
                     "    try { packaged[file](); } finally { cur.pop(); }\n"
                     "  }\n"
                     "};\n" + (APP / "shell/loader-workers/folder-project-worker.js").read_text(encoding="utf-8"))
    generated["folder-project-worker-source.js"] = (
        "// Generated by scripts/bundle-worker.py. Edit the individual folder worker sources.\n"
        "globalThis.WaffleFolderProjectWorkerSource = " + source_literal(folder_worker) + ";\n")
    drc_source = "\n;\n".join((APP / name).read_text(encoding="utf-8") for name in drc_files())
    generated["drc-worker-source.js"] = ("// Generated by scripts/bundle-worker.py from the PCB rule engines.\n"
                                         "globalThis.WaffleDRCWorkerSource = " + source_literal(drc_source) + ";\n")
    # The file chooser requires an accept filter synchronously inside a user click, before
    # any lazy scripts can run. Keep its HTML attribute a checked projection of the registry.
    html = (APP / "index.html").read_text(encoding="utf-8")
    accepted = dict.fromkeys([*NATIVE_OPEN, *(ext for row in table if row["import"] for ext in row["extensions"]), ".stackup", ".rul", *CAM_OPEN])
    accepted[".zip"] = None  # A project archive uses its verified extraction flow.
    accepts = ",".join(accepted)
    html, changes = re.subn(r'(<input\b(?=[^>]*\bid="file-input")[^>]*?\baccept=")[^"]*(")', r'\g<1>' + accepts + r'\2', html)
    if changes != 1:
        raise ValueError("Expected one file-input accept attribute in app/index.html")
    generated["index.html"] = html
    return generated


def build_calculation():
    source = "\n;\n".join((APP / name).read_text(encoding="utf-8") for name in CALCULATIONS)
    header = "// Generated by scripts/bundle-worker.py. Edit the individual calculation sources.\n"
    return {"calculation-worker-source.js": header + "globalThis.WaffleCalculationWorkerSource = "
            + source_literal(source) + ";\n"}

def build_design():
    entry = (APP / "shell/loader-workers/design-worker.js").read_text(encoding="utf-8")
    source = ('"use strict";\n(() => {\nconst modules = {\n' + packaged(design_files()) + "\n};\n"
              "const norm = p => { const o = []; for (const s of p.split('/')) if (s && s !== '.') s === '..' ? o.pop() : o.push(s); return o.join('/'); };\n"
              "const cur = ['shell/loader-workers'];\n"
              "globalThis.importScripts = (...files) => {\n"
              "  for (const name of files) {\n"
              "    const file = (name.startsWith('./') || name.startsWith('../')) ? norm((cur[cur.length - 1] ? cur[cur.length - 1] + '/' : '') + name) : norm(name);\n"
              "    if (!Object.hasOwn(modules,file)) throw Error('Unknown design worker module: ' + file);\n"
              "    const slash = file.lastIndexOf('/');\n"
              "    cur.push(slash >= 0 ? file.slice(0, slash) : '');\n"
              "    try { modules[file](); } finally { cur.pop(); }\n"
              "  }\n"
              "};\n})();\n" + entry + "\n//# sourceURL=waffle-design-worker.js\n")
    return {"design-worker-source.js": "// Generated by scripts/bundle-worker.py from the design worker sources.\n"
            "globalThis.WaffleDesignWorkerSource = " + source_literal(source) + ";\n"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--only", choices=("import", "calculation", "design"))
    parser.add_argument("--assets", action="store_true", help="regenerate assets and validate the source HTML")
    args = parser.parse_args()
    generated = build() if args.only in (None, "import") else {}
    if args.only in (None, "calculation"):
        generated.update(build_calculation())
    if args.only in (None, "design"):
        generated.update(build_design())
    for name, content in generated.items():
        path = APP / name
        if args.check or (args.assets and name == "index.html"):
            expected = content.encode("utf-8")
            if not path.is_file() or (path.read_text(encoding="utf-8").encode("utf-8") if name == "index.html"
                                      else path.read_bytes()) != expected:
                parser.exit(1, name + " is stale. Run python3 scripts/bundle-worker.py.\n")
        else:
            write_asset(path, content)


if __name__ == "__main__":
    main()
