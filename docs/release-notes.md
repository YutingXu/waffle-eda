# Waffle EDA 0.8.3 · Butter

Butter 0.8.3 makes large boards faster and lighter, adds a Gerber viewer, Quick Search and notes on schematics, brings Design Query, tables, slides and the datasheet reader out of beta, redesigns most of the larger dialogs, and keeps and writes back more of an Altium, KiCad or Eagle project. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.2.

## Install

- **macOS 12 or later, Apple silicon or Intel.** Open `Waffle-0.8.3.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.2, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.3-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.3_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## Faster large boards

- **Poured copper follows the edit.** Moving a track or part next to a pour repaints only where copper changed, and the exact refill stays local to the edit. On the 25,600-object pours benchmark the longest pause after an edit, Undo or Redo fell from 400–900 ms to under 50 ms. Autosave and Undo store the changed outlines, not the whole island.
- **Drawing a dense board after an edit** is faster. In our measurements on a 78,000-object board, a trace-width change and its Undo drew in about 100–200 ms instead of 1.1–1.9 s.
- **Polygon refill.** Refilling the largest ground zone of a 71,760-object board took 70 s and now takes about 3 s on a 20-core machine, and the extra memory at its peak fell from 3.8 GiB to about 330 MiB.
- **Checks follow the change, not the board.** Online DRC, pour clearance and Design Insights re-check what an edit touched. Insights no longer wakes the processor while nothing changes.
- **DRC runs in the background.** Manual and Online DRC no longer hold the editor while they run. On the same 71,760-object board a full manual check fell from 174 s to about 9 s, and an Online DRC result arrives about a second after an edit instead of 1.5–9 s. With Online DRC off, a manual check skips the preparation only Online DRC needs.
- **Routing and typing on large designs.** Committing a four-track shove on a 360,000-object board fell from about 470 ms to 260 ms. Typing in a filter while checks run no longer waits for them (18 ms instead of about 1.1 s at the 95th percentile), and a net rename on a dense design settles in about 0.8 s instead of 2.4 s.
- **Linux.** The first long pan across a populated board takes about 90 ms instead of 400 ms.
- **Memory.** Closing a project now releases it: on a 71,760-object board the editor went from about 700 MiB back to about 60 MiB after Close Project, where before it kept almost all of it. The same board uses about 110 MiB less while open.
- **Search and lists.** The BOM and Navigator filter on each keystroke instead of waiting for a pause, and Git history search in the desktop app answers in about 50 ms instead of 230 ms.

## Gerber viewer, overlay and visual diff

- **Gerber Viewer** opens RS-274X and Excellon files on their own, without a board.
- **Overlay** draws a Gerber set over the open PCB, so you can see where fabrication files and the board differ.
- **Visual Diff** compares two Gerber sets in five modes, among them side by side, swipe and XOR, and lists added and removed layers and drill differences.
- All three draw on the GPU renderer when it is available and fall back to 2D.

## Quick Search

- **One search box.** Command Palette, Quick Open and Search Everything are now **View › Quick Search…**. Every existing shortcut still opens it, already scoped: `/`, `⌘⇧P`, `F1`, `⌘F` and `⌘P`.
- **Scopes** are a tab strip: All, Commands, Project, Documents, Insert and Library. Coordinate jumps with `:` work in All.
- **It opens on what you were doing:** recent items, suggested commands for the current editor and open documents.
- **Live previews.** A part, pin, pad or net shows a zoomed crop of the actual design before you jump to it.

## Notes on schematics

- **Out of Experimental.** Rich text, maths, calculations, sheet widgets, review notes and the Widgets button on the schematic Active Bar are on for everyone. The Experimental features page in Preferences is gone.
- **@mentions.** Type `@` in a note, a review comment or a to-do to mention a part, net, pin, sheet, saved view or person. A mention of a part follows it when it is re-annotated, and a mention in a comment is a button that jumps to the object.
- **Minimap sections.** On a large schematic sheet the minimap groups the circuit into sections; hover one to see it, click to zoom to it.

## Tables, slides and datasheets

- **Out of beta.** Full tables, Slides with Presentation Mode, and the PDF datasheet reader are on for everyone. To turn one off, set `"butter.tables"`, `"butter.slides"` or `"butter.datasheets"` to `false` in your settings.
- **Tables.** Placing a Table from Quick Search or the Active Bar creates a full table. Existing simple tables keep **Upgrade to full table**.
- **PowerPoint export.** **File › Export › Slides (PowerPoint)…** and the Slides panel's **Export…** menu write the project's slides as a `.pptx` deck with editable titles, speaker notes and links back to the design.
- **Datasheet reader.** Page box, zoom and drag to pan, a Pages and Outline rail, Find with a match list, and Snip with Copy, Save PNG and Place on sheet. Open it from **Window › Panels › Datasheet**, a part's datasheet row, or by dropping a PDF on it.

## Customise the Active Bar

- **Toolbars** is a new page in Preferences: reorder, group, add by search and remove the buttons of the Active Bar for schematics and boards, with Restore Defaults. Open it from **View › Customise Active Bar…**, the command palette or the bar's context menu.
- **Flyouts remember your choice.** Choosing an item from a flyout makes it the button's face.
- The default bar gains Widgets on schematics, and GND and VDD power ports.
- Buttons added by extensions and saved macros can be arranged like any other.

## Links and live sessions

- **Links to Waffle** is out of beta and on for everyone. Git commit references in Properties › Links and datasheet page links now open.
- **Design Query** is out of beta and on by default (**Window › Panels › Query**, saved smart groups, rule scope preview, inline unit declarations, and `butter.query.*` commands via MCP/CLI). Set `"butter.query": false` in profile settings to turn it off.
- **Live sessions** send and apply only what changed, so a shared edit on a large board no longer re-checks the whole project. A stalled connection is noticed within seconds and retried, and a guest keeps its own edits until the host has them. Same-network sessions use one protocol on macOS and Linux; Windows cannot host one yet.

## Routing and drawing on the board

- **Interactive routing pushes less.** Before shoving a track, the router tries the opposite bend and a path along the obstacle's clearance edge, and it pushes only when that costs less than going round.
- **Routing feel.** 45° routing starts with the straight leg and continues in the direction of the last segment, a route can start or end in the middle of a same-net track, and a wide trace necks down to leave a fine-pitch pad.
- **Preferences › Interactive routing** gains the conflict mode, how much a finished route is tidied, and whether vias may be pushed.
- **Non-copper layers.** Clicking a layer tab such as Mechanical 1, Keepout or Silk makes it the current layer, and Place Line, Arc, Fill, Solid Region and String draw on it. Keepout is in the default layer tabs.

## Redesigned dialogs

These were rebuilt on shared layouts, most with a live preview of the open board and a Dock / Float button so the canvas stays usable:

- **Rules and constraints:** Rules Editor (resizable tree with a filter), Design Rule Sets, Component Classes, xSignals Wizard.
- **Board setup:** Layer Stack Manager (flat grid, via spans, live cross-section), Via Templates, Polygon Pour, Board Shape, Via Fencing, Panelize.
- **Analysis:** Signal Integrity, PDN Analyzer, Thermal Analysis, Calculators.
- **Project:** Release / Output Jobs, Variant Management, Update PCB / ECO, Export Design (now a checklist of documents).
- **Editor:** Keyboard Shortcuts (opens on bound shortcuts, with a category rail), Colour Theme picker, Signals panel.

## Imports, libraries and save-back

- **Locks.** Locked components, primitives and polygons are imported from Altium, and locks are imported from KiCad and Eagle. KiCad save-back writes them.
- **Altium.** Union membership is kept, and renamed designators keep their layout. Pin swap groups are imported and written back.
- **KiCad save-back.** Saved zone fills follow pour arcs, arcs are written as arcs and pads in their own records. A board imported from a single `.kicad_pcb` now saves straight back to a `.kicad_pcb`.
- **Altium variants.** Assembly variants in a `.PrjPcb` are imported and exported, so parts not fitted in a variant are left out of that variant's BOM.
- **Altium stackup and rules files.** The Layer Stack Manager imports `.stackup` files, and `.RUL` width and differential-pair rules link to the matching impedance profile.
- **Altium save-back.** Save on a board imported from a binary `.PcbDoc` writes an Altium copy of the original with your edits applied: locks, footprint moves, quarter turns and side flips, added and removed routing, footprint deletion, union membership and pour fills. An edit it cannot write is refused with a message naming the object, and Export Design can export the accepted edits only.
- **Libraries.** Altium `.IntLib` and `.DbLib` (from CSV or XLSX tables) and Eagle `.lbr` libraries can be imported. Altium De Morgan alternate views are kept.
- **Length tuning.** Meanders are stored with the board and retuned in place, and Altium accordion sections are imported as meanders.

## Automation

- **Inspection without writing.** The MCP server gains read-only tools for the board, its items, single items and library definitions, and its connection instructions now describe units, coordinates and layer names.
- **Authoring.** Placing parts, adding wires and editing components accept more of what the editor stores, `document_id` is optional and accepts a name, and tool arguments are validated with a message naming the property.
- **Large boards.** Headless translation of a large design runs on Node by default with a memory watchdog.
- **Extensions.** `list_extensions` shows each command's arguments and examples, the calculators refuse unknown kinds and inputs, and SPICE warns when the first line of a netlist looks like a directive or a part and would be read as the title.
- **Smaller additions.** `add_wire` takes a width, `list_notebook` shows the live text of trusted extension widgets, an empty project is reported as empty, and datasheet search can resume from the middle of a page.
- **Features out of beta** (Design Query, tables, slides, datasheets) are always on in the MCP server; a read-only session offers only their read commands.

## Interface

- **Project Options** and **Preferences** are rebuilt on the shared settings rows, with a standard number stepper.
- **Library.** The docked Library tab, the Library workspace tab, Quick Place and the symbol and footprint editors are rebuilt on shared components. Library list keys and Views panel keys are now keymap commands, so they can be rebound and menus show the keys you set.
- **Leaving a project** asks about every piece of unfinished work in one order: an editor tab, a review note, an unapplied table entry, then the project's own save prompt. Cancel at any step keeps everything.
- **One look for controls.** The remaining panels and dialogs use the shared tables, notices, sliders, colour wells and empty states. Confirmations such as Reset all key bindings and Delete all snapshots are Waffle dialogs instead of browser prompts, and text sits on one centreline in buttons, chips, badges and fields.
- Scroll thumbs and drags end when their panel hides, keyboard menus hang flush with their button, and a menu opened at the pointer no longer starts under it.

## Fixes

- **Properties** keeps what you typed while a background module loads and while a rebuild is held.
- **Insights.** Fix does what its preview shows, and a hover card survives a check pass.
- **Overlay scroll bars** no longer keep closed dialogs and panels in memory.
- **Rule formulas** load the rules module they need.
- **Slotted holes.** Drill tables, maps and reports list slots apart from round holes with their length, DXF writes a slot as a closed outline, and IDF and IDX exchange keeps a slot's length and angle. The annular ring check now covers slotted pads.
- **Mirrored and bottom-side parts** keep their orientation and outline in Altium, IDF, IDX and ODB++ exports.
- **Checks.** Flex DRC and the router respect back-drilled bores, and creepage and pour-gap checks no longer treat the inside of a hole as copper.
- **Schematic.** Moving a sheet entry to another side keeps its wires attached, and a moved part's wires route around its body instead of across it.
- **Problem hover cards** update or close when a check pass changes the finding under a still pointer.
- **Select menus** no longer let Tab, Delete or Backspace through to the design underneath.
- **Number fields.** A number typed in Properties or the Rules Editor is kept when you leave the field by clicking another object, document or rule.
- **First drag after import.** Dragging a part on a freshly imported board brings its tracks along, where the first drag could leave them behind.
- **Keyboard menus.** `Shift+F10` and the Menu key open the context menus of saved views and slides.
- **Fabrication outputs.** IPC-2581 polygons and cutouts always close, ODB++ accepts outlines with microscopic self-crossings and edge notches, unnumbered thermal pads and footprint vias are written correctly to ODB++ and IPC-2581, Gerber arcs start on the grid, and KiCad export reports a rule bound it cannot store instead of failing.
- **Macros.** A recorded track-width change applies to the tracks that were selected when it was made.
- **Online DRC and keep-outs.** Moving a keep-out over poured copper now reports the copper under it, and a refill that clears the copper clears the finding.
- **Exports to other tools.** Power pins are written as power inputs to KiCad schematics and as power pins to EasyEDA, EasyEDA exports the pins of every unit of a multi-unit part and no longer writes a keep-out as copper, and Eagle exports draw supply symbols the right way up, keep mirrored and bottom-side text readable, and connect a shared power pin once.
- **Design Query.** `not` covers only the condition that follows it, distance to a region with cutouts is measured to its filled area, and a query can read only the fields it was granted.

## Changed behaviour

- **Full tables in older builds.** A full table opened in Waffle 0.8.2 or earlier shows a compatibility note instead of its cells unless the `"butter.tables"` beta preference is turned on; opening the sheet in 0.8.3 or later shows the cells.
- **Recovery drafts.** A recovery draft written by 0.8.3 cannot be read by 0.8.2 or earlier. Saved projects are unaffected.
- **Locked objects** from an imported design now arrive locked. Unlock them before moving them.
- **Pour clearance on a board you only open** is checked once in full; its incremental index is built on your first edit, which runs one more full pass in the background.
- **Quick Search** replaces the three separate View menu items; their shortcuts are unchanged.
- **Save on an imported Altium or single-file KiCad board** now writes the source format (see Imports, libraries and save-back).
- **Via Templates** calls the built-in set Standard Library; it was Stock.
- **Layer tabs.** Clicking a non-copper layer tab makes it the current layer; it used to show or hide the layer. Show and Hide are in the tab's context menu.
- **45° routing** starts with the straight leg by default.
- **Slides panel.** **Export PDF…** is now inside the **Export…** menu.
- **Pre-release project files.** Single-file projects from pre-release builds (native format 1.x, `.atrium`) were already refused; they no longer get their own message, and the file pickers no longer offer `.atrium`.

## Known issues

- A very large Altium board (tens of megabytes) may still exceed the headless importer's memory limit, and a project imported from one may not reopen in the browser build because its import report exceeds the reader's limit.
- Meanders have no dedicated editing panel yet; they are retuned through Length Tuning.
- Large boards still miss the 8 ms per-frame target for dense-board gestures under heavy CPU load.
- With Online DRC on and thousands of open findings on a board, corrected copper next to an edit can take about 80 ms to appear instead of under 50 ms.
- On some runs, the GPU view shades lettering and the edges of copper openings slightly differently from the 2D view.
- Physical pen input, foreground 120 Hz Mac input and same-network live sessions hosted on Windows remain unverified.

[0.8.2 release notes](../../../releases/tag/v0.8.2)
