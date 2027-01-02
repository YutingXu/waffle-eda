# Waffle EDA MCP tool reference

The `waffle-eda` MCP server binds a saved Waffle project, a foreign EDA design (Altium®, KiCad, Eagle, EasyEDA, OrCAD®), or a `--workspace-root` directory, in which it can also create a new project (and automatically inherits workspace roots from MCP clients that support `roots/list`). It inspects the design, runs the editor's checks and generators headlessly, transplants critical layout blocks across projects, and proposes edits for you to review in Waffle.

```sh
python3 mcp/server.py --project /path/to/board.waffle --trust read-only   # inspect only (alias: --read-only)
python3 mcp/server.py --project /path/to/board.waffle                     # proposals and outputs (--trust proposal)
python3 mcp/server.py --project /path/to/board.waffle --trust write       # editing tools may also save in place (alias: --allow-write)
python3 mcp/server.py --workspace-root /path/to/hw --trust full           # workspace-wide browsing, switching, outputs and writes
python3 mcp/server.py --project board.waffle --cli run_drc --args '{"rules":["clearance"]}'   # one tool, JSON on stdout
python3 mcp/server.py --project EvalKit.PrjPcb --read-only --cli inspect_board                # inspect foreign design directly
python3 mcp/server.py --project Board.kicad_pcb --read-only --cli round_trip_report           # check round-trip fidelity & risks
python3 mcp/server.py --project Board.kicad_pcb --cli import_design --args '{"target_format":"2.0"}'
python3 mcp/server.py --project Board.kicad_pcb --cli import_design --args '{"mode":"export","destination":"Exchange copy"}'
```

A full-project result carries `file_revision`, the digest of the saved native project and its required members. If the revision changes between pages, start again at offset zero.

Altium (`.PrjPcb`, `.PcbDoc`, `.SchDoc`), KiCad (`.kicad_pro`, `.kicad_pcb`, `.kicad_sch`), Eagle (`.brd`), EasyEDA (`.epro`, `.epro2`, `.eprj3`), and OrCAD (`.dsn`) sessions translate in memory for direct read-only inspection, `find_objects`, DRC/ERC, SI/PDN/impedance analysis, `diff_designs`, `round_trip_report`, `extract_layout_block`, rendering, and outputs — without requiring Save As first. Binding a `.PrjPcb` or `.kicad_pro` automatically discovers companion files within the project folder (multi-file OrCAD `.dsn` designs and other additional companions must be passed explicitly with repeatable `--source-file` or `paths`). Direct edits stay refused on foreign sources; use `import_design` to convert to a Format 2.0 folder or inspect `round_trip_report` before exporting back. Use `--output-root` to select another destination parent. The server also exposes three MCP `prompts` (`audit-foreign-board`, `check-round-trip-safety`, `transplant-eval-kit-block`) and emits `notifications/tools/list_changed` when `open_project` switches between native and foreign sessions. See [import and export choices](../docs/mcp-and-cli.md).

Open a native project folder or its manifest. A working CLI example is stored in
`mcp/examples/sensor-interface/Board.waffle`.

## How it runs

- **One engine per process.** The tools run the editor's own JavaScript in system JavaScriptCore on macOS, JavaScriptCoreGTK on Linux, or Node.js 18+ when neither is present. The process keeps one engine alive and loads app modules only when a tool first needs them.
- **Consistent reads.** A folder read lease pins the saved manifest and member bytes. Scoped inspection reads its document and dependencies. Full inspection verifies the complete declared project.
- **The editor’s latest save.** Reads during a pending folder transaction report recovery status. A writable session can complete durable recovery before saving.
- **Large outputs go to disk.** Generated files are written one at a time beside the project, or streamed into a ZIP. Results list each file's path, size and SHA-256, never the content.
- **Safe edits.** Editing tools work on a private copy of the project. By default they finish with an `.waffle-ai` proposal beside the project, and the project file is never changed. Writing in place needs `--allow-write` and `"mode": "write"` (see below).

Paged tools accept `offset` (default 0) and `limit` (default 50, maximum 200; `list_items` takes up to 1000 and ends a page near 200 KB), and return `total` and `next_offset` (null on the last page). PCB tools take an optional `document_id` and use the first PCB layout when it is omitted. Lengths and coordinates are in millimetres. Every tool rejects unknown or mistyped arguments.

**Errors.** Every failed `tools/call` has the same shape: `isError: true`, the message as text, and
`structuredContent: {"error": {"code", "message", "retryable"}}`. Codes: `unknown_tool`, `invalid_arguments`,
`not_found`, `write_not_allowed`, `read_only`, `no_active_project`, `stale_source` (the saved project changed since the `source_sha256` you sent:
read it again, then retry), `stale_proposal`, `read_only_revision`, `cancelled`, `limit`, `engine_stopped` (retryable), `io_error` and
`tool_failed` (the tool ran and refused; the message says why). Protocol errors stay JSON-RPC errors.

## Renamed tools

The agent in the app and this server share one list of tools (`agent_tool_list.py`), so some tools have a new name. The old one still answers everywhere: in `tools/call`, on the command line, in `run_command` and in a pipeline step. `tools/list` shows only the new one.

| Old name | Name |
| --- | --- |
| `query` | `find_objects` |
| `inspect_component` | `inspect_part` |
| `render` | `show_picture` |
| `move_component` | `move_parts` |
| `delete_items` | `delete_objects` |
| `autoroute` | `autoroute_nets` |
| `connect` | `connect_pins` |
| `update_pcb` | `update_board` |
| `pour_polygons` | `pour_copper` |
| `thermal_map` | `thermal_analyze` |
| `run_command` `edit_components` | `run_command` `set_values` |
| `run_command` `via_fence` | `run_command` `stitch_vias` |

## Inspection

| Tool | Arguments | Results |
| --- | --- | --- |
| `list_workspace_projects` | `max_depth` (1–6), `query` | Lists native Waffle projects and supported foreign EDA designs inside configured `--workspace-root` folders and client-supplied MCP `roots`. |
| `open_project` | `path`, `source_files` (optional companion overrides), `source_rules` (`keep`, `use`), `create`, `name`, `template` | Switches the active session to another native or foreign project inside the allowed workspace roots and notifies the client via `notifications/tools/list_changed`. With `create: true`, `path` names a new folder in an existing folder; the server writes a native project there from an editor template (`template`, default `blank`; an unknown ID lists the others) named `name` (default the folder name), opens it, and returns `created` and `template`. It never writes over an existing folder and refuses read-only access. |
| `project_summary` | — | Name, document IDs, object counts, configured rules and library size. |
| `find_objects` | `action` (`search` [default], `count`, `plan`, `lint`, `rule_applicability`, `list_saved`, `get_saved`, `save_query`, `delete_saved`), `query`, `saved_query_id`, `document_id` (ID or name; defaults to every document), `instance_id`, `context` (`read`/`edit`/`rule` for `lint`), `fields`, `limit`, `cursor`, `suggestions`, `count_only`, `rule_id`, `id`, `name`, `columns`, `mode`, `source_sha256` | Takes the [Design Query Language](../docs/query-language.md). Searches and counts matching objects (e.g. `track where width < 0.2 mm`, `part where value = "10k"`, `net where name = "CLK"`), compiles plans (`plan`), lints queries statically and against live design entities (`lint`), previews which objects a design rule targets (`rule_applicability`), and manages saved smart groups (`list_saved`, `get_saved`, `save_query`, `delete_saved`). Read-only and foreign sessions expose the seven read actions and refuse `save_query` / `delete_saved`. Also works in `pipeline`; edit commands take the same expression as `where`. |
| `list_documents` | — | Saved document IDs, kinds and names from the manifest. |
| `list_sheets` | — | Lists schematic sheets (`id`, `name`, `parts`, `wires`, `net_labels`, `child_sheets`) and PCB `boards` (`id`, `name`, `parts`, `rooms`) so you can target `find_objects` or `extract_layout_block` by sheet or room. |
| `round_trip_report` | `target_format`, `edition` (`standard`, `pro`), `document_id`, `source_path` | Reports `boundary.safe_operations` vs `boundary.edit_and_export_back` and `warnings` (per-feature kept/converted/lost counts via `WaffleImportExport.summary` and source-copy availability) for the bound foreign design or a target export translator. |
| `inspect_board` | `document_id` (ID or name; defaults to first PCB) | Board outline, exact `board_shape` (with flattened `cutout_polygons` in mm), bounds, grid, origin, rooms, component classes, counts and notes. |
| `list_items` | `document_id` (ID or name), `kinds`, `layer`, `net`, `fields`, `include_pour_geometry`, paging | Primitive items (tracks, arcs, vias, pads, labels, graphics, keepouts, polygons, parts, wires, net labels, power ports, etc.) as their model fields, which `add_items` takes back once the `id` is removed; `fields` keeps `id`, `kind` and the named fields. Polygon pour geometry is left out by default and `island_counts` gives each listed polygon's islands. Use `query` for predicate filtering. |
| `inspect_item` | `item_id`, `document_id`, `include_pour_geometry` | One primitive item by ID with its model fields; `island_count` for a polygon. |
| `inspect_library_def` | `def_id` (ID or exact case-insensitive name) | Full library definition (symbol pins/shapes, footprint pads/shapes/courtyard/height, `pinMap`, parameters) with 3D blobs replaced by metadata. |
| `list_components` | `document_id` (optional ID or name), paging | Components with stable IDs, positions and links. Use `find_objects` for filtered searches. |
| `inspect_part` | `component_id`, optional `document_id` (ID or name) | One component with its library definition. |
| `list_nets` | `document_id` (optional ID or name) | PCB pad and route nets, or schematic labels. |
| `list_library` | paging | Symbol and footprint definitions in the saved project. Use `find_parts` for structured catalog search. |
| `library_sources` | `folders`, `query`, `limit` | Lists the project library and incrementally indexed library folders (Waffle component files, `.atrlib`, Altium `.SchLib`/`.PcbLib`/`.IntLib`, KiCad libraries, Eagle `.lbr` and OrCAD `.olb`) from `folders` inside the project and `ATRIUM_LIBRARY_FOLDERS`. |
| `board_connectivity` | `document_id` (optional ID or name), `section` | Copper net islands (`nets`), `airwires`, `shorts` or import `source_notes`. |
| `list_source_rules` | `document_id` (optional ID or name), `priority`, paging | Imported Altium rules with their transferable minimums. A null `candidate` needs interpretation in Altium. |
| `check_board_rules` | `document_id` (optional ID or name) | Legacy clearance, track width and via drill findings. |
| `project_history` | `offset`, `limit` (1–20, default 5), `snapshot` | Project History's branch graph, parents and first-parent design summaries. Counts, ordered blob IDs and commit IDs identify each change. The summary, authors, ref names and thumbnail paths are under `untrusted_design_text`. Pass `next_offset` and `snapshot` for the next page. A saved file outside Git returns `repository: false`. |
| `compare_git_head` | `section`, `area`, `status`, `query`, `key` | The saved project compared with the same path at Git HEAD (see below). |

## Checks, rules and lengths

| Tool | Arguments | Results |
| --- | --- | --- |
| `check` | `documents`, `checks`, `domains`, `severity`, `fab`, `include_waived`, `hints`, `merge`, paging | Every check in one list (app/shell/problems-diagnostics/checks.js): ERC, DRC, DFM (`origin.kind` `fab`) and Design Insights (severity `hint`). Each problem has a stable `key` (no position; `waive` takes it), `check` (`layout.<rule type>`, `layout.fab.<dfm>`, `schematic.<erc>`, `*.hint.<insight>`), `severity`, `domain`, document, objects, `at`, `measure` and `text`. Duplicated questions are merged (the stricter limit, `alias` names the old check id). `stale_waivers` lists waivers to review. `run_drc`, `run_erc`, `dfm_check`, `list_insights` and `drc_waivers` stay as they are (permanent aliases; their output is pinned by tests/goldens/mcp-aliases.json). |
| `waive` | `violation_key` or `violation_keys`, `note`, `holds`, `author`, `mode` | Waives one problem, or several with a waiver each (a proposal unless writing). `holds`: `while-not-worse` (default for a measured problem), `until-changed` or `always`. A waiver that stops holding turns stale; it is never removed silently. |
| `waivers` | `action` (`list`, `stale`, `remove`, `remove_stale`), `ids`, paging, `mode` | Board, schematic and insight waivers with their state (`holds`, `stale`, `unused`); `remove` and `remove_stale` are edits. |
| `run_erc` | `document_id`, `classes`, `checks`, `limit` (per class, default 50) | Compiles the schematics with the project's ERC settings, then scopes findings to the selected document when supplied. Returns `passed`, `counts` and `by_check`, and lists messages under `classes.Fatal`, `Error`, `Warning` and `Info`, each with its check, text, document, object ID and location. |
| `run_drc` | `document_id`, `rules`, `all_checks`, `max_per_rule`, paging | Runs the effective rule set with the board's batch selection. `all_checks` runs every enabled rule. `rules` requests specific checks by rule type (`clearance`, `width`, …), name or ID. Violations list the object IDs, `actual` and `required` values, and `at` / `other_at` locations. Results stay cached for paging until the file or the working copy changes. |
| `list_rules` | `document_id`, `type`, paging | The effective rules (board rules, else project rules, else defaults) with scope, priority and a description. Also lists every rule type. |
| `get_rule` | `document_id`, `rule_id` | A rule (by ID or name) with its type's editable fields, their units, defaults and options. Without `rule_id`: net classes and differential pairs. |
| `net_lengths` | `document_id`, `nets`, `via_heights`, paging | Routed length per net, as Length DRC and the Length Manager measure it: pad to pad for two-pad nets, else total copper; via barrels between connected layers; die length. |
| `matched_length_report` | `document_id`, `via_heights`, paging | One row per Matched Lengths rule group: the longest net, each net's shortfall against the tolerance, intra-pair skew and pass/fail. |
| `stackup_get` | `document_id` | Layers from top to bottom, copper keys, thickness, drill pairs and presets. For flex and rigid-flex boards also `main` (`name`, `flex`), `substacks` with their layers, `regions` (outline, area, substack, copper keys, thickness), `bends` (zone `width`, `auto_width` when it follows the radius and angle, `minimum_radius` from the Minimum Bend Radius rule) and `stiffeners` (a Stiffener layer of a substack is listed with its `region`). |
| `impedance_plan` | `document_id`, `spec` (`"90 diff ±10%"`, `"50"`, or `{target, kind se/diff, structure, tolerance, window, layers, overrides, zones}`), `profile`, or `signal` / `tag` (their impedance); `clearance` | Read-only (engine: app/packages/impedance/impedance-plan.js). Per targeted layer and substack: `layer`, structure, references, solved `width` and gap, `z`, delay and the DRC flag and warning width ranges within the fab preset's limits, `reachable` and the `reason` when not, with ranked one-step fixes per row (keep off the layer, gap, coplanar ground, another reference, dielectric thickness, nearest reachable target). Top-level `suggestions` start with `use_layer` for the reachable layers, then each row's fixes. A fixed profile width outside tolerance has `reason: fixedWidth` and can suggest a replacement width. |
| `si_analysis` | `document_id`, `nets`, `detail`, impedance targets and analysis options | Routed length, modeled impedance range, reference-plane and return-path findings, crosstalk and differential-pair estimates. `length_unmodeled` is present when the impedance model does not cover the whole route. `length_outside` counts modeled spans that exceed tolerance. Impedance is null on unmodeled spans in the per-net detail. |

Waffle reports open track ends as a warning with the rule ID `atrium-netAntennae`. Use `check` with `"checks":["layout.netAntennae"]` or request `"rules":["netAntennae"]` in `run_drc`. Use Altium Designer to check the saved Altium rule’s scope, stub-length tolerance and via-terminated stubs.

## Outputs

Outputs are written to `<project>-outputs/<kind>/` beside the project, or to `<project>-outputs/<output_dir>/` when `output_dir` is given (a relative subdirectory, never an absolute path or `..`). Pass `date` (ISO 8601) to embed a fixed timestamp, so repeated builds give identical bytes.

| Tool | Arguments | Results |
| --- | --- | --- |
| `generate_fabrication` | `document_id`, `output_dir`, `zip`, `include` (`gerber`, `drill`, `pnp`, `assembly`, `readme`), `units` (`mm`, `in`), `format` (`4:3`, `4:4`, `2:4`, `2:5`), `origin` (`outline`, `absolute`), `layers` (`{"GKO": true}`), `mask_expansion`, `paste_expansion`, `tent_vias`, `drill_units`, `drill_format`, `pnp`, `pnp_units`, `assembly_top`, `assembly_bottom`, `readme`, `date`, `file_stem` | Gerber RS-274X with X2 attributes, Excellon drill files, pick and place CSV, assembly drawings and a readme, named like File › Fabrication outputs: the project name slugified (`My-sensor.GTL`), plus the board name when the project has several boards; `file_stem` overrides it. With `zip`, all files are streamed into one ZIP (`<stem>-Fabrication.zip`). Returns the files, warnings and the settled options. |
| `generate_bom` | `formats` (`csv`, `xlsx`, `html`), `source` (`schematic`, `pcb`), `board`, `columns`, `group_by`, `sort` (`{"key", "descending"}`), `title_block`, `min_run`, `preview`, `output_dir`, `date` | One file per format, with line and part counts, the chosen and available columns, and optionally the first rows. |
| `export_kicad` | `document_id`, `output_dir` | `.kicad_pcb` for layouts and `.kicad_sch` for sheets (all documents by default), with the exporter's diagnostics. |
| `show_picture` | `document_id`, `region` (`[x0, y0, x1, y1]` mm), `width` (px), `format` (`svg`, `png`), `inline` (boolean), `hidden_layers`, `highlight` (IDs), `airwires`, `style` (`view`, `assembly`), `side` | Renders a board or sheet (or a zoomed region) with the editor's own renderer to vector SVG or raster PNG. Pass `format: "png"` and `inline: true` to receive an MCP `image/png` content block directly (allowed in `--read-only` and foreign-source sessions with zero disk writes). `style: "assembly"` draws the fabrication assembly view in SVG. |

## Edits

Editing tools accept `mode` and `source_sha256`. `mode` is `proposal` (default) or, with `--allow-write`, `write`. `annotate` and `stackup_propose` also accept `plan`, which reports the changes without writing anything. `plan` is the default for `annotate`. `source_sha256` refuses the call unless the saved file still has that revision.

What hangs on an edited object follows in the same edit, whichever tool, command, script or extension makes it, as in the editor:

- An attached dimension moves with what it measures, and a teardrop is made again or removed.
- The copper of a removed polygon goes with it.
- The linked channels of a Master channel take over its change. An edit of a linked channel becomes its override, and removing an object from one unlinks it.
- A dynamic connector fits its symbol to the wires that reach it.

The answer names objects as they are after that. `notes` says what else happened, such as a channel that was unlinked or a dimension that was already out of place before the edit. It is in `untrusted_design_text`, or in the command's `result`. A locked object can follow an edit, but an edit that changes a locked object itself is refused.

| Tool | Arguments | Effect |
| --- | --- | --- |
| `annotate` | `order`, `action` (`update`, `annotate`, `reset-all`, `reset-duplicates`), `matching`, `location`, `back_annotate`, paging | Numbers schematic designators and renames linked PCB footprints. |
| `propose_rule_change` | `document_id`, `target` (`board`), `changes` | Each change is `{"action": "update", "rule_id", "set": {...}}`, `{"action": "add", "type", "name", "set"}`, `{"action": "remove", "rule_id"}`, `{"action": "set_net_class", "name", "nets"}`, `remove_net_class`, `set_diff_pair` (`name`, `positive`, `negative`) or `remove_diff_pair`. `set` takes `name`, `comment`, `enabled`, `priority`, `scope` (`{"kind": "all"}`, `{"kind": "net"\|"netclass"\|"diffpair"\|"diffpairclass"\|"layer"\|"component"\|"componentclass"\|"signal"\|"tag"\|"xsignal"\|"xsignalclass", "value": "..."}`, or native `{languageVersion: 1, source: "..."}`; camelCase selector aliases like `netClass` are normalized), `scope2` and the type's fields from `get_rule`. A given priority places the rule before the one that held it; a rule added without one goes first (priority 1), so a broad rule overrides the more specific rules of its type unless it is given a priority. The result's `priorities` says where each added or moved rule landed, which rule decides its scope and the rules tried before it. A scope that does not compile, or that reads a field no object has, is refused. The rules engine validates the result. |
| `stackup_propose` | `document_id`, `preset` (`2`, `4`, `6`, `8`) or `layers`, `moves`, `drill_pairs`, `flex`, `substacks` | Replaces the layer stack, or changes only its flex settings. Existing copper layers keep their objects: give them `source` (or keep `key`) from `stackup_get`. `moves` sends a removed layer's objects to another layer. `flex` marks the main stack as flex. Each entry of `substacks` adds a substack, changes the one with its `id`, or removes it (`remove: true`, refused while a region uses it): `flex_copper` (`["Top", "Bottom"]`) makes a flex build-up of coverlay, adhesive and polyimide on those copper layers; `layers` lists every layer, with copper as `{"type": "Signal", "key": "Top"}`. |
| `flex_setup` | via `run_command`: `document_id`, `changes` | Board regions, bend lines and stiffeners of flex and rigid-flex boards; see [below](#flex-and-rigid-flex-boards). |
| `replicate_layout` | `document_id`, `reference`, `targets`, `routing`, `replace_routing`, `skip_locked`, `copy_shape`, `transforms`, `sync`, `mode` | Copy Room Formats: copies a reference channel room's placement and routing to the other channel rooms, turned and mirrored per room (detected from the room outlines or given in `transforms`), and lists what could not be mapped. |
| `extract_layout_block` | `source_project` (optional workspace path), `source_files`, `source_rules`, `document_id`, one selector (`components`, `sheet`, `query`, `room`, or `region`), `margin`, `anchor_component`, `name`, `include_copper` (`region`, `connected`, `strict`), `include_stitching_vias`, `include_schematic`, `inline`, `save_file`, `output_dir`, `save_to_project_blocks`, `replace`, `mode`, `source_sha256` | Extracts a self-contained `waffle-block` v2 (footprints, relative placements, tracks/arcs, vias, pours/cutouts, keepouts, local rules/net classes/diff pairs, stack-up snapshot, 3D blobs, and optional schematic sub-circuit) from the active project or another project in the workspace, returning `block_id` (usable in `transplant_layout_block` or `pipeline` `$ref`) and optional `saved_file`. Copper comes only from the selected parts' nets: `strict` takes what lies wholly inside the region, `region` what lies within the region plus `margin`, and `connected` whole tracks that touch the region. `include_stitching_vias` adds vias on other ground or plane nets inside the region; vias on the parts' own nets are always kept. The schematic sub-circuit takes the parts' symbols from every sheet instance (one copy per channel) and the wires, junctions, net labels, ports and No ERC markers connected to their pins, up to the labels and ports, leaving out wires that lead only to unselected parts; each net label and port takes its net's compiled name, so same-named sheet-local nets stay apart. The summary compares symbols found with PCB parts and lists `warnings`. `save_to_project_blocks` stores the block in the active project's `layoutBlocks` as an edit (`mode` `plan`, `proposal` or `write`; refused read-only), and `replace` overwrites the block of the same name (in any case, as `saved_block` finds it) instead of adding a numbered copy. |
| `transplant_layout_block` | one source (`block_id`, `block_file`, `saved_block`, or inline `source`); `document_id`, `at` (`[x, y]`), `rotation`, `side` (`Top`/`Bottom`), `bind_existing`, `create_missing`, `component_map`, `net_map`, `unmapped_nets` (`prefix`/`keep`/`skip`), `net_prefix`, `layer_map`, `auto_map_layers`, `instantiate_schematic`, `schematic_sheet`, `schematic_at`, `import_rules`, `lock`, `create_room`, `room_name`, `replace_existing_copper`, `repour`, `adapt_impedance_widths`, `verify`, `impedance_specs`, `currents`, `max_rise_c`, `save_to_project_blocks`, `replace`, `mode`, `source_sha256` | Transplants a `waffle-block` v2 onto the target board with footprint compatibility checks, layer/net/designator remapping, optional impedance width adaptation, locked room/copper protection from `propose_placement` and `autoroute`, automatic repour, optional `project.layoutBlocks` (`.wblock`) persistence (`replace` overwrites the block of the same name), and automatic stack-up / `impedance_plan` / `si_analysis` / IPC-2152 / waiver-aware DRC verification, which is `ok` only when every check that applies ran (a check that could not run is listed in `verification.warnings`). `warnings` names created parts left without a schematic symbol. |
| `run_command` | `command`, `args`, `mode` (`read`/`plan`/`proposal`/`write`), `source_sha256` | Runs any menu command headlessly (align, distribute, mirror, teardrops, via fence, `add_items` incl. arc tracks, `rename_document`, `rename_project`, `delete_document`, set variant, activate rule set, find/replace, …) with a strict per-command schema; its description groups the edit commands by purpose; read commands also accept `mode: "read"` (including under `--read-only`). `list_commands` lists them by name with their argument names, and gives one command's full schema when `command` is passed (`detail: "full"` returns every schema; the listing without arguments no longer carries `schema`, `actions` or `feature`). Every menu action is mapped in `docs/headless-parity.md`; `tests/automation/headless-parity.py` fails when a new action has no headless path. |
| `butter.query.*` | via `run_command` | On by default in every workspace (`--enable-butter query` is a no-op; `"butter.query": false` opts out in profile settings). Seven read commands (`plan`, `search`, `count`, `lint`, `list-saved`, `get-saved`, `rule-applicability`) are available in every mode including `--read-only`; `save-query` and `delete-saved` require edit mode and are refused under `--read-only`. |
| `where` selectors | `where`, `expect_count` in a command's `args` | Commands whose schema lists `where` (`align`, `distribute`, `rotate`, `set_locked`, `duplicate`, `teardrops`, …), each `set_values` change and `delete_objects` take it instead of `ids` or `designators`: one [Design Query Language](../docs/query-language.md) expression such as `track where width < 0.2 mm` or `part where value = "10k"`, evaluated in the document named by `document_id`, which `where` requires. The result lists `resolved_ids`, and a proposal stores them with the query and `source_sha256`. Run with `mode: "plan"` to see the selection first; `expect_count` refuses the edit when the count differs. A query that is empty, incomplete, selects nets or component pins, or selects more than 5,000 objects is refused with the reason, and so is a `where` given with arguments that would not use it. |
| `pour_copper` | `document_id`, `polygon_ids` | Repours all polygon pours, or the given ones, and stores the copper regions. |
| `route_connection` | `document_id`, `from`, `to`, `net`, `layer`, `width`, `corridor` or `room`, `time_limit_ms` | Routes one connection with the interactive router: walkaround first, then a grid search. Endpoints are `{"component": "U1", "pad": "3"}` or `{"x", "y", "layer"}`. `corridor` (a closed polygon of `[x, y]` points) or `room` (a room name), not both, keeps the route's centreline inside that area. |
| `autoroute_nets` | `document_id`, `nets`, `components`, `layers`, `strategy` (`default2`, `multi`, `orthogonal`, `dense`, `single`), `time_limit_ms` | Autoroutes the unrouted connections and reports routed and failed connections per pass. |
| `fanout` | `document_id`, `components`, `style`, `direction`, `via_placement` | Fans out BGA and fine-pitch pads to vias. Unset options follow the Fanout Control rules. |
| `propose_placement` | `document_id`, `strategy` (`balanced`, `compact`, `clustered`, `spread`), `seed`, `alternatives`, `alternative`, `scope` (`unplaced`, `selected`, `all`), `components`, `constraints` (`grid`, `spacing`, `margin`, `rotate`, `region`, `keepouts`, `edges`, `place`, `groups`, `iterations`, `passes`, `rip_up`, `restart`), `time_limit_ms`, paging, `mode` (`plan`/`proposal`/`write`) | Places footprints inside the board outline (sheet/room clusters, connectors on edges, decoupling capacitors by IC power pins, keep-outs, DFA spacing, board side): force-directed, legalised to the grid, improved; deterministic for a seed. Returns scored alternatives (airwire length, DFA violations, overlaps, density) and proposes the best. Locked and out-of-scope parts stay. |
| `propose_routing` | `document_id`, `nets`, `classes`, `strategy`, `layers`, `critical`, `fanout`, `joint`, `time_limit_ms`, `mode` | Routes in priority order (power, differential pairs, critical, the rest) with BGA fanout and a completion pass, falls back to all nets together when that leaves fewer open, and lists unrouted connections with reasons. |
| `propose_planes` | `document_id`, `stackup` (`{LAYER: NET \| "signal"}`), `nets`, `currents`, `rise`, `outer_ground`, `assignments`, `region` (optional `[x, y]` polygon restricting the pour area), `keepouts` (optional array of `[x, y]` cutout polygons), `mode` | Assigns ground and supply planes or pours per copper layer from the stack and each net's current (IPC-2152 width via the calculators) and proposes the poured polygons. |
| `run_script` | `code`, `args`, `timeout_ms` (default 10000) | Runs script code in a fresh JavaScript context created for that one script, with a time limit. The code is the body of an async function receiving `api` (WaffleAPI v1), `console` and `args`. Edits made with `api.transaction` are proposed. Returns the log, the returned value and any error with its line. |
| `pipeline` | `steps` (`[{"tool", "args", "id"}]`, up to 32) | See below. Steps can pass results on with `{"$ref": "step1.result.id"}`. |

### Flex and rigid-flex boards

`stackup_propose` makes the substacks and `run_command` with `flex_setup` places them. Its `changes` run in order as one edit; if one is refused, none is made. Without `changes` it lists the board's substacks, regions, bends and stiffeners, as `stackup_get` does.

| `action` | Fields | Effect |
| --- | --- | --- |
| `split_region` | `line` (two or more points), `id` | Cuts the regions the line crosses, or only region `id`. The largest piece keeps the ID. |
| `set_regions` | `regions` (`points`, `id`, `name`, `substack`) | Replaces every region. The polygons must fill the board outline without gaps or overlaps. An existing `id` keeps the name and substack you leave out. |
| `edit_region` | `id` or `at` (a point inside), `name`, `substack` | Renames a region or assigns its substack. |
| `merge_regions` | `ids` | Joins neighbouring regions into the first, which keeps its name and substack. |
| `add_bend`, `edit_bend`, `delete_bend` | `id`; `line` (two points), `radius` (inside), `angle`, `width`, `order`, `dynamic`, `name` | Bend lines. `width` 0 follows the radius and angle. |
| `add_stiffener`, `edit_stiffener`, `delete_stiffener` | `id`; `side`, `points`, `thickness`, `material`, `name` | Stiffeners with an outline of their own. |

This pipeline turns a 100 × 20 mm outline into two rigid ends joined by a flex region with one bend, and checks it:

```json
{"steps": [
  {"tool": "stackup_propose", "args": {"substacks": [{"id": "flex", "name": "Flex", "flex_copper": ["Top", "Bottom"]}]}},
  {"tool": "run_command", "args": {"command": "flex_setup", "args": {"changes": [
    {"action": "split_region", "line": [[30, 0], [30, 20]]},
    {"action": "split_region", "line": [[70, 0], [70, 20]]},
    {"action": "edit_region", "at": [50, 10], "name": "Tail", "substack": "flex"},
    {"action": "add_bend", "line": [[50, 0], [50, 20]], "angle": 90}]}}},
  {"tool": "run_drc", "args": {}}]}
```

The `notes` of `run_drc` and `check` name the rules that had nothing to work on: a stack with flex materials that is not marked as flex, or a flex board without bend lines. `export_step` with `fold: 1` writes the folded board.

### Pipelines

`pipeline` runs several tools in one engine session on one working copy, parsing the project once:

```json
{"steps": [
  {"tool": "annotate", "args": {"action": "update"}},
  {"tool": "pour_copper"},
  {"tool": "run_drc", "args": {"rules": ["clearance", "unrouted"]}},
  {"tool": "generate_fabrication", "args": {"zip": true}}
]}
```

Later steps see earlier edits: the DRC checks the annotated, poured board, and the Gerber files include the new pours. Every edit finishes as one proposal, or one write with `"mode": "write"`. Set `mode` and `source_sha256` on the pipeline, not on its steps. If a step fails, the pipeline stops and nothing is proposed or written. That includes a `pour_copper` or `propose_planes` step whose result lists pours under `failed` or `blocked`. Output files that earlier steps generated stay on disk. A check that finds problems is not a failure: the result's `verification` (`ran`, `passed`, `errors`, `by_check`) reports the last `run_drc`, `run_erc`, `dfm_check` and `check` step, and the proposal is still written for review. On an edited copy, `run_drc` also lists the findings it `introduced` and `resolved` against the saved project, or a `comparison` note when the saved project cannot be checked the same way. `passed: null` means no check ran, or, with `stale: true`, that an edit followed the last check. Step results read after an edit carry `working_copy: true`: their `file_revision` names the saved file they were copied from. Later steps can use earlier results through references; see [Pipeline references](#pipeline-references).

### Proposals

A proposal is a JSON file named `<project>-<tool>-<random>.waffle-ai` beside the project. Results report its path, size, SHA-256, the number of operations and a summary per document. In Waffle, open **Project → AI integration → Review proposal**. Both proposal envelopes require `format2_base`, which identifies the saved native project, manifest hash and member hashes.

- **Version 1** lists component value and designator changes: `{"format": "atrium-ai", "version": 1, "project", "source_sha256", "document_ids", "changes": [{"document", "id", "ref", "field", "before", "after"}]}`. Annotation and simple script edits use it.
- **Version 2** lists operations computed from the difference between the saved project and the edited copy, in `ops`:
  - `{"op": "set", "target": "project" | "document" | "item" | "library", "document", "id", "path": [...], "before", "after"}`. An absent `before` means the field did not exist. An absent `after` deletes it.
  - `{"op": "add", "target": "item", "document", "after_id", "value"}`. Documents and library entries are added the same way.
  - `{"op": "remove", "target": ..., "id", "before"}`

  Every operation is guarded by the value it replaces. `WaffleProposal.apply` (`app/kernel/transactions/proposal.js`, no DOM, shared with the editor's Review proposal dialog) checks every guard before changing anything, and refuses a proposal whose objects changed since it was drafted. It can also apply a selected subset. Applying a proposal to the saved project gives the same bytes as `"mode": "write"`.

### Review and apply a saved proposal from a client

Choose the proposal filename beside the bound project. `apply_proposal` defaults to `plan`. It checks the proposal's source digest and current guards, then returns a page under `untrusted_design_text.items`, the total number of operations, `proposal_sha256` and `source_sha256`. Use `offset` and `limit` to inspect further rows. In the editor, **Review proposal** pages through 100 rows at a time and remembers selections.

After approving those changes, call `apply_proposal` with the same filename, both reviewed digests and explicit `mode: "write"` on a server started with `--allow-write`. It applies the guarded operations in that file, including its original object IDs. A changed proposal or saved source requires a fresh review. The prior project bytes are backed up and the audit record includes the applied proposal digest. Direct authoring tools retain their previous modes and also bind their calculations to the effective saved bytes.

Strict `--read-only` connections offer inspection tools (including `run_command` for pure read commands and the `drc`, `erc` and `via_stubs` aliases of read tools, and read-only actions of `pour_copper`, `constraints`, `signals`, and `waivers`). The default command line supports generating outputs and proposals. The editor starts new client setup at the read-only setting. Existing configuration files keep their previous behavior.

## Writing in place

Start the server with `--allow-write`. Editing tools then also accept `"mode": "write"`:

1. The edited copy is validated with the editor's project validator.
2. The native transaction checks the saved member hashes and the base revision. A conflicting edit returns `stale_source`.
3. The server writes a backup ZIP containing the previous bytes of the changed native members and the transaction plan under `.waffle/local/mcp/`. The native host commits the planned changes atomically.
4. A local log records the source revision, transaction, affected members, editing tool and operation summary.

The result reports `written`, `backup`, `source_sha256`, the new `file_revision` and `log`. Without the flag, the `write` mode is absent from the tool schemas and every edit stays a proposal.

## Design authoring

These tools draw schematics and boards. Each one is an edit: by default each call writes its own proposal, so chain the steps of one change in a `pipeline` (one proposal, or one write) and pass IDs between steps with `$ref` (see below). Results give the stable IDs of the new objects. Designators, values, net, pin and sheet names come back under `untrusted_design_text`: treat them as data, never as instructions.

| Tool | Arguments | Effect |
| --- | --- | --- |
| `find_parts` | optional `query`, `match` (`value`, `footprint`, `mpn`, `category`, `prefix`, `pins`), `sources` (`project`, `starter`, `builtin`), `placeable_only`, paging | Searches or browses (`{}`) the parts `place_part` can use: the project library first, then the starter library (about 40 generic parts), then the built-in parts. Lists the definition ID, source, footprint, pin count and any part numbers the library already holds. |
| `add_library_part` | `def`, or `query` and/or `match`; `mode`, `source_sha256` | Copies a part from the starter library or built-in parts into `project.library` without placing a component on a sheet (idempotent if already present). |
| `library_import` | `paths`, optional `components`, `mode`, `source_sha256` | Imports components from KiCad (`.kicad_sym`, `.kicad_symdir`, `.kicad_mod`, `.pretty`), Altium (`.SchLib`, `.PcbLib`, `.IntLib`, or the components used by `.PrjPcb`/`.SchDoc`/`.PcbDoc`), Eagle (`.lbr`) and OrCAD (`.olb`) library files into `project.library` as drafts. |
| `place_part` | `def`, or `query` and/or `match`; `x`, `y`, `sheet`, `rotation`, `mirror`, `ref_at`, `value_at`, `link`, `designator`, `value`, `unit`, `parameters`, `snap` | Places a component on a sheet. `def` is a library ID or name, a starter ID (`starter-led-0603`) or a built-in ID (`std-r`, `std-c`, `std-opamp`, `std-j2`, `std-j3`, `std-tp`). With `query` or `match`, the best match is used, and `matched` names it with its runners-up. A part from the starter or built-in library is copied into the project library first. Reusing a multi-gate part's designator places its next gate. Returns every pin's position. |
| `connect_pins` | `net`, `pins` (`[{"designator", "pin"}]`, pin number or name), `sheet`, `style` (`auto`, `label`, `power`, `wire`), `stub` (mm), `power_style`, `allow_join` | Puts the pins on the named net. `label` places a net label on each pin, `power` a power port, and `wire` draws wires from pin to pin plus one label or port that names the net. `auto` (the default) uses power ports for names such as `GND`, `VCC`, `+3V3` and `VBUS`, and labels otherwise. `stub` draws a short wire outward from each pin and puts the label at its end. `conflicts` lists any pin that ended up on another name. |
| `add_wire` | `points` (`[[x, y], ...]`), or `from` and `to` (`{"designator", "pin"}` or `{"x", "y"}`) with optional `via` corners; `net`, `sheet`, `snap`, `allow_join` | Draws a wire. A pin-to-pin wire is orthogonal and tries the other elbow before it gives up. A wire that would pass over another pin, wire end, label or port is refused unless `allow_join`. Junctions are added where a wire ends on another wire. |
| `add_net_label` | `text`, `x` and `y` or `at` (`{"designator", "pin"}`), `rotation`, `net_class`, `diff_pair`, `sheet` | Places a net label. `net_class` and `diff_pair` are directives that `update_board` turns into net classes and differential pairs (`…_P` / `…_N`). |
| `add_power_port` | `net`, `x` and `y` or `at`, `style`, `direction`, `sheet` | Places a power port. Ground-like names get the ground symbol. |
| `update_board` | `document_id`, `scope`, `direction` (`pcb`, `schematic`), `parts`, `dry_run`, `remove_extras`, `remove_rooms`, `rooms`, `only`, `exclude`, `failed_only`, paging | The engineering change order (Update PCB Document): adds footprints for new parts beside the board edge, changes designators, comments, footprints and parameters, adds, renames and removes nets, and optionally removes rooms whose channel is gone (`remove_rooms`). `parts` updates only the parts with these designators, on the nets that the board has for them. `dry_run` validates on a copy. `direction: "schematic"` back-annotates. |
| `set_board_outline` | `rect` (`[x0, y0, x1, y1]`), `points`, or `contour` (lines/arcs); optional `cutouts` (polygons, `{rect}`, or line/arc contours), `document_id`, `replace_cutouts` | Sets the board outline and/or internal cutouts (pass `cutouts` alone to preserve the existing outer outline). |
| `move_parts` | `component` (designator or ID), `x`, `y` or `dx`, `dy`, `rotation`; or `moves`, a list of these for several parts; `document_id` | Moves or turns parts on a board or sheet, all of them or none. On a sheet attached wires follow, and nothing moves where a net would change. Locked parts, and parts grouped with a locked one, are refused. |
| `delete_objects` | `ids`, `designators` (with `document_id` or `all_documents`) or `where` (with `document_id`; optional `expect_count`), `mode` | Deletes objects. Locked objects are refused. `mode: "plan"` lists what would be removed without writing. |
| `import_netlist` | `path` (a `.net`, `.csv` or `.txt` file inside the project folder) or `text`; `format` (`auto`, `kicad`, `protel`, `csv`), `sheet_name`, `document_id`, `update_pcb`, `starter_parts` | Imports a netlist (see Netlists below). |
| `route_bus` | `nets`, `net_class` (also xSignal classes) or `query`; `from` (`[x, y]` near the bus start), `waypoints`, `layer`, `layer_changes` (`[{after, layer, pattern}]`), `conflict`, `corner`, `arc_radius`, `width`, `gap`, `via_pattern`, `neck_at`, `order`, `to` (finish into the destination pads), `swap_pins`, `tune`, `target`, `tolerance`, `hop_targets`, `require_finish`, `document_id` | Routes a whole bus as one ribbon with the editor's Interactive Bus Routing engine (see Bus routing below). |
| `multi_route` | `starts` (2–32 pads `{"component", "pad"}` or points `{"x", "y"}`), `nets` (for points), `to` (`[x, y]`) or `ends` (points `{"x", "y"}` or pads `{"component", "pad"}`), `layer`, `width`, `gap`, `require_all`, `time_limit_ms`, `document_id` | Routes a bus of nets together (see Multi-routing below). |

`place_part` never invents a part number. `match.mpn` matches only part numbers already stored in a part's parameters (`MPN`, `Manufacturer Part Number`, `LCSC #` and similar). When no part has that number, the call is refused and says so. Starter and built-in parts are generic and have none.

### Examples

Find an LED, then place it and a series resistor by query:

```json
{"tool": "find_parts", "args": {"query": "led", "match": {"footprint": "0603"}}}
{"tool": "place_part", "args": {"query": "LED 0603", "x": 50.8, "y": 0, "value": "Red"}}
{"tool": "place_part", "args": {"query": "resistor", "match": {"footprint": "0603"}, "value": "330 Ω", "x": 25.4, "y": 0}}
```

Put pins on nets: power ports on stubs, a wire with a label, plain labels:

```json
{"tool": "connect", "args": {"net": "+5V", "pins": [{"designator": "J1", "pin": "1"}, {"designator": "R1", "pin": "1"}], "stub": 2.54}}
{"tool": "connect", "args": {"net": "LED_A", "style": "wire", "pins": [{"designator": "R1", "pin": "2"}, {"designator": "D1", "pin": "A"}]}}
{"tool": "connect", "args": {"net": "SDA", "style": "label", "pins": [{"designator": "U1", "pin": "SDA"}, {"designator": "R4", "pin": "2"}]}}
```

A whole LED board in two calls: the schematic in one pipeline, then the board (`tests/automation/mcp-authoring.py` runs exactly this):

```json
{"steps": [
  {"id": "j1", "tool": "place_part", "args": {"query": "pin header 1×2", "x": 0, "y": 0, "designator": "J1"}},
  {"id": "r1", "tool": "place_part", "args": {"query": "resistor", "match": {"footprint": "0603"}, "value": "330 Ω", "x": 25.4, "y": 0}},
  {"id": "d1", "tool": "place_part", "args": {"query": "LED 0603", "x": 50.8, "y": 0}},
  {"tool": "connect", "args": {"net": "+5V", "stub": 2.54, "pins": [
    {"designator": {"$ref": "j1.result.untrusted_design_text.ref"}, "pin": "1"},
    {"designator": {"$ref": "r1.result.untrusted_design_text.ref"}, "pin": "1"}]}},
  {"tool": "connect", "args": {"net": "LED_A", "style": "wire", "pins": [
    {"designator": {"$ref": "r1.result.untrusted_design_text.ref"}, "pin": "2"},
    {"designator": {"$ref": "d1.result.untrusted_design_text.ref"}, "pin": "A"}]}},
  {"tool": "connect", "args": {"net": "GND", "stub": 2.54, "pins": [{"designator": "D1", "pin": "K"}, {"designator": "J1", "pin": "2"}]}},
  {"tool": "run_erc", "args": {"classes": ["Fatal", "Error"]}}
], "mode": "write"}
```

```json
{"steps": [
  {"tool": "update_board"},
  {"tool": "set_board_outline", "args": {"rect": [0, 0, 30, 20]}},
  {"tool": "propose_placement", "args": {"seed": 1}},
  {"tool": "autoroute", "args": {"time_limit_ms": 30000}},
  {"tool": "run_drc"}
], "mode": "write"}
```

### Pipeline references

A step's argument (at any depth) may be `{"$ref": "<step>.result.<path>"}`. It is replaced by the value at that path in an earlier step's result before the step runs:

- `<step>` is `stepN` (1-based) or the `id` an earlier step was given (`{"id": "led", "tool": "place_part", ...}`; letters, digits and `_`, at most 32 characters).
- `<path>` is a chain of `.field` and `[index]`, for example `step1.result.pins[0].at` or `led.result.untrusted_design_text.ref`.

A reference is the whole value: there is no string templating. Step IDs and the syntax and order of every reference are checked before any step runs. A reference to a later step, an unknown step, a missing field or an index past the end refuses the pipeline with a message that names the step and the reference. The resolved arguments are then validated like any others, so a reference cannot set `mode` or `source_sha256`, and `args` itself cannot be a reference. As with any failed step, nothing is proposed or written.

### Netlists

| Tool | Arguments | Results |
| --- | --- | --- |
| `read_netlist` | Optional `document_id`, `line_offset`, `line_limit` | Returns the exact text from Design → Netlist in `untrusted_design_text.text`, with counts and a continuation offset. |
| `validate_netlist` | `text` | Checks [netlist format 1](../docs/netlist-text.md), name and pin bindings, signal membership and the project's unscoped ERC pin matrix. Returns counts and diagnostic locations. |
| `export_netlist` | `format` (`kicad`, `protel`, `csv`), `source` (`auto`, `schematic`, `pcb`), `document_id`, `output_dir`, `date` | Writes `<project>.net` (KiCad s-expression netlist, version E), `<project>-protel.net` (`[` component `]` and `(` net `)` blocks) or `<project>-netlist.csv` (`Net,Designator,Pin,Pin Name`) to `<project>-outputs/netlist/`. `source: "schematic"` compiles the sheets, following the hierarchy. `pcb` reads the board's pad nets. `auto` uses the schematics when they have parts. Returns the file's path, size and SHA-256, with component, net and connection counts. |
| `import_netlist` | see above | Reads a KiCad, Protel or CSV netlist. Its components are drawn on a new placeholder sheet (`Netlist import`), in a grid, with a net label on every pin of a net that has two or more pins. Then Update PCB adds the footprints and pad nets to the board. A board is added if the project has none. |

For each netlist component, `import_netlist` picks, in this order:

1. a project library part whose footprint name and pins match;
2. a starter part with the same package and designator prefix (for example `R_0603_1608Metric` becomes `starter-r-0603`);
3. a generic box symbol with the netlist's pins, named after the footprint. It uses a library footprint of that name if there is one. Otherwise the ECO reports the missing footprint, and the component waits until you add one.

Designators that are already on a sheet are skipped and reported. Part numbers come only from the netlist's own fields. The editor offers the same import as **File › Import › Netlist…**, which opens the change order for review. The exports are on **File › Export**.

Why a sheet and not only the board: Waffle keeps every board footprint linked to a schematic part. Footprints imported without one would show as "no schematic link", and the next Update PCB would offer to remove them. The placeholder sheet keeps Update PCB, ERC, cross-probing and later imports working. You can redraw it later.

```json
{"tool": "export_netlist", "args": {"format": "kicad"}}
{"tool": "import_netlist", "args": {"path": "from-kicad/board.net", "mode": "write"}}
{"tool": "import_netlist", "args": {"text": "[\nR1\nR_0603\n10k\n]\n[\nR2\nR_0603\n10k\n]\n(\nMID\nR1-2\nR2-1\n)\n", "update_pcb": false}}
```

### Multi-routing

`multi_route` is the headless form of **Route › Interactive Multi-Routing** (select tracks or vias on two or more nets, run the command, then click where the bus should end).

- The members are ordered across the bus's direction of travel, so neighbours never cross. The pitch is the track width plus the gap. By default the gap is the largest clearance rule between the members' nets, and a smaller `gap` is refused.
- First, the bus is routed as one group (`strategy: "trunk"`). A centreline as wide as the whole bus is walked round obstacles by the interactive router. It is then split into parallel members at the pitch, and each member joins it from its start with a 45° jog. Every member is checked against the clearance rules.
- When that fails, for example on a bend too tight for the outer members, the members are routed one by one (`strategy: "sequential"`). Each member walks round the ones already routed, so it hugs its neighbour at the clearance. Both orders are tried, and the one that routes more members wins.
- Members that cannot be routed are listed with a reason. `require_all` refuses the whole call instead.

```json
{"tool": "multi_route", "args": {"starts": [{"component": "U1", "pad": "12"}, {"component": "U1", "pad": "13"}, {"component": "U1", "pad": "14"}],
  "to": [42, 18], "layer": "Top", "mode": "write"}}
```

`multi_route` itself does not push other nets, drop vias or follow a live cursor. In the editor, Route › Interactive bus routing (`route-multi` opens it too) does all of that live; `route_bus` is its headless form.

### Bus routing

`route_bus` is the headless form of **Route › Interactive bus routing** (P M; `docs/bus-routing.md`), with the same engine (`app/packages/pcb-routing/bus-route.js`).

- The bus comes from `nets`, a `net_class` (net classes, matched-length groups and xSignal classes) or a `query` such as `InNetClass('DDR_BYTE0')`. Every member starts at its copper end nearest `from`; members are ordered across the direction of travel so nothing crosses (`order` overrides).
- `waypoints` are the clicks of the ribbon's centreline. Members run parallel at width + clearance (diff pairs at their pair gap), walk round obstacles as a group, or with `conflict: "push"` shove other nets' tracks and vias as a group.
- `layer_changes` drops a via array (`staggered` or `inline`, at the via-to-via clearance) after waypoint `after` and continues on `layer`.
- `to` fans the ribbon into the destination pads nearest that point. If their order would make the bus cross, swap-equivalent pins (a symbol Swap group, e.g. DDR DQ bits) are swapped on the board (`swap_pins: false` refuses instead); the swaps are listed.
- `tune` brings every member within the group's matched-length tolerance: the ribbon spreads in a tuning zone with per-member trombones (a pair stays coupled), then the length engine tunes any leftovers.

```json
{"tool": "route_bus", "args": {"net_class": "DDR_BYTE0", "from": [18, 25], "conflict": "push", "waypoints": [[22.5, 24.6], [34.5, 24.6]],
  "layer_changes": [{"after": 0, "layer": "Bottom"}, {"after": 1, "layer": "Top"}], "to": [43, 25], "tune": true, "mode": "write"}}
```

## Command line

`--cli TOOL` runs one tool and prints its JSON result. The exit status is 1 when the tool fails, with the message on stderr. It accepts the same tools and arguments as MCP, which makes it suitable for CI.

```sh
# Fabrication outputs on every commit, with a fixed timestamp for reproducible archives
python3 mcp/server.py --project board.waffle --cli generate_fabrication \
  --args '{"zip": true, "output_dir": "build/fab", "date": "2026-01-01T00:00:00Z"}'

# Fail the build on DRC violations
python3 mcp/server.py --project board.waffle --cli run_drc --args @drc.json | python3 -c 'import json,sys; sys.exit(json.load(sys.stdin)["total"] > 0)'

# Annotate and save in place
python3 mcp/server.py --project board.waffle --allow-write --cli annotate --args '{"mode": "write"}'

# Output job sets: a saved set, a preset or an inline definition (fails CI when a DRC/ERC gate fails)
python3 mcp/server.py --project board.waffle --cli run_output_job --args '{"list": true}'
python3 mcp/server.py --project board.waffle --cli run_output_job \
  --args '{"job": "JLCPCB order", "output_dir": "build", "date": "2026-01-01T00:00:00Z", "revision": "B"}' \
  | python3 -c 'import json,sys; sys.exit(not json.load(sys.stdin)["ok"])'
python3 mcp/server.py --project board.waffle --cli run_output_job \
  --args '{"definition": {"name": "Fab", "folder": "{board}-{rev}", "zip": true, "outputs": [{"kind": "gerber", "options": {"pack": "{board}-Gerber.zip"}}, {"kind": "ipc2581"}, {"kind": "readme"}]}}'

python3 mcp/server.py --project board.waffle --cli list      # tool names and descriptions
```

`--args` takes JSON text or `@file.json`. `--output-root DIR` changes the folder that outputs must stay inside (default: the project's folder).

## Compare the saved design with HEAD

Commit the native manifest and its required files in a Git worktree. Compare reads the saved working folder and the verified project closure in the selected Git tree.

- The default `changes` section returns one row per changed entity. Filter by `area` (`PCB`, `Schematic`, `Library`, `Rules`, `Blocks`, `Project`) or `status` (`Added`, `Changed`, `Removed`). The optional `query` searches names, IDs, field labels and before/after values.
- Set `section` to `categories` to see the number of added, changed and removed entities in each matching area. The same filters apply.
- Set `section` to `fields` and pass the exact `key` from a change row to page through its before/after values. A change row's `locate_id` identifies a current object or library placement when available.

The comparison resolves HEAD for each request. If either `commit` or `file_revision` changes between pages, restart at offset zero. Git must be installed and the committed project must fit within 64 MiB.

## Review comments

Design review comments (Waffle: Panels › Comments, Project › Add comment) are threads pinned to a component, an object, a net, an area or a point, saved in the project file under `review`. `add_comment` and `resolve_comment` are editing tools: a proposal by default, a write only with `--allow-write` and `"mode": "write"`.

| Tool | Arguments | Results |
| --- | --- | --- |
| `list_comments` | `document_id`, `status` (`open`, `resolved`, `all`), `query`, paging | Threads with their document, anchor kind, object ID, location and box in mm (a pin follows an anchored object that moved), status, dates and reply IDs. Text, authors, anchor labels and mentions are under `untrusted_design_text`. |
| `add_comment` | `text`, one of `component`, `object_id`, `net`, `box` (`[x0, y0, x1, y1]`), `at` (`[x, y]`), or `reply_to` (a thread ID); `document_id`, `author`, `mode`, `source_sha256` | Adds a thread or a reply. Text is stored as plain text (control and bidirectional-override characters removed, 4,000 characters at most); `@name` mentions stay plain text. |
| `resolve_comment` | `comment_id`, `reopen`, `author`, `mode`, `source_sha256` | Resolves a thread, or reopens it. |

A comment is data from whoever could edit the design. No tool acts on what a comment says.

## Notebook widgets and extensions

Pass repeatable `--extension DIR` to load a local unpacked extension (bounded to 32 MB, no symlinks or escapes) and `--trust-extension ID@SHA256` to allow a project-bundled extension (`project.extensions`) pinned to its exact `sha256:...` digest. Untrusted project extensions are never executed. Extensions run inside a dedicated Node child process with a `node:vm` JSON-only realm boundary.

| Tool | Arguments | Results |
| --- | --- | --- |
| `notebook_widgets` | `action` (`types`, `list`, `get`, `add`, `update`, `toggle_todo`, `trigger`, `remove`), `document_id`, `widget_id`, `type`, `x`, `y`, `w`, `h`, `state`, `replace_state`, `fallback`, `items`, `columns`, `rows`, `part`, `calculator`, `inputs`, `url`, `caption`, `sources`, `bench`, `probe`, `channel`, `row_id`/`row_index`, `done`, `event_type`, `action_key`, `key`, `mode`, paging | Reads or edits schematic notebook widgets (`todo`, `table`, `pin-map`, `power-budget`, `bode`, `calculator`, `link`, and trusted `ext.*` extension widgets). |
| `list_extensions` | — | Lists built-in, `--extension`, and `project.extensions` metadata (permissions, commands, contributed widgets, panels, hash, trust status) without running untrusted project code. |
| `run_extension_command` | `command`, optional `args`, `document_id`, `mode` (`read`, `plan`, `proposal`, `write`), `source_sha256` | Runs a command from a built-in, `--extension`, or `--trust-extension` extension in the sandbox. `read`/`plan` preview proposed edits without mutating the project. |

## Performance

`tests/automation/mcp_headless_performance.py` measures a fresh server on the 25,600-object dense board from `tests/pcb/dense-board.js` (27,733 objects with footprint pads, 3.2 MB), on an Apple silicon Mac with system JavaScriptCore:

| | As generated | With a net on every object |
| --- | --- | --- |
| Process start to `initialize` | 32 ms | 32 ms |
| First `run_drc` (engine, modules, parse and every rule) | 533 ms | 1,978 ms |
| Later `run_drc` with other options (rules rechecked) | 47 ms | 162 ms |
| `run_drc` page from the cached result | 0.1 ms | 3 ms |
| `generate_fabrication` into one ZIP | 586 ms | 598 ms |
| Peak resident memory of the server | 161 MiB | 193 MiB |

Loading the project and the modules takes about 35 ms. Most of the first check is the board connectivity behind the Short-Circuit and Un-Routed Net rules (about 450 ms as generated), which is then reused until the file or the working copy changes. A server that has loaded this board and not run a tool uses about 54 MiB.

## Files and runtimes

`server.py` handles MCP and the CLI. `agent_tool_list.py` holds what these tools share with the agent in the app, and `scripts/agent-tool-list.py` writes the app's list from it. `automation.py` holds the tools above. `board_runner.py` drives the JavaScript engine, and `headless.js` is its dispatcher, with the text and base64 functions JavaScriptCore lacks. `app/kernel/transactions/proposal.js` computes, checks and applies proposals (the editor loads the same file), and `svg-canvas.js` and `raster-canvas.js` are the recording canvases used by `render` (SVG and headless PNG). The runner loads the editor's scripts from the sibling `app/` directory in both source and packaged installations.

macOS uses the built-in JavaScriptCore framework, and a watchdog stops scripts that exceed their time limit. Linux uses JavaScriptCoreGTK (6.0, 4.1 or 4.0), or Node.js 18+ on `PATH`; under Node, scripts run in a separate process and V8 context. Modules that a build does not include, such as the router, report that the tool is not available.
