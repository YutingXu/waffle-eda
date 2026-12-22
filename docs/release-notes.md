# Waffle EDA 0.8.8 · Butter

Butter 0.8.8 makes **Release revision** work again: a saved project now keeps its released revisions, and it can hold several drafts at once. Moving, turning and typing positions no longer change which pins are connected, a lock holds against every command, and leaving a route or outline half way keeps the work. EasyEDA Pro V3 and V4 projects can be imported. Large boards use less memory while you edit. Under the surface, project sessions and revisions now have one owner in the kernel, and many dialogs have moved out of the engine files. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.7.

## Install

- **macOS 13 or later, Apple silicon or Intel.** Open `Waffle-0.8.8.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.7, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.8-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.8_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## New

- **Revisions are kept.** A released revision is saved with its frozen copy, in the project folder, and stays read-only in every window, script and MCP call. 0.8.7 refused to release because earlier versions lost that copy.
- **Several drafts.** **New draft** in Board revisions keeps the open draft and starts the next one. Drafts can be opened, compared, released, relabelled and deleted.
- **EasyEDA Pro V3 and V4 import.** `.epro2` archives and `.eprj3` project folders open in the app and through MCP. Imported EasyEDA symbols now show their pin names and numbers. Import only: panels, simulation pages, design rules, keep-outs and pictures are left out and listed in the import report.
- **Waffle icon.** **Place › Waffle icon** puts Waffle’s mark on a board, in silkscreen or exposed copper. Nothing is added unless you place it.

## Fixes

- **Schematic edits keep every net.** Rotate, mirror, align, nudge, move and typed or scripted positions carry the wires along. An edit that would change a net is refused with the reason.
- **Board edits.** Tracks, vias, pours, text and every other board object rotate and flip as components do. Setting a keep-out’s layer in the List no longer turns it into copper, and a via’s new size reaches every layer.
- **Locks.** A locked object can no longer be changed by a command, script or MCP tool that forgot to check.
- **Unfinished work.** Leaving a live route keeps the corners laid so far. Edits made in a panel while something is on the cursor survive Escape. A route survives a refresh from another window.
- **Closing with unsaved tabs.** Quit and window close now ask about unsaved Symbol, Footprint and Rules tabs.
- **Keys and focus.** Delete and Cut in a docked panel no longer act on the board behind it. Custom shortcuts hold in all seven sets and on German and French layouts.
- **3D view.** Dragging or flipping a part in 3D re-routes its tracks as in 2D. Attached models on flipped parts sit on their pads, in STEP and Altium exports too.
- **DRC.** Un-Routed Net findings are right after an edit on boards with pours. They could list hundreds that a full check did not.
- **Outputs.** A job that names a board lists that board’s parts only. Fabrication outputs work again after a fab profile is applied. KiCad and Altium exports hide the pin names and numbers that the sheet hides.
- **Large Altium imports.** An import that was too large to read back now reopens. A board of about 72,000 objects imports within the default memory limit.
- **Signal integrity.** Series resistor networks are followed to the net on their far side.
- **Several windows.** Another window’s change to a project’s settings or drafts is merged with yours instead of replacing it.
- **Dialogs.** Touch targets are back to size, tables and sections have names for screen readers, and removing every DRC waiver or testpoint asks first.

## Changed behaviour

- **Group edits skip locked objects** and say so: “2 objects moved (1 locked kept)”. One locked object used to stop the whole edit. The edit is still refused when everything is locked, when a union or group has a locked member, or when the drag starts on a locked object.
- **Drafts.** Dialogs and tools tied to a draft close when another draft opens, and unfinished work never lands in the other draft.
- **Outputs refuse a variant the project does not have.** Some used the active variant without saying so.
- **Undo during a tool** takes back one step of what you are drawing. During a drag it only cancels the drag.
- **Keys.** Shift+Space during a board drag rotates the other way; it used to change the corner style. In the KiCad-like set, F flips a selection on a board.
- **Custom shortcuts from 0.8.7.** A key you removed can come back in another shortcut set if the set in use when you updated did not have it. A customised command whose defaults have changed keeps your old keys until you reset it. If you go back and 0.8.7 saves the shortcuts, changes that had no effect in the chosen set are lost.
- **Scripts and extensions.**
  - A script can no longer connect a part by moving it onto a wire; it has to draw the wire. `angle` is absolute.
  - Your own edit wins over a script’s. A transaction overtaken by it returns `stale`.
  - In a workspace window, an edit resolves once the main window has made it. If the answer is lost, the result says `unknown`, and an AI proposal shows that status.
- **MCP.** `new_revision` keeps the open draft, and `replace_draft` is gone. `switch_revision` and `delete_revision` are new, and `release_revision` takes a revision. `generate_bom` with a board lists that board only.
- **Going back to 0.8.7.** It opens projects saved by 0.8.8 and keeps their stored revisions and drafts, but cannot show them.

## Known issues

- **Install update is not switched on.** Help › Check for updates… says this build has no release feed, so get new versions from the releases page.
- Online DRC can miss a Clearance finding against copper text after a small edit near it, and can place or list a few findings differently from a full check. Run Manual DRC before making outputs.
- After one end of a length-tuned track is moved, its meander cannot be removed or retuned.
- Saving a project folder with a very large board (about 72,000 objects) can take more than a minute.
- On macOS and Linux, a project with saved queries, links or slides may be unable to save a change to a project setting.
- Imported Altium rules can differ from the tracks by 13 nm and report false width and differential pair findings.
- A KiCad import drops zones on silkscreen and other non-copper layers, and some boards exported to KiCad do not open in KiCad 10.
- During a live collaboration session, drafts cannot be started, opened, released or deleted.
- A project saved as released by 0.8.0 to 0.8.6 has no frozen copy to recover. Start a new revision to continue editing it.
- In the 3D view, Enter in the Standoff field does nothing (use **Set**), and Move and Snap face do not work properly by touch.
- The Windows and Linux apps are built and tested on macOS. This version has not been run on a Windows or Linux machine.

[0.8.7 release notes](../../../releases/tag/v0.8.7)
