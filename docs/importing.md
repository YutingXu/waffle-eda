# Importing from other tools

Use **File → Open…** (`Mod+O`), drag files onto the editor, or choose **File → Import → Altium project or document…**. Select related files together so the translator can link sheets, boards, libraries and model references. An imported design opens as a project. To bring a document into an open design, use **+ → Add existing document to project…** on that project’s title row in the Projects panel.

After each import, an **Import report** tab shows the number of objects **kept**, **approximated** and **dropped**. A quieter **Not applicable** column counts source records that have no meaning in Waffle, such as Altium pin identifiers, model containers and the copies of a multi-part component's other parts that import where those parts are placed. They are not losses, and the original file keeps them. Expand a row’s **Show references** control for the source file, object and reason. Review the warning totals and translator notes before using the result. The report is the only tab an import opens, also when nothing was approximated or dropped: the imported documents are listed in the **Projects** panel, and choosing one opens its tab. Closing the report opens the document under it, and **Reopen closed document tab** brings the others back one at a time. Use **Reports → Import report** or **⋯ → Import report** on the project’s title row to revisit its report.

Parsing runs in a background worker with input limits, progress and a **Cancel import** control.

At a secure web address, browsers with a system file picker can open several files together. The picker shows all files, and Waffle checks the selection on Open. If you remember an export destination, a browser file handle lets Waffle recognize the same source the next time you open it. The standard file chooser and drag and drop keep the choice for the current editor session.

Waffle implements these formats from design files their owners can share, public specifications and compatibly licensed open-source readers. It does not decompile vendor software ([CONTRIBUTING.md](../CONTRIBUTING.md)).

## Native projects

To reopen a native project, select the project folder or its `.waffle` manifest. Keep the entire project folder when copying or sharing it. [Native format and release support](format-versioning.md)

## Altium Designer® files

**File → Import → Altium project or document…** opens a file chooser for `.PrjPcb`, `.SchDoc`, `.PcbDoc`, `.SchLib` and `.PcbLib` files (binary or ASCII). In the desktop app, select the `.PrjPcb` alone. Waffle follows its references to schematic sheets, boards and libraries in the project folder and its subfolders. If a referenced file is elsewhere, select it alongside the manifest. In the browser, choose the project folder when prompted. **File → Open…** accepts the same files. Files that Altium keeps beside the documents and Waffle does not read, such as `.PrjPcbVariants`, `.OutJob` and `.Harness`, may be selected too: the design opens without them, and the import report names them. Of an `.IntLib` selected with a design, the project takes the parts that the design uses, and the report counts the others. Open the library on its own to add its parts.

Opening another design from the desktop file chooser gives it a separate window. Opening only a library adds it to the active project.

| File | What becomes editable |
| --- | --- |
| `.SchDoc` (binary) | Symbols, pins, wires, junctions, labels, power ports, ports, sheet frames and title blocks, and selected graphics |
| `.PcbDoc` (binary) | Footprints, pads, tracks, vias, arcs, board outline and cutouts, copper layers, nets, polygon pours (editable, with their stored fill as the current copper until you repour), mechanical layer names, source rules |
| `.SchLib` / `.PcbLib` | Symbol and footprint definitions for placement. Opened together, they become complete components (below) |
| `.PrjPcb` | The list of documents, matched against the files selected with it |
| `.RUL` and `Rules6` records | Browsable under **Design → Design rules… → Altium Source Rules**. Supported minimums can be applied to the board's active rules. After an import, Messages asks once: *This board has N design rules from Altium. Use them?* with **Use the board's rules** (Replace with supported rules, one undo step; pours the new clearances affect are repoured), **Keep Waffle defaults** and **Review…** (opens Altium Source Rules). **Preferences → PCB → Imported boards** can answer for you (Ask, Always use the board's rules, Keep Waffle defaults); MCP `import_design` takes `source_rules: "use"`. With the board's rules in use, width, via, differential pair, annular ring, hole and silkscreen checks for which the board has no supported, enabled rule are not run at Waffle's defaults; Messages names each one and the reason. What a rule of that kind governs is checked as soon as you add one or change the default; what only Waffle's default governs stays unchecked. **Check Selection** turns the whole check on, and a check you switch off there stays off. Messages also names a Clearance rule that was not converted. The rules below it, or Waffle's own Clearance rule, then hold what it can apply to at the least gap these rules state; Messages gives both gaps of each rule that asks for less. A Clearance rule you change holds in full. The two tracks of a differential pair that no converted Clearance rule covers are held to the pair rule's minimum gap, or to Waffle's default clearance. Their width follows the pair rule in place of the board's Width rule; a Width rule you add or change holds them too. Clearance, short circuits and unrouted nets are always checked. On a board from an Altium file the rule checks let a length miss its limit by up to 50 nm, the rounding between the file's mil and mm values; copper of different nets that touches is always reported. KiCad, Eagle and EasyEDA rules are converted on import, so they are never asked about. |

**Directives and curves.** An Altium parameter set (a directive) gives its net class, differential pair and differential pair class to the wire or net label under it, as that object's Net class, Signal, Polarity and Tags fields; Altium export writes them back as parameter sets. A directive that touches no wire or label, and parameters such as rules, are listed in the import report. KiCad net class directive labels work the same way. Schematic arcs, circles, ellipses and Bézier curves keep their exact curves and export to Altium as the same records.

**Tested on a real project.** `tests/formats/import-altium-real.cjs` imports an open-source Altium project (the PiDP-11 I/O Expander, BSD-2-Clause, in `tests/fixtures/altium/`) and compares an import report with a snapshot: 23 parts on the sheet and the board, 30 nets on both, 194 tracks, 59 vias, and 2 polygon pours whose 5 stored fill regions count for connectivity (unrouted connections drop from 48 to 2; the two left are stub tracks inside a drill hole). The board contains 23 authored 3D bodies referencing eight distinct embedded STEP files. The report also identifies unsupported records, including unions and waived violations.

Board tracks, footprint artwork and board outlines retain their circular arcs. Select a board arc to edit its centre, radius and angles in Properties. Gerber and IPC-2581 use circular commands, DXF uses arcs or bulges, and PDF uses cubic curves tested to a 0.005 mm radial tolerance at 1:1. Tools that need polygons, including copper clearance checks, use sampled points.

**SchLib + PcbLib libraries.** Open one or more `.SchLib` files together with the `.PcbLib` files they use (File → Open…, or MCP `import_design`). Each symbol is joined to the footprint its PCB model names, and Waffle looks for that name only in the files you selected: never along a search path, so there is no "footprint not found" from another folder. Pins and pads match by number. The import report lists what needs a person: a footprint name that two selected PcbLibs define differently (the symbol is kept on its own; attach the right one), a name in none of them, footprints no symbol uses (kept as footprint-only entries), and components whose pins and pads do not match. The same footprint defined identically in several files is used once. Every component starts as a draft and records where both halves came from: `source = {kind: "altium-schlib", file, sha256, entry, footprint: {kind: "altium-pcblib", file, sha256, entry}}`. Importing the same files again leaves the components already in the project alone. Library › Check… then lists missing 3D models and pin/pad problems. A multi-part symbol (a dual or quad op-amp) imports every part as a gate (U1A, U1B), with pins of part 0 on each gate; alternate De Morgan views are left out.

**Classes, pairs and xSignals.** Net classes, differential pair classes, differential pairs, xSignals (with
their series parts) and xSignal classes become signals and tags, and rules scoped to them (for example
`InDifferentialPairClass('HS_PAIRS')`, `InxSignalClass('PCIE_TX_XSIGNALS')`) apply once you use the board's
rules. Export writes them back, keeping Altium's unique IDs. Checked on a board saved by Altium Designer 26
(`tests/fixtures/altium/pairs-xsignals`, `tests/checks/signals-altium.cjs`). Component classes become the board's
component classes (**Design → Component classes…**), so `InComponentClass('Name')` rules match their members. A class
that Altium generated for a schematic sheet and that has the same members as the class Waffle generates for
that sheet is not stored twice. Altium's automatic Top Side, Bottom Side, Inside Board and Outside Board classes
keep the members they had at import; Waffle does not update them when parts move. The built-in All Nets, All
Components and All Differential Pairs classes work as in Altium. Pad, layer, polygon and from-to classes are
not imported, and export does not write component classes yet.

Altium's relative PCB origin (**Edit → Origin**) comes in with the board. **Fabrication Outputs** uses that datum by default for Gerber, NC Drill and pick-and-place. Choose **Design origin (absolute)** or **Board lower-left corner** to match an existing job. If the job used a separate Excellon datum, set **NC drill origin** in the **NC Drill** tab or in the **Gerber and drill** job settings. The MCP setting is `drill_origin`. [Altium fabrication setup](https://www.altium.com/documentation/altium-designer/preparing-for-manufacture/output-jobs/fabrication-data)

Use **Profile stroke width (mm)** in the **Gerber** tab or in the **Gerber and drill** job settings to reproduce the aperture of a published profile. The default width is 0.1 mm. The stroke follows the same perimeter and cutout centerlines at every width. MCP `generate_fabrication` takes `profile_width` in millimetres, including for inch Gerbers.

A PCB project with one applicable Gerber setup saved in its `.PrjPcb` can also provide an **Altium board profile** job. Waffle keeps the selected Mechanical 1 or Keep-Out filename and stroke width when the source layer contains only one uniformly drawn copy of the board perimeter and every cutout. Run the job under **Output Jobs**, or with MCP `run_output_job`. For automatically generated Altium profiles and settings held only in a companion `.OutJob`, enter the width in your output settings. PiDP-11 Rev A is one example of a project whose Gerber setup is in its separate `Fabrication.OutJob`.

Waffle links a schematic part to its footprint when the designator, footprint and pin mapping agree; ambiguous links are listed in the report. **Properties → Import report → Restore source appearance** re-applies the original page and symbol styling.

**Web links.** Component parameters, hidden ones included, come in from the sheet and from the board (the PcbDoc's component parameters go on the footprint). Waffle keeps Altium's convention rather than a separate link record: a component link is the parameter pair `ComponentLink<N>URL` and `ComponentLink<N>Description`, and `HelpURL` is its help page. **Properties → Web links** lists these, then every other parameter whose value is an http or https address (a datasheet or supplier page), and opens one in your browser. A board footprint also shows the links of its schematic part. Schematic text with an Altium hyperlink (a text's URL, or a Hyperlink object) keeps it as its **URL**, which **Properties → Link** also sets on any text; Cmd+click (Ctrl+click on Windows and Linux) opens it. Only http and https addresses without a user name or password are opened. Altium export writes the text's URL and the link parameters in Altium's spelling.

### Exporting an edited copy back

For a binary `.SchDoc` or `.PcbDoc`, **File → Export → Export design…** with the format **Altium source copy** writes a native copy containing your supported edits:

1. Choose the original file. Waffle checks its SHA-256 against the import.
2. Waffle projects every change, reopens the assembled copy to verify it, and shows the differences before you save. A copy with no changes is byte-identical to the original.

| Document | Edits that can be written to a native copy |
| --- | --- |
| SchDoc | Designators and literal values; translations; wire vertices; junctions; label positions and text. On compatible SchDoc 5.0 sheets, new or split wires and new junctions. |
| PcbDoc | Moving unlocked footprints; standalone copper track endpoints, width, layer and net; simple via position, diameter, drill and net |

If any edit is unsupported (for example a new component, a deleted native component or a rotated footprint), the whole native export stops and the review names the reason. You can still save as Waffle or export to KiCad. After copper edits, repour and rerun DRC in Altium Designer before manufacturing.

## KiCad

- **KiCad 6–10:** `.kicad_pro`, `.kicad_sch` and `.kicad_pcb`. Select them together to keep the hierarchy, symbol-to-footprint links and net classes, which become rules and tags. KiCad keeps net classes and board limits in the `.kicad_pro` with the board's name; the import notes say when it was not selected. The project's text variables fill in net names, values and board text; the notes name a variable that has no value. A class's track width is the preferred width; the minimums and clearances come from the board setup. A clearance set on a pad or a whole footprint becomes a clearance rule that names the designator and pad number, above the rules of the net classes; pads with the same clearance share one. A `.kicad_dru` selected with the board adds its clearance, hole clearance, track width, via diameter and hole size rules. Conditions on net class, net and object type are read, for one or both objects; the import notes name each clearance rule that is left out, such as one that uses `intersectsCourtyard` or mixes `&&` and `||` without brackets. Repeated sheets import as multichannel, also when the sheet that holds them is repeated; a sheet whose placements differ in a part's unit or exclusions becomes one sheet for each version. KiCad 10 design variants become assembly variants. Zones become polygon pours with their stored fill, and a cutout belongs to its own zone. A zone's own clearance is the least its pour keeps: a larger class, custom or hole rule applies, also after a repour. A custom rule or pad clearance narrows the gap only where another clearance rule below it asks for more; in KiCad it always does. A pour fills up to the edge of a keep-out. Zones on silkscreen, mask, paste and drawing layers become filled artwork, which does not refill.
- **KiCad 4/5 files** are not supported. Open and save them in KiCad 6 or later first.
- **KiCad libraries:** `.kicad_sym` symbol libraries (also KiCad 10 `.kicad_symdir` folders, one file per symbol) and `.kicad_mod` footprints from `.pretty` folders. Open them with **File → Open…**, with **Import library files…** in the Library panel's source list (a review table: tick what joins the project), or with MCP `library_import`. As with SchLib + PcbLib, a symbol's Footprint field (`Library:Name`) is looked up only among the files you chose: `Name.kicad_mod` inside `Library.pretty`, or a footprint of that name chosen without its folder. Files of the same name count as one when their pads are the same, else none is used. A symbol's footprint filters add the footprints whose pads are exactly its pins as switchable alternates; a symbol that names no footprint gets the first of them, and the import names it so you can check the choice. A folder of libraries pairs by the same rules. Derived symbols (`extends`) draw their parent's body and pins, also from a sibling file of a `.kicad_symdir`. Pins and pads match by number; mismatches are reported, never remapped. Power symbols are skipped (Waffle places power ports). Each component starts as a draft with `source = {kind: "kicad-symbol", file, sha256, entry: "Lib:Name", footprint: {kind: "kicad-footprint", …}}`. 3D models stay references (`${KICAD*_3DMODEL_DIR}/…`, a `.wrl` read as its `.step` twin); see KiCad 3D models below. KiCad 5 offsets in inches become millimetres.
- **KiCad 3D models:** a KiCad footprint names its 3D models as files in folders of KiCad. All models of a footprint are kept, each with its offset, rotation, scale and visibility. To see them, choose the folder that has KiCad's `.3dshapes` folders with **KiCad 3D model folders…** in the Library sources window (**Design → Library → Library sources…**). A folder chosen for one KiCad version also serves the names of older and newer ones. Enter `KIPRJMOD` there to choose the folder of the project's own KiCad files. The 3D view, collision and height checks, STEP, GLB, IDX, IDF, Altium and KiCad exports then read the files from these folders, and from nowhere else. A file that is not found is named, and a body drawn from the footprint stands in for it. Only STEP models are read; a model stored inside a KiCad file is named and not shown.
- **Library folders:** the Library panel's **Add library folder…** shows a folder of library files (Waffle `components/*.json` and `.atrlib`, Altium SchLib/PcbLib pairs and `.IntLib`, KiCad and Eagle `.lbr` libraries) beside the project library. Waffle indexes it incrementally: a file is read again only when its size or time changed, and parsed again only when its SHA-256 changed. Rows carry names, pins and pads; a component's symbol and footprint are read when you select, add or compare it. Waffle never writes into the folder unless you save there. **Get KiCad libraries…** downloads the official kicad-symbols and kicad-footprints archives from gitlab.com, only when you ask, into the app's own storage (outside projects and repositories). They are CC-BY-SA 4.0 with the KiCad libraries exception; they are parsed as untrusted data with size and nesting limits.
- **Export:** **File → Export → Export design…** writes `.kicad_pcb` and KiCad 7+ `.kicad_sch` files, or **KiCad project (.zip)**: the board with its `.kicad_pro` (net classes, board minimums) and `.kicad_dru` (custom design rules), plus every sheet, the root one named after the project. KiCad opens one root sheet, so several top sheets go below a root sheet written to hold them. Net labels, ports and power ports are written as the KiCad labels and power symbols that join the same nets under the project's net identifier scope. Boards carry zones (polygon pours with priority, connect style, clearance, thermal and hatch settings, island removal and their stored fill), keep-out rule areas, pour cut-outs, teardrops and net-assigned fills (as small solid zones), the stack-up, text, and linear/aligned dimensions. The preview lists anything omitted or approximated (radial/angular dimensions become lines, component-scoped rules), and names every design rule that is left out. Rules between net classes, nets and object kinds keep their `and`, `or` and `not`. A board that needs something older KiCad files cannot say, such as a via with an open mask, is written for KiCad 9 or later and the preview says so. A board puts the 3D models that Waffle holds, and those of the KiCad project it came from, in a `<board name>.3dshapes` folder beside it; keep the two together. Models of KiCad's own library stay names. A footprint library puts the 3D models it holds in a `.3dshapes` folder; keep it next to the KiCad project file. `tests/formats/kicad-roundtrip.cjs` exports a board with every kind of object and reads it back; with `--real <folder>` it does the same for your own KiCad boards.

KiCad design export writes the zone fill that the fabrication outputs plot. A pour that is out of date is filled again for the file, and the design itself is not changed; run **Tools → Polygon pours → Repour all** to store that fill in the design too. A pour that has never been poured stays an unfilled zone. To refill the zones using KiCad’s rules, press **B** in its PCB Editor.

### Altium project (ASCII) — Preview

**File → Export → Altium project (ASCII, preview)…** writes one ZIP with a `.PrjPcb`, an ASCII `.SchDoc` per schematic sheet and a `.PcbDoc` per board. Extract the whole archive into one folder and open its `.PrjPcb` in Altium Designer®. Individual sheets also open directly in Designer's schematic editor. Read the export details for converted or omitted items. Schematic components, pins, wires, labels, power ports, sheet symbols and ports are exported. Text frames and embedded sheet images are omitted.

In Altium Designer 26.12.2.9 under Wine, the PiDP-11 I/O Expander schematic exported by Waffle opened with 23 components, 69 wires, 52 net labels and 22 power ports. The licensed original and a native Advanced Schematic ASCII Save As gave the same four counts. Some symbol artwork and layout differ from the original. Waffle's round-trip tests also compare all 96 schematic pin positions and the 30 connected pin groups for this fixture. Earlier Waffle archives declare zero schematic records. Open the earlier `.SchDoc` in Waffle and export again to write its actual record count.

The same native PCB check preserved PiDP-11’s two polygons, five stored copper islands, 45 holes and all 41 design rules. Its 65 PCB text records retained the source height, rotation and visibility. For a board with rounded corners, SNES-Tap’s six perimeter segments and eleven arc objects also matched in Designer. Check the exported layers against the original manufacturing files before using them to make a board.

**3D bodies.** The ZIP includes the STEP files and records their identifiers, placement, rotation, height and outline on the board. In Altium Designer 26.12.2.9, uncached file-based model references in an ASCII board reopened as plain extrusions even when the project included the matching STEP files. For a PCB imported from binary, use **File → Export → Export design… → Altium source copy** and select the original board. That route kept all 23 embedded PiDP-11 bodies after a supported track edit, including the 28-lead IC and both connector rows. Individual STEP companions can also be selected under **Embed Model** in Altium’s 3D Body properties. [Altium 3D Body documentation](https://www.altium.com/documentation/altium-designer/pcb/3d-bodies)

## EAGLE

- Eagle 6+ XML `.sch` and `.brd`. Each sheet becomes a schematic document, and nets join across sheets by name.
- The copper and isolation thicknesses of the design rules become the layer stack. Your own layers (100 and up) become mechanical layers and keep their names.
- `.lbr` libraries open like KiCad libraries: with **File → Open…**, **Import library files…** or a library folder in the Library panel.
- Binary Eagle files (before version 6) are not imported.

## OrCAD

- OrCAD® Capture designs (`.dsn`), read directly: you do not need OrCAD. Each page becomes a schematic sheet with its parts, pins, wires, buses, labels, power symbols, off-page connectors, text, drawings, pictures and title block. Properties of a part become its parameters. Sheets are in the order of their names, as in Capture.
- A net keeps the name OrCAD gives it. Pins that touch without a wire between them are the exception: OrCAD makes a name for such a net, and Waffle makes its own.
- A footprint is a name only, because the design does not hold its shape. Link or import footprints before you start a board.
- The sheets inside a hierarchical block are imported under the block. A block that is placed several times keeps the designators of each placement. Other properties, such as the footprint, are those of the first placement, and the import report names the parts where the placements differ. When a block has several pages, or has off-page connectors, Waffle adds a sheet that holds its pages, so that each placement keeps its own nets.
- When a block has its sheets in another design file, open both files together. The import report names the file that is missing. A schematic that no block uses is left out, with a note.
- When a file has a record that Waffle cannot read, or a newer format than Waffle knows, the import report says so and names the sheet. Check the nets there. A part whose symbol does not fit its pins becomes a box that keeps its nets.
- Objects of other programs that are embedded in a page (OLE) are left out, and the import report names the sheet.
- A pin that has no number in the design gets its position in the symbol as its number, and a note names the package. Check these against the footprint.
- Save a design from before Capture 10 (file format 1 or 2) again in a newer version first. Remove a password before you import. OrCAD libraries (`.olb`) and Allegro boards (`.brd`) are not read.

## EasyEDA

- EasyEDA Standard `.json` documents and EasyEDA Pro `.epro` projects (best-effort; check layers, footprints and labels).
- EasyEDA Pro V3 and V4 projects: an `.epro2` archive, or an `.eprj3` project folder. For a folder, select the `.eprj3` together with the `.esch2` files in `sch` and the `.epcb2` files in `pcb`. The MCP server finds those files itself. A single `.esch2` or `.epcb2` also opens on its own.
- The layer thicknesses of an EasyEDA Pro board become its layer stack. Stiffeners and custom layers come in as drawings on mechanical layers and keep their names.
- Panels, simulation pages, design rules, keep-out regions and pictures are not imported from EasyEDA Pro. The import report lists what was left out.
- EasyEDA Pro `.eprj` and `.eprj2` files are SQLite databases and are not read. In EasyEDA Pro, use File → Save As (or Export) to write an `.epro` or `.epro2` project.

## Mechanical and other data

- **DXF:** **File → Import → DXF…** (bulges, nested blocks and splines; layer picker and units) to the board outline or mechanical layers. **File → Export → DXF…** writes R12 outlines and graphics.
- **Images:** **Place → Graphic / logo from image…** traces PNG, JPG or SVG files to silk, copper or mask polygons.
- **STEP models:** the footprint editor can embed a `.step` model per footprint. It is written into STEP exports and drawn as a bounding box in the 3D view.
- **VS Code® themes and keybindings:** see [theming.md](theming.md).
- **Supplier part libraries:** the BOM optimiser reads an offline JLCPCB parts CSV.

## Automation

The MCP server imports headlessly with `import_design` (Altium, KiCad, Eagle, EasyEDA and OrCAD files), in a sandboxed child process with time and memory limits ([mcp-and-cli.md](mcp-and-cli.md)). For example: `python3 mcp/server.py --project Board.waffle --cli import_design --args '{"paths": ["Board.PrjPcb", "Board.SchDoc", "Board.PcbDoc"]}'`. The paths are relative to the project folder, and the converted project is written to `<project>-outputs/import/`.

## What is not imported yet

- Altium pin symbols (the inversion dot and clock mark), pin descriptions and some sheet-entry details. The import says how many pins have them.
- Cadence® Allegro®/OrCAD®, PADS, CADSTAR and gEDA.
- ODB++ import (ODB++ Design 8.1 and IPC-2581 rev C/B outputs are available).

Missing something? Open a **Parity gap** issue with a small, redistributable sample file.

_Names of other tools are trademarks of their respective owners and are used only to describe file compatibility. See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)._
