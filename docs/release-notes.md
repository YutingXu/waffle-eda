# Waffle EDA 0.9.0 · Coconut

Coconut opens OrCAD schematics, puts an AI agent beside the drawing, keeps the colours of imported designs, and uses less memory on large boards. It also corrects faults in pours, track tidying, fabrication outputs and repeated sheets. It opens and saves the same native format 2.0 projects as 0.8.0 to 0.8.10.

**Before you order an assembled board from JLCPCB, read the first point under Changed behaviour: the angles of parts on the bottom have changed again.**

## Install

- **macOS 13 or later, Apple silicon or Intel.** Open `Waffle-0.9.0.dmg`, drag **Waffle** into **Applications**, and follow **Read Me First** for the first launch. The app is signed with the same Waffle certificate as 0.8.10, so macOS recognises it as the same app and keeps the permissions you granted. The certificate is not from Apple and the app is still unnotarized: a downloaded copy asks for **Open Anyway** on its first launch.
- **Windows (Preview).** On Windows 10 (1903 or later) or 11, x64 or Arm64, extract `Waffle-0.9.0-windows.zip` and run `Waffle.exe` from the extracted folder. Keep its accompanying folders together. The unsigned portable app uses .NET Framework 4.8 and the Microsoft Edge WebView2 Runtime.
- **Debian or Ubuntu.** In the download folder, run `sudo apt install ./waffle-eda_0.9.0_all.deb`. Open **Waffle EDA** from the app menu or run `waffle`. The package also installs `waffle-mcp`.

Compare your download’s SHA-256 with the checksum supplied beside it.

## New

- **OrCAD schematics.** Open OrCAD Capture designs (`.dsn`) directly, without OrCAD. Pages, hierarchical blocks, parts, nets, colours and title blocks come in, and the Import report names what does not. Footprints come in as names only. If a block has its sheets in another design file, open the files together.
- **Agent view.** The **Agent** tab puts an AI agent beside the drawing. Ask about the design, a selection, a problem or a snipped region. Changes arrive as a list with a preview on the sheet and the board: untick what you do not want, apply the rest as one step, and undo it as one. In **Write** mode, which you have to choose, a local agent’s changes apply without waiting for you. It works with Claude Code, Codex, Pi, Gemini CLI or Antigravity installed on your computer, or with a provider for which you saved a key.
- **Colours from your files.** The colours of solder mask and silkscreen come in from Altium, KiCad and EAGLE, and the surface finish where the file gives one. The 3D view draws each board in the colours of its layer stack, with a glossy solder mask, and you can set the silkscreen colour in the layer stack manager.
- **Net colours on schematics.** The net colours of an Altium project come in, show on every sheet, can be changed in the **Nets** panel, and go back to Altium. **F5** hides and shows them.
- **Save a project’s parts as a library.** **Design › Library › Add components to a library…** saves the components of an imported Altium project, with symbol, footprint and 3D models, to a library folder.
- **Keys for one place.** In **Keyboard shortcuts**, a **Where** menu says where a key works, such as everywhere, on boards or in the 3D view.
- **Live sessions over Tailscale and SSH** (live sessions are still a prototype). A guest can join through an `ssh://` address, and **Network and access…** sets which addresses may connect.

## Fixes

- **Gloss** could open a connection or make a short while it tidied tracks. It now leaves a track as drawn when a shorter path would not hold the same connections. Run a full check on boards you glossed with an earlier version.
- **Pours of one net that touch** could lose copper as dead, and show connections as missing. Copper of a footprint turned to the bottom was also placed wrongly when pours were filled. Affected pours read out of date: refill them, and make new films.
- **Length tuning** keeps the project’s clearance rules, and its distance from drawn copper and copper shapes of parts.
- **Cut-outs in copper regions.** A cut-out inside or across another one is now open on the board, in the rule check and when you pick, as it already was in the films.
- **Islands in board cut-outs** come in from KiCad, EAGLE, EasyEDA, IDF and IDX files and go out to them, and an edit no longer loses them without a word. If an IDF or IDX file from an earlier version proposes “1 island removed”, refuse that change.
- **PDF and print.** Current pours could be missing from a PDF. They are drawn now, also for an assembly variant.
- **Assembly variants** share the copper and copper text of the bare board in every output and in panels.
- **Gerber, drill, ODB++, IPC-2581 and IPC-D-356** outputs have corrections for arcs, slots, back-drills, holes without plating and nets with several pads. Compare new files with earlier ones in a viewer.
- **Altium, KiCad, EAGLE and EasyEDA** imports and exports keep many more details, among them octagonal and custom pads, mask openings, text frames, pin functions, search words and footprint filters. Import a project again to gain this. Exports name what they cannot write.
- **Sheets placed more than once** keep their nets, designators and links to the board in Altium, KiCad, EAGLE and EasyEDA exports. Before, separate nets could be joined, mostly without a word. Export such designs again.
- **Analyses** leave out parts that are not fitted, count vias inside a footprint, and say what they lack: signal integrity no longer fails a net against 50 Ω that nobody asked for, and a temperature map needs a heat source.
- **Manufacturability check.** Round and filleted cut-outs are no longer reported as narrow slots, and poured copper is checked too.
- **Version history** can compare Altium boards again; 0.8.9 and 0.8.10 called the file damaged.
- **3D view.** Flex tails and stiffeners are no longer dark, tan parts no longer gold, upright cylinders from Altium stand, and a part with neither a 3D model nor a body in its footprint shows its pads, not an invented block.
- **Large boards.** Moving thousands of objects, and undoing it, takes about half as long in our tests, and the rule check and folder projects hold less memory.
- **Project tree.** It lists documents only, and follows the sheet on view. Ports are in the Navigator.
- **Up hierarchy** goes to the parent of the copy on view when a sheet is used more than once.
- **Extensions** can no longer take the names of Waffle’s own commands, and every way to run a command checks the permissions you gave.

## Changed behaviour

- **JLCPCB angles of bottom parts.** With the JLCPCB setting, the pick and place angle of a bottom part is now 180° minus its angle seen from the top, plus JLCPCB’s offset for the package. Compared with 0.8.10, many bottom parts turn by 180°, some stay, and parts at angles such as 45° turn by another amount.
  - Check every bottom part in JLCPCB’s placement preview before you order.
  - Rotation corrections for bottom parts were subtracted with this setting and are now added. A saved correction of 90° can now be wrong by 180°.
  - **A project keeps the earlier angles if its pick and place settings were saved with Save to project in an earlier version,** even if you never chose a **Bottom rotation**. To change it, open **Overrides and preview…**, choose another assembler, choose JLCPCB again, and choose **Save to project**. An output job that names JLCPCB itself does not follow the project: it writes the new angles, unless a **Bottom-side rotation** is chosen in the job.
- **More packages get JLCPCB’s offset.** USON, VSON and XSON packages turn by 270° with the JLCPCB setting, as WSON did already.
- **The placement file lists placeable parts only.** Parts without a pad to solder are left out, and the export does not name them.
- **The BOM can differ.** Parts whose symbol has no pins and whose footprint has no pads are left out: logos, but also a heat sink or a screw drawn that way. Parts marked as virtual, and parts marked “No BOM” on the sheet or the board, are left out too. Compare the part count before you order.
- **Checks can report more or less** on boards that passed before. Pours can read out of date once and need a refill. A track that lies wholly inside a hole of its own net no longer counts as a missing connection. Altium pins without a type count as inputs, so an Altium design that you import again can show floating inputs.
- **Gloss shortens less,** because it no longer takes unsafe short cuts.
- **Boards can look different in 3D.** Pads are no longer gold where the layer stack names another finish, and silkscreen on a white board is black.
- **Tools of the MCP server have new names,** for example `find_objects` (was `query`), `delete_objects` (was `delete_items`) and `move_parts` (was `move_component`). The old names still answer. **If your client blocks or allows tools by name, change the list: a block on an old name does not block the new one.** [All names](https://github.com/YutingXu/waffle-eda/blob/v0.9.0/mcp/README.md#renamed-tools)
- **Problem markers** is one setting for sheets and boards (was DRC markers). If you turned the markers off on boards, they are off on sheets too.
- **Live sessions:** use the same version for everyone. A session that is **Visible on this network** can now also be reached over Tailscale, still only with its code. To prevent that, turn off **Include Tailscale** in **Network and access…** before you start the session.

## Going back to 0.8.10

Save your projects first. 0.8.10 opens projects saved by 0.9.0 and keeps what it does not know, but:

- It refuses to copy a design back into its original Altium file where 0.9.0 read more details from that file.
- It can treat pours filled by 0.9.0 as out of date, so refill them there.
- It writes the earlier JLCPCB angles.
- It cannot read the list of a library folder that 0.9.0 has scanned on the same computer. Remove the folder there and add it again; your library files stay.

## Known issues

- **Install update is not switched on.** Help › Check for updates… says this build has no release feed, so get new versions from the releases page.
- Run a full check before making outputs. The online DRC does not cover every rule.
- **Agents.** Waffle starts Claude Code, Codex and Pi without their own tools. Gemini CLI and Antigravity have no documented way to turn theirs off, so they may read files or run commands with your rights. Claude Code also tells its model the email address of your account. Only Claude Code has been tried with real questions. In a Chromium-based window, a figure that an agent draws could send out data through name lookups.
- **OrCAD.** Libraries (`.olb`) and Allegro boards (`.brd`) are not read, and text in alphabets such as Chinese comes out wrong. Designs from before Capture 10 must be saved in a newer version first.
- **KiCad exports of designs with global nets and many buses** can still join or split nets in rare cases. Check the netlist in KiCad.
- Exports of sheets repeated with `Repeat()` to Altium may need their component links checked; the export report says so.
- KiCad models stored inside the KiCad file are named, not shown. For a `.wrl` model Waffle needs the STEP file of the same name beside it.
- While one copper pour cannot be filled, it is not drawn. Dragging an object then hides all pours until you let go, and an edit can hide a healthy pour it touches until that pour is filled again. The stored copper is not changed. Making outputs tries to refill every pour first, which can add one undo step. Gerber, ODB++ and IPC-2581 files are not made if a pour still cannot be filled.
- **A PDF or print leaves out copper pours that are out of date or could not be filled, and does not say so.** Run **Repour all** first, and check the pours in the preview.
- The 3D view uses the top solder mask colour on both sides.
- Component keep-outs imported from IDF with 0.8.9 or earlier can stand for the wrong height. Import them again.
- In a product, cable lengths are estimates, as the height of the plugs is assumed. Screws are not shown in 3D.
- The current capacity check does not see connector pins that are joined only outside the board.
- Altium rooms are not imported.
- During a live collaboration session, drafts cannot be started, opened, released or deleted.
- A project saved as released by 0.8.0 to 0.8.6 has no frozen copy to recover. Start a new revision to continue editing it.
- The Windows and Linux apps of this version have not been tried by hand.

[0.8.10 release notes](https://github.com/YutingXu/waffle-eda/releases/tag/v0.8.10)
