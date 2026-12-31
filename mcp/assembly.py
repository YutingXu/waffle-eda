"""Product assembly tools of the Waffle MCP server (the JavaScript side is mcp/assembly.js over app/packages/assemblies/):

  assembly_report       read-only: the boards of a product, how their contacts meet, findings, variants, quantities, releases
  edit_assembly         change the rows of the product: boards, revisions, connections, positions, what each variant has
  export_assembly_step  whole-product AP214 STEP (.step) into <project>-outputs/3d/
  release_assembly      the release packages of every board of a build, in <project>-outputs/releases/

A product is an ordinary project whose rows name boards of other projects, its children. A child may be a product itself,
so the children are read in rounds until no more are named. A child is found by the path its row holds, resolved against the product's folder and confined to the workspace roots like open_project, and it
counts only when the project there has the ID and the revision the row names. It is read and never written.
"""
import base64
import hashlib
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import time
import zlib

from board_runner import APP, HERE, MODULES, ToolLimit
import commands
from folder_design import FolderProject, being_saved, saved_model
from folder_files import FolderError, FolderFiles, is_folder_selection, nothing_committed
from foreign_design import resolve_workspace_path

MODULES["assembly-mcp"] = (HERE / "assembly.js", ("headless", "assembly", "assembly-jobs", "folder-project-mcp", "revision-store"), False)
ENGINE = ("assembly-mcp",)
FIT = (*ENGINE, "assembly-fit", "mcad-step")
STEP = (*FIT, "assembly-step")
RECORDS = (*ENGINE, "assembly-build", "release")


def release_engine(au):
    """What the release of a board needs, for each child."""
    return (*ENGINE, *au.release_modules(), "folder-save-mcp", "assembly-release", "calculations", "assembly-fit", "assembly-step", "mcad-step", *(("odb",) if "odb" in au.butter_enabled else ()))


class Unread(ValueError):
    """Why a child cannot be read: a reason of WaffleAssembly's child-unavailable finding, and what to do about it."""
    def __init__(self, reason, text):
        super().__init__(text)
        self.reason = reason


# ---------------------------------------------------------------- tools
# Every session lists these tools, also one that never builds a product: what is not needed to choose and call one is in
# docs/mcp-and-cli.md, and a wrong call is refused with what it takes.
S, BOOL = commands.S, commands.BOOL
NAME = S(160, minLength=1)
XYZ = {"type": "array", "items": {"type": "number", "minimum": -100000, "maximum": 100000}, "minItems": 3, "maxItems": 3}
END = {"type": "array", "items": NAME, "minItems": 1, "maxItems": 2}
REVISION = S(80, minLength=1, description="Letter or ID, or working for the saved design.")
CHILD_VARIANT = {"type": ["string", "null"], "maxLength": 300, "description": "ID or name; null is the base design."}
CONTACT = {"type": "array", "items": NAME, "minItems": 2, "maxItems": 3}
PART = {"type": "object", "additionalProperties": False, "required": ["id", "quantity"], "properties": {
    "id": NAME, "comment": S(1024), "footprint": S(1024), "mpn": S(1024), "manufacturer": S(1024), "quantity": {"type": "integer", "minimum": 1, "maximum": 100000}}}
BOUGHT = {"comment": S(1024), "mpn": S(1024), "manufacturer": S(1024)}
MANY = {"type": "integer", "minimum": 1, "maximum": 1000000}
BUILD = {"type": ["integer", "array"], "minimum": 1, "maximum": 1000000, "minItems": 1, "maxItems": 200, "description": "Number of products, or how many of each variant.",
         "items": {"type": "object", "additionalProperties": False, "required": ["variant", "quantity"], "properties": {"variant": CHILD_VARIANT, "quantity": MANY}}}
CHOICE = ("installed", "variant", "revision", "empty", "cable", "harness", "quantity", "part", "on", "pose", "thickness", "body")
HARNESS = {"type": "object", "additionalProperties": False, "required": ["name", "parts"], "description": "A cable between the boards. Without it they touch.",
           "properties": {"name": NAME, "length": {"type": "number", "exclusiveMinimum": 0, "maximum": 1000000}, "parts": {"type": "array", "maxItems": 2000, "items": PART}}}
CONTACTS = dict(commands.CONTACTS, minItems=0, description="publish: as for run_command publish_interface (empty [] allowed for contact-less interfaces).",
                items=dict(commands.CONTACTS["items"], properties={k: {n: v for n, v in p.items() if n != "description"} for k, p in commands.CONTACTS["items"]["properties"].items()}))
# What each edit needs and what else it takes.
EDITS = {"add_board": (("name", "project", "revision"), ("board", "variant", "supply", "bought", "empty")),
         "set": (("id",), ("name", "variant", "path", "supply", "bought", "empty", "partIsBoard", "on", "pose", "thickness", "body")),
         "remove": (("id",), ()),
         "connect": (("from", "to"), ("id", "name", "pins", "harness", "partIsBoard", "in")), "copy_pairing": (("id", "copies"), ("in",)),
         "update_revision": (("id", "revision"), ("instances", "in")), "place": (("id", "pose"), ()), "seat": (("id", "connection"), ("height", "in")), "publish": (("name",), ("id", "on", "contacts", "interface", "in")),
         "connect_cable": ((), ("id", "name", "like", "cable", "plugs", "in")), "set_cable": (("id", "cable"), ()), "set_connector": (("connector",), ("kind", "entry", "contact_side", "first", "opens", "at", "play", "part", "source", "in")),
         "accept_wiring": (("id", "wiring"), ("in",)), "add_part": (("name", "part"), ("quantity", "installed", "on", "pose", "thickness", "body")), "choose": (("id", "in"), (*CHOICE, "clear")),
         "set_clearance": (("gap",), ("severity", "name"))}
MM = {"type": "number", "exclusiveMinimum": 0, "maximum": 1000}
FACTS = {"entry": {"enum": ["up", "left", "right", None]}, "contact_side": {"enum": ["board", "away", "left", "right", "both", None]}}
CABLE = {"type": ["string", "object"], "minLength": 1, "maxLength": 160, "additionalProperties": False, "description": "connect_cable: a cable of this product by ID or name, or a new one. set_cable: the fields to change; null takes one away.", "properties": {
    "kind": {"enum": ["ribbon", "ffc", "table"]}, "name": S(160, minLength=1),
    "ways": {"type": "integer", "minimum": 1, "maximum": 100, "description": "Omitted: read from the pads of the first connector (or wires.length for table)."}, "pitch": dict(MM, maximum=100, description="mm between conductors, 1.27 for the usual ribbon. Omitted: read from the pads."),
    "supply": {"enum": ["parts", "drawing", "ready"], "description": "Made here from its parts, made by a cable maker to the drawing in the release, or bought ready (then bought has its part number)."},
    "ends": {"type": "array", "minItems": 2, "maxItems": 16, "description": "The whole list of sockets, or the ends of an FFC/table cable. Leave out what is not known: the report asks for it.", "items": {"type": "object", "additionalProperties": False, "properties": {
        "id": S(36, minLength=1, description="ID of an end that is there. Omitted in set_cable: the end at this place."), "along": {"type": "number", "minimum": -1000000, "maximum": 1000000, "description": "Place along the cable in mm. The length is the distance of the outer ones."},
        "face": {"enum": ["front", "back"], "description": "Ribbon: the face the socket is pressed on. FFC: the face with the bare contacts, so equal faces are a same-side cable. front is the face seen when the cable runs to the right with conductor 1 at the top."},
        "stripe": {"enum": ["first", "last"], "description": "Ribbon: contact 1 of the socket is at conductor 1 (the marked edge) or at the last one."},
        "clamp": {"const": True, "description": "A strain relief leads the cable back over the socket."}, "part": {"type": "object", "additionalProperties": False, "properties": BOUGHT}}}},
    "wires": {"type": "array", "minItems": 1, "maxItems": 100, "description": "table cables only: contact-by-contact wire list [{<end ID or 1-based end number>: <contact name or pad number>}].",
              "items": {"type": "object", "minProperties": 2, "maxProperties": 16, "additionalProperties": NAME}},
    "ribbon": {"type": ["object", "null"], "additionalProperties": False, "properties": dict(BOUGHT, thickness=MM, radius=dict(MM, description="Least bend radius of the maker in mm."))},
    "bought": {"type": ["object", "null"], "additionalProperties": False, "properties": BOUGHT},
    "tolerance": {"type": ["array", "null"], "items": {"type": "number", "minimum": 0, "maximum": 1000}, "minItems": 2, "maxItems": 2, "description": "mm the cable may be shorter and longer."}, "note": {"type": ["string", "null"], "maxLength": 4000}}}
PLUGS = {"type": "array", "minItems": 1, "maxItems": 16, "description": "connect_cable: what each end is plugged into, in the order of the ends.", "items": {"type": "object", "additionalProperties": False, "required": ["on"], "properties": {
    "on": END, "end": {"type": ["integer", "string"], "maxLength": 36, "description": "Which end, by its number along the cable or its ID. Omitted: the next one."},
    "turned": {"const": True, "description": "Plugged the wrong way round, where no key stops it."}, "behind": {"const": True, "description": "Plugged on the pins from the other side of the board."},
    "contacts": {"enum": ["board", "away", "left", "right"], "description": "For a connector with contacts on both sides: the one this cable touches."}}}}


# What the tool list says of an edit. The whole schema (entry) is checked in the call: listing it would cost every session more than all other
# assembly tools together.
FIELDS = """add_board {name, project: relative path inside workspace roots, revision: letter|ID|"working", board?: PCB name or null for nested product, variant?: null=base, supply?: bought|none, bought?: {comment, mpn, manufacturer}, empty?: [interfaces]};
set {id, name?, variant?, path?, supply?: bought|none|null, bought?, empty?: [interfaces]|null, partIsBoard?: from|to|null, on?, pose?, thickness?, size?, body?}; remove {id}; update_revision {id, revision, instances?, in?};
connect {from: [board, interface?], to: [same], pins?: [{from, to, via?}] (omitted: equal names, []: stand opposite), partIsBoard?: from|to, harness?: {name, length?, parts: [{id, quantity, comment?, footprint?, mpn?, manufacturer?}]}, name?, id?, in?}; copy_pairing {id, copies: [{from, to, name?}], in?};
place {id, pose: null|{at?: [x,y,z] mm, turn?: [rx,ry,rz] deg, on?: [board, interface, contact], datum?: [interface, contact]}}; seat {id, connection, height?: mm, in?};
publish {name, on: [board, interface], contacts?: [{name, of?}]} or {name, id, contacts: [{object, pad?, name?, role?, required?}]}, interface?, in?;
connect_cable {cable?: name|object, plugs: [{on: [board, interface], end?, turned?, behind?, contacts?}], name?, id?, like?, in?}; accept_wiring {id, wiring, in?};
set_cable {id, cable: {kind: ribbon|ffc|table, name, ways, pitch, supply: parts|drawing|ready, ends: [{along, face: front|back, stripe: first|last, clamp, part}], wires?: [{<end>: <contact>}], ribbon: {thickness, radius, mpn}, bought: {mpn}, tolerance: [short, long], note}};
set_connector {connector: [board, interface], kind?: ribbon|ffc|joint, entry?: up|left|right, contact_side?: board|away|left|right|both, first?, opens?: {at, dir, ref?}, at?: mm, play?: {nearer?, farther?, beside?, bend?}, part?, source?, in?};
add_part {name, part: {comment, footprint?, mpn, manufacturer}, quantity?, installed?, on?, pose?, thickness?, size?: [w,d,h], body?: {shape: box|cylinder, size}}; choose {id, in: variant|null, installed?, variant?, revision?, empty?, cable?, harness?, quantity?, part?, on?, pose?, thickness?, size?, body?, clear?: [fields]};
set_clearance {gap: mm >= 0, severity?: fatal|error|warning|hint|off, name?};
in: the variant whose boards are meant, omitted: the base design"""


def entry_schema():
    """One edit, as it is checked. The refusal names the field and what it takes."""
    import automation as AU
    return {"type": "object", "additionalProperties": False, "required": ["op"], **AU.needs(*(({"op": op}, *required) if required else {"op": op} for op, (required, _) in EDITS.items())), "properties": {
        "op": {"enum": list(EDITS)},
        "id": dict(NAME, description="ID or name of the row to change."),
        "name": NAME,
        "project": S(1024, minLength=1, description="add_board: path of the other project, relative to this project's folder and inside the workspace roots."),
        "path": S(1024, minLength=1, description="set, on a board source: where its project is now."),
        "board": {"type": ["string", "null"], "minLength": 1, "maxLength": 256, "description": "add_board: PCB name or ID, when the project has several. null: the project is a product itself."},
        "revision": REVISION, "variant": CHILD_VARIANT,
        "instances": {"type": "array", "items": NAME, "minItems": 1, "maxItems": 200, "uniqueItems": True, "description": "update_revision: only these installed boards."},
        "from": dict(END, description="[installed board, interface]; one name when it has one interface."), "to": END,
        "pins": {"type": "array", "minItems": 0, "maxItems": 2000, "description": "Contact pairs. Omitted: equal names. []: stand opposite without joining.",
                 "items": {"type": "object", "additionalProperties": False, "required": ["from", "to"], "properties": {
                     "from": NAME, "to": NAME, "via": dict(NAME, description="ID of the harness part in this wire.")}}},
        "harness": HARNESS,
        "supply": {"enum": ["bought", "none", None], "description": "Who supplies a board source: bought, none (not supplied), or null/omitted (made)."},
        "bought": {"type": ["object", "null"], "additionalProperties": False, "properties": BOUGHT},
        "empty": {"type": ["array", "null"], "items": NAME, "maxItems": 64, "uniqueItems": True, "description": "Interfaces of an installed board that stay empty on purpose."},
        "partIsBoard": {"enum": ["from", "to", None], "description": "Mark that the part on from or to IS the other board."},
        "thickness": {"type": ["number", "null"], "exclusiveMinimum": 0, "maximum": 1000000},
        "body": {"type": ["object", "null"], "additionalProperties": False, "properties": {"shape": {"enum": ["box", "cylinder"]}, "size": {"type": "array", "items": {"type": "number", "exclusiveMinimum": 0}, "minItems": 2, "maxItems": 3}}},
        "opens": {"type": ["object", "null"], "additionalProperties": False, "properties": {"at": XYZ, "dir": XYZ, "ref": XYZ}},
        "at": {"type": ["number", "null"], "minimum": -1000000, "maximum": 1000000},
        "play": {"type": ["object", "null"], "additionalProperties": False, "properties": {"nearer": {"type": "number", "minimum": 0}, "farther": {"type": "number", "minimum": 0}, "beside": {"type": "number", "minimum": 0}, "bend": {"type": "number", "minimum": 0, "maximum": 180}}},
        "in": dict(CHILD_VARIANT, description="The variant of this product whose boards and contacts are meant, or null for the base design. choose, accept_wiring: the one in which it counts."),
        "installed": BOOL, "quantity": dict(PART["properties"]["quantity"], description="add_part, choose: in one product."),
        "part": {"oneOf": [{"type": "object", "additionalProperties": False, "properties": dict(BOUGHT, footprint=S(1024))}, S(256, minLength=1)], "description": "add_part/choose: BOM part object. set_connector: component ID or designator for contact-less interfaces."},
        "clear": {"type": "array", "items": {"enum": list(CHOICE)}, "minItems": 1, "uniqueItems": True, "description": "choose: what is as in the base design again. Without this and without a value: everything."},
        "copies": {"type": "array", "minItems": 1, "maxItems": 500, "description": "copy_pairing: where to repeat the wires.",
                   "items": {"type": "object", "additionalProperties": False, "required": ["from", "to"], "properties": {"name": NAME, "from": END, "to": END}}},
        "pose": {"type": ["object", "null"], "additionalProperties": False, "description": "null takes the position away.", "properties": {
            "on": dict(CONTACT, description="[installed board, interface, contact] it stands on. Omitted: the origin."),
            "datum": dict(END, description="[interface, contact] of its own that is put there. Omitted: its origin."),
            "at": dict(XYZ, description="Offset in mm."), "turn": dict(XYZ, description="Degrees about X, then Y, then Z.")}},
        "connection": dict(NAME, description="seat: a connection without a harness."),
        "height": {"type": "number", "minimum": 0, "maximum": 1000, "description": "seat: mm between the contacts (default 0, or interposer thickness)."},
        "interface": dict(NAME, description="publish: the one to change, when name is new."),
        "on": {"oneOf": [END, {"type": ["string", "null"], "minLength": 1, "maxLength": 160}], "description": "publish: [installed board, interface]. add_part/set/choose: connection ID or name (null clears)."},
        "contacts": CONTACTS,
        "like": dict(NAME, description="connect_cable: the installed cable to repeat at the places in plugs, with its turns and accepted wiring."), "cable": CABLE, "plugs": PLUGS,
        "connector": dict(END, description="set_connector: [installed board, interface]."), "kind": {"enum": ["ribbon", "ffc", "joint"]},
        "entry": dict(FACTS["entry"], description="Where the plug or cable goes in, seen on the side the part is on, from pad 1 to the last pad."),
        "contact_side": dict(FACTS["contact_side"], description="FFC: where the contacts of the connector are. board: towards the board (bottom contact)."),
        "first": {"type": ["string", "null"], "maxLength": 160, "description": "The pad that contact 1 comes to."}, "source": S(1024, minLength=1, description="Where this was read, such as a datasheet page."),
        "wiring": S(64, minLength=1, description="accept_wiring: the wiring of this cable in assembly_report section cables."),
        "gap": {"type": "number", "minimum": 0, "maximum": 1000000, "description": "set_clearance: minimum clearance between boards in mm."},
        "severity": {"enum": ["fatal", "error", "warning", "hint", "off"], "description": "set_clearance: severity of boards-close findings (off suppresses boards-close but never boards-collide)."}}}


def tools(T, edit, page, allow_write=True):
    import automation as AU
    T.append(("assembly_report", "Report on a product made of boards of other Waffle projects, and of products that are made so. section: findings (default), tree, instances, interfaces, connections, cables (ribbons and FFCs), "
              "variants (what each variant of the product has of its own), quantities, outputs (PCB orders), clearance (boards with a position), before_release (what to release first, in order) or releases. "
              "A board inside a product is named \"Module 1 › Sensor\". variant is a variant of the product. uses lists where a child is installed, trace follows one contact, why tells what decided about a board or a part of it, "
              "compare compares two releases, try compares with another revision or variant. "
              "complete: false means that something could not be read or compared, so no finding does not mean that all is well. With try, blocking and findings count those of the changed product." + AU.UNTRUSTED_NOTE,
              dict(section={"enum": ["findings", "instances", "interfaces", "connections", "cables", "quantities", "outputs", "clearance", "tree", "variants", "before_release", "releases"]},
                   variant=dict(CHILD_VARIANT, description="Of the product, by ID or name. Omitted: the base design."),
                   uses=S(256, minLength=1, description="A child by project ID, or a board source by ID or name."),
                   trace=dict(CONTACT, description="[installed board, interface, contact]; the interface may be left out when the board has one."),
                   **{"try": {"type": "object", "additionalProperties": False, "required": ["id"], **AU.needs("revision", "variant", only=True), "properties": {
                       "id": dict(NAME, description="A board source or an installed board."), "revision": REVISION, "variant": CHILD_VARIANT}}},
                   why={"type": "array", "items": NAME, "minItems": 1, "maxItems": 2, "description": "[board or connection, designator]; the designator may be left out."},
                   compare={"type": "array", "items": NAME, "minItems": 2, "maxItems": 2, "description": "Two releases of this product by name, the older first."}, build=BUILD, **page), [], "read"))
    T.append(("edit_assembly", "Edit the boards, connections, positions, cables, loose parts and variant choices of a product assembly (all or none; IDs or names from assembly_report). Never modifies child projects." + AU.UNTRUSTED_NOTE,
              dict(edits={"type": "array", "minItems": 1, "maxItems": 500, "items": {"type": "object", "required": ["op"], "properties": {"op": {"enum": list(EDITS)}}, "description": "op and fields (? optional). " + FIELDS}}, **edit), ["edits"], "edit"))
    T.append(("export_assembly_step", "Export a whole product assembly as one AP214 STEP (.step) into <project>-outputs/3d/ (boards, 3D models, folded flex, child enclosures, cables, loose parts).",
              dict(variant=dict(CHILD_VARIANT, description="Product variant ID or name; omitted: base design."),
                   components=BOOL, generated_bodies=BOOL, models=BOOL, copper=BOOL, silkscreen=BOOL,
                   holes=BOOL, vias=BOOL, cables=BOOL, parts=BOOL, enclosures=BOOL, output_dir=AU.OUTPUT, date=AU.DATE), (), "output"))
    T.append(("release_assembly", "Build release packages for every board in a product tree (plus Connections.csv, Quantities.csv, Cables/ and whole-product STEP) in <project>-outputs/releases/. All children must be released first (see before_release). dry_run checks without writing; real release records in the product and needs --allow-write." + AU.UNTRUSTED_NOTE,
              dict(build=BUILD, dry_run=BOOL if allow_write else {"enum": [True], "description": "Required without --allow-write."}, revision=S(80, description="Revision label of the product."),
                   freeze={"type": ["object", "boolean"], "additionalProperties": False, "properties": {"letter": S(80, minLength=1), "notes": S(4000)}, "description": "Also release the next revision of the product, as products that contain it need."},
                   notes=S(4000), date=AU.DATE,
                   jobs={"type": "object", "maxProperties": 1000, "additionalProperties": S(256, minLength=1), "description": "Output job set for a board order, by its key in dry_run."}, output_dir=AU.OUTPUT, source_sha256=AU.SHA,
                   overrides={"type": "array", "maxItems": 1000, "description": "Failed checks of dry_run to accept.", "items": {
                       "type": "object", "additionalProperties": False, "required": ["check", "reason"], "properties": {
                           "check": S(512, minLength=1), "reason": S(500, minLength=3, pattern=r"\S")}}}), ["build"] if allow_write else ["build", "dry_run"], "output"))


# ---------------------------------------------------------------- children
def locate(au, path):
    """The project a row's path names, inside the workspace roots. A path in a file is a hint and grants no access."""
    server = au.server
    if not path:
        raise Unread("not-found", "Its row holds no path. Give one with edit_assembly set and path.")
    if PurePosixPath(path).is_absolute() or "\\" in path or ":" in path:
        raise Unread("not-found", "Its path " + path[:200] + " is not relative to this project's folder.")
    target = Path(os.path.normpath(server.path.parent / path))
    roots = server.effective_workspace_roots()
    if not any(target == root or root in target.parents for root in roots):
        raise Unread("no-access", "Start the server with --workspace-root for the folder that holds " + path[:200] + ".")
    try:
        target.stat()
    except (FileNotFoundError, NotADirectoryError):
        raise Unread("not-found", "There is nothing at " + path[:200] + ".") from None
    try:
        real = resolve_workspace_path(str(target), roots)
    except ValueError as error:
        raise Unread("no-access", str(error)) from None
    if not is_folder_selection(real):
        raise Unread("not-found", path[:200] + " is not a Waffle project. Import a design of another tool into one first (import_design).")
    return real


def one_spelling(au, path):
    """The path of a project's manifest, also when its folder was named: a path tells two copies of a project apart, so
    one project has one."""
    path = posixpath.normpath(path)
    try:
        found = locate(au, path)
        if not found.is_dir():
            return path
        files = FolderFiles(found)
    except (OSError, ValueError):
        return path  # The edit that uses it says why it cannot be read.
    try:
        return posixpath.join(path, files.path.name)
    finally:
        files.close()


ROUNDS = 64  # More than the levels a product may have (assembly-tree.js LIMIT), each of which asks once.


def _cache(au):
    """Per-session child cache keyed by engine generation, bound project path and the folders the session may read."""
    runner = au.runner()
    state = getattr(au, "_assembly_cache", None)
    key = (runner.generation, au.server.path, tuple(au.server.effective_workspace_roots()))
    if state is None or state["id"] != key:
        state = {"id": key, "entries": {}}
        au._assembly_cache = state
        return state, True
    return state, False


def _files_unchanged(manifest_path, read_set):
    """Check whether every file in read_set still exists on disk with its recorded SHA-256 and no save journal is active."""
    root = manifest_path.parent
    try:
        if (root / ".waffle" / "journal" / "active").exists():
            return False
        for rel, expected in read_set.items():
            target = root / rel
            if expected is None:
                if target.exists() or target.is_symlink():
                    return False
                continue
            if target.is_symlink() or hashlib.sha256(target.read_bytes()).hexdigest() != expected:
                return False
        return True
    except OSError:
        return False


def _needs_children(edits):
    """Whether any edit in the batch requires reading child projects."""
    for entry in edits:
        op = entry["op"]
        if op in ("remove", "set_cable", "set_clearance"):
            continue
        if op == "add_part" and not (entry.get("pose") and entry["pose"].get("on")):
            continue
        if op == "set" and entry.get("variant") is None and not (entry.get("pose") and entry["pose"].get("on")):
            continue
        if op == "place" and not (entry.get("pose") and (entry["pose"].get("on") or entry["pose"].get("datum"))):
            continue
        if op == "choose" and entry.get("revision") is None and entry.get("variant") is None and not (entry.get("pose") and entry["pose"].get("on")):
            continue
        return True
    return False


def read_children(au, release=False, models=None, **ask):
    """Read every child the call needs into the engine, beside the bound project, and then what those contain. One that
    cannot be read is kept as missing with the reason, so the answer is incomplete, not refused. Unchanged children stay
    cached across calls in the same server session. release: with the import data its files are made with. models: what
    read_models is asked, for a call that measures boards. Returns ({manifest path: {member: SHA-256} of what must stay
    as it was read}, whether a child has import data)."""
    cache, reset = _cache(au)
    drop = []
    for key, entry in list(cache["entries"].items()):
        if (release and not entry["manufacturing"]) or not _files_unchanged(entry["manifest"], entry["read_set"]):
            del cache["entries"][key]
            drop.append(key)
    cached_meta = {k: {"working": e["working"], "newest": e["newest"], "revisions": sorted(e["revisions"])} for k, e in cache["entries"].items()}
    track = bool(release or models is not None)
    folders, versions, imported = {}, {}, False
    reply = au.js("assembly_sources", {**ask, "reset": reset, "drop": drop, "cached": cached_meta, "track": track}, modules=ENGINE)[0]
    rows, used = reply["sources"], reply.get("used")
    for _ in range(ROUNDS):
        if not rows:
            break
        imported = read_round(au, rows, release, folders, versions, cache["entries"]) or imported
        reply = au.js("assembly_more", {}, modules=ENGINE)[0]
        rows, used = reply["sources"], reply.get("used")
    if track:
        for key, entry in cache["entries"].items():
            folders.setdefault(key, entry["manifest"])
        for key in (used if used is not None else cache["entries"]):
            entry = cache["entries"].get(key)
            if entry:
                versions.setdefault(entry["manifest"], {}).update(entry["versions"])
                imported = imported or entry["imported"]
    if models is not None:
        read_models(au, folders, **models)
    return versions, imported


def read_round(au, rows, release, folders, versions, entries):
    groups, imported = {}, False

    def miss(rows, reason, text):
        for r in rows:
            entries.pop(r["key"], None)
        au.js("assembly_missing", {"keys": [r["key"] for r in rows], "reason": reason, "text": text}, modules=ENGINE)
    for row in rows:
        path, error = find(au, row)
        if error:
            miss([row], error.reason, str(error))
        else:
            groups.setdefault(path, []).append(row)
    for path, rows in groups.items():
        try:
            manifest, full_seen, seen, data, working, newest = read_child(au, path, rows, release)
            versions.setdefault(manifest, {}).update(seen)
            folders.update((r["key"], manifest) for r in rows)
            for r in rows:
                if not r["key"].startswith("add:"):
                    entries[r["key"]] = {"manifest": manifest, "read_set": full_seen, "versions": seen,
                                         "revisions": set(r["revisions"]), "working": working, "newest": newest,
                                         "manufacturing": bool(release), "imported": bool(data)}
            imported = imported or data
        except ToolLimit:
            raise
        except OSError as error:
            miss(rows, "no-access", unreadable(rows[0]["path"], error))
        except ValueError as error:
            if isinstance(error, FolderError) and error.state == "conflict":
                raise  # The child is being saved: read again.
            text = str(error)
            miss(rows, "newer-format" if re.search(r"newer Waffle|Unsupported required feature|unsupported.*format", text, re.I) else "damaged", text)
    return imported


def find(au, row):
    """(the project of a row, None), or (None, why there is none). Two products may lead to one child by different paths, and one of them is enough."""
    first = None
    for path in (row["path"], *row.get("also", ())):
        try:
            return locate(au, path), None
        except Unread as error:
            first = first or error
        except OSError as error:
            first = first or Unread("no-access", unreadable(path, error))
    return None, first


def unreadable(path, error):
    return "The project at " + path[:200] + " cannot be read: " + (error.strerror or type(error).__name__) + "."


def read_child(au, path, rows, release):
    files, keys = FolderFiles(path), [r["key"] for r in rows]
    try:
        child = FolderProject(files, au.runner, beside=True)
        with files.snapshot() as (read, seen):
            manifest, notes = read(files.path.name), []
            imports = child.run("start", manifest, sourceRules=release)[0].get("imports") or []
            pinned, newest, uncompared = any(r["working"] for r in rows), any(r.get("newest") for r in rows), None
            working, tried = pinned or newest, []
            if working or imports:
                try:
                    def read_member(ref):
                        tried.append(ref["path"])
                        return child.member(read, ref)
                    child.read_members(manifest, read_member)
                except ToolLimit:
                    raise
                except (OSError, ValueError) as error:
                    if pinned:
                        raise
                    # A released revision has all it needs in its packs, and its files can be made without the import data. Only what was saved
                    # after it is not known.
                    if newest:
                        uncompared = "Its saved design cannot be read. " + str(error)
                    if imports:
                        notes = ["Its import data cannot be read, so its files are made without it. " + str(error)]
                    working, imports = False, []
                    child.run("start", manifest)
            need = child.run("revision_needs", revisions=[ref for r in rows for ref in r["revisions"]], newest=newest)[0]
            child.read_packs(read, need["packs"], need["assets"])
            made = au.js("assembly_child", {"keys": keys, "path": rows[0]["path"], "working": working, "newest": newest, "uncompared": uncompared, "manufacturing": bool(imports), "notes": notes}, modules=ENGINE)[0]
        full_seen = dict(seen)
        for p in (*tried, *(ref["path"] for ref in need["packs"]), *need["assets"]):
            full_seen.setdefault(p, None)
        return files.path, full_seen, {name: seen[name] for name in (files.path.name, *(ref["path"] for ref in imports)) if name in seen}, made["imported"], bool(working), bool(newest)
    finally:
        files.close()


def read_models(au, folders, modules, **ask):
    """The STEP files that the children only refer to: models that the call measures or puts into a file, and enclosures.
    folders: {key of a child: its manifest}. Each is read and handed over on its own. What is missing or damaged stays
    unread, and the answer names the part that has it."""
    need, done = au.js("assembly_models", ask, modules=modules)[0], set()
    for path in dict.fromkeys(folders[row["key"]] for row in (*need["models"], *need["enclosures"]) if row["key"] in folders):
        files = FolderFiles(path)
        try:
            for ref in need["models"]:
                uses = {(ref["sha256"], use) for use in ("shape", "text") if use in ref} - done
                if folders.get(ref["key"]) != path or not uses:
                    continue
                with files.snapshot() as (read, _):
                    material, encoding = saved_model(read, ref["sha256"], ref["byteLength"])
                if material is None:
                    continue
                done |= uses
                raw = zlib.decompress(material) if encoding == "zlib" else bytes(material)
                at = {"sha256": ref["sha256"], "byteLength": ref["byteLength"]}
                if (ref["sha256"], "shape") in uses:
                    au.js("model_shape", at, raw.decode("utf-8-sig", "replace").replace("\0", " "), modules=modules)
                if (ref["sha256"], "text") in uses:
                    au.js("assembly_model", at, base64.b64encode(raw), modules=modules)
            rows = [row for row in need["enclosures"] if folders.get(row["key"]) == path]
            if rows:
                read_enclosures(au, files, rows, modules)
        finally:
            files.close()


def read_enclosures(au, files, rows, modules):
    """The enclosures that boards of one child refer to: their STEP files are with its imports, the newest first."""
    child, wanted = FolderProject(files, au.runner, beside=True), {row["digest"] for row in rows}

    def held(ref):
        """The bytes of a member, or None when it is missing or damaged."""
        try:
            return child.member(read, ref)
        except (OSError, ValueError) as error:
            if being_saved(error, ref["path"]):
                raise
            return None
    try:
        with files.snapshot() as (read, _):
            for ref in reversed(child.run("start", read(files.path.name), sourceRules=True)[0]["imports"]):
                record = held(ref) if wanted else None
                if record is None:
                    continue
                for file in au.js("assembly_enclosure_files", {"ref": ref, "digests": sorted(wanted)}, base64.b64encode(record), modules=modules)[0]["files"]:
                    raw = held(file)
                    if raw is None or len(raw) != file["byteLength"] or hashlib.sha256(raw).hexdigest() != file["sha256"]:
                        continue
                    wanted.discard(file["digest"])
                    for row in rows:
                        if row["digest"] == file["digest"]:
                            au.js("assembly_enclosure", row, base64.b64encode(raw), modules=modules)
    finally:
        child.run("let_go")


def unchanged(au, path, read_set):
    try:
        files = FolderFiles(path)
        try:
            return FolderProject(files, au.runner, beside=True).same(read_set)
        finally:
            files.close()
    except OSError:
        return False


# ---------------------------------------------------------------- the tools' calls
def assembly_report(au, a):
    args = {("attempt" if k == "try" else k): v for k, v in a.items()}
    args["odbEnabled"] = "odb" in au.butter_enabled
    section = a.get("section")
    need_space = section in (None, "findings", "clearance") and "try" not in a and "why" not in a and "trace" not in a
    read_children(au, models={"modules": FIT, "variant": a.get("variant")} if need_space else None, work=section == "before_release", **({"attempt": a["try"]} if "try" in a else {}))
    modules = release_engine(au) if section in ("quantities", "outputs") else FIT if need_space else RECORDS if section == "releases" or "compare" in a else ENGINE
    return dict(au.js("assembly_report", args, modules=modules)[0], file_revision=au.server.digest)


def edit_assembly(au, a):
    from automation import ToolError, validate
    schema = entry_schema()
    for i, entry in enumerate(a["edits"]):
        validate(schema, entry, "edits[%d]" % i)
        required, optional = EDITS[entry["op"]]
        extra = sorted(entry.keys() - {"op", *required, *optional})
        if extra:
            raise ToolError("edits[%d].%s: %s does not take it. It takes %s." % (i, extra[0], entry["op"], ", ".join((*required, *optional))), "invalid_arguments")
    edits = [{k: one_spelling(au, v) if k in ("path", "project") else v for k, v in entry.items()} for entry in a["edits"]]
    if _needs_children(edits):
        read_children(au, edits=edits)
    result = au.js("assembly_edit", {"edits": edits}, modules=FIT if any(e["op"] == "seat" for e in edits) else ENGINE)[0]
    return au.edited("edit_assembly", dict(a, mode=a.get("mode", "proposal")), result)


def release_assembly(au, a):
    from automation import ToolError
    args = {k: v for k, v in a.items() if k not in ("dry_run", "output_dir", "source_sha256")}
    args.update(odbEnabled="odb" in au.butter_enabled, toolVersion=au.app_version())
    dry = a.get("dry_run", False)
    if a.get("freeze"):
        au.revision_store()  # The new revision shares what it can with the ones before it.
    if not dry and not au.allow_write:
        raise ToolError("A release is recorded in the product, so making one needs the server to run with --allow-write. dry_run shows the board orders and the checks without it.", "write_not_allowed")
    modules = release_engine(au)
    versions, imported = read_children(au, release=not dry, models=dict(args, modules=modules, release=True), work=True)
    if imported:
        modules = (*modules, "translator-precision", "translator-provenance")
    if dry:
        return dict(au.js("assembly_plan", args, modules=modules)[0], written=False, output_dir=str(au.output_base() / "releases"), file_revision=au.server.digest)
    started = time.perf_counter()
    made = au.js("assembly_release", dict(args, taken=au.output_names(a, "releases")), modules=modules)[0]
    try:
        contents = [(head["name"], au.payload(head, body)) for head, body in (au.js("release_file", {"index": i}) for i in range(made.pop("files")))]
        product = au.server.folder
        if not product.same(product.last["read_set"]) or not all(unchanged(au, path, read_set) for path, read_set in versions.items()):
            raise ToolError("The product or one of its boards changed while the release was made. Nothing was written. Release it again.", "stale_source")
        # The record is added to the working copy first: what the product refuses is refused before a file is written.
        product.require_editable_format()
        result = au.js("assembly_record", {}, modules=modules)[0]
        folder = au.output_dir(a, "releases")
        if not au.new_folder(folder, made["name"]):
            raise ToolError("Another release was written as " + made["name"] + " while this one was made. Nothing was written. Release it again.", "stale_source")
        created_dir = folder / made["name"]
        try:
            files = [au.save_tree(folder, name, data) for name, data in contents]
            out = dict(made, written=True, files=files, output_dir=str(folder), ms=round((time.perf_counter() - started) * 1000))
            saved = au.finish("release_assembly", {"mode": "write"}, result)
        except Exception as error:
            # The files stay only when the record may have been saved: not when the save says that it was refused, nor while the product is what it was before.
            if nothing_committed(error) or product.same(product.last["read_set"]):
                shutil.rmtree(created_dir, ignore_errors=True)
            raise
        return dict(saved, **out, recorded=True, release=result["release"])
    finally:
        au.js("release_done")


def export_assembly_step(au, a):
    names = {"generated_bodies": "generated", "silkscreen": "silk", "date": "timestamp"}
    options = {names.get(k, k): v for k, v in a.items() if k != "output_dir"}
    read_children(au, models={"modules": STEP, "use": "step", "variant": a.get("variant")})
    head, body = au.js("assembly_step", options, modules=STEP)
    folder = au.output_dir(a, "3d")
    if not head.get("written"):
        return dict(head, output_dir=str(folder), file_revision=au.server.digest, untrusted_design_text=True)
    saved = au.save_file(folder, head["name"], au.payload(head, body))
    return dict(saved, name=head["name"], written=True, variant=head.get("variant"), stats=head["stats"], notes=head["notes"],
                output_dir=str(folder), file_revision=au.server.digest, untrusted_design_text=True)


RUN = {"assembly_report": assembly_report, "edit_assembly": edit_assembly, "export_assembly_step": export_assembly_step, "release_assembly": release_assembly}


def run(au, name, a):
    return RUN[name](au, a)
