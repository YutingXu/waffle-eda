# Waffle EDA 0.8.3 · Butter

Butter 0.8.3 is a speed release for large boards, with a customisable Active Bar and more of an Altium, KiCad or Eagle project kept on import. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.2; nothing in your files changes when you upgrade.

## Install

- **macOS 12 or later, Apple silicon or Intel.** Open `Waffle-0.8.3.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.2, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.3-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.3_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## Faster large boards

- **Poured copper follows the edit.** Moving a track or part next to a pour repaints only where copper changed, and the exact refill stays local to the edit. On the 25,600-object pours benchmark the longest pause after an edit, Undo or Redo fell from 400–900 ms to under 50 ms. Autosave and Undo store the changed outlines, not the whole island.
- **Drawing a dense board after an edit** is faster. In our measurements on a 78,000-object board, a trace-width change and its Undo drew in about 100–200 ms instead of 1.1–1.9 s.
- **Checks follow the change, not the board.** Online DRC, pour clearance and Design Insights re-check what an edit touched. Insights no longer wakes the processor while nothing changes.
- **Memory.** Closing a project now releases it: on a 71,760-object board the editor went from about 700 MiB back to about 60 MiB after Close Project, where before it kept almost all of it. The same board uses about 110 MiB less while open.
- **Search and lists.** The BOM and Navigator filter on each keystroke instead of waiting for a pause, and Git history search in the desktop app answers in about 50 ms instead of 230 ms.

## Customise the Active Bar

- **Toolbars** is a new page in Preferences: reorder, group, add by search and remove the buttons of the Active Bar for schematics and boards, with Restore Defaults. Open it from **View › Customise Active Bar…**, the command palette or the bar's context menu.
- **Flyouts remember your choice.** Choosing an item from a flyout makes it the button's face.
- The default bar gains Widgets on schematics, and GND and VDD power ports.
- Buttons added by extensions and saved macros can be arranged like any other.

## Links and live sessions

- **Links to Waffle** is out of beta and on for everyone. Git commit references in Properties › Links and datasheet page links now open.
- **Live sessions** send and apply only what changed, so a shared edit on a large board no longer re-checks the whole project. A stalled connection is noticed within seconds and retried, and a guest keeps its own edits until the host has them. Same-network sessions use one protocol on macOS and Linux; Windows cannot host one yet.

## Imports and save-back

- **Locks.** Locked components, primitives and polygons are imported from Altium, and locks are imported from KiCad and Eagle. KiCad save-back writes them.
- **Altium.** Union membership is kept, and renamed designators keep their layout.
- **KiCad save-back.** Saved zone fills follow pour arcs, arcs are written as arcs and pads in their own records.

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
- **Macros.** A recorded track-width change applies to the tracks that were selected when it was made.

## Changed behaviour

- **Recovery drafts.** A recovery draft written by 0.8.3 cannot be read by 0.8.2 or earlier. Saved projects are unaffected.
- **Locked objects** from an imported design now arrive locked. Unlock them before moving them.
- **Pour clearance on a board you only open** is checked once in full; its incremental index is built on your first edit, which runs one more full pass in the background.
- **Pre-release project files.** Single-file projects from pre-release builds (native format 1.x, `.atrium`) were already refused; they no longer get their own message, and the file pickers no longer offer `.atrium`.

## Known issues

- Altium project variants are not imported yet, so parts that are not fitted in a variant still appear in the BOM.
- A very large Altium board (tens of megabytes) can exceed the headless importer's memory limit, and a project imported from one may not reopen in the browser build because its import report exceeds the reader's limit.
- Large boards still miss the 8 ms per-frame target for dense-board gestures under heavy CPU load.
- On some runs, the GPU view shades lettering and the edges of copper openings slightly differently from the 2D view.
- Physical pen input, foreground 120 Hz Mac input and same-network live sessions hosted on Windows remain unverified.

[0.8.2 release notes](../../../releases/tag/v0.8.2)
