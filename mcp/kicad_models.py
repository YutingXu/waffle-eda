"""The STEP files that KiCad parts only name ("${KICAD10_3DMODEL_DIR}/R.3dshapes/R.step"), for exports and checks over MCP.

The page finds them in the folders that its user chose (kicad-models.js). This server reads only below the folders it was
given: KiCad's own models in a folder of ATRIUM_LIBRARY_FOLDERS that has the .3dshapes folders, or whose 3dmodels folder
has them, and ${KIPRJMOD} in the folder of the project. What is not there stays a name, and the outputs say so.
"""
import base64
import hashlib
import json
import re
import zlib

import confined_files
from library_sources import _configured

LINK = re.compile(r"^\$\{(KICAD[0-9]*_3DMODEL_DIR|KISYS3DMOD|KIPRJMOD)\}/([^\x00-\x1f:$]{1,2048}\.(?:step|stp))$", re.I)
NAMED = re.compile(rb'"(?:file|link)": ?"\$\{\w+\}/')
FILE_LIMIT, TOTAL_LIMIT = 32 << 20, 256 << 20


def link_of(slot):
    """part-body.js linkOf."""
    if not isinstance(slot, dict) or any(slot.get(k) for k in ("model", "sha256", "assetId", "stepText", "zlib")):
        return None
    link = slot.get("link") or slot.get("file")
    return link if isinstance(link, str) and link.startswith("${") else None


def read(automation, link):
    """The bytes of one file, or None."""
    match = LINK.match(link.replace("\\", "/"))
    parts = match and match[2].split("/")
    if not match or any(not p or p.startswith(".") for p in parts):
        return None
    own = match[1].upper() == "KIPRJMOD"
    folders = [automation.server.path.parent.resolve()] if own else _configured()
    for folder in folders:
        for root in (folder,) if own else (folder, folder / "3dmodels"):
            try:
                return confined_files.read_input(root.joinpath(*parts), [folder], FILE_LIMIT)
            except (OSError, ValueError):
                continue
    return None


def fill(automation, body, project_only=False):
    """The project text with the named files in it. project_only: just those of the KiCad project the design came from."""
    if not NAMED.search(body):
        return body
    from folder_design import model_slots
    project, held, total, filled = json.loads(body), {}, 0, False
    for slot in model_slots(project):
        link = link_of(slot)
        if not link or project_only and not link.upper().startswith("${KIPRJMOD}/"):
            continue
        if link not in held:
            data = read(automation, link)
            total += len(data or b"")
            if total > TOTAL_LIMIT:
                raise ValueError("The KiCad 3D models that this design names are over 256 MB together. Export it without 3D models.")
            held[link] = data and {"link": link, "zlib": base64.b64encode(zlib.compress(data)).decode("ascii")}
        if held[link]:
            slot.update(held[link])
            filled = True
    return json.dumps(project, ensure_ascii=False, separators=(",", ":")).encode("utf-8") if filled else body


def shapes(automation, wanted):
    """(reference, text) of each file that a check asks for (headless.js wantBodies). The text is None for one that is not there, or
    that is the same as before."""
    for ref in wanted:
        if "link" in ref:
            data = read(automation, ref["link"])
            stamp = hashlib.sha256(data).hexdigest() if data else ""
            same = ref.get("stamp") == stamp
            yield {**ref, "stamp": stamp, "same": same}, None if same or not data else data.decode("utf-8-sig", "replace").replace("\0", " ")
    files = [ref for ref in wanted if "link" not in ref]
    if files:
        yield from automation.server.folder.shapes(files)
