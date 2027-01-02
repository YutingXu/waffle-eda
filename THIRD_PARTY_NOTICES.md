# Third-party notices

Waffle EDA ships the third-party software listed below. Each component keeps its own license. The full license texts are next to the code they cover, and the app lists each component, its version, license, license-file path, and copyright and attribution notices under **Help → Licences and notices…**.

| Component | Version | License | Where it is used | License text |
|---|---|---|---|---|
| [Mozilla PDF.js](https://github.com/mozilla/pdf.js/releases/tag/v6.5.438) | 6.5.438, original display and worker modules plus generated file-origin wrapping | Apache License 2.0 | Lazy, offline datasheet page previews, text and pin-table extraction, and static clips | `app/packages/datasheets/pdfjs/LICENSE` |
| SheetJS js-cfb | 1.2.2 | Apache License 2.0 | Reads and writes Compound File Binary containers for Altium `.SchDoc`/`.PcbDoc`/`.SchLib`/`.PcbLib` | `app/shared/encoding-crypto/vendor/CFB-LICENSE` |
| zip.js DEFLATE encoder | 2.7.73 | BSD 3-Clause | Writes deterministic native model gzip files, using its JZlib-derived compressor with the stock zlib 1.2.12 block schedule | `app/shared/encoding-crypto/vendor/ZIPJS-DEFLATE-LICENSE` |
| [noble cryptography](https://github.com/paulmillr/noble-post-quantum), by Paul Miller | `@noble/post-quantum` 0.8.2, `@noble/curves` 2.5.2, `@noble/hashes` 2.5.1, bundled by `scripts/bundle-noble.sh`; SHA-256 `f25410399475f8e596435f818137fb8ccc67a0e0e5a0d7f409f7492f496c5c33` | MIT | Encryption and signatures that hold against quantum computers, for collaboration and shared part libraries | `app/shared/encoding-crypto/vendor/NOBLE-LICENSE` |
| [OpenOrCadParser](https://github.com/Werni2A/OpenOrCadParser), by Dominik Wernberger | commit `be0a83ac` | MIT | The record layouts of OrCAD® Capture designs and libraries, rewritten in JavaScript in `app/packages/import-export-orcad/` and `tests/e2e/orcad-reader.cjs` | `app/packages/import-export-orcad/OpenOrCadParser-LICENSE` |
| [universal-netlist](https://github.com/IntelligentElectron/universal-netlist), by Valentino Zegna | commit `a02ddfd0`, Cadence® `.DSN` reader | Apache License 2.0 | The record layouts and net rules of OrCAD Capture designs, rewritten in JavaScript in `app/packages/import-export-orcad/` and `tests/e2e/orcad-reader.cjs` | `app/packages/import-export-orcad/universal-netlist-LICENSE` (with its pertaining `NOTICE`) |
| STIX Two Math, by The STIX Fonts Project Authors | [v2.13b171, commit 744a22a](https://github.com/stipub/stixfonts/blob/744a22a4dd626cd14d75728aef34fc8ad7c85db0/fonts/static_ttf/STIXTwoMath-Regular.ttf) | SIL Open Font License 1.1 | Equations use the original TrueType outlines and OpenType MATH tables. PDF embeds only the glyphs used. The bundled base64 decodes to the original 1,518,116 bytes, SHA-256 `49b22767985171bce579307b21d98f4d35012fa39e316acc4ffcab8644dfb69b`. | `app/shared/pdf-fonts/vendor/STIX-TWO-MATH-OFL.txt` |
| DejaVu Sans (Book), subset | 2.35 | Bitstream Vera Fonts license; DejaVu changes public domain | Embedded (as a per-PDF subset) in every PDF Waffle writes, so text stays Unicode text (`app/shared/pdf-fonts/vendor/dejavu-sans.js`, `app/pdf-fonts.js`). Subset with fontTools: Latin, Greek, basic Cyrillic, symbols; hinting removed; not renamed (the name contains neither "Bitstream" nor "Vera") | `app/shared/pdf-fonts/vendor/DEJAVU-LICENSE` |
| Newstroke, by Vladimir Uryvaev | [Original CC0 glyph data](https://github.com/KiCad/kicad-source-mirror/tree/ecba8b5578dc0677d01f8f457d04d4e368140e5a/helpers/tools_to_build_newstroke-font) | CC0 1.0 Universal | Basic Latin single-stroke paths for imported KiCad PCB fields. The subset is loaded with PCB text and decoded glyph by glyph on use. | `app/shared/geometry-graphics/vendor/KICAD-NEWSTROKE-CC0.txt` |

## Notebook typefaces

These static TrueType subsets use the SIL Open Font License 1.1. Each modified face has a Waffle Note family name. `python3 scripts/notebook-fonts.py --refresh` takes the original Google Fonts binaries from commit `06bfe0d62a98375cb09c942fa18e68bd32cff057`, instantiates the selected weights, subsets available Latin and engineering symbols, and stores the resulting licensed data in `app/packages/notebook-authoring/notebook-fonts/faces.json`. Asset preparation wraps this data for offline canvas and PDF use.

| Notebook family | Original and version | Source at the pinned revision | License |
| --- | --- | --- | --- |
| Waffle Note Sans | Karla 2.004 | [Karla](https://github.com/google/fonts/tree/06bfe0d62a98375cb09c942fa18e68bd32cff057/ofl/karla) | [SIL OFL 1.1](app/packages/notebook-authoring/notebook-fonts/karla-OFL.txt) |
| Waffle Note Serif | Neuton 1.560 | [Neuton](https://github.com/google/fonts/tree/06bfe0d62a98375cb09c942fa18e68bd32cff057/ofl/neuton) | [SIL OFL 1.1](app/packages/notebook-authoring/notebook-fonts/neuton-OFL.txt) |
| Waffle Note Mono | Cutive Mono 1.110 | [Cutive Mono](https://github.com/google/fonts/tree/06bfe0d62a98375cb09c942fa18e68bd32cff057/ofl/cutivemono) | [SIL OFL 1.1](app/packages/notebook-authoring/notebook-fonts/cutivemono-OFL.txt) |
| Waffle Note Hand | Kalam 2.001 | [Kalam](https://github.com/google/fonts/tree/06bfe0d62a98375cb09c942fa18e68bd32cff057/ofl/kalam) | [SIL OFL 1.1](app/packages/notebook-authoring/notebook-fonts/kalam-OFL.txt) |

## Test fixtures (source tree only, not in the app)
Third-party design files used only by tests. The app packages never include them; the source archive (`scripts/package-release.py`) does, with each licence and `NOTICE` beside the files.

| Fixture | Version | License | Used by | License text |
|---|---|---|---|---|
| PiDP-11 I/O Expander, Altium Designer® `.SchDoc`, `.PcbDoc` and `.PrjPcb` by Steven Stallion (<https://github.com/sstallion/PCB-PiDP11IOExpander>), unmodified | commit `d97b8164` | BSD-2-Clause | `tests/formats/import-altium-real.cjs`, `tests/formats/altium-fab-parity.cjs`, `tests/formats/fab-golden.cjs` | `tests/fixtures/altium/pidp11-io-expander/LICENSE` (source and hashes in `NOTICE`) |
| PiDP-11 I/O Expander RevA fabrication outputs (Gerber RS-274X and NC drill files generated by Altium Designer 21.5.1, from the RevA release asset), by Steven Stallion, unmodified | release `RevA` (commit `3a4fe6f6`) | BSD-2-Clause | `tests/formats/altium-fab-parity.cjs` (reference output) | `tests/fixtures/altium/pidp11-io-expander/altium-outputs-reva/LICENSE.txt` (source and hashes in `NOTICE`) |
| CutiePi board V2.3, OrCAD Capture `.DSN` (<https://github.com/cutiepi-io/cutiepi-board>) and `pstxnet.dat` from <https://github.com/IntelligentElectron/test-fixtures> (commit `b4948299`), unmodified | commit `1c549273` (`pstxnet.dat`: `b4948299`) | BSD-3-Clause | `tests/formats/import-orcad.cjs`, `tests/importer-robustness/corpus.cjs`, `tests/e2e/census-orcad.cjs`, `tests/formats/census-orcad-rules.cjs`, `tests/workers/diff-worker.cjs`, `tests/automation/mcp-bridge-and-transplant.py` | `tests/fixtures/orcad/cutiepi/LICENSE.txt` (source and hashes in `NOTICE`) |
| BeeSafe board, OrCAD Capture `.DSN`, `GU-MICROPROCESSOR.OLB` and the netlist Capture wrote for it (<https://github.com/itsBelinda/ENG5220-2020-Team13>), unmodified | commit `91da5e6f` | MIT | `tests/formats/import-orcad.cjs`, `tests/importer-robustness/corpus.cjs`, `tests/formats/translator-design.cjs`, `tests/library/library-l3-importers.cjs`, `tests/e2e/census-orcad.cjs`, `tests/formats/census-orcad-rules.cjs` | `tests/fixtures/orcad/beesafe/LICENSE.txt` (source and hashes in `NOTICE`) |
| Clay R6 board, ten OrCAD Capture `.DSN` files, `SYMLIB.OLB` and the netlist Capture wrote for them (<https://github.com/ah-cog/Clay>), unmodified | commit `31a84237` | MIT | `tests/formats/import-orcad.cjs`, `tests/importer-robustness/corpus.cjs`, `tests/library/library-l3-importers.cjs`, `tests/library/lifecycle-states.cjs`, `tests/automation/mcp.py`, `tests/e2e/census-orcad.cjs`, `tests/formats/census-orcad-rules.cjs` | `tests/fixtures/orcad/clay/LICENSE.txt` (source and hashes in `NOTICE`) |
| OrCAD Capture power symbol library `POWER.OLB` (<https://github.com/17doee/Orcad-Allegro-Library>), unmodified | commit `3a4f336b` | MIT | `tests/formats/import-orcad.cjs`, `tests/importer-robustness/corpus.cjs`, `tests/e2e/census-orcad.cjs`, `tests/formats/census-orcad-rules.cjs` | `tests/fixtures/orcad/power/LICENSE.txt` (source and hashes in `NOTICE`) |
| KaTeX test expressions, selected from [`test/katex-spec.js`](https://github.com/KaTeX/KaTeX/blob/d2f1084c5ecca7c47295de52728e0c5f565b12ec/test/katex-spec.js) | v0.16.25 (`d2f1084c`) | MIT | TeX subset conformance fixtures in `tests/fixtures/math/katex-expressions.json` | `tests/fixtures/math/KaTeX-LICENSE` |

## Not redistributed
- **Rust engine (`engine/`).** Has no third-party crate dependencies.
- **Python.** The MCP server and the Linux host use the Python standard library. PyGObject, GTK and WebKitGTK are system libraries installed by the user's distribution and are not bundled.
- **System webviews and JavaScriptCore.** WKWebView, WebKitGTK and JavaScriptCore are provided by the operating system.
- **OrCAD Capture CIS variant format references.** Waffle's clean-room reader for Cadence `Variants.lst` files and embedded `CIS/VariantStore` streams was implemented independently without copying third-party code or vendoring binary fixtures, consulting the MIT-licensed [`juulsA/exportJson`](https://github.com/juulsA/exportJson) (commit `04d3c276`) and [`juulsA/exportStep`](https://github.com/juulsA/exportStep) (commit `f661e200`) format references and Apache-2.0-licensed [`Seeed-Studio/OSHW-Jetson-Series`](https://github.com/Seeed-Studio/OSHW-Jetson-Series) (commit `47824234`) design files.

## Trademarks and disclaimer
**Waffle is an independent project. It is not affiliated with, endorsed by, sponsored by or approved by Altium LLC, Cadence Design Systems, Inc., or any other vendor.**

- ALTIUM®, ALTIUM DESIGNER®, ALTIUM 365®, ACTIVEBOM®, DRAFTSMAN®, XSIGNALS®, PROTEL®, P-CAD®, CIRCUITSTUDIO®, CIRCUITMAKER®, OCTOPART®, Situs™ and other Altium marks are trademarks or registered trademarks of Altium LLC and/or its subsidiaries and affiliates in the United States and other countries.
- Cadence®, OrCAD® and Allegro® are registered trademarks of Cadence Design Systems, Inc.
- KiCad, Gerber (Ucamco), Excellon, IPC, JLCPCB, PCBWay, OSH Park, Eurocircuits and every other product or company name mentioned in Waffle or its documentation are the property of their respective owners.
- Waffle uses these names only to describe file-format compatibility and familiar workflows (for example, "opens Altium Designer® .PcbDoc and OrCAD® Capture .DSN files"). Waffle is not a version of any of these products and is not a substitute licensed by their owners.
- Waffle does not contain or redistribute any Altium or Cadence software, documentation, component libraries, logos or other Altium or Cadence materials. Libraries and documentation from Altium, Cadence or other tools remain subject to their own license terms. If you import a vendor-supplied library, you remain responsible for complying with those terms.
- File-format support is implemented for interoperability with design files that users create and own. It does not come from decompiling Altium, Cadence or any other vendor software. See CONTRIBUTING.md.
- Fabrication capability profiles (JLCPCB, PCBWay, OSH Park, Eurocircuits and others) contain approximate public figures for convenience. Check the current capabilities with your manufacturer before ordering.
- Waffle is provided "as is", without warranty (see LICENSE). Review all design and manufacturing outputs (Gerber, drill, BOM, pick-and-place, DRC results) before production. You are responsible for verifying the designs you manufacture.

## Keeping this file current
When you add a vendored library, font, glyph set or data table, add a row above and ship its license text beside it.
