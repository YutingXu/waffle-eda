"""Sandboxed extension and extension-widget execution for the Waffle MCP server.

Runs in a dedicated Node child process (`mcp/extension-host.cjs`) with Node's
permission model (`--allow-fs-read` only for `app/` and `mcp/`) and an isolated
`node:vm` realm (`createRealmWorker`, JSON-only postMessage boundary, no fs/require/
process/network/external tools). Project-bundled extensions never run unless pinned
by exact SHA-256 digest via `--trust-extension ID@sha256:<hex>`.
"""
import base64
import json
import os
from pathlib import Path
import re

from board_runner import HERE, TranslationCancelled, _node_major, _node_sandbox_flags, _run_child, resolve, safe_which, sandbox_env

MAX_EXTENSION_BYTES = 32 * 1024 * 1024
ALLOWED_TEXT_SUFFIXES = frozenset({".js", ".json", ".jsonc", ".md", ".txt"})
TRUST_PIN_RE = re.compile(r"^([a-z0-9][a-z0-9_.-]*(?:\.[a-z0-9][a-z0-9_.-]*)+)@(sha256:[0-9a-f]{64})$", re.I)

HOST_MODULES = (
    "extension-manifests",
    "extension-bundled",
    "extensions",
    "extension-jobs",
    "extension-widgets",
    "model",
    "parts",
    "rules",
    "connectivity",
    "spatial",
    "stackup",
    "bom",
    "variants",
    "proposal",
    "netlist",
    "sheet-widgets",
    "calculations",
    "calculators",
    "field-solver",
    "impedance",
    "hierarchy",
    "pcb-appearance",
    "sch-objects",
    "component-classes",
    "review-comments",
    "note-fields",
    "notebook",
    "table-visual",
    "table-query",
    "drc",
    "erc",
    "annotate",
    "length",
    "xsignals",
    "topology",
    "si",
    "links",
    "multichannel",
    "rooms",
    "blocks",
    "teardrops",  # with the next two, the code of what follows an edit (WaffleCommit)
    "channels",
    "dynamic-symbol",
)


def parse_trust_pin(raw_pin):
    """Validate and normalize an ID@sha256:... pin."""
    if not isinstance(raw_pin, str):
        raise ValueError("Trust pin must be ID@sha256:<64 hex chars>.")
    match = TRUST_PIN_RE.fullmatch(raw_pin.strip())
    if not match:
        raise ValueError("Trust pin must look like publisher.name@sha256:<64 hex chars>.")
    return f"{match.group(1)}@{match.group(2).lower()}"


def load_local_extension(raw_dir):
    """Safely read an unpacked extension directory with symlink, escape, and size checks."""
    raw_path = Path(raw_dir)
    if raw_path.is_symlink():
        raise ValueError(f"Extension directory must not be a symlink: {raw_dir}")
    if not raw_path.exists() or not raw_path.is_dir():
        raise ValueError(f"Extension directory not found: {raw_dir}")
    root = raw_path.resolve(strict=True)
    files = {}
    total_bytes = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dp = Path(dirpath)
        for dname in list(dirnames):
            sub = dp / dname
            if sub.is_symlink():
                raise ValueError(f"Extension directory must not contain symlinks: {sub}")
            try:
                sub.resolve(strict=True).relative_to(root)
            except ValueError as err:
                raise ValueError(f"Extension directory escapes root: {sub}") from err
        for fname in sorted(filenames):
            fpath = dp / fname
            if fpath.is_symlink():
                raise ValueError(f"Extension directory must not contain symlinks: {fpath}")
            resolved = fpath.resolve(strict=True)
            try:
                rel = resolved.relative_to(root).as_posix()
            except ValueError as err:
                raise ValueError(f"Extension file escapes root: {fpath}") from err
            if not resolved.is_file():
                continue
            suffix = resolved.suffix.lower()
            if suffix != ".wasm" and suffix not in ALLOWED_TEXT_SUFFIXES:
                continue
            stat_size = resolved.stat().st_size
            if stat_size > MAX_EXTENSION_BYTES or total_bytes + stat_size > MAX_EXTENSION_BYTES:
                raise ValueError(f"Extension directory exceeds {MAX_EXTENSION_BYTES // (1024 * 1024)} MB limit: {raw_dir}")
            raw_bytes = resolved.read_bytes()
            total_bytes += len(raw_bytes)
            if total_bytes > MAX_EXTENSION_BYTES:
                raise ValueError(f"Extension directory exceeds {MAX_EXTENSION_BYTES // (1024 * 1024)} MB limit: {raw_dir}")
            if suffix == ".wasm":
                files[rel] = "data:application/octet-stream;base64," + base64.b64encode(raw_bytes).decode("ascii")
            else:
                files[rel] = raw_bytes.decode("utf-8")
    manifest_raw = files.get("waffle-extension.json")
    if not isinstance(manifest_raw, str):
        raise ValueError(f"Extension directory is missing waffle-extension.json: {raw_dir}")
    try:
        manifest = json.loads(manifest_raw)
    except RecursionError as err:
        raise ValueError("Invalid extension manifest: nested too deeply") from err
    except ValueError as err:
        raise ValueError(f"Invalid waffle-extension.json in {raw_dir}: {err}") from err
    if not isinstance(manifest, dict):
        raise ValueError(f"waffle-extension.json must be a JSON object: {raw_dir}")
    return {"path": str(root), "files": files}


def _host_module_files():
    return [str(path) for name, path in resolve(HOST_MODULES) if name != "headless"]


def run_host(automation, op, payload, project_bytes, *, document_id=None, mode=None):
    """Run one operation (`list`, `execute`, `widget`) in the isolated Node extension host."""
    from automation import ToolError

    node = automation.runner().node or safe_which("node")
    major = _node_major(node) if node else None
    if not node or major is None or major < 20:
        raise ToolError("Node.js 20+ with --permission is required to run extensions.", "tool_failed")
    timeout, memory = automation.limits("extension")
    server = automation.server
    req = {
        "op": op,
        "modules": _host_module_files(),
        "extension_packages": list(getattr(server, "extension_packages", ())),
        "trusted_pins": list(getattr(server, "trusted_extensions", ())),
        "read_only": bool(server.read_only),
        **({"document_id": document_id} if document_id is not None else {}),
        **({"mode": mode} if mode is not None else {}),
        **payload,
    }
    head_bytes = json.dumps(req, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    command = [node, *_node_sandbox_flags(node, memory, allow_child_process=True), str(HERE / "extension-host.cjs")]
    try:
        text = _run_child(command, (head_bytes, project_bytes), timeout, task="extension", cancel_event=getattr(server, "import_cancellation", None), memory=memory, env=sandbox_env())
    except TranslationCancelled:
        raise ToolError("Extension command cancelled.", "cancelled") from None
    head_line, _, body = text.partition("\n")
    try:
        reply = json.loads(head_line)
    except RecursionError as err:
        raise ValueError("Extension host reply nested too deeply") from err
    if not reply.get("ok"):
        raise ToolError(reply.get("error") or "Extension command failed.", reply.get("code") or "tool_failed")
    return reply["result"], (body if body else None)
