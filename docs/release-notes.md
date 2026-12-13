# Waffle EDA 0.8.5 · Butter

Butter 0.8.5 repeats a circuit as channels on one schematic sheet, accepts the Design Query Language in every box that filters objects, and redesigns the status bar. Over MCP, AI assistants can now inspect Altium, KiCad, EAGLE and EasyEDA designs without saving them as Waffle projects first, and copy a critical layout block from one project into another. It also fixes problems reported on 0.8.4: MCP failing to start on Windows, trackpad clicks on macOS treated as touch, wire and junction errors when dragging schematic parts, and projects marked unsaved when nothing in them had changed. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.4. Releases are forward-only: every 0.8.x project opens in 0.8.5, but a project saved by 0.8.5 is not guaranteed to open in full in 0.8.4 (see Changed behaviour).

## Install

- **macOS 12 or later, Apple silicon or Intel.** Open `Waffle-0.8.5.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.4, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.5-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.5_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## Channels on one sheet

- **Repeat a circuit in place.** Select some objects, a frame or a dragged region and repeat it *N* times in a row, a column or a grid on the same sheet, with a live preview. Choose per net whether it is copied into each channel or shared, how designators are numbered (suffix or sequence), and whether each channel gets a room frame.
- **Channel 1 is the master.** Edits to it reach the other channels as you make them. A change made inside another channel is kept as that channel's override, with **Reset to Master** and **Push to All**. A channel can be unlinked and linked again, and the number of channels can be changed later.
- **Stacked view.** Collapse channels 2 to *N* into a 45° stack behind channel 1 with a count badge. Hidden channels cannot be picked, and their ERC, cross-check and Design Insights markers are hidden with them.
- **On the board.** Update PCB / ECO can make a room per channel and carries the channel of each part, and **Copy Room Formats…** works with channels made this way.

## Design Query everywhere

- **Every filter box takes a query.** The Filter panel, Navigator, the PCB and Schematic Lists, Nets, Signals, Component Classes, the Constraint Manager, the Testpoint Manager, Length Tuning, Assembly Variants, the Parameter Manager, ECO, the BOM, Board Connectivity, Sheet Overview, link and class pickers and macro conditions accept the full Design Query Language, with completion of the project's own names. Ordinary text such as `!RESET`, `GND`, `R1=10K` or `100nF` still matches as plain text; start with `=` or `?` to force a query.
- **Query linter.** The Query panel, the Filter panel and a rule's custom scope point out syntax errors, contradictions such as a width that must be both below 0.1 mm and above 0.2 mm, `X and not X`, duplicate clauses, scopes that would edit too much, and names that are not in the project, with a suggestion of what you may have meant.
- **Field names in text.** Type `C1.` (or `sheet.` or `project.`) in a note, a calculation, a table cell, a schematic text frame or PCB text to pick one of that part's fields. The text shows the field's current value on the schematic, on the board and in Gerber and KiCad output. File names, email addresses, paths, `${VAR}`, LaTeX and pin numbers such as `U1.1` are left alone.

## Status bar

- **Redesigned.** The bar is 24 px tall, its text sits on one baseline, and its items are grouped: coordinates, grid and snap, and the tool and status message on the left; Problems, the project (Git branch, variant and revision) and zoom on the right. Status dots share one size and colour scheme.
- **Zoom presets.** Click the zoom value for 50%, 100%, 200%, 400%, 800%, Fit Document, Fit All Objects and Zoom to Selection.
- **Customise it.** Right-click the bar to show or hide its items, or open **Preferences › Toolbars › Status Bar** (also **View › Customise Status Bar…**) to hide, show and reorder them and reset the bar.
- **Layer bar.** When the PCB layer tabs do not fit, their edges fade, and the mouse wheel scrolls them sideways.

## Automation

- **Foreign designs over MCP.** Bind an Altium `.PrjPcb`, `.PcbDoc` or `.SchDoc`, a KiCad `.kicad_pro` or `.kicad_pcb`, an EAGLE `.brd` or an EasyEDA `.epro` directly, and summarise, query, inspect, run DRC, ERC, signal integrity, PDN and impedance checks, compare and render it without saving it as a Waffle project. Companion files in the project folder are found automatically. `round_trip_report` says what would be kept, converted or lost, and which operations are safe to export back.
- **Workspaces.** `--workspace-root` serves several projects, listed by `list_workspace_projects` and opened by `open_project`. The server follows the client's `roots/list`, `--trust` sets one of four levels from `read-only` to `full`, and three guided prompts cover auditing a foreign board, checking round-trip safety and moving an evaluation-kit block.
- **Move a layout block between projects.** `extract_layout_block` takes a block by components, sheet, query, room or region, from this project or another in the workspace. `transplant_layout_block` places it in the target board, binding to existing footprints after checking pads, mounting and pinout, or adding new ones with an optional schematic sub-sheet. It carries pours, cutouts, local rules and stack-up, maps layers, keeps rule and pair names unique, wraps the copper in a locked room, repours and runs stack-up, impedance, SI, IPC-2152 and DRC checks. The editor shows the result in **Review proposal**. Blocks are saved in the new `waffle-block` version 2; version 1 blocks still open.
- **`query` tool.** It now does every Design Query operation: search, count, plan, rule applicability, lint and saved queries, also inside `pipeline`.
- **PNG renders.** `render` takes `format: "png"`, and with `inline: true` returns the image directly to the assistant without writing a file, also in read-only and foreign-design sessions.
- **Authoring.** `create_footprint` names the field it refuses, `propose_planes` takes a region and keepouts, and `multi_route` accepts `{component, pad}` ends and checks their nets.

## Fixes

- **MCP on Windows.** The server failed to start on Windows 11 with "Unable to read project or complete the request" and no tools, because its replies were not written as UTF-8. MCP, the Git and archive helpers and the Windows host now use UTF-8 throughout, child processes open no console windows, and the setup snippets quote Windows paths correctly.
- **Trackpad and Magic Mouse on macOS.** Clicks were sometimes taken for touch, which opened touch menus and made tabs flash. Real touch is still recognised.
- **Dragging schematic parts.** Stretching a wire across a contact and back no longer pins or freezes it. Collinear wires no longer get stray junction dots, junctions left with fewer than three wires are removed along the wires you touched, and a wire folded back on itself collapses cleanly. Dropping a part onto a wire no longer shorts nets, and the same wire splitting now happens when moving, nudging and resizing. Wires moving with the selection no longer move twice when snapping to guides.
- **Unsaved changes.** Opening an imported Altium project, opening its PCB tab or closing an untouched tab no longer marks the project unsaved or asks to save. Opening a project over the empty starter leaves no Undo step back to the starter, and changes the editor works out for itself, such as poured copper, no longer mark a clean project unsaved.
- **Saving folders.** In a `.waffle` folder project, Place Generic Part then Save no longer drops the part's definition.
- **Collaboration.** A guest's copy is autosaved without being marked unsaved, and is marked unsaved when the host ends the session, as the notice says.
- **Canvas cursor.** One owner sets the canvas cursor, so the Pan cursor no longer flickers on the PCB, Lasso and Annotate keep their crosshair under the Pan tool, and in split view only the active pane shows the tool's cursor.
- **Schematic snapping.** Every way of moving or placing a schematic object follows the sheet's Snap setting, including paste, drops from libraries and palettes, touch and channels.
- **Closing tabs.** Backspace and Delete close a focused tab in every tab strip, and the × tooltip no longer shows a key that only works on a focused tab.
- **Interface.** Native drop-down menus show one chevron and centre their text, and Preferences sidebar labels no longer cut off descenders, as in "Display and Energy".

## Changed behaviour

- **Files saved by 0.8.5.** Projects stay in native format 2.0, and every 0.8.x project opens in 0.8.5. Releases are forward-only: a project that uses something new in 0.8.5, such as channels on one sheet, needs 0.8.5 to open in full. Open such a project in 0.8.4 only to read it. Layout blocks are saved as `waffle-block` version 2.
- **Schematic grid.** `G` cycles 10, 50 and 100 mil, as in Altium. The visible grid follows the snap grid unless a sheet sets its own, so native sheets on the default 50 mil grid now draw 50 mil lines instead of 100 mil. Imported sheets keep their own drawing grid. In Properties, a blank Visible grid means Match snap grid.
- **ERC off-grid** checks against the sheet's current snap grid, as Altium does, so a sheet on a 100 mil grid now reports objects 50 mil off it.
- **MCP.** `list_components`, `list_items`, `list_library`, `list_source_rules`, `list_rules`, `net_lengths` and `run_command(command="select")` no longer take a `query` substring; use the `query` tool or `where`. A `snap` argument left out follows the sheet's Snap setting, and `place_generic_part` uses the sheet's grid instead of a fixed 2.54 mm. The setup snippet on the Welcome screen now starts the server with `--read-only`.
- **Filter boxes** treat text as a Design Query when it reads as one. Start with `=` or `?` to force a query.

## Known issues

- A very large Altium board (tens of megabytes) may still exceed the headless importer's memory limit, and a project imported from one may not reopen in the browser build because its import report exceeds the reader's limit.
- On a 71,760-object board with live pours, the browser page was ended for memory in about one session in four, and the first edit after loading takes about 8 s to reach exact copper.
- Changes outside the board's objects, such as the outline or tuning targets, still make Online DRC check the whole board.
- Large boards still miss the 8 ms per-frame target for dense-board gestures under heavy CPU load.
- The GPU view draws lettering, small pad captions and the edges of copper openings slightly differently from the 2D view.
- Corner styles on non-rectangular outlines and panels that mix V-score and routed gaps are available through MCP and headless commands only; the Board Shape and Panelize dialogs do not offer them yet.
- When the app gets no idle time, for example in a window that draws no frames, an open board can wake the processor one to two times a second for a few seconds after it opens or after an edit.
- Physical pen input, foreground 120 Hz Mac input and same-network live sessions hosted on Windows remain unverified.

[0.8.4 release notes](../../../releases/tag/v0.8.4)
