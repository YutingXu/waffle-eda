"""The tools the MCP server and the agent in the app share: one name, one description and one engine call for each.

The server's tables (automation.py, commands.py, authoring.py, server.py) keep the argument schemas. The agent's schema is
that schema less what only a server has (a mode, a file, a digest) and what the agent may not do (move locked objects,
choose which findings a waiver hides). scripts/agent-tool-list.py writes the agent's list for the app.
"""
from collections import namedtuple

# The names a tool had before the server and the app shared one. The server still answers them.
OLD_NAMES = {"query": "find_objects", "inspect_component": "inspect_part", "render": "show_picture", "move_component": "move_parts",
             "delete_items": "delete_objects", "autoroute": "autoroute_nets", "connect": "connect_pins", "update_pcb": "update_board",
             "pour_polygons": "pour_copper", "thermal_map": "thermal_analyze"}
OLD_COMMANDS = {"edit_components": "set_values", "via_fence": "stitch_vias"}  # commands of run_command
OLD_IN_APP = {"get_selection": "get_context", "list_findings": "run_drc"}  # tools that only the app had


def current(name, old=OLD_NAMES):
    """The name a tool (or, with OLD_COMMANDS, a command) has now."""
    return old.get(name, name) if isinstance(name, str) else name


def current_call(name, args):
    """A call as the server runs it: the tool, the command of run_command and list_commands, and each pipeline step by
    the name it has now. The arguments are copied where a name changes."""
    name = current(name)
    if not isinstance(args, dict):
        return name, args
    if name in ("run_command", "list_commands"):
        command = current(args.get("command"), OLD_COMMANDS)
        return name, args if command == args.get("command") else dict(args, command=command)
    if name == "pipeline" and isinstance(args.get("steps"), list):
        steps = []
        for step in args["steps"]:
            if isinstance(step, dict):
                tool, inner = current_call(step.get("tool"), step.get("args"))
                step = {**step, **({"tool": tool} if "tool" in step else {}), **({"args": inner} if "args" in step else {})}
            steps.append(step)
        return name, dict(args, steps=steps)
    return name, args


# What each shared tool is for, in the words both show. A server tool adds what only the server does.
ABOUT = {
    "find_objects": 'Find objects on boards and sheets with a design query, and read their fields. Examples: track where width < 0.2 mm; '
        'part where value = "10k"; resistor where value < 1k; via in net GND; pad on layer Top near U3 within 2 mm; net where name = "CLK"; '
        'part where designator like "C*". Form: a kind (object, part, resistor, capacitor, inductor, led, track, arc, via, pad, pin, hole, net, wire, '
        'polygon, …), then where field tests and in / on layer / near relations, joined by and, or, not: track in net VDD or via in net GND. x and y of a track test where it runs. A bare number takes the field\'s unit. '
        'Answers with the document, ID and kind of each match, plus the fields you name (a quantity as magnitude and unit). '
        'pad where component = "U1" with fields x, y, side, net, width, height, rotation gives each pad\'s centre and rotation on the board, and its size.',
    "inspect_part": "Read one placed part with its library definition: its fields, and its symbol pins or footprint pads.",
    "find_parts": "Find parts that place_part can use: the project library, the starter library and the built-in parts, by words (query) or by match "
        "(value, footprint, category, prefix, pins, part number). {} pages all of them. Answers with ID, source, footprint, the number of schematic pins and pads, "
        "and any part numbers the library holds. Waffle never invents a part number.",
    "run_drc": "Run the design rule check on a board. Answers with passed, the open violations with their rule, objects and location in mm, and the counts of each rule. "
        "rules narrows it to rule types, rule names or rule IDs.",
    "run_erc": "Run the electrical rules check on the schematics. Answers with the messages by class (Fatal, Error, Warning, Info) and the counts of each check.",
    "show_picture": "Draw a board or sheet, or a region of it, as Waffle draws it, to look at the layout. region is in mm; highlight brings out objects by ID.",
    "move_parts": "Move or turn placed parts on a board or sheet: x and y in mm, or dx and dy from where the part is; rotation in degrees (anticlockwise on a board). "
        "One part with component, or several in one step with moves: all of them move, or none. On a sheet the attached wires follow, and nothing moves "
        "where a net would change. A locked part is refused.",
    "set_values": "Change the values of placed parts: designator (ref), value, parameters, not fitted (dnp), board side (layer) and the texts beside them. "
        "component_id, designator or where chooses the part; ref renames it, and is refused when another part has that designator after all the changes "
        "(two parts can trade names in one call).",
    "delete_objects": "Delete objects by ID, parts by designator, or what a design query (where) finds in document_id. Designators need document_id, or "
        "all_documents to delete the part on the sheet and on the board alike. A locked object is refused.",
    "route_connection": "Route one connection on a board between two pads (or points in mm) with Waffle's router: round what is in the way, on one layer or with vias, "
        "by the board's rules. Pads on opposite sides are joined with a via. Answers with the new tracks and vias, or with why there is no way.",
    "autoroute_nets": "Route the open connections of nets or components (without either, of the whole board) with the autorouter. "
        "Answers with the connections it routed and those it could not.",
    "place_part": "Place a part on a schematic sheet, x and y in mm. Name it with def (a library ID or name, a starter part such as starter-led-0603, or a built-in part "
        "std-r, std-c, std-opamp, std-j2, std-j3, std-tp), or find it with query and match (value, footprint, part number): the best match from the project library, "
        "then the starter library, then the built-in parts. Use an exact definition ID to choose between similar packages. The place snaps to the sheet grid unless "
        "the sheet's snap is off (see snap). The designator of a part with several gates places its next gate. "
        "Answers with the new part's ID, its definition, the runners-up and the position of every pin.",
    "connect_pins": "Put schematic pins on a net by name. style label (net labels), power (power ports), wire (wires from pin to pin, with one label or "
        "power port naming the net) or auto (as the sheets name that net already; for a new one, power ports for names such as GND, VCC, +3V3, VBUS, and labels otherwise). stub draws a short "
        "wire out of each pin, in mm, and puts the label at its end. Answers with the new objects and with any pin that ended on another name (a conflict).",
    "update_board": "Bring a board up to date with its schematics: add footprints for new parts beside the board edge, change designators, values, "
        "footprints and parameters, and add, rename and remove nets. Footprints without a part on a sheet stay unless remove_extras is set, and rooms "
        "whose channel is gone unless remove_rooms is; a locked one always stays. direction schematic goes the other way: designators, values and footprints "
        "from the board to the sheets. parts brings only those parts up to date: a new part joins the nets by the names they have on the board. "
        "dry_run only answers with what would change.",
    "pour_copper": "Fill the polygon pours of a board again, all of them or those in polygon_ids. settings changes those pours first, lengths in mm. "
        "Answers with every pour: its state (current, stale, failed with its reason, shelved, unpoured, cutout), islands and copper area.",
    "stitch_vias": "Place stitching vias on a board: along a path of tracks (path), along the board edge (edge), over an area (area), or as return vias beside "
        "signal vias (return). Also places such a fence again (regenerate), removes it, or lists the fences (status).",
    "si_analysis": "Check the routed nets of a board for signal integrity: impedance of each piece against its target, breaks in the reference plane, missing return vias at "
        "layer changes, estimated crosstalk, and the skew and uncoupled length of differential pairs. A net without a target (from the impedance profile of its rule, "
        "or given as target) has its impedance worked out, not judged. Lengths in mm. nets gives the detail of those nets.",
    "pdn_analyze": "Work out the DC voltage drop and current density of the power nets of a board, in V and A/mm². Uses the setups saved with the board unless setups is given; "
        "net alone guesses one (its regulator or connector as the source, 0.1 A for each other IC). Answers with the thickness of the copper, the voltage at each load, its drop against the limit, the densest "
        "place on each layer and the current of each via.",
    "thermal_analyze": "Estimate how warm a board gets, in °C, from the power of its parts (the parameters Power Dissipation, Pd or Power, or power in W by designator) "
        "and the losses in its copper, for which setups gives the currents. Answers with the peak, the warmest places with the nearest part, the temperature of each part and the assumptions.",
    "stress_check": "Check the parts against their ratings: the voltage across capacitors, the power of resistors, the current and reverse voltage of LEDs and diodes, "
        "and missing ratings. Net voltages come from voltages, or from power net names such as +3V3 and GND. unknown counts what could not be checked, for want of a voltage above all. "
        "Without variant it checks the variant that is active.",
}

# ---------------------------------------------------------------- the engine call of each shared tool
POURED = ("stackup", "pcb-pours", "polygon-pour")
Engine = namedtuple("Engine", "op modules")
ENGINE = {
    "find_parts": Engine("find_parts", ("authoring",)),
    "run_drc": Engine("drc", ("connectivity", "stackup", "pcb-appearance", "board-shape", "viastack", "via-stubs", "rule-sets", "dfa", "drc", "polygon-pour", "si",
                              "ipc2152", "drc-waivers", "drc-fixes")),
    "run_erc": Engine("erc", ("erc", "query", "component-classes")),  # query: rules with a scope (InComponentClass(...), InNet(...))
    "show_picture": Engine("render", ("canvas", "raster-canvas", "fab-outputs", "nets-panel")),
    "move_parts": Engine("move_component", ("sch-author", "sch-place")),
    "delete_objects": Engine("delete_items", ("sch-author", "edit-selection", "channels")),
    "route_connection": Engine("route", ("router", "pcb-appearance")),
    "autoroute_nets": Engine("autoroute", ("autorouter", "autorouter-v2")),
    "place_part": Engine("place_part_v2", ("authoring",)),
    "connect_pins": Engine("connect", ("authoring",)),
    "update_board": Engine("update_pcb", ("sch-author", "eco-parts")),
    "pour_copper": Engine("pour", ("polygon-pour", "pour-manager", "board-edit")),
    "si_analysis": Engine("si_analysis", (*POURED, "impedance", "rigid-flex", "rules", "si")),
    "pdn_analyze": Engine("pdn_analyze", (*POURED, "pdn")),
    "thermal_analyze": Engine("thermal_map", (*POURED, "board-shape", "variants", "pdn", "thermal")),
    "stress_check": Engine("stress_check", ("variants", "hierarchy", "stress")),
}

# ---------------------------------------------------------------- the agent's list
S = lambda n, text, **k: dict({"type": "string", "maxLength": n, "description": text}, **k)  # noqa: E731
DOCUMENT = "Name or ID of a board or sheet (get_context lists them)."
SERVER_ONLY = {"mode", "source_sha256", "output_dir", "date"}
# The shared tools the agent reads with and changes with, each with the arguments it does not get.
READS = {"find_objects": ("action", "saved_query_id", "context", "count_only", "rule_id", "id", "name", "columns", "instance_id"),
         "inspect_part": (), "find_parts": (), "run_drc": ("rule_set",), "run_erc": (),
         "show_picture": ("format", "inline", "style", "variant"), "si_analysis": ("violations",),
         "pdn_analyze": ("pitch", "max_cells", "max_vias", "multi_stage", "auto_upstream"), "thermal_analyze": ("pitch", "max_nodes", "spice_losses"),
         "stress_check": ("node_voltages",)}
CHANGES = {"move_parts": (), "set_values": ("include_locked", "split_wire"), "delete_objects": ("expect_count",), "route_connection": (),
           "autoroute_nets": ("strategy", "engine"), "place_part": ("link", "ref_at", "value_at"), "connect_pins": ("power_style",),
           "update_board": ("rooms", "failed_only"), "pour_copper": (), "stitch_vias": ("expect_count", "stale_only", "repour")}
# Where a changing tool only looks: the arguments that say so.
LOOKS = {"update_board": {"dry_run": True}, "stitch_vias": {"action": "status"}, "undo_step": {}}  # undo_step: it touches the draft alone
# Inside set_values.changes: place and turn are move_parts, and the text places need the canvas.
UNSET = ("x", "y", "angle", "expect_count", "link", "designator_placement", "refAt", "valueAt")

# What the agent's tool does besides, on its draft (mcp/agent-draft-tools.js): its own words, and arguments that the server's lacks.
POINTS = {"type": "array", "minItems": 3, "maxItems": 5000, "items": {"type": "array", "items": {"type": "number", "minimum": -10000, "maximum": 10000}, "minItems": 2, "maxItems": 2}}
DRAFT_ABOUT = {
    "find_objects": ABOUT["find_objects"] + " A part is on no net itself, its pads are: pad in net GND. = matches a text with its capitals, like ignores them. "
        "A track comes with its ends and corners, a pad with its net, place and size; fields also takes parameters and mpn. total counts all matches, and a long answer is cut: cursor goes on from there. Ask for fields or the next page only when you need them.",
    "inspect_part": "Read a placed part on the sheet and on the board: its value, parameters, order number, place, library part and footprint, and each pin with its net and the place of its pad.",
    "run_drc": "Check a board of your draft: its design rules and what else the app lists for a board, such as hints and what is out of date with the schematic. The totals are complete. "
        "introduced and resolved are what your draft brought or solved. open counts all by severity and type, and items lists the first of each type and then more of each, shorts and open connections first, with what was found and what the rule asks for. "
        "check_design_only names the checks of an imported board that the user's list lacks until they run Check Design: the totals here have them. "
        "passed: no error or warning; hints do not count. rules narrows it to types, rule names or rule IDs, also of rules that an imported board leaves out; part, net and region to what is about them; offset pages on.",
    "run_erc": "Check the schematics of your draft: the electrical rules and what else the app lists for sheets. The totals are complete and count as the user's list does. introduced and resolved are what your draft brought or solved. "
        "open counts all by severity and type and lists the first of each type, then more of each. checks narrows it to types; offset pages on. passed: no error.",
    "set_values": ABOUT["set_values"] + " object_id chooses another object instead: a track (net, layer, width), a via (net, diameter, drill), a pour (net, layer, name), a text (text, layer, size) or a net label (text). "
        "where can choose such objects too, all of one kind.",
    "show_picture": ABOUT["show_picture"] + " part or net frames that part, or all of that net, and brings it out.",
    "route_connection": ABOUT["route_connection"] + " through chooses the way. Without width a track is as wide as the net's other tracks, or as the rules prefer. The answer has the corners of each track.",
    "autoroute_nets": ABOUT["autoroute_nets"] + " A net that has tracks keeps their width.",
    "pour_copper": "Pour copper on a board, or change its polygon pours. action add makes a pour on the net and layer in settings, inside points or on the whole board. "
        "With polygon_ids, settings changes those pours, and action shelves them, restores them or moves them in the pour order. "
        "Your draft fills them again by itself. Lengths in mm.",
}
MINE = {"mine_only": {"type": "boolean", "description": "true lists only what your draft brought or solved."}}
BESIDE = {"designator_side": {"enum": ["top", "bottom", "left", "right", "auto"], "description": "Board: where its designator goes, upright and on a free place. Without x and y the part itself stays. After a move or turn the designator is put right by itself where it has to be."}}
DRAFT_ARGUMENTS = {
    "find_objects": {"region": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4, "description": "[x0, y0, x1, y1] in mm: only what lies there, on the first board unless document_id says another."}},
    "run_drc": {**MINE, "part": S(256, "Designator or ID of a part: only the findings about it.", minLength=1), "net": S(256, "Only the findings about this net.", minLength=1),
                "region": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4, "description": "[x0, y0, x1, y1] in mm: only the findings in it."}},
    "run_erc": MINE,
    "move_parts": BESIDE,
    "place_part": {"nets": {"type": "object", "minProperties": 1, "maxProperties": 200, "additionalProperties": S(256, "Net name.", minLength=1), "description": "Net of each pin, by pin number or name: {\"1\": \"VBUS\"}. The pins are connected in the same step. A pin placed on a wire of its net is on it already."}},
    "route_connection": {"through": {"type": "array", "minItems": 1, "maxItems": 50, "items": {"type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2}, "description": "Points [x, y] in mm that the route passes in this order, to choose its way in one step."}},
    "connect_pins": {"no_connect": {"type": "boolean", "description": "true, instead of net: marks the pins as left open on purpose, so that run_erc does not report them."}},
    "set_values": {"all_documents": {"type": "boolean", "description": "true changes the part on every sheet and board that has it."}},
    "show_picture": {"part": S(256, "Designator or ID of the part to frame.", minLength=1), "net": S(256, "Net to frame.", minLength=1)},
    "pour_copper": {"points": dict(POINTS, description="Outline of a new pour, as [x, y] in mm. Default: the board's outline.")},
}
DRAFT_MODULES = {"set_values": ("component-swap", "designator-plan"), "move_parts": ("designator-plan",), "route_connection": ("route-ends",), "autoroute_nets": ("route-ends",)}  # what these arguments need of the app
MM = {"type": "number", "minimum": 0.01, "maximum": 1000}
LIKE = {"like": S(256, "Designator of another part, or a library part that find_parts lists as in the project: the part becomes that library part on its sheet and board, so value, description, ratings, parameters and order number change together. Alone in its row.", minLength=1)}
OBJECT_VALUES = {"object_id": S(256, "ID of a track, via, pour, text or net label (find_objects gives it).", minLength=1), "layer": S(64, "Top or Bottom for a part, any layer of the board for another object."),
                 "net": S(256, "Net name."), "width": dict(MM, description="Width in mm."), "diameter": dict(MM, description="Diameter of a via in mm."), "drill": dict(MM, description="Hole of a via in mm."),
                 "size": dict(MM, description="Height of a text in mm."), "text": S(4096, "The text."), "name": S(200, "Its name.")}

# What an argument is for, where the server's table does not say it, or says it for a server. "tool.argument" is for that tool alone.
SAYS = {
    "pdn_analyze.ref": "Designator of the part at this end.", "pdn_analyze.net": "Power net. Give setups instead where its voltage is not in its name.",
    "pdn_analyze.source": "Where the current comes from.", "update_board.source": "source from component_review: the part of the sheet.", "update_board.target": "target from component_review: the footprint, or null for none.",
    "update_board.action": "What to do with a footprint that has no part.", "thermal_analyze.side": "Side of the board that it is on.",
    "stitch_vias.trackIds": "IDs of the tracks to follow (find_objects gives them).", "run_erc.classes": "Classes to list. Default: all but Info.",
    "show_picture.highlight": "Designators or IDs of objects to bring out.", "update_board.parts": "Designators of the parts to bring up to date, with nothing else. "
        "Use it on a board that came from another program: its nets can have other names than on the sheets. Default: the whole board.",
    "ids": "Object IDs (find_objects gives them).", "designators": "Designators, such as R1.", "component_id": "Designator or ID of the part.", "designator": "Designator, such as R1.",
    "where": "Design query that finds the objects in document_id. Try it with find_objects first.", "ref": "New designator.", "value": "New value, such as 10k.",
    "layer": "Copper layer, such as Top, Inner 1 or Bottom.", "layers": "Copper layers to use, such as Top and Bottom.", "net": "Net name.", "nets": "Net names.",
    "components": "Designators or IDs of parts.", "parameters": "Parameter values by name; null removes one.", "dnp": "true: not fitted.", "mirror": "true mirrors the part on its sheet.",
    "offset": "Rows to skip.", "limit": "Rows to answer with.", "rotation": "Degrees.", "width": "Width in mm.", "x": "mm", "y": "mm", "pad": "Pad number.", "unit": "Gate of the part, from 1.",
    "category": "Kind of part, such as resistor.", "prefix": "Start of the designator, such as R.", "refs": "Designators of the parts to check.", "failing_only": "true lists only what fails.",
    "all_documents": "true deletes the part on every sheet and board.", "polygon_ids": "IDs of the pours (find_objects gives them).", "fence_ids": "IDs of the fences.",
    "name": "Its name.", "time_limit_ms": "How long the router may work, in ms.", "pins": "The pins.", "source": "What the fence follows: tracks, nets, a pour, a region or the outline.",
    "hidden_layers": "Layers to leave out.", "highlight": "IDs of objects to bring out.", "airwires": "Draw the open connections (default true).", "side": "Side to look from.",
    "remove_extras": "Remove footprints without a part on a sheet.", "remove_rooms": "Remove rooms whose channel is gone.", "dry_run": "true changes nothing.",
    "direction": "pcb (default): from the sheets to the board. schematic: from the board to the sheets.", "match_decisions": "Answers to component_review of a dry_run: which part is which footprint.",
    "rules": "Rule types, rule names or rule IDs. Default: all.", "checks": "Names of checks. Default: all.", "classes": "Classes to list. Default: all.",
    "ambient": "Air temperature in °C.", "air": "Air flow; the number is its speed in m/s.", "temperature": "Copper temperature in °C.", "plating_um": "Copper in the via barrels, in µm.",
    "target": "Impedance of a single track, in ohm.", "diff_target": "Impedance of a pair, in ohm.", "tolerance": "In %.", "rise_time_ns": "Rise time of the signals, in ns.",
    "return_radius": "How far a return via may be, in mm.", "cap_radius": "How far a return capacitor may be, in mm.", "max_gap": "Longest break in the reference plane, in mm.",
    "max_crosstalk_pct": "Limit of the crosstalk, in %.", "detail": "true adds each piece of each net.", "h_top": "Heat transfer from the top, in W/m²K.", "h_bottom": "Heat transfer from the bottom, in W/m²K.",
    "edge": "What the board edge does.", "include_pdn": "Count the losses of the power nets. Needs setups, or those that are saved with the board.", "heatsinks": "Cooled areas of the board.", "max_hotspots": "Warmest places to list.", "max_parts": "Parts to list.",
    "setups": "One for each power net: its voltage in V, its source and its loads in A. pdn_analyze and thermal_analyze take the same.", "voltages": "Net voltages in V, by net name.", "derating": "Highest share of the rated voltage, in %, by dielectric.",
    "resistor_margin": "Highest share of the rated power, in %.", "supply_margin": "How far a supply may be off, in %.", "worst_case": "Use the tolerance limits.",
    "action": "What to do.", "kind": "What the fence follows.", "settings": "Settings of the pours. Lengths in mm, island_area in mm².", "changes": "One entry for each part, or for each query.",
    "show_ref": "Show the designator.", "show_value": "Show the value.", "designator_height": "Height of the designator on the board, in mm.", "stamp": "stamp from component_review.", "targetStamp": "The target's stamp from component_review.",
    "sources": "Where to look: the project library, the starter library, the built-in parts. Default: all.", "match": "What the part has.", "style": "How the net is drawn (default auto).",
    "pin": "Pin number or name.", "def": "ID or name of the library part.", "from": "First end: a pad {component, pad}, or a point {x, y, layer}.", "to": "Other end, as from.",
}
OWN = {"where", "ids", "limit"}  # these replace the server's words
REGION = {"type": "array", "items": {"type": "number", "minimum": 0, "maximum": 1000000}, "minItems": 4, "maxItems": 4,
          "description": "[left, top, right, bottom] in millionths of the page, from its top left. Default: the whole page."}
SHEET_ID = S(256, "ID of the datasheet (datasheet_list).", minLength=1)
PAGE_NO = {"type": "integer", "minimum": 1, "maximum": 100000, "description": "Page number, from 1."}
# What a model is told of the widget kit (agent-widget-kit.js). It is the whole interface: what it does not name, a widget may
# not count on. Agents cut a long description (Claude Code at 4,096 characters, at 2,048 before 2.1.296), so the tool has what
# every widget needs and its html argument has the reference.
WIDGET = """Show the user a small interactive figure in the answer, or beside it with placement "pane". html is one script that calls waffle.widget({params, calc, view}); the description of html names all it takes. Waffle draws the figure in its own look, light and dark, from 330 px wide, and computes it again while a slider moves, so write no CSS and no heading (title is the heading). There is no network. At most 6 in one answer.

<script>
waffle.widget({
  params: {
    C: {ref: "C1", unit: "F", value: 2.2e-6, min: 1e-10, max: 2.2e-6, steps: "E12"},
    R: {name: "Source resistance", unit: "Ω", value: 909, min: 100, max: 1e4, step: 1}
  },
  calc: p => ({fc: 1 / (2 * Math.PI * p.R * p.C)}),
  view: [
    {figures: [{name: "Corner", value: v => v.fc, unit: "Hz", min: 1000}]},
    {chart: {
      x: {name: "Frequency", unit: "Hz", min: 1, max: 1e6, log: true}, y: {name: "Gain", unit: "dB", min: -60, max: 0},
      lines: [{name: "Now", y: (f, v) => -10 * Math.log10(1 + (f / v.fc) ** 2)}, {name: "Before", quiet: true, y: (f, v) => -10 * Math.log10(1 + (f / v.before.fc) ** 2)}],
      marks: [{name: "Corner", x: v => v.fc, on: "Now"}]
    }}
  ]
});
</script>

Any value in view may be a function of v: the params, what calc returns, and v.before, the same for the starting values. Give numbers in the unit you name, best the base unit (2.2e-6 with "F" reads 2.2 µF). A value that is not finite reads "not known"; never invent one."""
WIDGET_HTML = """The script, as in the example. Any text in it may hold {ref:C1} or {net:VBUS}: a name that shows the object in the design. Where a block takes name, it also takes ref or net.
params, by key: value with min and max is a slider (step: 0.5, or steps: "E3" to "E96", "decades", "1-2-5", "log" or a list); value alone is a number field; true or false is a switch; options: [35e-6, {value: 2, name: "Inner"}] is a choice, which starts with value or else the first. A param with ref or net stands for that part or net: start it at the value read from the design, which Waffle compares. If it is a number with a unit, the user can hand the value they tried back to you as a question. With net, and for what is not the main value of a part, say of what: of: "width", "gap", "clearance", "length", "diameter", "drill", "voltage", "current", "power" or "frequency". A param without ref or net is only a what-if.
view, in this order on the page:
- {figures: [{name, value, unit, digits, min, max, state, note}]}: at most 4 results. min and max are limits and set the state; else state is "ok", "warning" or "error".
- {chart: {x: {name, unit, min, max, log}, y: the same, lines: [{name, y: (x, v) => number, or points: [[x, y]], fill, quiet}], bars: [{name, points}], points: [{name, points}], limits: [{name, max, or min, or x}], marks: [{name, x, y, or on: "line name"}]}}: at most 4 series besides quiet ones, one y axis. A log axis needs min, limits and values above 0. A curve is followed to its peaks, but a pulse narrower than a thousandth of the axis needs points. A limit's value is added to its name.
- {bars: {unit, max, limit: "name of max", rows: [{name, value, state}]}}: compares parts of a whole or loads.
- {table: {columns: ["Part", {name, unit, digits}], rows: [{ref, cells: [value, {value, state}]}]}}: cells are the columns after the first.
- {circuit: ["VIN", {series: "R", ref, value}, {shunt: "C", ref, value}, "VOUT"]}: a chain from left to right; R C L D S(switch) V I Z(load).
- {stack: {unit: "mm", layers: [{name, copper: true, thickness, traces: [{width, gap}]}, {name, thickness, er}]}}: a cross-section from the top.
- {note: "text"}: one line for the formula, its source or an assumption.
- {params: true}: where the controls stand; without it they come last.
Lead with the figure that answers the question, then one chart or drawing, at most 4 controls. Raw HTML is for what no block can show. Use no fixed colours, but Waffle's classes wa-card, wa-row, wa-grid, wa-muted, wa-num and wa-pill and its tokens var(--foreground), var(--muted-foreground), var(--card), var(--border), var(--accent), var(--success), var(--warning), var(--error), var(--chart-1) to var(--chart-4) and var(--font-mono). data-probe-ref="U3" or data-probe-net="VBUS" on an element names a part or net."""
# The tools only the app has: (name, mode, description, arguments, required).
APP_ONLY = [
    ("get_context", "read", "Read what the user has open: the project, its boards and sheets with their IDs, the one on screen, the selected objects, and whether you may change the design. "
        "Call it first.", {}, []),
    ("list_problems", "read", "List the problems of the open design just as the user has them: the total is the number in the status bar, and each title is a row of the Messages panel. "
        "Use it when the user asks about their problems, or names one. Your draft is not in it: run_drc and run_erc check that.",
        {"document_id": S(256, DOCUMENT + " Default: the whole project."), "type": S(100, "Only this type, by its name in by_type.", minLength=1),
         "severity": {"enum": ["fatal", "error", "warning", "hint"], "description": "Only this severity."},
         "limit": {"type": "integer", "minimum": 1, "maximum": 200, "description": "Default 20."}, "offset": {"type": "integer", "minimum": 0, "maximum": 1000000}}, []),
    ("inspect_net", "read", "Read one net by name, on every sheet and board that has it: its pins with the value of their part and the net at its other end, the length, width and layers of its tracks, its vias and pours, "
        "and what is not connected yet. Of a large net the largest parts come first. named_elsewhere is what the same connection is called on the board or a sheet, "
        "and name_on_sheet of a place what that sheet itself calls the net: connect_pins there takes this name.",
        {"net": S(256, "Net name, as in the design.", minLength=1), "document_id": S(256, DOCUMENT + " Default: every one that has the net.")}, ["net"]),
    ("decoupling", "read", "Read how far the decoupling of a board is from the ICs, in mm between the centres of the pads, the farthest first: each capacitor from a supply net to ground with the nearest supply pin of an IC, "
        "and each supply pin with the nearest such capacitor. too_far counts what is farther than advised_mm, or has none at all.",
        {"document_id": S(256, DOCUMENT + " Default: the first board."), "component": S(256, "Only this capacitor or IC, by its designator or ID.", minLength=1),
         "limit": {"type": "integer", "minimum": 1, "maximum": 200, "description": "Rows of each list. Default 20."}}, []),
    ("compare_draft", "read", "Compare your draft with the open design: your steps so far, and the objects they add, change and delete. "
        "problems lists the new problems that the user sees beside it, by every check of the app. Call it before you hand over.", {}, []),
    ("undo_step", "change", "Take back a step of your draft, with every later step that needs it. Without step_id, the last one.",
        {"step_id": S(64, "ID of the step, from the answer of the tool that made it.", minLength=1)}, []),
    ("spice_sim", "read", "Simulate the schematic of your draft with SPICE: op (operating point), dc (source is swept from start to stop by step), ac (from fstart to fstop, driven by source) "
        "or tran (tstop long, in steps of tstep). Of a sweep, each net has its lowest and highest value, the last one and up to 60 points. Needs the SPICE extension.",
        {"analysis": {"enum": ["op", "dc", "ac", "tran"], "description": "Default op."},
         "probes": {"type": "array", "items": S(256, "Net name."), "maxItems": 32, "description": "Nets to answer with. Default: all."},
         "source": S(40, "Designator of a source part: swept by dc, the 1 V or 1 A input of ac."),
         **{k: {"type": "number", "description": v} for k, v in (("start", "First value of a dc sweep, in V or A."), ("stop", "Last value of a dc sweep, in V or A."), ("step", "Step of a dc sweep, in V or A."),
             ("tstop", "Length of tran, in s."), ("tstep", "Step of tran, in s."), ("fstart", "First frequency of ac, in Hz."), ("fstop", "Last frequency of ac, in Hz."), ("temp", "Temperature in °C. Default 27."))},
         "points": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Points of ac for each decade. Default 20."}}, []),
    ("datasheet_list", "read", "List the PDF datasheets saved in the project, with their IDs and page counts.", {}, []),
    ("datasheet_outline", "read", "Read the table of contents of a datasheet: each heading with its page and level.", {"id": SHEET_ID}, ["id"]),
    ("datasheet_search", "read", "Search the text of a datasheet. The words must stand together; capitals, hyphens and line breaks do not matter. Answers with pages and excerpts, which pages it searched, and next_page where there are more.",
        {"id": SHEET_ID, "query": S(256, "Words to find.", minLength=1), "start": dict(PAGE_NO, description="First page to search. Default 1."),
         "max_pages": {"type": "integer", "minimum": 1, "maximum": 20, "description": "Pages to search. Default 20."}}, ["id", "query"]),
    ("datasheet_read_text", "read", "Read the text of one page of a datasheet, or of a region of it. At most 32 KB.", {"id": SHEET_ID, "page": PAGE_NO, "region": REGION}, ["id", "page"]),
    ("datasheet_read_table", "read", "Read a table on a page of a datasheet as rows, such as a pin table or the electrical limits. At most 120 rows.",
        {"id": SHEET_ID, "page": PAGE_NO, "region": REGION}, ["id", "page"]),
    ("datasheet_snip_image", "read", "Look at a page of a datasheet, or a region of it, as a picture.",
        {"id": SHEET_ID, "page": PAGE_NO, "region": REGION, "side": {"type": "integer", "minimum": 128, "maximum": 1024, "description": "Longer side in pixels. Default 640."}}, ["id", "page"]),
    ("render_artifact", "read", WIDGET,
        {"html": {"type": "string", "minLength": 1, "description": WIDGET_HTML},
         "title": S(120, "Its heading."), "summary": S(240, "One sentence on what it shows."),
         "placement": {"enum": ["inline", "pane"], "description": "In the conversation (default) or in the pane."},
         "height": {"type": "number", "minimum": 1, "description": "Height in pixels, in the conversation."}}, ["html"]),
]


def _said(schema, tool):
    """The schema with a description on each argument it names."""
    out = dict(schema)
    if "properties" in schema:
        words = {k: SAYS.get(tool + "." + k) or ("" if v.get("description") and k not in OWN else SAYS.get(k, "")) for k, v in schema["properties"].items()}
        out["properties"] = {k: _said(dict(v, description=words[k]) if words[k] else v, tool) for k, v in schema["properties"].items()}
    if isinstance(schema.get("items"), dict):
        out["items"] = _said(schema["items"], tool)
    return out


def _needs(required):
    return {k: v for row in required if isinstance(row, dict) for k, v in row.items()}


def _agent_schema(name, props, required, hidden):
    """The arguments the agent has of a server tool: (properties, required, needs)."""
    props = {k: v for k, v in props.items() if k not in hidden and k not in SERVER_ONLY}
    needs = {k: [b for b in v if set(b.get("required", ())) <= set(props)] for k, v in _needs(required).items()}
    required = [k for k in required if isinstance(k, str) and k in props]
    if name == "find_objects":  # the server's tool also keeps the saved queries
        required, needs = ["query"], {}
    elif name == "connect_pins":
        required, needs = ["pins"], {"anyOf": [{"required": ["net"]}, {"required": ["no_connect"]}]}
    elif name == "set_values":
        change = props["changes"]["items"]
        props["changes"] = dict(props["changes"], maxItems=500, items=dict(change, properties={**{k: v for k, v in change["properties"].items() if k not in UNSET}, **OBJECT_VALUES, **LIKE}))
    elif name == "move_parts":
        row, side = props["moves"]["items"], [{"required": ["component", "designator_side"]}]
        props["moves"] = dict(props["moves"], items=dict(row, properties={**row["properties"], **BESIDE}, anyOf=row["anyOf"] + side))
        needs["anyOf"] = needs["anyOf"] + side
    elif name == "pour_copper":  # a lock is the user's, and the draft fills by itself
        settings = props["settings"]
        props["settings"] = dict(settings, properties={k: v for k, v in settings["properties"].items() if k != "locked"})
        props["action"] = dict(props["action"], enum=["add", *(v for v in props["action"]["enum"] if v not in ("list", "repour", "repour_stale"))])
    elif name == "show_picture":
        props["width"] = {"type": "integer", "minimum": 200, "maximum": 2400, "description": "Width in pixels. Default 1200."}
    props.update(DRAFT_ARGUMENTS.get(name, {}))
    if "document_id" in props:
        said = {"run_erc": " Lists only that sheet's findings; the whole project is still checked.", "show_picture": " Default: the first board."}
        default = "" if name in ("find_objects", "inspect_part", "delete_objects", "set_values") else " Default: the first board."
        props["document_id"] = S(256, DOCUMENT + said.get(name, default))
    if name == "set_values":
        props["document_id"] = S(256, DOCUMENT + " A part is on a sheet and on a board: say which one, or all_documents, or the change is refused.")
    return _said({"properties": props}, name)["properties"], required, needs


def agent_tools():
    """The agent's tools: [{name, was?, mode, description, schema, needs?, looks?, engine?}]. was: its older names. engine is the call of headless.js: its op, its
    modules (names of board_runner.MODULES), and how the arguments go in: set (fixed fields), under (the field that takes
    the arguments) and names (an argument by the name the engine has for it)."""
    import butter_commands
    from pathlib import Path
    from types import SimpleNamespace

    import server
    from automation import Automation, object_schema, published
    from commands import COMMANDS, WHERE_MODULES

    # The table of a server whose user allows everything. Only its declarations are read: no project, no engine.
    host = SimpleNamespace(path=Path("project.waffle"), folder=None, foreign_source=False, read_only=False, butter_enabled=server.GRADUATED_BUTTER)
    table = Automation(host).tools
    rows = {**{name: (props, required) for name, _, props, required in server.TOOLS}, **{name: row[1:3] for name, row in table.items()},
            **{name: (spec["props"], spec["required"]) for name, spec in COMMANDS.items()}}
    out = []
    for mode, names in (("read", READS), ("change", CHANGES)):
        for name, hidden in names.items():
            props, required, needs = _agent_schema(name, *rows[name], hidden)
            if name in COMMANDS:
                engine = {"op": "command", "set": {"command": name}, "under": "args", "modules": COMMANDS[name]["modules"]}
            elif name == "find_objects":
                data, spec = butter_commands.discover(host.butter_enabled)["butter.query.search"]
                _, modules = butter_commands.module_plan(data, spec)
                engine = {"op": "butter_command", "under": "args", "names": {"query": "source", "document_id": "documentId"}, "modules": ("butter", *modules),
                          "set": {"feature": "query", "spec": spec, "mode": "read", "enabled": ["query"], "nested": {}}}
            elif name in ENGINE:
                engine = {"op": ENGINE[name].op, "modules": ENGINE[name].modules, **({"set": {"format": "png"}} if name == "show_picture" else {})}
            else:
                engine = None  # the page answers
            if engine and name in DRAFT_MODULES:
                engine["modules"] = tuple(dict.fromkeys((*engine["modules"], *DRAFT_MODULES[name])))
            if engine and "where" in props:
                engine["modules"] = tuple(dict.fromkeys((*engine["modules"], *WHERE_MODULES)))
            out.append(_row(name, mode, DRAFT_ABOUT.get(name, ABOUT[name]), object_schema(props, [*required, *([needs] if needs else [])]), published, engine))
    for name, mode, about, props, required in APP_ONLY:
        out.append(_row(name, mode, about, object_schema(props, required), published, None))
    return out


def _row(name, mode, about, schema, published, engine):
    description, shown = published(about, schema)
    needs = {k: v for k, v in schema.items() if k not in shown}
    was = [old for old, now in {**OLD_NAMES, **OLD_COMMANDS, **OLD_IN_APP}.items() if now == name]
    return {"name": name, **({"was": was} if was else {}), "mode": mode, "description": description, "schema": shown, **({"needs": needs} if needs else {}), **({"looks": LOOKS[name]} if name in LOOKS else {}), **({"engine": engine} if engine else {})}


def engine_modules():
    """Every engine module the agent's tools need, for the bundle of the worker that runs them."""
    return tuple(dict.fromkeys(name for tool in agent_tools() for name in tool.get("engine", {}).get("modules", ())))
