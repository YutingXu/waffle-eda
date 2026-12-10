# Waffle EDA 0.8.4 · Butter

Butter 0.8.4 draws the whole board on the GPU, makes edits, poured copper, DRC and Design Insights on large boards follow the change instead of the board, and opens several projects in one window. It adds the remaining schematic tools of the 0.8.x roadmap, Altium and KiCad library export, fabrication drawings and IPC-D-356A netlists, more DRC rules with a Testpoint Manager and a visual query builder, and new routing and room tools. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.3. Releases are forward-only: every 0.8.x project opens in 0.8.4, but a project saved by 0.8.4 is not guaranteed to open in full in 0.8.3 (see Changed behaviour).

## Install

- **macOS 12 or later, Apple silicon or Intel.** Open `Waffle-0.8.4.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.3, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.4-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.4_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## Faster large boards

- **The whole board is drawn on the GPU.** Part lettering, pad numbers and net names, text, keepouts, cutouts, dimensions, translucent layers and pour coverage stay in GPU memory instead of being painted in 2D and uploaded for each view. On a 78,000-object board on a Mac, the editor's share of a long pan fell from 31–32 ms to under 1 ms, and the board's GPU memory from 119 MB to 52 MB. On a 71,760-object board a settled frame at a new view, GPU work included, takes about 6 ms instead of 20–21 ms.
- **Poured copper follows the edit on real boards too.** On a 71,760-object board with 139 pours, a part move took 22.3 s to reach exact copper and now takes about 0.5 s, a via move 0.5–0.7 s and a track move 0.3–0.5 s. The live preview now works on that board (about 110–120 ms) and stays on under query-scoped copper rules and polygon-connect rules. On the 25,600-object benchmark board the preview arrives in 15 ms instead of 48 ms.
- **Edits cost what they changed.** Every edit records one summary of what it changed, and online DRC, Insights, Properties, the layer controls, the Projects panel and autosave read it instead of each reading the board. On a 71,760-object board, moving a via, track or part cost the editor 5–7 ms and now costs about 0.1 ms with the views it updates. Undo no longer runs an idle pass over the whole project.
- **Recovery drafts** after an edit rewrite only the parts that hold the edited objects.
- **Design Insights stays out of the way.** On a 71,760-object board its first pass took 11.2 s in pieces of up to 342 ms and now takes 5.5 s with no piece over 23 ms. After a via move it re-checks in about 30 ms instead of 7.7 s. Return path and crosstalk are checked again after a refill and when a neighbouring net is edited.
- **DRC.** Manual DRC is a quarter to nearly half faster on the public boards we measured, with identical findings, and each online reply sends only the findings that changed. With 18,645 open findings, a frame that changes the hovered marker draws in under 1 ms instead of about 8 ms, and a pan frame at 4× zoom costs 2 ms instead of 6 ms.
- **Length tuning.** Committing an accordion on the 25,600-object board took 749 ms and now takes 66 ms. On 160,000 and 360,000 objects the commit used to crash the renderer and now takes about 0.4 s.
- **Repour All** on an imported board no longer redraws every object when the new copper arrives: that frame fell from about 2 s to 170–290 ms.
- **Memory.** Over 12 edits on a 71,760-object board, Design Insights allocated 1.3 GB instead of 7.8 GB, and copper turned into text for other readers fell from 1.4 GB to 28 MB.
- **Linux.** The desktop host loads its helpers when it needs them: its own startup code takes about 59 ms instead of 94 ms.

## Several projects in one window

- **Open alongside.** New Project, templates, Try the Demo, Recent projects and File › Open add a project next to the ones already open instead of asking to close them. Only the untouched empty starter is replaced.
- **Projects panel.** Each open project has its own tree. Click a project or one of its documents to switch, and close a background project from its menu. Quick Open lists the other open projects, and **Window › Next Project** and **Previous Project** switch between them.
- Each project keeps its own undo history, recovery draft, tabs, split, camera and selection. Switching back is warm: in our test a switch took about 4 ms.
- **Start Page.** A recent project shows at once that it is opening, and a second click does not open it again. On a 16-file Altium project the Start Page gave way to the import progress after 95 ms instead of 4.5 s, and the desktop apps no longer open a second window for a project that is already opening.

## Schematic

- **Authoring.** Dropping a two-pin part on a wire splits the wire. `M S` moves parts detached from their wires, diagonal wires keep their slope when dragged, and junctions are added after drags, rotations and pastes. **Place › Auto-Wire** draws a wire between two points, and **Smart Paste…** turns ports, sheet entries, net labels, off-sheet connectors and power ports into each other.
- **Properties** edits every schematic object kind, alone or in a multiple selection. The **Schematic List** can cover all sheets and gains columns such as Sheet, Net, Footprint and I/O Type. The **Parameter Manager…** edits the parameters of components, documents and the project in one table, with a preview of each change before it is applied in one undo step.
- **New objects.** Compile masks, blankets, placeable directives (net class, differential pair, rule and parameter set, carried to the board by ECO), signal harnesses and No ERC markers for chosen checks. Altium imports bring them in.
- **Hierarchy and channels.** A dialog lists the differences between sheet symbols and their child sheets in both directions and fixes them. Compiled channels show as tabs above the sheet, ports and off-sheet connectors show live zone references, and boards can be re-annotated by position, with per-channel designator overrides written back to the schematic.
- **ERC.** The connection matrix covers ports and sheet entries (16 × 16), and six checks are new: off-grid pins, unplaced gates, mismatched part parameters, duplicate pin numbers, unconnected sheet entries and malformed bus slices.
- **Grids and sheets.** Visible, snap and electrical grids are set separately, and ISO 7200 and custom title blocks are available.
- **Constraint Manager without a board.** A schematic-only project can set net classes, pairs and spacing before a PCB exists.
- **Simulation and parts.** The SPICE extension runs `.temp`, `.step`, Monte Carlo, `.noise`, `.four` and `.meas`, imports vendor models with a pin mapper and refuses encrypted models. Parts keep ranked alternative choices that the BOM and its optimiser use, and variants preview alternate values and 3D models on the canvas.

## PCB layout and routing

- **Slide a track.** Dragging one track segment slides it: its neighbours stretch to stay connected, and other copper is pushed or walked around by the routing conflict mode. Hold Alt when the drag starts for the old rigid move.
- **Route › Gloss Selected and Retrace Selected** for single-ended tracks. Retrace pushes neighbours in push and hug modes, and a finished route removes the old path it made redundant, across several pieces and through vias.
- **Route in Corridor** confines interactive routing to a room or a closed shape. While routing, press `5` to make the track follow the path of the pointer, and `Ctrl+Shift+G` cycles gloss effort.
- **Rooms** can be placed as rectangles or polygons, reshaped with Edit Room Vertices and deleted, and **Arrange Within Room** places their parts inside them. **Copy Room Formats** turns and mirrors the copy to fit each target room, with a rotation and Mirror choice per room.
- **Teardrops are rebuilt after an edit** with the settings they were made with, in the same undo step, instead of being deleted.
- **Internal planes** can be made in Waffle on Plane-type inner layers, with their own reliefs and a pullback from the board edge, and they round-trip Altium's pullback.
- **Copper and board shape.** A Polygon Pour flyout on the Active Bar, a pour cutout tool (`P Y`), board cutouts in the Board Shape editor, Slice, Combine and Subtract for polygons, plated and non-plated slot controls, and keepout checkboxes for tracks, vias, pours, SMD pads and through-hole pads.
- **Length tuning.** Tuned sections have resize handles on the canvas, fields in Properties, and Retune, Regenerate and Remove in the context menu.
- **Tool windows.** Board Shape, Panelize, Via Fencing, Component Classes, Update PCB / ECO, Signal Integrity, PDN Analyzer and Thermal Analysis can be docked, floated or torn off into a window of their own on macOS, Windows and Linux.

## Rules, DRC and constraints

- **New rules.** Same-net clearance, solder mask sliver, SMT to corner, SMT to plane, SMT neck-down, via count, acute angle, vias under SMD pads, and testpoint rules. Acute angle and vias under SMD share their checks with Design Insights and round-trip Altium rules.
- **Tools › Testpoint Manager…** shows testpoint coverage per net, assigns and clears testpoints and exports CSV.
- **DRC while you drag.** When you pause a drag, the markers it would cause show before you let go. **Run DRC on Net** checks one net from the context menu.
- **Shorts.** A Short-Circuit finding is marked where its two objects meet and names its pair of nets, an island of several nets reports one short per pair in contact, and choosing a short outlines its copper.
- **Rules Editor.** Each rule type can be switched on for online and batch checks separately, and scope queries have autocomplete and a live preview of what they match. A visual query builder works in the Rules Editor and the Query panel.
- **Constraint Manager** edits several cells at once, copies and pastes ranges, and gains Mask, Plane, Manufacturing, Return Path and Creepage sheets.

## High-speed, stackup and analysis

- **Stackup.** A material library with laminates, glass weaves, copper roughness and frequency-dependent dielectrics. The Layer Stack Manager's Impedance tab can use a 2D field solver and apply the solved widths, and a Backdrill Pairs table allows backdrilling from both sides.
- **Timing.** Via delay by via type, and relative delay rules between two scopes.
- **Return path while routing.** Voids, plane-split crossings, impedance jumps and missing stitching vias show as you route, with a one-click stitching via.
- **Signal integrity.** Differential IBIS models, eye diagrams, S-parameters with Touchstone export, TDR, pre-layout topologies and termination advice.
- **PDN and thermal.** Multi-stage PDN with series elements and current density, junction temperatures from package thermal resistances, and coupled electro-thermal iteration.
- **SPICE plots** have cursors and drag zoom.

## Outputs, 3D and Gerber

- **Fabrication.** IPC-D-356A bare-board test netlists, fabrication drawings with drill tables, a stackup cross-section and an impedance table, and a Title Block Editor. Pick-and-place uses true pad centroids and per-assembler rotation offsets.
- **ODB++** is on for everyone and exports rigid-flex boards. **IPC-2581** writes Revision C by default; Revision B can still be chosen.
- **PDF.** Exported schematics and boards can cross out parts not fitted in a variant, and Searchable text is a choice in Print and Output Jobs.
- **Gerber Viewer** opens Gerber and Excellon files and fabrication ZIPs from the Start Page, File › Open… or a drop, with no project open. It mirrors, draws negative films, switches between mm and mil, inspects and measures, and compares two sets.
- **3D.** Move, rotate and flip parts in the 3D view and snap them to STEP faces. Collision and enclosure checks use the real STEP geometry. Measurements snap to pads, holes, edges and model vertices, and inner copper layers and plated barrels are shown.

## Libraries, Altium and KiCad

- **Several footprints per component**, with a choice per placed part.
- **Lifecycle states** (draft, review, released, deprecated, obsolete) in every library. Obsolete parts cannot be placed; parts already placed keep working and are flagged.
- **Footprint editor.** Custom polygon pads, per-layer padstacks, slots, paste and mask windows, arcs, filled polygons, inner layers, several 3D bodies, and a live 2D and 3D preview.
- **Symbols.** SPICE and IBIS model bindings with pin mapping, alternate display modes, pin and part swap groups, and new drawing tools: polygon, rounded rectangle, ellipse, Bézier and pin arrays.
- **Export libraries.** **File › Export** writes Altium `.SchLib` and `.PcbLib` and KiCad 8 and 9 `.kicad_sym` and `.kicad_mod`.
- **Altium `.PcbDoc` export** keeps STEP bodies, custom pads, dimensions, via stacks and backdrills, component classes and internal planes.
- **Altium save-back** also writes added and deleted footprints and schematic components, rotations at any angle, schematic rotate and mirror, and pad edits.
- **Part swap groups** (`SWAPIDPART`) are imported and written back.

## Automation

- **Edit by query.** Edit commands that take `ids` or `designators` also take `where`, a Design Query, with the `document_id` it runs in. The result lists the objects it resolved to, and a selection that is empty, too large or not what `expect_count` says is refused.
- **`query` tool.** Design Query search and count under their own name, with the argument names the other tools use.
- **Clearer errors.** An unknown argument is answered with the names the tool accepts, and `list_commands` returns a compact listing by default.
- **Read-only sessions** can use the `drc`, `erc` and `via_stubs` aliases, and more inspection results carry `untrusted_design_text: true`.
- New commands for rooms, track slides, gloss and retrace, corner styles on any board outline, panels that mix V-score and routed gaps, net-wide DRC and the Testpoint Manager.

## Interface

- **Drag and drop** is on for everyone. It accepts more design and library files, sends a dropped PDF to the datasheet reader, and says which files Waffle can export but not open, such as `.pptx`.
- **Panels.** Every panel group has a tab strip, startup panels can be closed, a crowded strip shortens its tabs and lists the rest under a counted button, and a tab's × shows on hover.
- **Widgets menu.** The schematic Widgets menu is grouped into Notes & Canvas and Widgets, with icons and one-line descriptions. Canvas widgets, sticky notes, callouts and calculation cards have a new card look.
- **Colours.** Badges, counts, avatars and notices meet WCAG AA contrast in all 12 built-in themes, and imported themes are adjusted the same way.
- **Preferences › Adaptive.** Waffle learns how long you pause in drags and which tools and commands you use next, to time hover suggestions, prepare work before you need it and rank Quick Search. What it learns stays on this device, design rules always win, and it does no work while Waffle is idle. Each part can be switched off or cleared.
- The Active Bar's VDD button shows VDD above the bar, checkable menu items report their state to screen readers, and the Animations preview in Customise Waffle uses real editor controls.

## Waffle names throughout

The code behind the app now uses the Waffle name everywhere it said Atrium, and the app is laid out in four layers for the extension rework that follows.

- **Nothing you saved moves.** Preferences, layouts, key maps, themes, recent projects, recovery drafts, library folders and installed extensions keep the names they are stored under, so 0.8.4 finds everything 0.8.3 left.
- **Extensions and scripts** run unchanged. The API they receive is now called WaffleAPI v1, with the same version number and calls, and extension IDs, manifests and MCP tool names are unchanged. Code that reached the editor's internal `Atrium…` globals directly must use their `Waffle…` names.

## Fixes

- **Schematic.** Create child sheet is offered whenever the child sheet is missing, and multi-part placement continues only the package you started. The List, Quick Search, Design Query and the selection filter include text strings, text frames, notes, bus entries, No ERC markers and graphics. Hidden power pins imported from KiCad and EAGLE stay on their power net when a part is moved, rotated, mirrored, swapped, copied or deleted.
- **Cross-probing** works with multi-channel designators, compiled channel nets, power ports, ports and off-sheet connectors.
- **Routing.** Interactive, differential pair and bus routing check vias against design rules on every layer, keep pair offsets and breakouts clear of other copper, and roll back cleanly when a layer change fails. Staggered HDI microvias are offset and bridged on intermediate layers in every router and in fanout.
- **Resistor networks** in signals, length tuning, xSignals and Altium export pair only the pins that face each other.
- **Negative planes.** Return-path stitching, impedance checks and via fencing find the net of a Plane layer, and an unassigned plane no longer asks for stitching vias.
- **Imports.** Rotated Altium symbols no longer get their own copy, KiCad `power_out` pins survive a round trip, and EAGLE import joins unwired supply pins to their net.
- **From 0.8.3 testing.** Quick Search keycaps line up and Documents results have a preview, only one menu row is highlighted, field references such as `="Voltage Rating"` show their value, part text can be dragged with one press, and the touch modifier bar hides when idle.
- **GPU view.** Slotted drills are drawn as slots, and the GPU renderer starts within a few seconds even when the page never goes idle.
- **Messages.** A failed check's status wraps in a narrow panel and clears when the check recovers.
- **Poured copper.** The board view no longer stops repainting when a pour's live preview appears or hides without new copper (a bug since 0.8.3).
- **Units.** A change of units brings every readout up to date.
- **Chosen footprints.** Thermal analysis, via stubs, the 3D layers and the annular ring check use a part's chosen footprint, and a part's own Fitted or DNP setting overrides its definition's.
- The footprint wizard refuses a preset that is not in the family asked for, instead of making another package.

## Changed behaviour

- **Files saved by 0.8.4.** Projects stay in native format 2.0, and every 0.8.x project opens in 0.8.4. Releases are forward-only: a project that uses something new in 0.8.4, such as compile masks, blankets, directives, signal harnesses, relative delay rules, several footprints on one component or ranked part choices, needs 0.8.4 to open in full. Open such a project in 0.8.3 only to read it.
- **Library folders** use a new index version. After 0.8.4 has scanned a folder, 0.8.3 reports that its index was saved by a newer version of Waffle.
- **Opening a project** adds it beside the open projects instead of replacing them. Close a project from its menu in the Projects panel.
- **Importing a design** opens only the Import Report; documents open when you choose them. A saved Default layout puts Components back beside Properties.
- **Dragging a single track** slides it. Hold Alt for the old rigid move. Arc tracks, differential pairs and meanders still move rigidly.
- **Annotation** follows the Complete Existing Packages choice exactly. With the default, None, an unannotated gate starts a new package (`U1A` and `U?` become `U1A, U2A`, not `U1A, U1B`); Project completes packages across sheets.
- **EAGLE export** writes repeated pin names as `NAME@n` and writes a power pin that is not on the net of its name as passive.
- **Teardrops** are no longer added to arc tracks, and the MCP style `"line"` makes straight teardrops.
- **Rooms.** Move Room picks a room, follows the pointer and places it on a click. Auto Route Room on a bound room routes only its members.
- **Short-Circuit** reports one finding per pair of nets in contact, so a board can show more shorts than before. A waiver saved for an island's short still covers them.
- **DRC without its worker.** If the board worker cannot start, Run DRC fails with a message and Online DRC shows DRC unavailable, instead of checking on the editor thread.
- **IPC-2581** exports Revision C unless Revision B is chosen.
- **Obsolete parts** cannot be placed from any library, palette or command.
- **Widgets flyout.** Heading, Checklist, Review checklist, Text, Note, Equation, Calculator and Bode plot left the flyout. They are still in Quick Search and Place, and existing ones are kept.
- **Theme colours.** Status tints are lighter, and some danger, warning and info colours changed slightly in every theme. Imported and custom themes are adjusted to meet the same contrast.
- **Adaptive learning** is on by default. Turn it off in Preferences › Adaptive.
- **MCP.** `list_commands` without a command returns the compact listing; pass `detail: "full"` for every schema. `where` needs `document_id`, and `footprint_wizard` and `create_footprint` refuse an unknown preset.

## Known issues

- A very large Altium board (tens of megabytes) may still exceed the headless importer's memory limit, and a project imported from one may not reopen in the browser build because its import report exceeds the reader's limit.
- On a 71,760-object board with live pours, the browser page was ended for memory in about one session in four, and the first edit after loading takes about 8 s to reach exact copper.
- Changes outside the board's objects, such as the outline or tuning targets, still make Online DRC check the whole board.
- Large boards still miss the 8 ms per-frame target for dense-board gestures under heavy CPU load.
- With Online DRC on and thousands of open findings on a board, corrected copper next to an edit can take about 80 ms to appear instead of under 50 ms.
- The GPU view draws lettering, small pad captions and the edges of copper openings slightly differently from the 2D view.
- Corner styles on non-rectangular outlines and panels that mix V-score and routed gaps are available through MCP and headless commands only; the Board Shape and Panelize dialogs do not offer them yet.
- When the app gets no idle time, for example in a window that draws no frames, an open board can wake the processor one to two times a second for a few seconds after it opens or after an edit. Online Short-Circuit and Design Insights finish their background passes in small slices.
- On a dense board with thousands of un-routed net findings, publishing the Problems list can hold the editor for about 30 ms.
- Physical pen input, foreground 120 Hz Mac input and same-network live sessions hosted on Windows remain unverified.

[0.8.3 release notes](../../../releases/tag/v0.8.3)
