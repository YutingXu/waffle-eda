"""Product assembly tools of the Waffle MCP server (the JavaScript side is mcp/assembly.js over app/packages/assemblies/):

  assembly_report   read-only: the boards of a product, how their contacts meet, findings, quantities, board orders
  edit_assembly     change the rows of the product: boards, revisions, connections, positions
  release_assembly  the release packages of every board of a build, in <project>-outputs/releases/

A product is an ordinary project whose rows name boards of other projects, its children. A child is found by the path
its row holds, resolved against the product's folder and confined to the workspace roots like open_project, and it
counts only when the project there has the ID and the revision the row names. It is read and never written.
The tools are a beta feature: --enable-butter assemblies.
"""
import base64
import hashlib
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import time
import zlib

from board_runner import APP, HERE, MODULES, ToolLimit
import commands
from folder_design import FolderProject, being_saved, saved_model
from folder_files import FolderError, FolderFiles, is_folder_selection
from foreign_design import resolve_workspace_path

MODULES["assembly-mcp"] = (HERE / "assembly.js", ("headless", "assembly", "folder-project-mcp", "revision-store"), False)
MODULES["assembly-fit"] = (APP / "packages/assemblies/assembly-fit.js", ("assembly", "collision-3d", "geometry-material", "part-models"), False)
MODULES["assembly-release"] = (APP / "packages/assemblies/assembly-release.js", ("assembly", "revisions", "release", "output-jobs", "dfm", "stackup", "bom", "part-models"), False)
ENGINE = ("assembly-mcp",)
FIT = (*ENGINE, "assembly-fit", "mcad-step")


def release_engine(au):
    """What the release of a board needs, for each child."""
    return (*ENGINE, *au.release_modules(), "assembly-release", "calculations", "assembly-fit", "mcad-step", *(("odb",) if "odb" in au.butter_enabled else ()))


class Unread(ValueError):
    """Why a child cannot be read: a reason of WaffleAssembly's child-unavailable finding, and what to do about it."""
    def __init__(self, reason, text):
        super().__init__(text)
        self.reason = reason


# ---------------------------------------------------------------- tools
S, BOOL = commands.S, commands.BOOL
XYZ = {"type": "array", "items": {"type": "number", "minimum": -100000, "maximum": 100000}, "minItems": 3, "maxItems": 3}
END = {"type": "array", "items": S(160, minLength=1), "minItems": 1, "maxItems": 2}
REVISION = S(80, minLength=1, description="Revision letter or ID, or working for the saved design.")
CHILD_VARIANT = {"type": ["string", "null"], "maxLength": 300, "description": "Variant of the child by ID or name; null is the base design."}
CONTACT = {"type": "array", "items": S(160, minLength=1), "minItems": 2, "maxItems": 3}
PART = {"type": "object", "additionalProperties": False, "required": ["id", "quantity"], "properties": {
    "id": S(160, minLength=1, description="Any ID that is unique in this harness; a pin's via names it."), "comment": S(1024), "footprint": S(1024),
    "mpn": S(1024), "manufacturer": S(1024), "quantity": {"type": "integer", "minimum": 1, "maximum": 100000}}}
# What each edit needs and what else it takes.
EDITS = {"add_board": (("name", "project", "revision"), ("board", "variant")), "set": (("id",), ("name", "variant", "path")), "remove": (("id",), ()),
         "connect": (("from", "to"), ("id", "name", "pins", "harness")), "copy_pairing": (("id", "copies"), ()),
         "update_revision": (("id", "revision"), ("instances",)), "place": (("id", "pose"), ()), "seat": (("id", "connection"), ("height",)), "publish": (("id", "name", "contacts"), ("interface",))}


def tools(T, edit, page):
    import automation as AU
    entry = {"type": "object", "additionalProperties": False, "required": ["op"], **AU.needs(*(({"op": op}, *required) if required else {"op": op} for op, (required, _) in EDITS.items())), "properties": {
        "op": {"enum": list(EDITS)},
        "id": S(160, minLength=1, description="ID or name of the row to change (assembly_report lists them)."),
        "name": S(160, minLength=1),
        "project": S(1024, minLength=1, description="add_board: path of the other Waffle project, relative to this project's folder. It is only read, and must be inside the workspace roots."),
        "path": S(1024, minLength=1, description="set, on a board source: where its project is now, relative to this project's folder."),
        "board": S(256, minLength=1, description="add_board: PCB name or ID in that project. Omitted: its only board."),
        "revision": REVISION, "variant": CHILD_VARIANT,
        "instances": {"type": "array", "items": S(160, minLength=1), "minItems": 1, "maxItems": 200, "uniqueItems": True, "description": "update_revision: only these installed boards. Omitted: all of the source."},
        "from": dict(END, description="[installed board, interface]; the interface may be left out when the board has one."), "to": dict(END, description="As from."),
        "pins": {"type": "array", "minItems": 1, "maxItems": 2000, "description": "Contact pairs by name or ID. Omitted: the contacts with equal names.",
                 "items": {"type": "object", "additionalProperties": False, "required": ["from", "to"], "properties": {
                     "from": S(160, minLength=1), "to": S(160, minLength=1), "via": S(160, minLength=1, description="ID of the harness part the wire runs through; the nets on both sides stay apart.")}}},
        "harness": {"type": "object", "additionalProperties": False, "required": ["name", "parts"], "description": "Given for a cable or lead between the boards. Without it the boards touch, and a contact is used once.",
                    "properties": {"name": S(160, minLength=1), "parts": {"type": "array", "maxItems": 2000, "items": PART}}},
        "copies": {"type": "array", "minItems": 1, "maxItems": 500, "description": "copy_pairing: the other places that get the same wires, matched by contact name.",
                   "items": {"type": "object", "additionalProperties": False, "required": ["from", "to"], "properties": {"name": S(160, minLength=1), "from": END, "to": END}}},
        "pose": {"type": ["object", "null"], "additionalProperties": False, "description": "Position of an installed board, or null to take it away.", "properties": {
            "on": dict(CONTACT, description="[installed board, interface, contact] it stands on. Omitted: the origin of the product."),
            "datum": {"type": "array", "items": S(160, minLength=1), "minItems": 1, "maxItems": 2, "description": "[interface, contact] of this board that is put there. Omitted: its own origin."},
            "at": dict(XYZ, description="Offset in mm [x, y, z]."), "turn": dict(XYZ, description="Degrees about X, then Y, then Z.")}},
        "connection": S(160, minLength=1, description="seat: ID or name of the connection the board is placed by. The boards touch there, so it has no harness."),
        "height": {"type": "number", "minimum": 0, "maximum": 1000, "description": "seat: mm between the contacts that face each other, such as the height of a pressed spring (default 0)."},
        "interface": S(160, minLength=1, description="publish: the interface kept in this product to change, by ID or name, when name is a new name for it."),
        "contacts": commands.CONTACTS}}
    T.append(("assembly_report", "Report on a product made of boards of other Waffle projects (read-only; the other projects are only read). section: findings (default: open, missing or "
              "mismatched contacts, joined nets, unreadable or unreleased children), instances (installed boards with revision and variant), interfaces (the contacts each board offers), "
              "connections (every wire with net, role and state), quantities (parts for a build), outputs (the PCB orders for it) or clearance (boards that go into each other or come nearer "
              "than gap, and contacts that do not meet, for boards that have a position; the 3D bodies of parts are read). uses lists the installed boards of one child, trace follows "
              "one contact through the product, and try compares the product with another revision or variant without changing it. complete is false when a row or a child could not be read: "
              "then no finding does not mean that all is well. For quantities it is also false when a board has parts that its schematic does not have (unlisted). For clearance it is also false when a board has no position, a contact could not be compared, or the size of a part is not known. With try, blocking and findings count those of the changed product. It does not compare the clearance." + AU.UNTRUSTED_NOTE,
              dict(section={"enum": ["findings", "instances", "interfaces", "connections", "quantities", "outputs", "clearance"]},
                   uses=S(256, minLength=1, description="A child by project ID, or a board source by ID or name."),
                   trace=dict(CONTACT, description="[installed board, interface, contact], by name or ID; the interface may be left out when the board has one."),
                   **{"try": {"type": "object", "additionalProperties": False, "required": ["id"], **AU.needs("revision", "variant", only=True), "properties": {
                       "id": S(160, minLength=1, description="A board source, or one installed board, by ID or name."), "revision": REVISION, "variant": CHILD_VARIANT}}},
                   build={"type": "integer", "minimum": 1, "maximum": 1000000, "description": "Number of products, for quantities and outputs (default 1)."},
                   gap={"type": "number", "minimum": 0, "maximum": 1000, "description": "Least distance between boards in mm, for clearance (default 1)."}, **page), [], "read"))
    T.append(("edit_assembly", "Change which boards of other Waffle projects this product is made of and how they connect. The edits run in order, all or none, and later ones can name what "
              "earlier ones added. add_board installs a board at one revision and variant; set renames a row, changes a variant or the path of a source; remove takes a row away with what "
              "depends on it; connect joins two interfaces, or replaces the connection id; copy_pairing repeats its wires for other boards; update_revision moves a source, or some of its "
              "boards, to another revision; place sets a position; seat works one out from the contacts of a connection; publish keeps an interface here for a board that was released "
              "without one (run_command publish_interface makes one in the board's own project). The other projects are never changed." + AU.UNTRUSTED_NOTE,
              dict(edits={"type": "array", "minItems": 1, "maxItems": 500, "items": entry}, **edit), ["edits"], "edit"))
    T.append(("release_assembly", "Make the release packages of every board a product needs, for a number of products, in <project>-outputs/releases/: one folder for each PCB order, "
              "Connections.csv, Quantities.csv and assembly.json. Every board must be used at a released revision, and the findings of the product and the checks of each board must pass "
              "or have an override with a reason. dry_run returns the board orders, each with the output job set its files are made with, and the checks, and writes nothing: ready says that nothing stops "
              "the release, and complete is false when something was not checked or is not in the files, such as the clearance of a board without a position or a 3D model that cannot be read. A release is recorded "
              "in the product, so without dry_run the server must run with --allow-write. A release never replaces an earlier one. The boards' own projects are never changed." + AU.UNTRUSTED_NOTE,
              dict(build={"type": "integer", "minimum": 1, "maximum": 1000000, "description": "Number of products."}, dry_run=BOOL, revision=S(80, description="Revision label of the product, for the package name."),
                   notes=S(4000), date=AU.DATE,
                   jobs={"type": "object", "maxProperties": 1000, "additionalProperties": S(256, minLength=1), "description": "Output job set to make a board with, by the key of its order in dry_run. Default: the board's first job set with fabrication files, or else a fabrication preset."}, output_dir=AU.OUTPUT, source_sha256=AU.SHA,
                   overrides={"type": "array", "maxItems": 1000, "description": "Failed checks to accept, each with a recorded reason. dry_run lists the check IDs.", "items": {
                       "type": "object", "additionalProperties": False, "required": ["check", "reason"], "properties": {
                           "check": S(512, minLength=1), "reason": S(500, minLength=3, pattern=r"\S")}}}), ["build"], "output"))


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


def read_children(au, release=False, models=None, **ask):
    """Read every child the call needs into the engine, beside the bound project. One that cannot be read is kept as
    missing with the reason, so the answer is incomplete, not refused. release: with the import data its files are made
    with. models: what read_models is asked, for a call that measures boards. Returns ({manifest path: {member: SHA-256}
    of what must stay as it was read}, whether a child has import data)."""
    groups, versions, imported = {}, {}, False

    def miss(rows, reason, text):
        au.js("assembly_missing", {"keys": [r["key"] for r in rows], "reason": reason, "text": text}, modules=ENGINE)
    for row in au.js("assembly_sources", ask, modules=ENGINE)[0]["sources"]:
        try:
            groups.setdefault(locate(au, row["path"]), []).append(row)
        except Unread as error:
            miss([row], error.reason, str(error))
        except OSError as error:
            miss([row], "no-access", unreadable(row["path"], error))
    for path, rows in groups.items():
        try:
            manifest, versions[manifest], data = read_child(au, path, rows, release)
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
    if models is not None:
        read_models(au, {r["key"]: path for path, rows in groups.items() for r in rows}, **models)
    return versions, imported


def unreadable(path, error):
    return "The project at " + path[:200] + " cannot be read: " + (error.strerror or type(error).__name__) + "."


def read_child(au, path, rows, release):
    files, keys = FolderFiles(path), [r["key"] for r in rows]
    try:
        child = FolderProject(files, au.runner, beside=True)
        with files.snapshot() as (read, seen):
            manifest, notes = read(files.path.name), []
            imports = child.run("start", manifest, sourceRules=release)[0].get("imports") or []
            working = any(r["working"] for r in rows)
            if working or imports:
                try:
                    child.read_members(manifest, lambda ref: child.member(read, ref))
                except ToolLimit:
                    raise
                except (OSError, ValueError) as error:
                    if working:
                        raise
                    # A released revision has all it needs in its packs, and its files can be made without the import data.
                    notes, imports = ["Its import data cannot be read, so its files are made without it. " + str(error)], []
                    child.run("start", manifest)
            need = child.run("revision_needs", revisions=[ref for r in rows for ref in r["revisions"]])[0]
            child.read_packs(read, need["packs"], need["assets"])
            made = au.js("assembly_child", {"keys": keys, "working": working, "manufacturing": bool(imports), "notes": notes}, modules=ENGINE)[0]
        return files.path, {name: seen[name] for name in (files.path.name, *(ref["path"] for ref in imports)) if name in seen}, made["imported"]
    finally:
        files.close()


def read_models(au, folders, modules, **ask):
    """The STEP files that the children only refer to: models that the call measures or puts into a file, and enclosures.
    folders: {key of a child: its manifest}. Each is read and handed over on its own. What is missing or damaged stays
    unread, and the answer names the part that has it."""
    need, done = au.js("assembly_models", ask, modules=modules)[0], set()
    for path in dict.fromkeys(folders[row["key"]] for row in (*need["models"], *need["enclosures"])):
        files = FolderFiles(path)
        try:
            for ref in need["models"]:
                uses = {(ref["sha256"], use) for use in ("shape", "text") if use in ref} - done
                if folders[ref["key"]] != path or not uses:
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
            rows = [row for row in need["enclosures"] if folders[row["key"]] == path]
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
    read_children(au, models={"modules": FIT} if section == "clearance" else None, **({"attempt": a["try"]} if "try" in a else {}))
    modules = release_engine(au) if section in ("quantities", "outputs") else FIT if section == "clearance" else ENGINE
    return dict(au.js("assembly_report", args, modules=modules)[0], file_revision=au.server.digest)


def edit_assembly(au, a):
    from automation import ToolError
    for i, entry in enumerate(a["edits"]):
        required, optional = EDITS[entry["op"]]
        extra = sorted(entry.keys() - {"op", *required, *optional})
        if extra:
            raise ToolError("edits[%d].%s: %s does not take it. It takes %s." % (i, extra[0], entry["op"], ", ".join((*required, *optional))), "invalid_arguments")
    edits = [{k: one_spelling(au, v) if k in ("path", "project") else v for k, v in entry.items()} for entry in a["edits"]]
    read_children(au, edits=edits)
    result = au.js("assembly_edit", {"edits": edits}, modules=FIT if any(e["op"] == "seat" for e in edits) else ENGINE)[0]
    return au.edited("edit_assembly", dict(a, mode=a.get("mode", "proposal")), result)


def release_assembly(au, a):
    from automation import ToolError
    args = {k: v for k, v in a.items() if k not in ("dry_run", "output_dir", "source_sha256")}
    args.update(odbEnabled="odb" in au.butter_enabled, toolVersion=au.app_version())
    dry = a.get("dry_run", False)
    if not dry and not au.allow_write:
        raise ToolError("A release is recorded in the product, so making one needs the server to run with --allow-write. dry_run shows the board orders and the checks without it.", "write_not_allowed")
    modules = release_engine(au)
    versions, imported = read_children(au, release=not dry, models=dict(args, modules=modules, release=True))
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
        files = [au.save_tree(folder, name, data) for name, data in contents]
        out = dict(made, written=True, files=files, output_dir=str(folder), ms=round((time.perf_counter() - started) * 1000))
        saved = au.finish("release_assembly", {"mode": "write"}, result)
        return dict(saved, **out, recorded=True, release=result["release"])
    finally:
        au.js("release_done")


RUN = {"assembly_report": assembly_report, "edit_assembly": edit_assembly, "release_assembly": release_assembly}


def run(au, name, a):
    return RUN[name](au, a)
