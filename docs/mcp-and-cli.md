# Waffle EDA over MCP and the command line

Waffle EDA ships an MCP server named `waffle-eda` (`mcp/server.py`) that runs the editor's own JavaScript headlessly. It is meant for AI assistants such as Claude, ChatGPT, Cursor or VS Code® agents, and for CI. The full tool reference, with every argument, is in [mcp/README.md](../mcp/README.md). This page covers setup and day-to-day use.

## Requirements

- Python 3.9 or later. The server uses only the standard library.
- A JavaScript engine: the system JavaScriptCore on macOS, JavaScriptCoreGTK on Linux, or Node.js 18+ when neither is available.
- A **saved** Waffle project (Format 2.0 folder or `.waffle` manifest), a supported foreign EDA design (`.PrjPcb`, `.PcbDoc`, `.SchDoc`, `.kicad_pro`, `.kicad_pcb`, `.brd`, `.epro`, `.epro2`, `.eprj3`, `.dsn`), or a `--workspace-root` folder in which to browse, open and create projects on demand. The server reads the saved snapshot from disk. Use the desktop application's packaged server to get its native folder runtime.

## Connect an AI client

In the editor, open **Project → AI integration…**. It shows ready-to-copy configuration and steps for Claude Desktop, Claude Code, Cursor, VS Code and Codex, with the paths to the server and your project filled in. Waffle only shows the configuration; it never writes another application's config files.

**Saved project access** starts at **Read only** (`--read-only` / `--trust read-only`) for a new configuration. Choose **Propose changes for review** (default / `--trust proposal`) to generate proposal files, **Allow writes to this saved project** (`--allow-write` / `--trust write`) to let that client request an explicit write with a backup, or **Full trust** (`--trust full`) when an autonomous agent or harness should have workspace-wide read, output, and write access across native projects without extra flags. Copy the resulting configuration into the named client and restart its server. Existing configurations without a flag keep their proposal access. You can pass one or more `--workspace-root DIR` folders (with or without `--project`), and MCP clients that advertise `roots` automatically populate the workspace roots via `roots/list` and `notifications/roots/list_changed`. Note that binding a foreign design directly with `--project` requires read-only or proposal access (for writing to native targets while reading foreign eval kits, bind a native `--project` or omit `--project` and pass `--workspace-root`). The console and extensions use their own editor permissions.


The generic form is:

```json
{
  "mcpServers": {
    "waffle-eda": {
      "command": "python3",
      "args": ["/absolute/path/to/Waffle/mcp/server.py", "--project", "/absolute/path/to/Board.waffle", "--trust", "read-only"]
    }
  }
}
```

For multi-project workspaces (for example, opening an Altium/KiCad eval kit alongside your own board), add `--workspace-root` or omit `--project` and let the client call `list_workspace_projects` and `open_project` (`create: true` starts a new native project from a template):

```json
{
  "mcpServers": {
    "waffle-eda": {
      "command": "python3",
      "args": ["/absolute/path/to/Waffle/mcp/server.py", "--workspace-root", "/absolute/path/to/hardware", "--trust", "full"]
    }
  }
}
```

The Debian package also installs a `waffle-mcp` launcher. Existing client configurations can keep their configured names, including `waffle`.

## What the assistant can do

The agent in the app uses the same tools under the same names. A renamed tool still answers to its old name, listed in the [tool reference](../mcp/README.md#renamed-tools). A client that blocks or allows tools by name must use the new names.

- **Inspect & workspace:** `list_workspace_projects`, `open_project`, `project_summary`, `list_documents`, `list_sheets`, `find_objects`, `inspect_board`, `list_items`, `inspect_item`, `inspect_library_def`, `list_components`, `list_nets`, `list_library`, `board_connectivity`, `compare_git_head`, `project_history`.
- **Check:** `check` (ERC, DRC, DFM, insights and — on projects with `assembly.*` rows — product assembly checks in one list, with stable keys, `domains` including `"assembly"`, optional `variant`, `paths` beside `objects`, `not_checked` for unplaced assemblies, and `unassessed` diagnostics for partial/broken clearance), `waive` and `waivers` (with optional `variant`, `places` on assembly waivers, and a required reason for `assembly.*` findings), `run_erc` and `run_drc` (unchanged on single-board projects; on projects with `assembly.*` rows they add the note `"Connections between boards are checked by check."`), `list_rules`, `get_rule`, `net_lengths`, `matched_length_report`, `stackup_get`, `impedance_plan` (can the stack-up reach 90 Ω diff or 50 Ω, layer by layer, with suggestions; read-only), `via_stub_report`, `calculate`.
- **Generate:** `generate_fabrication`, `generate_bom`, `export_kicad`, `export_pdf`, `export_step`, `export_assembly_step`, `show_picture` (vector SVG or raster PNG; `inline: true` returns an MCP `image/png` content block without disk writes, including under `--read-only`), `export_netlist` (KiCad, Protel, CSV), `run_output_job`, `panelize`, `export_drawing` (drawing documents as vector PDF with an embedded Unicode font; `paper` tiles at 1:1).
- Run `variant_bom` through `run_command` to group fitted parts by comment, footprint, MPN and manufacturer. Omitting `variant` uses the active variant for the working design and the base design for a stored revision, including a parked draft. Pass `null` or `""` for the base design, or a variant ID or name from the selected design.
- **Release:** `release` (File › Release… headless: pre-flight checks, then a versioned `<project>-<revision>-<variant>-<date>` package with `release.json` and `RELEASE.md`; `mode` plan by default, `write` needs `--allow-write` and writes into `<project>-outputs/releases/`), `list_releases` (records in the project and packages on disk).
- **Board revisions** (`run_command`). Use `list_revisions` to find the open revision and stored revisions. Both `new_revision` and `switch_revision` park the open draft with its edits. The first creates a draft from the working design or a selected revision. The second opens a parked draft. Use `delete_revision` to delete a parked draft, `compare_revisions` to compare designs, and `set_revision_status` to mark a released revision obsolete or restore its released status. A released or obsolete revision is read-only: whatever would change its design is refused with `read_only_revision`, also in a pipeline that has just released it, while reads, checks and scripts that change nothing work. The revision commands and `set_variant` work on it as a write, a reviewed proposal or a pipeline step.
- `release_revision` checks and freezes the open draft by default. Pass a draft letter or ID in `revision` to select it explicitly. Releasing a parked draft leaves the open design unchanged. Only an open draft release returns runnable `outputs.args` because the `release` tool packages the working design. For a product assembly they are those of `release_assembly`, since the boards of other projects are not checked here. To package a parked draft, open it with `switch_revision` before releasing it.
- **Product assemblies** (see the [Product assemblies guide](assemblies.md)): a product is a project that names boards of other Waffle projects and how they connect. Another project may be a product itself, so a product may be several levels deep (8 at most, and 2,000 boards). The other projects are only read. One that lies beside the product needs `--workspace-root` for the folder that holds both.
  - `assembly_report` (read-only) lists findings, installed boards, interfaces, connections, flat cables, the parts for a number of products, or the PCB orders for them (`section`). `section: "findings"` runs the same shared findings engine and waiver matching as `check(domains=["assembly"], variant=...)`, matching items, keys, severities and blocking counts. `trace` follows one contact, `uses` lists where a child is installed, and `try` compares the product with another revision or variant, in the `variant` asked about. A board inside a product is named `Module 1 › Sensor`. `complete: false` means that a row or a board could not be read, so no finding does not mean that all is well. The quantities are also incomplete when a board has parts that its schematic does not have. They are named in `unlisted`.
  - **Variants of a product** are the variants of its project (`variant_edit`). One of them decides what is installed, and which variant and revision of each child, all the way down. `variant` asks the report about one of them, and the answer always names the one it is about. `section: "variants"` shows what each has of its own beside the base design. `why: ["Module 3 › Sensor", "R5"]` lists the choices that led to a board, a part or a cable that is not there, with the project in which each is made. `section: "tree"` lists the whole product.
  - `section: "before_release"` lists what must be released first, the deepest first, each in its own project, and why: it was `never` released, it `changed`, or it `waits` for others. It also tells which children have a newer revision and which were changed after their last one. A child at its saved design that is the same as its newest released revision is taken at that revision. `section: "releases"` lists the releases of the product, and `compare` with two of their names says what is different down the tree.
  - `assembly_report` with `section: "clearance"` checks the boards and placed loose parts that have a position, folding flexible boards with valid bend lines via `WaffleFlexFold` (a board whose fold geometry cannot be evaluated is reported honestly as not checked rather than emitting false errors). It lists boards or placed loose parts that go into each other or come nearer than the owning product's clearance rule (1 mm warning by default, edited with `edit_assembly` `set_clearance`), contacts of a direct connection that do not meet (using `kind: "joint"` statements when given, or bare-land defaults / interposer thickness; unstated part-mounted connectors emit a `Height not checked` hint), unmatched mounting holes on stacked parallel boards (hint), and loose-lead (`harness.length`) or flat/table cable length and obstacle checks (`assembly.cable-length` / `assembly.cable-route`). For each direct connection it gives the height between the contacts and how far a part is pressed, measured square to the contacts. A product with no board positions passes `check` with `not_checked: ["placement and clearance"]`. A partially placed product, a contact that is gone, a missing 3D model or an unroutable cable angle produces an `unassessed` diagnostic and makes the check incomplete; parts without a 3D body or height produce `fit-unchecked` hints. The saved enclosure of a board takes part with it. It cannot be combined with `try`.
  - `edit_assembly` runs a list of edits, all or none: `add_board` (with optional `supply: "bought" | "none"`, `bought`, `empty`), `set` (including `supply`, `bought`, `empty`, `partIsBoard`, and loose part `on`/`pose`/`thickness`/`body`), `remove`, `connect` (allowing `pins: []` to stand opposite without joining, `partIsBoard: "from" | "to"` when a host part is the mounted board, and `harness.length`), `copy_pairing`, `update_revision`, `place`, `seat` (using all touching connections between the two boards, joint statements, folded geometry, and interposer thickness), `publish`, `choose` (including `empty`, board `pose`, and loose part placement/body fields), `add_part` (with optional `on`, `pose`, `thickness`, `body`), `set_clearance` and the four cable edits. The tool list shows the fields of each in a line, and a wrong field is refused with what it takes. `set_clearance` updates the product's 1-line board-to-board clearance rule (`gap`, `severity`, `name`, `info`). `choose` sets what one variant (`in`) has for a row: `installed`, and the variant, revision or empty interfaces of a board, the cable, the lead, or the quantity, part and placement/body of something loose. `clear` makes fields as in the base design again. The other edits that name a connector, a connection or a revision take `in` as well: they read the boards as that variant has them, so `set_connector` records its statement for the revision installed there, and `seat` stores a position for that variant alone when it is another one than in the base design. Without `in` they mean the base design. `publish` with `on` offers a connector of an installed board to the products that contain this one. What is inside a child is changed in the child's own project. `connect` joins two interfaces by the names of their contacts, or by `pins` (or `[]` for non-contact relations). With `harness` it is a cable or lead, whose parts have IDs of your choice that `via` of a pin names, and the nets on both sides of such a part stay apart; optional `length` is checked against 3D distance and obstacles. Without it the boards touch, and a surface contact is used once while a plated through-hole contact may touch one board on each side. `copy_pairing` repeats the wires at other boards, matched by contact name. `seat` works out the position of a board from the contacts of a direct connection, at a given `height`. The board is not held there: seat it again when the connection changes. It is a proposal by default, and `mode: "write"` needs `--allow-write`.
  - **Cables (`ribbon`, `ffc`, `table`).** `connect_cable` installs a ribbon with IDC sockets, an FFC (including flexible-board edge fingers as a valid FFC end), or a ready-made `table` cable with explicit contact-by-contact `wires` across unequal connectors/pitches/way counts, or repeats one (`like`). For ribbons and FFCs, wiring follows from the pads, the face and direction of each socket, and the connector; `assembly_report` with `section: "cables"` shows what each end reaches, whether that is the wiring that roles, net names or an earlier acceptance ask for (`judged`), and what is not known. For `table` cables, supply clashes (`WaffleERC.supplies`), roles, and open/missing contacts are checked without pitch or way-count mismatch errors. The report never guesses. A fact that is missing is an error with a proposal and its reason where there is one: ask the user, then record the answer with `set_connector` (`kind: "ribbon" | "ffc" | "joint"`, `entry`, `contact_side`, `first`, or `opens`/`at`/`play`) and its `source`. `set_cable` changes a cable everywhere it is installed. `accept_wiring` keeps the present wires as the wanted ones and needs the `wiring` value of the report they were seen in.
  - With positions, `section: "clearance"` also gives the least length of each flat cable, what is to spare, its folds and what it goes through, and proposes the faces of the sockets that make it shortest without going through its own boards (`free` is false when no choice does that). The heights of sockets are assumed, so a length is good to about 3 mm. A cable that has to go round its own boards is led along their edges, or through a slot that is wide enough. A cable gives about 5 degrees between two boards. For other angles that are not a right angle no way is worked out: the answer is incomplete, and only a cable shorter than the straight line is an error. A cable is not checked for coming near a part, for touching another cable or itself, or for moving in use.
  - `export_assembly_step` writes a standalone whole-product AP214 STEP file (`<Product>.step` or `<Product> (<Variant>).step`) into `<project>-outputs/3d/` without running a full release or requiring `--allow-write`. It deduplicates unique `(child, board, variant)` sub-assemblies, loads Format-2 external 3D STEP part models and imported child enclosures, and includes folded flexible boards, flat/table cables and placed loose parts (`variant`, `components`, `generated_bodies`, `models`, `copper`, `silkscreen`, `holes`, `vias`, `cables`, `parts`, `enclosures`, `output_dir`, `date`). When no boards or loose parts have a position, it returns `written: false` with a note.
  - `release_assembly` takes `build`, a number of products or a list of `{variant, quantity}`. `freeze` releases the next revision of the product with it, which a product that contains this one needs. It makes one package folder for each PCB order over the whole tree, with `Connections.csv`, `Quantities.csv`, `assembly.json`, a page with the drawing and the wire table of each cable in `Cables/`, and whole-product AP214 STEP assemblies (`<Product>.step` or `3D/<Variant>.step`) for every placed build, in `<project>-outputs/releases/`. `dry_run` shows the orders, the output job set of each and every check. When a board has a position, clearance is one of the checks. `jobs` chooses another set for an order. The STEP and other files that show the 3D models of parts have those that the board's own project keeps, and a model that cannot be read is named in the checks, also by `dry_run`. `complete: false` means that something was not checked or is not in the files. Each cause of a problem is one check with an ID of its own, so a reason that was given for one does not hold for the next. A released revision of the product can be released too: only the record is added to it. The record names every product, board, variant and cable of the build and has hashes of the connections, so it can be compared with a later one. A real release needs `--allow-write`, since it is also recorded in the product. A second release of one day gets a folder of its own (`-2`).
  - `publish_interface` through `run_command`, in a board's own project, names the pads that other boards connect to (or `contacts: []` with a `connector` joint statement for non-contact parts like magnets or coils). They are frozen with its next revision.
- **Fab presets** (fab-presets): `list_fab_presets` (the JLCPCB 2/4/6-layer and 2/4-layer flexible presets with their sources), `apply_fab_preset` (rules, layer stack and the preset record in one step; a proposal by default, `mode: "plan"` for the diff; re-applying changes nothing) and `dfm_check` (manufacturability against the preset's limits, with fixes).
- **Drawings:** `edit_drawing` creates a fabrication/assembly drawing or edits one (sheets, views, linear/radial/ordinate dimensions anchored to board features, notes, callouts, revisions, title block parameters); plan by default.
- **Edit:** `annotate`, `propose_rule_change`, `stackup_propose`, `pour_copper`, `route_connection`, `autoroute_nets`, `fanout`, `replicate_layout`, `extract_layout_block`, `transplant_layout_block`, `update_board`, the authoring tools (`find_parts`, `place_part`, `connect_pins`, `add_wire`, `add_net_label`, `add_power_port`, `set_board_outline`, `move_parts`, `delete_objects`), `import_netlist`, `multi_route`, `route_bus`, `run_script` and `pipeline` (steps can pass results on with `{"$ref": "step1.result.id"}`).
  `autoroute_nets` and `fanout` take `engine: "v1" | "v2"` (default v1); both engines return a proposal unless `mode` is `write`. See [autorouter.md](autorouter.md).
- **Analysis:** `check_board_rules`, `list_source_rules`, `list_rule_sets`, `constraints`, `drc_waivers`, `si_analysis`, `si_simulate`, `signals` (signals and tags: list, declare, flip, tag, split, merge; see [high-speed.md](high-speed.md)), `xsignals`, `topology`, `field_solve`, `pdn_analyze`, `thermal_analyze`, `current_capacity_check` (IPC-2152), `stress_check`, `optimise_bom`. See [si-simulation.md](si-simulation.md) and [thermal.md](thermal.md).
- **Proposals:** `inspect_part`, `propose_component_edits`, `suggest_route`, `propose_routing`, `propose_placement`, `place_support_components`, `propose_planes` (including optional `region` polygon and `keepouts` cutout zones).
- **Libraries and parts:** `create_footprint`, `create_symbol`, `create_symbol_from_table`, `validate_library_def`, `update_parts_from_library`, `library_sources` (the project library and library folders holding Waffle, Altium, KiCad, Eagle `.lbr` or OrCAD® `.olb` libraries: indexed incrementally, searchable; folders inside the project or in `ATRIUM_LIBRARY_FOLDERS`), `library_import` (KiCad, Altium, Eagle `.lbr` and OrCAD `.olb` library files into draft components, paired inside the given files; or the components that an Altium design uses, from its `.PrjPcb`, `.SchDoc` and `.PcbDoc` files), `place_generic_part`, `edit_generic_part`, `list_generic_parts`. Exports and checks read the 3D models that KiCad parts only name from a folder of `ATRIUM_LIBRARY_FOLDERS` that holds KiCad's `.3dshapes` folders (or its `3dmodels` folder), and `${KIPRJMOD}` from the project folder; a file that is not there is named in the result.
  `footprint_wizard` is read-only: `action` `list` (50 package families and their presets, by group), `describe` (a family's default spec and fields), `generate` (IPC name, Z/G/X lands, pads, courtyard, height, sources, flagged assumptions and checks, without touching the project) or `batch` (check CSV specs). `create_footprint` takes any of those families, or `batch` (CSV/TSV: a header row with `family`, `preset`, `density`, `name` and dimension columns) and adds every good row in one proposal. Both take `round_off` (0.05 default, 0.025, 0.01, or `kicad` for KiCad's generator convention). See [footprint-wizard.md](footprint-wizard.md).
- **Review and exchange:** `diff_designs` (works on both Waffle and foreign Altium®/KiCad/Eagle/EasyEDA/OrCAD® files within workspace roots), `round_trip_report`, `list_comments`, `add_comment`, `resolve_comment`, `list_translators`, `import_design`, `export_design`, `export_altium`, and ECAD-MCAD `mcad_status`, `import_mcad_changes`, `export_idx`. [ECAD-MCAD exchange](mcad.md)
- **Guided MCP prompts:** `prompts/list` and `prompts/get` expose three built-in workflows: `audit-foreign-board`, `check-round-trip-safety`, and `transplant-eval-kit-block`.
- **Flex and rigid-flex boards:** `stackup_propose` marks the board as flex or adds flex substacks (coverlay, adhesive, polyimide, stiffener layers). `run_command` with `flex_setup` splits the board into regions, assigns their substacks and sets bend lines and stiffeners. `stackup_get` reads them back with each bend's zone width and minimum radius, and `run_drc` checks them. See the [server reference](../mcp/README.md#flex-and-rigid-flex-boards).
- **Any menu command:** `run_command` with `list_commands`. Every menu action is mapped in [headless-parity.md](headless-parity.md), and a test fails if a new action has no headless path.
- **Links:** `run_command` also lists the `butter.links.*` commands, which resolve [`waffle://` links](links.md), list references and backlinks (`includeGit` searches commit messages) and create, rebind or remove stored links. They are on in every workspace; a read-only connection offers only their inspection modes.
- **Design queries:** `find_objects` takes the [Design Query language v1](query-language.md), with `action`: `search` (default), `count` (or `count_only: true`), `plan`, `lint` (static + live-entity linter with `context: "read" | "edit" | "rule"`), `rule_applicability`, `list_saved`, `get_saved`, `save_query`, and `delete_saved` (also callable inside `pipeline`). Under `--read-only` or on foreign sources, `find_objects` exposes the seven read actions and refuses `save_query` / `delete_saved`. Legacy substring `query` parameters have been removed from `list_components`, `list_items`, `list_library`, `list_rules`, `list_source_rules`, `net_lengths`, and `select` in favor of `find_objects`. The underlying `butter.query.*` commands remain available via `run_command` for scripts and macros.

When an Altium import adopts the source rules, `run_drc` follows the saved batch selection for represented checks on that board. Use `all_checks: true` to run every enabled native check, or pass `rules` to request specific checks. Release checks run every enabled native rule.

Run `python3 mcp/server.py --project X.waffle --cli list` for the exact tool list of your build.

A failed call always returns `isError: true` with `structuredContent.error = {code, message, retryable}`
(`unknown_tool`, `invalid_arguments`, `not_found`, `write_not_allowed`, `read_only`, `no_active_project`,
`stale_source`, `stale_proposal`, `read_only_revision`, `cancelled`, `limit`, `engine_stopped`, `io_error`, `tool_failed`), so an assistant can tell a typo from a stale read
from a refused edit. `tests/integration/eco-e2e.py` runs the whole AI workflow end to end: create, place, wire,
declare a signal, ECO, plan impedance, route one net, autoroute the rest, check, waive and generate outputs.

## Review and apply changes

An edit made by a tool, a script or an extension takes along what hangs on the changed objects, as an edit in the editor does: attached dimensions, teardrops, linked channels and dynamic connectors. A proposal lists those changes too, and the answer has `notes` about them.

By default, editing tools write a proposal file, `<project>-<tool>-<random>.waffle-ai`, beside the saved project. To apply one:

1. Open **Project → AI integration → Review proposal** in the editor.
2. Waffle checks every operation against the value it expects to replace. If the design changed since the proposal was drafted, the stale operations are refused.
3. Pick the changes you want. They apply as one undo step. A proposal that changes the board revisions applies whole or not at all.

An offline client can inspect the same file using `apply_proposal` with its filename beside the bound project. To apply the exact reviewed file, use `mode: "write"` and both returned digests, `proposal_sha256` and `source_sha256`, on a write-enabled connection.

For folder projects, the source revision covers the manifest and every required authored member. A proposal records the root identity and the verified member hashes. A saved edit in any member requires a fresh review. `list_documents` reads the manifest and marks the complete revision as pending. Component and connection queries scoped to a document read that document and its display dependencies. A whole-project report requires a complete saved snapshot. If a committed transaction is awaiting recovery, the reader returns `recovery_pending`.

Start the server with `--allow-write` and request `"mode": "write"` for an edit. The server validates the edited project and checks its saved member hashes before committing the transaction.

Folder writes use the same recovery protocol as desktop saves. The receipt includes the transaction ID, the saved project revision and the paths actually changed. Backups contain the exact prior bytes of those paths. The backup and audit log live in `.waffle/local/mcp/`.

`"mode": "plan"` reports what would change without writing anything. Pass `source_sha256` to refuse the call if the file is no longer the revision you checked.

Generated files are written under `<name>-outputs/` next to the project (for `board.waffle`, `board-outputs/`). `output_dir` only chooses subfolders inside it. A manifest guards against overwriting files that Waffle did not write, and symbolic links and dot-folders are refused.

## Design translators and foreign-source bridge

`list_translators` shows the formats and supported directions in this build. Set `direction` to `"import"` or `"export"` to list the formats available for that operation.

You can bind an Altium (`.PrjPcb`, `.PcbDoc`, `.SchDoc`), KiCad (`.kicad_pro`, `.kicad_pcb`, `.kicad_sch`), Eagle (`.brd`), EasyEDA (`.epro`, `.epro2`, `.eprj3`), or OrCAD (`.dsn`) design directly with `--project` or open it inside a `--workspace-root` via `open_project`:

- **Direct read-only analysis without Save As:** Foreign-source sessions translate the design in memory and immediately expose `project_summary`, `list_documents`, `list_sheets`, `find_objects`, `inspect_board`, `list_items`, `inspect_item`, `inspect_library_def`, `list_components`, `inspect_part`, `list_nets`, `list_library`, `board_connectivity`, `list_source_rules`, `check_board_rules`, `check`, `run_drc`, `run_erc`, `dfm_check`, `list_insights`, `list_rules`, `get_rule`, `net_lengths`, `matched_length_report`, `stackup_get`, `impedance_plan`, `via_stub_report`, `si_analysis`, `pdn_analyze`, `thermal_analyze`, `current_capacity_check`, `stress_check`, `diff_designs`, `round_trip_report`, `extract_layout_block`, `render`, and fabrication/BOM/netlist outputs (when outputs are allowed). Direct in-place edits remain disabled on foreign sources so native vendor files are never silently overwritten; convert to a native Format 2.0 folder with `import_design` (`target_format: "2.0"`) or review `round_trip_report` before exporting back.
- **Automatic companion discovery:** Binding a `.PrjPcb` or `.kicad_pro` automatically discovers the project's companion schematics, boards, and libraries within the project directory (while still refusing paths that escape the directory). Multi-file OrCAD `.dsn` designs do not auto-discover companion files: pass every referenced `.dsn` and any companion `Variants.lst` file explicitly with repeatable `--source-file` arguments (or in `paths` for `import_design`).
- **Round-trip safety boundaries:** Call `round_trip_report` on any bound foreign design (or native project targeting a foreign writer) to see `boundary.safe_operations` vs `boundary.edit_and_export_back` and `warnings`, including per-feature kept/converted/lost counts from `WaffleImportExport.summary` and whether source-copy patching (`altium-source-copy`) is available.

`import_design` opens Altium, KiCad, Eagle, EasyEDA and OrCAD sources. From a native project, pass the selected files as project-relative `paths`. The importer detects their format and preserves links between explicitly selected members.

- `"mode":"preview"` returns the import report, source digests and document counts. It also works with `--read-only`.
- `"mode":"save-as"` or `"target_format":"2.0"` creates a native folder beside the source and retains an exact copy of each selected foreign source. Save and recovery use local project files independently of Git. If the default name exists, Waffle adds a numeric suffix. An explicit `destination` must be fresh.
- `"mode":"export"` with `"destination":"Exchange copy"` writes the source vendor's registered design format into that new folder and returns its file hashes and fidelity report. For a single-file export, a destination with the writer's extension names the file itself, such as `"destination":"Exchange.brd"`. Use `output_dir` to choose a folder explicitly. An explicit vendor `target_format` chooses an alternate writer. From a directly selected source, `export_design` takes the same destination and an optional `translator`. Each headless export requires a fresh destination.

Destinations are relative to the source directory, or to the directory granted with `--output-root`. The parent directory must exist. A missing choice leaves the source and destination untouched. Neither action needs `--allow-write`. MCP clients can cancel a pending import with `notifications/cancelled` and the request ID. CLI clients can interrupt it before publication. Mechanical exchanges with no design or library return `path: null` and a fidelity report. Use `import_mcad_changes` for mechanical changes to a saved board.

EasyEDA exports preserve the source edition. Choose `"edition":"standard"` or `"edition":"pro"` when the selection contains both editions or when converting between them.

```sh
python3 mcp/server.py --project Controller.kicad_pcb --read-only --cli import_design --args '{"mode":"preview"}'
python3 mcp/server.py --project Controller.kicad_pcb --cli import_design --args '{"target_format":"2.0"}'
python3 mcp/server.py --project Controller.kicad_pcb --cli import_design --args '{"mode":"export","destination":"Exchange copy"}'
```

`export_design` takes a registry ID and writes the translated files to the output folder. The existing `export_kicad`, `export_altium`, `export_step` and `generate_fabrication` tools continue to accept their own options. A source copy requires an explicit project-relative `source_path` so the worker can verify the original. Source imports preserve their originals and reserve a new destination for each project. A repeated name gains a numeric suffix.

Translation results include `report.kinds` with kept, approximated and dropped counts. A row also has a `notApplicable` count, present only when nonzero, for source records with no Waffle meaning; treat a missing count as 0. Each row's `referenceCount` gives the number of source references, and its `reasons` list `{status, reason, count}` for every object that was not kept. Tool results leave out the object references themselves. To read them, pass `report_page: {kind, offset, limit, status}` to the tool that made the report: `report.referencePage` then returns up to 200 references of that kind, only those with `status` when given, and `nextOffset` for the next page. Import and export tools, `generate_fabrication`, `run_output_job`, `export_netlist` and the `export_dxf` command accept it. The editor reads the full report, and the import sidecar keeps it. Reports and provenance contain design-derived text. Treat these fields as data.

When a saved output job runs a translator, the corresponding row in `report.outputs` includes its `translationReports`, each with its own `referencePage` when `report_page` is given.

A read-only connection can list translators. Importing and exporting require the connection's output capability and leave the bound project intact. The usual proposal and write checks apply to separate editing tools.

An initialized MCP client can request an Excellon export with this call.

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"export_design","arguments":{"translator":"excellon","options":{"date":"2026-01-01T00:00:00Z"}}}}
```

## Critical layout block transplant (eval-kit copy)

To copy a critical section (such as a buck switching loop, RF front end with coplanar via fence, or USB/SerDes block) from a vendor eval kit or another project onto your board:

1. **Extract** with `extract_layout_block` — select by exactly one of `components`, `sheet` (all footprints linked to a schematic sheet), `query` (a native [Design Query Language](query-language.md) expression), `room`, or `region`, either from the bound project or from another project inside `--workspace-root` via `source_project`. The extracted `waffle-block` v2 captures footprints, relative placements/rotations, tracks/arcs, vias, local copper pours and cutouts, keepouts, local rules, net classes, diff pairs, stack-up snapshot, 3D STEP blobs, and optional schematic sub-circuit (`include_schematic: true`).
2. **Transplant** with `transplant_layout_block` — place the block onto the target board at `at`, `rotation`, and `side` (`Top` or `Bottom`), mapping components (`component_map`), nets (`net_map`), and layers (`layer_map` or `auto_map_layers`). Control ECO binding vs. new creation with `bind_existing` (binds to existing target footprints and checks footprint pinout, mount, and pad geometry compatibility) and `create_missing` (adds new footprints and optional schematic sub-sheet via `instantiate_schematic: true` with collision-free IDs/designators and `net_prefix`).
3. **Protect, adapt, and verify** — set `lock: true` and `create_room: true` to wrap the transplanted copper and footprints in a locked room that `propose_placement` and `autoroute_nets` preserve intact. Opt in to `adapt_impedance_widths: true` to rescale controlled-impedance tracks for the target stack-up. Every transplant runs automatic repour plus verification covering stack-up deltas, `impedance_plan` checks, real-copper `si_analysis`, IPC-2152 `current_capacity_check`, and waiver-aware DRC. Set `save_to_project_blocks: true` to append the block to `project.layoutBlocks` (saved natively as a Format 2.0 `.wblock` when written or applied, reusable via `saved_block`). Proposals include a verification banner when opened in **Review proposal**.

## Command line

`--cli TOOL` runs one tool and prints JSON. The exit status is 1 when the tool fails.

```sh
P=board.waffle

# DRC gate: fail the job on any violation
python3 mcp/server.py --project $P --cli run_drc | python3 -c 'import json,sys; sys.exit(json.load(sys.stdin)["total"] > 0)'

# Reproducible fabrication ZIP (fixed timestamp gives identical bytes)
python3 mcp/server.py --project $P --cli generate_fabrication --args '{"zip": true, "date": "2026-01-01T00:00:00Z"}'

# Discover translators, then generate only Excellon drill files
python3 mcp/server.py --project $P --read-only --cli list_translators --args '{"direction":"export"}'
python3 mcp/server.py --project $P --cli export_design --args '{"translator":"excellon","options":{"date":"2026-01-01T00:00:00Z"}}'

# A saved output job set, with its DRC/ERC gates
python3 mcp/server.py --project $P --cli run_output_job --args '{"job": "JLCPCB order", "revision": "B"}'

# Annotate and save in place
python3 mcp/server.py --project $P --allow-write --cli annotate --args '{"mode": "write"}'

# Any menu command, headless
python3 mcp/server.py --project $P --cli run_command --args '{"command": "align", "args": {"designators": ["C1","C2","C3"], "mode": "top"}}'
```

`--args` accepts JSON text or `@file.json`. `--output-root DIR` changes the folder that outputs must stay inside.

### Performance diagnostics

Add `--performance` to a CLI tool invocation to print a shareable JSON
performance snapshot on stderr. For local CI, use `--performance-exact` to
receive numeric counts and timings. The tool result stays on stdout and its
normal exit status applies. A failed tool can also write its usual error to
stderr. If you share a capture from that run, copy only the final JSON line
when one is present.

The MCP server advertises `waffle/diagnostics/performance` under
`capabilities.experimental`. Send that JSON-RPC method with
`{"action":"start"}`, run the tools you want to measure, then request
`{"action":"snapshot"}` or `{"action":"stop"}`. The stop reply includes the
session's final snapshot. Add `"projection":"exact"` to a snapshot or stop
request for numeric counts and timings. The shareable projection is the default.
Starting again clears the previous session. Recording is off by default and tied
to the bound MCP connection. Replacing the JavaScript engine ends the capture
and discards its in-memory data.

The version 1 snapshot uses the same recorder as the editor. Its automation request
row covers monotonic elapsed tool time, including time in a child process. When
the host cannot supply a monotonic clock, the snapshot still reports counts and
uses `null` for exact durations or `not-measured` for shareable durations. The shareable
projection groups counts and timings into ranges. Both projections use fixed
categories. The exact projection adds `trace`: one line of text for each kind of work the
tools caused, with the requests of an analysis under it. Snapshots contain no tool names,
arguments, design details, file paths, or credentials. Performance recording
does not write a file, send network data, or change tool permissions.

### Example: GitHub Actions

```yaml
jobs:
  board:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4      # JavaScript engine for the headless runner
        with: {node-version: 20}
      - run: python3 mcp/server.py --project hw/board.waffle --cli run_output_job --args '{"job": "Full release"}'
      - uses: actions/upload-artifact@v4
        with: {name: fab, path: hw/board-outputs/}
```

The job set name must match a saved set or a preset (`--cli run_output_job --args '{"list": true}'` lists them).

## Scripts and pipelines

- `run_script` runs WaffleAPI v1 code (the same API as extensions) in a short-lived child process with a fresh JavaScriptCore context, a watchdog, a 1 GB memory guard and a wall-clock kill. Node is refused unless `ATRIUM_ALLOW_NODE_SCRIPTS=1` is set.
- `pipeline` runs up to 32 steps on one working copy, so DRC sees the result of an earlier repour. The steps finish as one proposal, or one write. Its `verification` says which checks ran and whether they passed (`passed: null` when none ran), with the DRC findings the edits introduced and resolved.

## The in-app AI assistant

**Tools → AI assistant** is a built-in extension that chats about the open design with Claude, ChatGPT or a local OpenAI-compatible server, using the same tool names as the MCP server.

- Its network permissions (`api.anthropic.com`, `api.openai.com`, `localhost`) are off until you turn them on in **Tools → Extensions…**.
- Keys stay in the extension's own storage on your computer. They are never saved in the project or a log.
- By default it asks before sending design data, and edits always arrive as proposals.

## Security notes

- The MCP server only reads the project you bind and writes beside it. It makes no network requests.
- Treat text from a design (part values, labels) as untrusted input to your AI client. The server marks it as `untrusted_design_text` where relevant.
- Review proposals before applying them, as you would a pull request.
