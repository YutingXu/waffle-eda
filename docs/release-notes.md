# Waffle EDA 0.8.9 · Butter

This update takes flex and rigid-flex boards much further, reads KiCad 10 and Altium projects more closely, makes releases in the background, and fixes copper in fabrication outputs, pours, saving, undo and work in several windows. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.8.

## Install

- **macOS 13 or later, Apple silicon or Intel.** Open `Waffle-0.8.9.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.8, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.9-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.9_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## New

- **Flex and rigid-flex boards.** The Layer stack manager can mark the whole board as **Flex**, and **Use flex layers** gives it coverlay and polyimide. **Design › Board planning** adds stiffeners to the regions and bend lines, and they reach the checks, 3D, STEP and the fabrication files. **Design › Apply fab profile…** has JLCPCB presets for 2- and 4-layer flexible boards.
- **KiCad 10 projects.** Design variants, repeated nested sheets, custom rules and net classes, stored zone fills, zones on silkscreen and other layers, and pad clearances are read as KiCad 10 means them. **KiCad project (.zip)** writes them back, except design variants. Exported boards with chamfered pads open in KiCad 10.
- **Altium projects.** Signal harnesses, blankets, via and pad stacks and exact texts of binary files are read, objects on Mechanical 17 to 32 keep their layer, and more design rules are converted. Import a project again to gain this.
- **Background releases.** Release runs its checks and files in the background, with a progress bar and **Cancel**. The temperature map, the PDN analyser and the current capacity check do the same.
- **Waivers for one pad.** A waiver covers the problem at one pad, not every pad of the part. **Apply to** in the Waive dialog can waive all problems of that rule at the part at once.
- **Recovery.** **File › Recover…** also lists unsaved changes in project folders. After a crash of the editor, the Windows and Linux apps now offer **Restart Editor**, as the Mac app does.

## Fixes

- **Copper in outputs.** Films hold all the copper the board has. Copper could be missing where pours of one net overlap, and at long pads no wider than their hole. **If you made films with an earlier version from such a board, or after moving objects with live pours off, make them again and compare them before you order.**
- **EAGLE and EasyEDA exports** name the copper they cannot write, and leave shelved pours out. A pour cutout no longer becomes copper in EasyEDA.
- **Out-of-date pours.** A pour no longer passes for current after a move on a coarse grid with live pours off, after a three-file merge or after a restore from History. Live refill no longer stops, or repeats without end.
- **What copper keeps clear of.** Pours clear the real lettering of copper text. Pours, the routers and length tuning clear the hole of a pad drilled on one layer, slots along their whole length, and plated holes without a land. A rule about the area near a part holds from the moment the board opens.
- **Saving.** On macOS and Linux, Save As and the first save of a new project no longer fail when the project holds an image or a stored revision, and projects with saved queries, links or slides accept changes to settings. A project folder goes on working after its background process fails.
- **Undo and large boards.** Undo brings back exactly what was recorded, and large projects keep more than one step. Live checks and pours use less memory on large boards.
- **DRC.** The check now also covers poured copper against other pours and the board edge, and imported copper that belongs to no pour, and reports shorts through poured copper. The online check agrees with the full check about copper text near an edit. Imported Altium boards no longer report false differential pair and width findings from 13 nm of rounding; boards from Altium text files need a new import for this.
- **MCAD models.** Solder balls are round, more curved faces are drawn, and a damaged STEP file can no longer keep the reader busy without end. A second IDX file keeps the proposals still waiting.
- **Imports and exports.** One that loses its background worker starts again by itself, and **Cancel** ends only its own work. If the design changes while an export runs, nothing is written and the dialog says so.
- **Boards and variants in outputs.** A job that names a board now leaves out the other boards’ drawings and ERC findings, as it already did with their parts. An output warns when the active variant no longer exists.
- **Several windows.** Dialogs, drags and most tools go on after an edit in another window or a change on disk, unless it changed the very thing they work on. Shortcuts, units, the selection filter and nearly all settings are the same in every window. A command that needs a board or sheet not opened yet reads it first. Rules, Print and the exports work from a detached window.
- **Typing.** What you type in a panel or dialog stays when the design refreshes, and Tab in Properties keeps the keyboard there. Enter and Escape that belong to a Japanese or Chinese input method no longer close dialogs.
- **Schematic.** Resizing a sheet symbol or harness connector takes its buses and harnesses along.
- **SPICE.** Vendor models can be imported, and values typed in the Simulation panel stay.
- **Length tuning.** A meander can still be retuned or removed after one end of its track moves.
- **3D view and drawings.** Enter works in the Standoff field, and Move and Snap face work by touch. Isometric drawings hide the surfaces behind others.
- **Bends that fold down** keep their direction after a project is saved and opened again; 0.8.8 turned them into a half turn up. Check the angle of bends you made in 0.8.8.
- **Small windows and units.** Dialogs keep their buttons in reach down to 770 × 500. Fields, readouts, DRC messages and the notes on imported Altium rules show mil on a mil board.
- **Desktop apps.** Every export can be saved, DXF, IPC-2581 and netlists among them. Netlists, stackups, STEP changes, IBIS models and saved project ZIPs can be chosen for import. On Linux, the mouse’s thumb buttons step through the views instead of acting as a left click.

## Changed behaviour

- **Move and drag.** M M and M S leave tracks and wires behind; M D takes them along. On a board seen from below, rotate and align follow the screen.
- **Keys.** The KiCad-like set follows KiCad 10, so many keys differ: F1 zooms in, for example. In the Altium-style set, 1 and 2 now change the mitre during length tuning, and `,` and `.` the amplitude. Keys you set yourself are kept.
- **Waivers.** Earlier waivers still cover every pad they covered, but a waiver of a flex check that stood for several problems has to be given again. Renumbering a pad makes its problem new, and some fab findings that were left out can appear.
- **Pours.** Some pours read out of date once and need a refill, among them those near the board edge or an unplated pad. A pour with its own clearance now keeps the rule’s hole clearance at every hole, also at unplated ones. When a rule cannot be answered, the pour stops and names it, and outputs refuse; it used to take a default gap.
- **KiCad imports.** In projects imported from now on, a zone’s own clearance is the least its pour keeps, so a larger rule applies, and a net class’s track width is the preferred one, not the minimum.
- **Checks can report more.** A board that passed the release check can now fail it, as poured copper is checked. Current capacity counts all rails that share a track, so boards that passed can now fail. Pours without a net are checked for clearance.
- **Altium boards.** A length may miss its limit by up to 50 nm without a finding, as Altium rounds rules and copper differently. Pairs follow the pair rule, not the width rule, and Waffle’s default rules no longer judge what the board has no rule for.
- **Releases.** You can go on working while a release runs, but an edit still refuses it. A reason to release anyway holds only for the problems it was given for. **File › Release** asks you to check again if a 3D model, the day or the language has changed since the checks; **Board revisions** checks again by itself.
- **Detached windows.** Commands for the whole project, such as Annotate, ERC, BOM, Print, the exports and Release, bring the main window to the front and run there.
- **Markers and pins.** The first click or drag takes the object under a marker, comment pin or label. A second click opens the marker; a finger’s tap opens it at once. With a drawing tool in hand, a click on a channel’s label now goes to the tool.
- **Wire ends.** A typed position that would short a two-pin part is refused with the reason. Dragging the end there still works.
- **Autosave** keeps a draft every 30 seconds by default instead of every 5 minutes. Large projects can wait longer.
- **Bends.** The bent strip now allows for half the board’s thickness as well as the inside radius, so bends made in 0.8.8 can take more room.
- **Live sessions** end for everyone when the shared draft changes, and guests keep an unsaved copy.
- **Scripts and extensions.**
  - Once another project or draft is open, calls do nothing: edits return `stale`, the others `false`. A plan that waited in a detached window while the design changed also returns `stale`.
  - `api.pour()` and `api.planes()` pour by the project’s rules and report what failed or waits.
- **MCP.** `flex_setup` is a new command for `run_command`, and `waive` takes `violation_keys`. A name shared by a sheet and a board is refused as ambiguous. A pipeline ends at a pour that was not filled.
- **Going back to 0.8.8.** Save your projects first, as 0.8.8 cannot restore every draft kept by 0.8.9. It opens projects saved by 0.8.9 and keeps their new fields, but:
  - On a board with JLCPCB’s flex design rules it refuses any change to the rules.
  - Saving its Layer stack manager drops stiffeners and other flex data, and turns bends that fold down into a half turn up.
  - It refills imported KiCad zones with their own clearance alone.
  - It does not apply new waivers for one pad or of flex checks.

## Known issues

- **Install update is not switched on.** Help › Check for updates… says this build has no release feed, so get new versions from the releases page.
- DRC does not check poured copper against copper text, and does not report near misses at a plated hole without a land. It reports a track across an unplated hole only when the Clearance rule sets a clearance to holes.
- Online DRC can still miss a few findings after an edit, or keep some that are fixed, for example for Parallel Segment, SMD To Corner and Return Path Vias. Run a full check before making outputs.
- In Gerber and ODB++, a cut-out that lies inside another cut-out of the same region is filled with ink or copper. Check imported logos in the films.
- A KiCad import gives vias and pads a land on every layer, also where KiCad removed the unused ones, so DRC can report clearances that are right in KiCad.
- With several supplies that share a return, the PDN analyser can show too small a voltage drop. The current capacity check does not list copper behind a ferrite, fuse or shunt.
- Imported copper that belongs to no pour connects nothing in the connectivity check. DRC does check it against other copper.
- Saving a project folder with a very large board (about 72,000 objects) can take more than a minute.
- A part flipped in Waffle on an imported Altium board can have a rotation 180° off in the Altium export and the pick and place file.
- Altium rooms are not imported.
- If you restore a draft that added a sheet, another window saves that sheet and you then undo the restore, the first window keeps no further drafts. Save your work and open the project again.
- During a live collaboration session, drafts cannot be started, opened, released or deleted.
- A project saved as released by 0.8.0 to 0.8.6 has no frozen copy to recover. Start a new revision to continue editing it.
- The Windows app of this version has not been run on a Windows PC. Only parts of the Linux app have been tried on Linux.

[0.8.8 release notes](../../../releases/tag/v0.8.8)
