"""Shared pure parsers for Altium (.PrjPcb) and KiCad (.kicad_pro / .kicad_sch) project manifests.

Used by both Git historical snapshots (native/git_head.py) and live MCP companion
discovery (mcp/foreign_design.py) so both follow identical rules.
"""
import json
from pathlib import Path
import re

ALTIUM_DOC_EXTENSIONS = frozenset({".schdoc", ".pcbdoc", ".schlib", ".pcblib"})
ALTIUM_OPTIONAL_EXTENSIONS = frozenset({".step", ".stp"})
KICAD_SHEETFILE_RE = re.compile(r'\(property\s+"Sheet ?file"\s+"([^"\r\n]+\.kicad_sch)"', re.I)
NOTEBOOK_IMAGE_RE = re.compile(r"notebook-[0-9a-f]{64}\.png")


def decode_manifest_text(raw):
    """Decode UTF-16 BOM, UTF-8-SIG, or Windows-1252 manifest bytes (or return str as-is)."""
    if isinstance(raw, str):
        return raw
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


def parse_prjpcb_refs(raw, *, include_step=True, include_images=True):
    """Yield `(ref, required)` pairs from `[DocumentN]` `DocumentPath=` entries."""
    text = decode_manifest_text(raw)
    in_doc = True
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("["):
            in_doc = bool(re.fullmatch(r"\[Document[0-9]+\]", s, re.I))
            continue
        if not in_doc:
            continue
        key, sep, value = s.partition("=")
        if not sep or key.strip().lower() != "documentpath":
            continue
        ref = value.strip().strip('"')
        if not ref:
            continue
        posix = ref.replace("\\", "/")
        ext = Path(posix).suffix.lower()
        base = Path(posix).name
        if ext in ALTIUM_DOC_EXTENSIONS:
            yield ref, True
        elif (include_step and ext in ALTIUM_OPTIONAL_EXTENSIONS) or (include_images and NOTEBOOK_IMAGE_RE.fullmatch(base)):
            yield ref, False


def parse_kicad_pro_sheets(raw, *, max_entries=1024):
    """Return `(sheet_candidates, sheet_uuids)` declared in a `.kicad_pro` JSON file."""
    candidates = []
    uuids = set()
    try:
        pro = json.loads(decode_manifest_text(raw))
    except (ValueError, UnicodeDecodeError, RecursionError):
        return candidates, uuids
    if isinstance(pro, dict) and isinstance(pro.get("sheets"), list):
        for entry in pro["sheets"][:max_entries]:
            if isinstance(entry, list) and len(entry) >= 2:
                uid, title = entry[0], entry[1]
                if isinstance(uid, str) and uid.strip() and len(uuids) < max_entries:
                    uuids.add(uid.strip())
                if isinstance(title, str) and title.strip() and len(candidates) < max_entries:
                    name = title.strip()
                    candidates.append(name if name.lower().endswith(".kicad_sch") else name + ".kicad_sch")
    return candidates, uuids


def parse_eprj3_documents(raw, *, max_entries=1024):
    """Return the sheet and board paths an EasyEDA Pro `.eprj3` index lists, relative to its folder."""
    try:
        profile = json.loads(decode_manifest_text(raw)).get("profile")
        schematics = {uid: s["name"] for uid, s in profile.get("schematics", {}).items()}
        # A sheet of a schematic the index does not list is left out, not the whole project.
        sheets = [f"sch/{schematics[s['schematic_uuid']]}/{s['title']}.esch2" for s in profile.get("sheets", {}).values() if s.get("schematic_uuid") in schematics]
        return (sheets + [f"pcb/{b['title']}.epcb2" for b in profile.get("pcbs", {}).values()])[:max_entries]
    except (ValueError, UnicodeDecodeError, RecursionError, AttributeError, KeyError, TypeError):
        return []


def parse_kicad_sch_children(raw):
    """Return child `.kicad_sch` paths referenced by `(property "Sheetfile" ...)` in a KiCad schematic."""
    text = decode_manifest_text(raw)
    return KICAD_SHEETFILE_RE.findall(text)
