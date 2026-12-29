# Waffle EDA 0.8.10 · Butter

This update adds products made of several boards, shows KiCad 3D models, tidies every menu and dialog, and corrects the angles of bottom parts, copper in fabrication outputs, pours and the exchange with mechanical CAD. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.9.

**Before you order an assembled board, read the first point under Changed behaviour: the pick and place angles of parts on the bottom, and of some parts moved to the top, have changed.**

## Install

- **macOS 13 or later, Apple silicon or Intel.** Open `Waffle-0.8.10.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.9, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.8.10-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.8.10_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## New

- **Products of several boards.** **Tools › Assembly** joins boards from this and other projects, and other products, with connectors and cables. It checks the connections and the fit in 3D, and handles variants, quantities, STEP of the whole product and its release. Other projects are only read.
- **KiCad 3D models.** Open **Design › Library › Library sources…** and choose your model folders with **KiCad 3D model folders…**. All models of a footprint are kept, each with its own place and size, and used in 3D, the checks and the exports. Import KiCad boards from 0.8.9 again: it did not keep their models.
- **3D checks while you edit.** The online DRC now covers Component Clearance, and measures Height on the real 3D models.
- **Flipped boards in a panel.** In Panelize, pick a board in the panel and turn on **Flipped** to turn it bottom side up.
- **Gerber X3.** **Component files** on the Gerber tab adds the placed parts of each side to the films.
- **EMC and parasitics.** **Tools › EMC geometric screening…** runs eight checks for likely EMC problems. **Tools › PEEC layout parasitics…** works out resistance and inductance, and gives them as a SPICE subcircuit to copy.
- **Losses from SPICE.** Thermal analysis can take the parts’ average power from the latest transient simulation.
- **Your own AI agent.** In the desktop apps, the Agent panel can run a command-line agent installed on your computer, such as Claude Code, Codex or Gemini CLI. By default it proposes changes for you to review.
- **More lifelike 3D.** The view has shadows and reflections, and takes the solder mask colour from the layer stack, as STEP and GLB do.
- **Repeated channels.** Annotation, pin swaps and gate swaps carry over to linked channels.

## Fixes

- **Angles of bottom parts.** They could be 180° off in pick and place files and in the Altium, KiCad, EAGLE and EasyEDA exports. See Changed behaviour.
- **Cut-outs in films.** A cut-out inside or across another one, or across the edge of its region, stays open in Gerber, ODB++ and IPC-2581. If you made films of such a board, for example with an imported logo, make them again.
- **Rigid-flex films.** A hole has lands only on the layers of its own region.
- **Board cut-outs** no longer disappear after you undo an outline edit, or set the outline by numbers or with a script.
- **Pads with a different size per layer.** Pours and DRC judge each land on its own layer; copper could come too near before. An Altium copy could also give such pads a wrong size: check any you made with 0.8.9.
- **More shorts are found.** DRC checks copper text against poured copper, plated holes without a land, and copper across a back-drill or an unplated hole. Imported copper that belongs to no pour now connects.
- **Online DRC** keeps up after edits with Parallel Segment, SMD To Corner, Return Path Vias, differential pairs and flex checks.
- **KiCad imports** no longer add lands that KiCad removed as unused, and keep how each pad joins its zone. Import the project again to gain this.
- **Altium imports.** Artwork polygons on mechanical layers of text files are read.
- **Power analysis.** The PDN analyser handles several supplies that share a return, and the current capacity check follows copper behind a ferrite, fuse or shunt. A pour whose fill left no copper no longer counts as solid, and out-of-date pours are named. A pour that was never filled still counts as solid over its whole outline, so refill first.
- **Mechanical CAD.** Large enclosures are still there after you open a project again, clearance to them is measured on exact shapes, and IDF heights and keep-outs are read and written correctly.
- **Moving a part.** Autosave, exports and analyses no longer use the position of a part you are still holding.
- **Recovery.** After a crash, 0.8.9 offered none of a project’s unsaved work if you had also changed its settings and they hold decimals, such as a 0.2 mm rule. Now it is offered. Drafts also go on working after you undo a restore. On Windows and Linux, the lock left by a crashed Waffle goes at once.
- **Layout blocks.** In a project saved as a folder, 0.8.9 left new, changed and renamed layout blocks out when it saved, although it said Saved. Now they are saved, and sheets, parts and objects keep the order you gave them. Blocks lost earlier must be made again.
- **Large projects.** KiCad imports, zooming over pours, Preferences and Messages are faster.
- **Constraint manager.** Rows no longer go blank on boards with many nets.
- **Fab profiles** no longer say that a board meets the limits above rows that fail, and now find tracks that end too close to the board edge or cross it.
- **Orders.** When you change the board house of an order on the Release page, its file layout, names and order notes now change too, and your own choices stay. Order notes use the limits for the board’s number of layers: those of a 4-layer board for JLCPCB were compared with the 2-layer limits.
- **Routing and placement.** Fanout vias keep their distance from free mounting holes. Auto place no longer turns parts when **Allow rotation** is off.
- **Project history.** Previews no longer stay empty when you step through the changes of a version while others load.
- **Messages** no longer goes blank when you filter a list that you had scrolled down.
- **Screen and touch.** Notices no longer cover the layer tabs, panels and drawings have their own tools and menus, and rows are easier to tap.

## Changed behaviour

- **Pick and place angles change by 180° for bottom parts and some top parts.** Check every bottom part, and every part you flipped, in your assembler’s preview before you order. Check any 180° correction you saved earlier too: it may now turn a right angle wrong.
  - Parts flipped to the bottom in Waffle, and bottom parts of EAGLE boards, change with the default setting, JLCPCB, PCBWay and Custom.
  - Bottom parts imported from Altium, KiCad or EasyEDA Pro change with MacroFab, Eurocircuits and IPC-7351B.
  - Parts that came in on the bottom of an Altium, KiCad or EasyEDA Pro board, and that you flipped to the top in Waffle, change with every setting.
  - If you chose **Bottom-side rotation** yourself, that choice decides, not the assembler. With either **Top-view** choice or the old **X-mirror**, the first group changes; with the old **mirrored**, the second. X-mirror and mirrored are now one choice, **Bottom-view CCW (180° − top-view)**.
  - Import a board from EasyEDA Standard again if it has bottom parts. Waffle cannot correct the ones imported earlier.
- **IDF files must be exported again.** The angles of bottom parts in files from 0.8.9 were counted the wrong way round. Waffle still reads those files correctly, but 0.8.9 misreads the bottom angles in new ones.
- **“Do not fit” reaches the board by designator.** A board part that matches a schematic part marked “do not fit” now counts as not fitted, even if the two are not linked. Check the BOM and the pick and place file.
- **Altium component types are kept.** On an Altium board imported without its schematic, mechanical and graphical parts, and those of a type marked “No BOM”, are now left out of the BOM and the pick and place file. 0.8.9 listed them. The type is read at import, so import the board again to gain this. Compare the part count before you order.
- **BOM and cost of a panel** now cover every board on it; 0.8.9 listed one design of a mixed panel. In a BOM cost job for a panel, **Boards built** now counts panels, not boards: correct that number in saved jobs.
- **Panels can be refused.** Automatic tabs avoid steps in the outline, so a board with fine teeth along an edge may get none and the panel is refused. Place the tabs by hand: they are accepted with a warning. Automatic tabs of a saved panel can also move a little, so look at the panel again before you order. A panel is also refused when its tooling holes or fiducials do not fit on the rails. Make them smaller or the rails wider.
- **IPC-2581 and ODB++ state bottom parts differently.** Every bottom part is now marked as mirrored, with an angle to match, and parts flipped to the top can have another angle. Make the files again, do not mix them with files from 0.8.9 in one order, and check these parts at your assembler. IPC-2581 files are also larger, as they now include the mechanical layers.
- **Checks can report more,** also on boards that passed before. Pours can read out of date once and need a refill. If you had set **Online: none**, choose it again to turn off the new 3D checks.
- **DFM** says whose limits it used. A board with a JLCPCB preset is now checked against that preset in panels and the via stack too.
- **Menus.** Menus are regrouped, and right-click menus share one order with Properties first. **Discard import data** is now under **File › Import**, DRC commands such as **Online DRC** and **DRC waivers…** under **Tools › Rule checks**, and **Live session…** and **Collaboration…** directly under **Project**.
- **Names.** Some commands have new names, for example **Component library…** (was Component catalogue…), **Compare versions…** (was Compare…), **Project options…** and, in the Help menu, **Shortcut reference** (was Keyboard shortcuts). Search still finds the old ones. One **Fab profiles…** window takes the place of two.
- **Enter saves.** When Waffle asks whether to save, Enter now saves instead of cancelling. Enter never confirms something that destroys work.
- **Deleting** something that cannot be undone asks first, and only such buttons are red.
- **Live sessions** need the same version for everyone: 0.8.9 and 0.8.10 cannot share one.

## Going back to 0.8.9

Save your projects first. 0.8.9 opens projects saved by 0.8.10 and keeps what it does not know, but:

- It does not show products, and can edit a project that holds one only if the project has a sheet or board of its own.
- **Do not merge branches with 0.8.9 after both added the same kind of project setting.** It can write that setting twice, and the project then does not open. 0.8.10 merges them correctly.
- It states all these angles as before, and misreads the bottom angles in new IDF files.
- It treats pours filled by 0.8.10 as out of date, so refill them there.
- It cannot read KiCad 3D models from your folders.

## Known issues

- **Install update is not switched on.** Help › Check for updates… says this build has no release feed, so get new versions from the releases page.
- Run a full check before making outputs. The online DRC does not cover every rule.
- KiCad models stored inside the KiCad file are named, not shown. For a `.wrl` model Waffle needs the STEP file of the same name beside it.
- The 3D view uses the top solder mask colour on both sides, and the colour of a KiCad board is not imported.
- Component keep-outs imported from IDF with 0.8.9 or earlier can stand for the wrong height. Import them again.
- In a product, cable lengths are estimates, as the height of the plugs is assumed. Screws are not shown in 3D.
- The current capacity check does not see connector pins that are joined only outside the board.
- Altium rooms are not imported.
- During a live collaboration session, drafts cannot be started, opened, released or deleted.
- A project saved as released by 0.8.0 to 0.8.6 has no frozen copy to recover. Start a new revision to continue editing it.
- The Windows app of this version has not been run on a Windows PC. Only parts of the Linux app have been tried on Linux.

[0.8.9 release notes](../../../releases/tag/v0.8.9)
