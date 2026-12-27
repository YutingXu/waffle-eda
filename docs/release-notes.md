# Waffle EDA 0.8.9 · Butter

This update adds flex and rigid-flex work, reads KiCad 10 and Altium projects more closely, makes releases in the background, and fixes copper in fabrication outputs, pours, saving, undo and work in several windows. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.8.

## Install

- **macOS 13 or later, Apple silicon or Intel.** Open `Waffle-0.8.9.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.8, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.9-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.9_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## New

- **Flex and rigid-flex boards.** The Layer stack manager has a **Flex** switch, **Use flex layers** for coverlay and polyimide, and JLCPCB presets for 2- and 4-layer flexible boards. **Design › Board planning** adds stiffeners to the regions and bend lines, and they reach the checks, 3D, STEP and the fabrication files.
- **KiCad 10 projects.** Design variants, repeated nested sheets, custom rules and net classes, stored zone fills and pad clearances are read as KiCad 10 means them. **KiCad project (.zip)** writes them back, and the notes name what is left out.
- **Altium projects.** Signal harnesses, blankets, via and pad stacks, exact texts and Mechanical 17 to 32 of binary files are read, and more design rules are converted. Import a project again to gain this.
- **Background releases.** Release runs its checks and files in the background, with a progress bar and **Cancel**. The temperature map, the PDN analyser and the current capacity check do the same.
- **Waivers for one pad.** A waiver covers the problem at one pad, not every pad of the part. **Apply to** in the Waive dialog can waive all problems of that rule at the part at once.
- **Recovery.** **File › Recover…** also lists unsaved changes in project folders, and two windows on one project keep drafts of their own. After a crash, the Windows and Linux apps now offer to restart the editor, as the Mac app does.

## Fixes

- **Copper in outputs.** Films and exports hold all the copper the board has. Copper could be missing where pours of one net overlap, and at long pads no wider than their hole.
- **Out-of-date pours.** A pour no longer passes for current after a move on a coarse grid with live pours off, after a three-file merge or after a restore from History. Live refill no longer stops, or repeats without end.
- **What pours keep clear of.** Pours clear the real lettering of copper text, the hole of a pad drilled on one layer, and plated holes without a land. A rule about the area near a part holds from the moment the board opens.
- **Saving.** A project folder goes on working after its background process fails. An edit just made survives a save from another window, and projects with saved queries, links or slides accept changes to settings on macOS and Linux.
- **Undo and large boards.** Undo brings back exactly what was recorded, and large projects keep more than one step. Live checks and pours use less memory on large boards.
- **DRC.** The check covers poured copper against other copper, the board edge and keep-outs, and reports its shorts. The online check agrees with the full check about copper text near an edit. Imported Altium boards no longer report thousands of width findings that were 13 nm of rounding.
- **MCAD models.** Solder balls are round, more curved faces are drawn, and a damaged STEP file no longer stops the import. A second IDX file keeps the proposals still waiting.
- **Imports and exports.** One that loses its background worker starts again by itself, and **Cancel** ends only its own work. If the design changes while an export runs, nothing is written and the dialog says so.
- **Boards and variants in outputs.** A job that names a board gives only that board’s drawings, ERC findings and parts. An output warns when the active variant no longer exists.
- **Several windows.** Dialogs, tools and drags go on after an edit in another window or a change on disk. Settings, shortcuts, units and the selection filter are the same in every window. A command that needs a board or sheet not opened yet reads it first. Rules, Print and the exports work from a detached window.
- **Typing.** What you type in a panel or dialog stays when the design refreshes, and Tab in Properties keeps the keyboard there. Enter and Escape that belong to a Japanese or Chinese input method no longer close dialogs.
- **Schematic.** Resizing a sheet symbol or harness connector takes its buses and harnesses along.
- **SPICE.** Vendor models can be imported, and values typed in the Simulation panel stay.
- **Length tuning.** A meander can still be retuned or removed after one end of its track moves.
- **3D view and drawings.** Enter works in the Standoff field, and Move and Snap face work by touch. Isometric drawings hide the surfaces behind others.
- **Small windows and units.** Dialogs keep their buttons in reach down to 770 × 500. Fields, readouts, DRC messages and import notes show mil on a mil board.
- **Desktop apps.** Every export can be saved, DXF, IPC-2581 and netlists among them. Netlists, stackups, STEP changes, IBIS models and saved project ZIPs can be chosen for import. On Linux, the mouse’s thumb buttons step through the views instead of acting as a left click.

## Changed behaviour

- **Move and drag.** M M and M S leave tracks and wires behind; M D takes them along. On a board seen from below, rotate and align follow the screen.
- **Keys.** The KiCad-like set follows KiCad 10, so many keys differ: F1 zooms in, for example. In the Altium-style set, 1 and 2 now change the mitre during length tuning, and `,` and `.` the amplitude. Your own keys always win.
- **Waivers.** Earlier waivers still cover every pad they covered. Renumbering a pad makes its problem new, and some fab findings that were left out can appear.
- **Pours.** Some pours read out of date once and need a refill, among them those near the board edge or an unplated pad. A pour with its own clearance also keeps the rule’s hole clearance. When a rule cannot be answered, the pour stops and names it, and outputs refuse; it used to take a default gap.
- **KiCad imports.** A zone’s own clearance is now the least its pour keeps, so a larger rule applies. A net class’s track width is the preferred one, not the minimum.
- **Checks can report more.** A board that passed the release check can now fail it, as poured copper is checked. Current capacity counts all rails that share a track, so boards that passed can now fail. Pours without a net are checked for clearance.
- **Altium boards.** A length may miss its limit by up to 50 nm without a finding, as Altium rounds rules and copper differently. Pairs follow the pair rule, not the width rule, and Waffle’s default rules no longer judge what the board has no rule for.
- **Releases.** An edit during a release refuses it. A reason to release anyway holds only for the problems it was given for. Release asks you to check again if a 3D model, the day or the language has changed since the checks.
- **Detached windows.** Commands for the whole project, such as Annotate, ERC, BOM, Print, the exports and Release, bring the main window to the front and run there.
- **Markers and pins.** The first click or drag takes the object under a marker, comment pin or label. A second click opens the marker; a finger’s tap opens it at once. With a drawing tool in hand, a click on a channel’s label now goes to the tool.
- **Wire ends.** A typed position that would short a two-pin part is refused with the reason. Dragging the end there still works.
- **Autosave** keeps a draft every 30 seconds by default instead of every 5 minutes. Large projects can wait longer.
- **Bends.** The bent strip now allows for half the board’s thickness as well as the inside radius, so bends made in 0.8.8 can take more room.
- **Live sessions** end for everyone when the shared draft changes, and guests keep an unsaved copy.
- **Scripts and extensions.**
  - Calls return `false` once another project or draft is open, and an overtaken plan returns `stale`.
  - `api.pour()` and `api.planes()` pour by the project’s rules and report what failed or waits.
- **MCP.** `flex_setup` is new, and `waive` takes `violation_keys`. A name shared by a sheet and a board is refused as ambiguous. A pipeline ends at a pour that was not filled.
- **Going back to 0.8.8.** It opens projects saved by 0.8.9 and keeps their new fields. Saving its Layer stack manager drops stiffeners and other flex data, it refills imported KiCad zones with their own clearance alone, and it does not apply new waivers for one pad.

## Known issues

- **Install update is not switched on.** Help › Check for updates… says this build has no release feed, so get new versions from the releases page.
- DRC does not check poured copper against copper text, and does not report near misses at a plated hole without a land.
- Imported copper that belongs to no pour connects nothing in the connectivity check. DRC does check it against other copper.
- Saving a project folder with a very large board (about 72,000 objects) can take more than a minute.
- A part flipped in Waffle on an imported Altium board can have a rotation 180° off in the Altium export and the pick and place file.
- Altium rooms are not imported.
- The desktop apps cannot download an installer from **Help › Check for updates…**. Use the releases page.
- After you undo a restored draft, that window can stop keeping further drafts. Save the project.
- During a live collaboration session, drafts cannot be started, opened, released or deleted.
- A project saved as released by 0.8.0 to 0.8.6 has no frozen copy to recover. Start a new revision to continue editing it.
- The Windows app of this version has not been run on a Windows PC. Only parts of the Linux app have been tried on Linux.

[0.8.8 release notes](../../../releases/tag/v0.8.8)
