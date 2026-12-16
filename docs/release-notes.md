# Waffle EDA 0.8.6 · Butter

Butter 0.8.6 is a fixes release. The 0.8.x line has been in a feature freeze since 13 December, so it adds one MCP command and no other features: it fixes problems reported by closed-beta testers on 0.8.5 or found by reviewing the code, and moves duplicated code onto one owner, which changes results in places listed under Changed behaviour. Among the fixes are pours that covered pads on mirrored parts and clockwise custom pads, a cross-probing stall introduced in 0.8.4, project menus that did nothing after an edit, and rule priority for Parallel Segment, Return Path Vias and Relative Delay. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.5. Releases are forward-only: every 0.8.x project opens in 0.8.6, but a project saved by 0.8.6 is not guaranteed to open in full in 0.8.5 (see Changed behaviour).

## Install

- **macOS 13 or later, Apple silicon or Intel.** Open `Waffle-0.8.6.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.5, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch. macOS 12 is no longer supported.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.6-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.6_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## Automation

- **Sheet size over MCP.** `run_command sheet_setup` sets or reads a schematic sheet's size and orientation, with the 28 sizes the Properties panel offers, `none` for an infinite sheet and, for a sheet that keeps its imported frame, `source`. `add_document` takes the same `size` and `orientation`, and scripts set them with `tx.setDocument(doc, {sheet})`. `list_commands` with `action` says why an editor action has no headless command.

## Fixes

- **Pours covering pads.** A pour filled the middle of a custom pad drawn clockwise, and of any non-rectangular pad on a mirrored (bottom-side) part, leaving a short to the pour's net that DRC reported as a pour clearance of 0 mm; same-net pads of those shapes lost their thermal gap. Pours now clear these pads. Boards saved by earlier builds keep the old fill until the pour is refilled; DRC reports the affected pads meanwhile.
- **Cross-probing stall.** Probing a net from the board to the schematic compiled the whole design on the editor thread, holding the editor on large designs: a regression in 0.8.4.
- **Project menus.** Right after Add Existing, an undo or a redo, a project's right-click, **+** and **…** menus in the Projects panel sometimes did not open, and a menu left open across such a change did nothing.
- **From the closed beta (0.8.5 on Windows, driven through MCP).**
  - Parts placed through MCP, or changed in the project folder by another program, were not drawn until the Library tab was opened, and Print and Export PDF left them out.
  - In a session that had only opened a folder project, changes to the project file made outside Waffle, such as new library members, MCP `rename_project` or a Git pull, were dropped.
  - **Boards sharing sheets.** With two boards in a project, ERC warned that each part of one board was missing from the other. Update PCB now stores on the board the sheets it was run for, and ERC, Sync status, Problems, the BOM and netlists read them.
  - Documents removed outside Waffle opened one dialog per document on every folder event, until the window was nearly black. A new project stayed "Untitled" after its first Save; it now takes its folder's name.
  - MCP refused valid `add_items` calls, gave refusals that did not say what to fix, and reported a pass on a document of the wrong kind (see Changed behaviour).
  - **MCP on Windows.** `list_extensions` and extension commands failed. The likely cause was that the extension host started without the system variables Node needs on Windows; it now gets `SYSTEMROOT`, `SYSTEMDRIVE` and `WINDIR` and nothing else. This is expected to fix the report but could not be tested on Windows.
- **Keep-outs.** Auto placement and Place Support Components ignored keep-outs drawn inside footprints, which DRC reports, and Place Support Components read no keep-outs at all; both now keep parts out of them. Via fences and stitching could put vias inside a via-only keep-out.
- **Rule priority.** A lower-priority Return Path Vias rule could flag a via a higher one passed, and a Relative Delay rule whose reference matched nothing kept the rule below it from checking its nets. Both now follow priority, as Altium does.
- **DRC checks.** Current Capacity could reuse currents from before an edit and under-report a track; 3D Component Clearance ignored rules after the 30th; Silk To Solder Mask missed silk over a mirrored part's custom pad or inside a filled non-convex shape; online DRC kept stale results for board text showing another part's field. Some boards now show new findings.
- **Pin swap** on a footprint that repeats a pad number left a short on the second pad.
- **Alternate footprints.** For a part on an alternate footprint, pours, routing, length tuning, Measure, the keep-out check, design queries, several exports and MCP read the default footprint.
- **Schematic wires.** A straight-through point inside a wire joined a wire crossing it there, which could short two nets after a rotation and in KiCad schematic export. Rotating or mirroring a part already on a wire split the net.
- **History and second windows.** Switching to a History branch left the editor unusable, and the first Rubber Stamp, Paste Special or Paste Array of a session did nothing. In a second window on the same project, each refresh ended the tool in hand and closed several panels.
- **Imports.** Altium logo pours whose outline closes on itself could flood far outside their outline after a repour, or leave other pours empty. KiCad and EAGLE arcs and Béziers were flattened into polylines.
- **Exports and fabrication output.** Schematic exports and netlists connected objects inside compile masks. KiCad 10 could not convert most Altium `.PcbLib` files Waffle exported; they now use Altium's record layouts but have not yet been opened in Altium Designer. KiCad, Altium and EasyEDA exports wrote a mirrored footprint saved by an older release unmirrored. The Gerber Viewer let a flash's hole erase copper beneath it and dropped routed Excellon arcs.
- **Folder projects on Windows and Linux.** Reopening after an interrupted save and an outside edit failed instead of offering conflict review, Windows could save paths macOS and Linux refuse, and Linux left some requests unanswered. Tested on a Mac only, not on Windows or Linux machines.
- **Slowdowns from 0.8.5** in Preferences search and Route Suggestions are fixed.
- **Analysis.** The signal-integrity extension read `100N` as 100 F, and MCP `propose_planes` sized plane necks with IPC-2221 instead of IPC-2152.
- The Create Git branch dialog's buttons were invisible.

## Changed behaviour

- **macOS 13.** The app needs macOS 13 or later and no longer starts on macOS 12.
- **Files saved by 0.8.6.** Projects stay in native format 2.0, and every 0.8.x project opens in 0.8.6. Releases are forward-only: junctions the editor places are saved with an automatic mark, and a board updated from chosen sheets stores them. 0.8.4 and 0.8.5 keep the mark but treat those junctions as manual and never remove them, and 0.8.5 does not use a board's stored sheets. Open such a project in 0.8.5 only to read it.
- **Junctions.** Dots the editor places are removed when their wires no longer need them, also after a paste, channel copy, undo or reload; dots you place, and every junction saved by an earlier release or imported, stay. A moved or pasted automatic dot stays, as a manual one, only where removing it would split a net. Placing a junction on an automatic one makes it manual instead of refusing. A wire an edit touches gets a dot where it passes over a pin end, power port, port, off-sheet connector or sheet or harness entry, as in Altium, and Split Wire works there; nets do not change.
- **Update PCB.** The dialog opens on the sheets the board was last updated from, and **All schematics** with Execute clears them. Once one board stores sheets, the other boards stop expecting its parts. Where other boards store sheets, **All schematics** compares the sheets they do not claim, and choosing a parent sheet includes its child sheets.
- **Parallel Segment** takes the highest-priority rule whose scopes match, and that rule's layer setting decides whether a pair is checked. As with Return Path Vias and Relative Delay, results change only where two rules overlap.
- **Keep-outs.** A keep-out restricted to vias no longer blocks tracks, meanders, fan-out tracks or the clean-up after autorouting, and one restricted to tracks no longer blocks vias. Length tuning succeeds beside a via-only keep-out where it reported no room. Place Support Components may report parts as far or without room more often.
- **Routing.** Router budgets count work, not elapsed time, so a move gives the same route on any machine. A real-time limit of 0.2 s for a preview and 2 s for a committed action remains; when it stops a route the status line says "Stopped at the time limit". Dragging a part with push or hug no longer re-routes through its own pads of other nets, so some drops route fewer connections. Above seven pins the pin-swap optimiser starts from the shortest assignment, so some results are shorter.
- **Net names.** Nets named only by a power port, port or off-sheet connector appear wherever a net label's would. In design queries `net.name` reads the compiled net name, `text` also matches labels, and bus labels and bus ports are no longer nets. A view of a repeated sheet shows the names of the sheet instance it shows.
- **Footprint wizard.** Through-hole lands on staggered and circular layouts are sized from the real gap to the nearest land, so SPGA-145 staggered, TO-18 and TO-5 get 0.75 mm holes and 1.25 mm lands. The footprint check no longer reports diagonal round pads as too close when only their boxes are.
- **Altium sheets.** An imported sheet's electrical grid is the file's value (1.016 mm for Altium's default) instead of 9 pixels at any zoom, and a grid switch the file leaves out reads as off, as Altium writes it. Altium `.SchDoc` export writes the sheet's own grids.
- **Imports and exports.** Repouring an imported Altium board with self-closing pours gives different copper, and a pour that loses unreadable vertices is marked approximated. Projects imported from KiCad or EAGLE are slightly larger because curves are kept exact. IDX header times end in `Z` (UTC). Footprint texts in an exported `.PcbLib` are anchored at their justification point. A saved project's revision outputs go to a folder named after the project file, as MCP already did.
- **Gerber Viewer.** A flash whose hole does not fit inside its aperture is not drawn and is reported, and hovering inside a hole reports what is beneath it.
- **Folder projects.** Sheets removed outside Waffle close with one notice, or, with unsaved edits, raise one **Documents removed** dialog; files gone but still listed raise one **Documents missing** dialog with **Restore Saved Copies**. Only the topmost dialog dims the window. On Linux, opening a project while another program is saving it is refused, as on macOS and Windows. Windows refuses a drive root or a non-portable folder name, such as one ending in a dot, for a new project, and macOS refuses a name ending in a dot. Projects already saved as "Untitled" are not renamed when opened. An extension allowed **Always** to edit an unsaved project asks again once the project is saved to a folder.
- **Print and PDF** of a folder project wait until the documents they draw are loaded, and a whole-project PDF names an unreadable file and stops instead of leaving it out.
- **MCP.**
  - About 45 tools state which arguments they need in their description ("Needs x and y, or at.") and refuse a call that gives none ("arguments needs x and y, or at; it received text."). Published schemas no longer carry a top-level `oneOf`, `anyOf` or `allOf`, which some clients refuse; `calculate` had one since 0.8.0.
  - Refusals quote the value received and say what is accepted, for example "arguments.limit is 501, out of range (0 to 500)."; a refused `add_items` batch names the item, its kind and the field. A command given no `document_id` in a project without a document of the kind it needs is refused instead of acting on the first document.
  - Nine check results, among them `check`, `dfm_check` and `list_insights`, return `examined`: the documents, checks and objects looked at. `check`, `run_drc`, `dfm_check` and `stress_check` refuse a filter that names nothing, and `run_erc`, `check`, `list_fab_presets`, `list_insights`, `list_notebook` and `round_trip_report` refuse an unknown document or one of the wrong kind, instead of reporting a pass.
  - `add_items` builds a part as `place_part` does, with angle 0, a link and pin nets, and gives a power port the glyph its net name calls for. `add_power_port` draws AGND with the signal-ground symbol, EARTH with the earth symbol and -12V with an arrow, as the editor does.
  - Component lookups take a designator as well as an ID. `library_import` with `components` reports totals for the chosen parts, with the whole files under `scanned`.
  - `rotate`, `mirror`, `edit_components`, `place_part` and `place_generic_part` cut a wire a pin newly lands on only with `split_wire: true`.
  - `update_pcb` takes one sheet or a list in `scope` and returns `stored_scope`. `read_netlist` returns `scope` and `sheets`. `list_nets` and `list_items` with `net` count nets named by power ports, ports and off-sheet connectors.
  - `run_erc`'s `document_id` filters by schematic sheet and refuses a board. `constraints` and `export_netlist` accept a schematic. `place_generic_part` no longer declares `part_id`, `si_analysis` reports `stats.context_ms` instead of `stats.context`, and `run_erc` and `variant_bom` return `next_offset` when they cut a list.
  - `time_limit_ms` on the routing tools is an effort budget, and a call is also stopped in real time at ten times that value.

## Known issues

- Batch DRC does not check text on a copper layer for copper clearance, so copper text can short two nets without a finding.
- Probing a part or pin from the board to the schematic still compiles the design on the editor thread.
- Some boards exported to KiCad do not open in KiCad 10.
- The Gerber Viewer's GPU view still draws holes in flashes the old way.
- The MCP fix for Windows and the Windows and Linux folder fixes have not been run on Windows or Linux machines.
- A very large Altium board (tens of megabytes) may still exceed the headless importer's memory limit, and a project imported from one may not reopen in the browser build because its import report exceeds the reader's limit.
- Corner styles on non-rectangular outlines and panels that mix V-score and routed gaps are available through MCP and headless commands only; the Board Shape and Panelize dialogs do not offer them yet.
- Physical pen input, foreground 120 Hz Mac input and same-network live sessions hosted on Windows remain unverified.

[0.8.5 release notes](../../../releases/tag/v0.8.5)
