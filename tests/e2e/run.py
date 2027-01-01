#!/usr/bin/env python3
"""End-to-end import -> model -> outputs -> reference comparison -> native round trip -> foreign
round trip (export to the project's own format, import that, export again: pipeline.cjs foreign.*).

Full tier: every project in tests/e2e/corpus.json (the Altium fidelity fixtures plus KiCad
projects), fetched and pinned outside the checkout by tests/altium-fidelity/fetch.py's verifier.
Optional private corpus: WAFFLE_E2E_PRIVATE names a local folder whose subfolders each hold one
project (sources plus the original tool's outputs). It is run locally only; the report names
those projects "private-N" and prints no paths or file names.

  python3 tests/e2e/run.py [--tier fast|full] [--fetch] [--only ID ...] [--mutations] [--update-limits] [--strict] [--json OUT] [--folder DIR]
Prepare app assets first with python3 scripts/prepare-assets.py.
  python3 tests/e2e/run.py --write-modules     regenerate only the fidelity module manifest

--folder DIR runs each subfolder of DIR as a project in place of the corpus, with names and details
printed (a manual aid for the codecs, for example over ~/.cache/waffle/permissive-corpus/eagle).

--tier fast runs only pidp11-io-expander (its fixtures must already be in the cache); --tier full
(the default) runs the whole corpus. With --mutations on a subset (--tier fast or --only), a mutation
that fits none of the boards that ran is noted, not failed; the full tier checks every selector.

Exit status 1 when a gating check fails that tests/e2e/known-failures.json does not list, or when a
listed failure exceeds its recorded limit. A stale entry, a listed check that now passes or measures
below its limit, is printed (remove the entry, or run --update-limits); --strict also exits 1 for it,
so the list cannot rot.
--update-limits checks against the recorded limits first, then lowers each limit to the measured
value where that is smaller. It never raises a limit: a metric above its limit is printed, left
unwritten, and still exits 1.
"""
import argparse
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(HERE.parent / "altium-fidelity"))
import fetch  # noqa: E402  (verified downloads outside the checkout, pinned by SHA-256)
from e2e_modules import prepare_modules  # noqa: E402


def corpus():
    data = json.loads((HERE / "corpus.json").read_text())
    altium = {p["id"]: p for p in fetch.manifest()}
    projects = []
    for entry in data["projects"]:
        if entry.get("fixtures") == "altium-fidelity":
            projects.append({**altium[entry["id"]], **{k: v for k, v in entry.items() if k != "fixtures"}, "translator": "altium"})
        else:
            if entry["license"] not in {"BSD-2-Clause", "BSD-3-Clause", "MIT", "Apache-2.0", "CERN-OHL-P-2.0", "CC-BY-4.0"}:
                raise ValueError("unexpected design licence")
            if not re.fullmatch(r"[0-9a-f]{40}", entry["revision"]) or not re.fullmatch(r"https://github\.com/[\w.-]+/[\w.-]+", entry["upstream"]):
                raise ValueError("invalid source repository or revision")
            projects.append(entry)
    return projects


def private_projects():
    """Subfolders of WAFFLE_E2E_PRIVATE; never printed, never written into the repository."""
    root = os.environ.get("WAFFLE_E2E_PRIVATE")
    return folder_projects(Path(root).expanduser(), "WAFFLE_E2E_PRIVATE", private=True) if root else []


def folder_projects(base, label, private):
    """Each subfolder of base (or base itself) as one unlabelled project. A private project is named
    private-N and its details are withheld; --folder names each project after its subfolder."""
    if not base.is_dir():
        raise SystemExit(f"{label} is not a folder")
    resolved = base.resolve()
    if resolved == ROOT or ROOT in resolved.parents:
        raise SystemExit(f"{label} must be outside the checkout")
    folders = sorted(p for p in base.iterdir() if p.is_dir() and not p.name.startswith("."))
    out = []
    for i, folder in enumerate(folders or [base], 1):
        files = [p for p in folder.rglob("*") if p.is_file() and not any(part.startswith(".") for part in p.relative_to(folder).parts)]
        out.append({"id": f"private-{i}" if private else "folder:" + folder.name, "private": private, "origin": "auto", "dir": str(folder),
                    "files": [{"name": p.name, "path": str(p), "role": classify(p.name, p)} for p in files]})
    return out


GERBER_KEYS = {"F_Cu": "GTL", "B_Cu": "GBL", "F_Mask": "GTS", "B_Mask": "GBS", "F_Paste": "GTP", "B_Paste": "GBP",
               "F_Silkscreen": "GTO", "B_Silkscreen": "GBO", "F_SilkS": "GTO", "B_SilkS": "GBO", "Edge_Cuts": "profile"}


def _is_eagle_xml(path):
    try:
        return b"<eagle" in Path(path).read_bytes()[:4096]
    except OSError:
        return False


def _is_excellon_text(path):
    try:
        head = Path(path).read_bytes()[:4096].decode("latin1", "ignore")
    except OSError:
        return False
    if re.search(r"^(?:%FS|%MO(?:MM|IN)\*%)|%TF\.FileFunction", head, re.M):
        return False
    return bool(re.search(r"^\s*M48\b|^[ \t]*(?:METRIC|INCH)(?:,(?:LZ|TZ))?[ \t\r]*$|^T\d+.*C[\d.]+", head, re.M))


def classify(name, path=None):
    """Role of a file in an unlabelled (private) project folder, from its name (and header for .txt)."""
    low = name.lower()
    ext = Path(name).suffix.upper().lstrip(".")
    if low.endswith((".pcbdoc", ".schdoc", ".prjpcb", ".pcblib", ".schlib", ".kicad_pcb", ".kicad_sch", ".kicad_pro")):
        return "source"
    if low.endswith((".brd", ".sch")) and path and _is_eagle_xml(path):
        return "source"
    gp = re.fullmatch(r"GP(\d+)", ext)
    if gp:
        return "gerber:G" + gp.group(1)
    if re.fullmatch(r"G(TL|BL|TS|BS|TP|BP|TO|BO|\d+)", ext):
        return "gerber:" + ext
    if ext in ("GKO", "GM1", "GM"):
        return "gerber:profile"
    m = re.search(r"-(In\d+_Cu|[FB]_(Cu|Mask|Paste|Silkscreen|SilkS)|Edge_Cuts)\.(gbr|g\w+)$", name)
    if m:
        key = m.group(1)
        inner = re.fullmatch(r"In(\d+)_Cu", key)
        return "gerber:" + ("G" + inner.group(1) if inner else GERBER_KEYS[key])
    if ext in ("DRL", "XLN", "NCD"):
        return "drill"
    if ext == "TXT" and not re.search(r"report|readme|license|notes|summary|manifest|pick|bom|netlist|(?<![a-z])cpl(?![a-z])", low):
        if (path and _is_excellon_text(path)) or re.search(r"(?:^|[-_.\s])(?:drill|roundholes|slotholes|rectholes|plated|non[-_]?plated|pth|npth)(?:$|[-_.\s])", low):
            return "drill"
    if ext in ("CSV", "TXT", "POS", "MNT", "MNB", "XLSX") and re.search(r"pick.?place|-pos\.csv$|\.pos$|(?<![a-z])cpl(?![a-z])", low):
        return "pnp"
    if re.search(r"bom|bill.of.materials", low) and ext in ("CSV", "XLSX"):
        return "bom"
    return "other"


def kicad_files(project, cache, offline):
    """Pinned KiCad project files, verified by SHA-256, under the shared fixture cache."""
    shaped = {"id": project["id"], "revision": project["revision"], "upstream": project["upstream"],
              "assets": [{"path": f["path"], "role": f["role"], "sha256": f["sha256"]} for f in project["files"]]}
    directory, resources = fetch.verified(shaped, cache, offline)
    return directory, resources


def request_for(project, cache, offline):
    if "dir" in project:  # a private or --folder project: its files were found, not pinned
        return {"fixture": {"id": project["id"], "origin": "auto"}, "files": project["files"]}
    if project["translator"] == "altium":
        directory, resources = fetch.verified(project, cache, offline)
    else:
        directory, resources = kicad_files(project, cache, offline)
    files = [{"name": r["name"], "path": str(directory / r["name"]), "role": r["role"]} for r in resources]
    fixture = {k: project[k] for k in ("id", "name", "origin", "drillOrigin", "plotOffsetMm", "drillOffsetMm", "layerMap") if k in project}
    return {"fixture": fixture, "files": files, "translator": project["translator"]}


MUTATION_JOBS = max(1, min(4, (os.cpu_count() or 1) - 1))  # a run takes up to 1.3 GB and one to two cores


def run_one(node, request, mutation=None):
    with tempfile.TemporaryDirectory(prefix="waffle-e2e-") as tmp:
        out = Path(tmp) / "result.json"
        body = {**request, "root": str(ROOT), "out": str(out), "mutation": mutation}
        proc = subprocess.run([node, "--max-old-space-size=3072", str(HERE / "project.cjs")], input=json.dumps(body),
                              text=True, capture_output=True, timeout=900, env={**os.environ, "TZ": "UTC", "LC_ALL": "C"})
        if proc.returncode or not out.exists():
            tail = (proc.stderr or proc.stdout).strip().splitlines()[-3:]
            return {"id": request["fixture"]["id"], "crash": "\n".join(tail)[:600]}
        return json.loads(out.read_text())


def scrub(text, project):
    """Private projects: drop anything that could identify the board (paths, names, nets)."""
    return "(detail withheld for a private project)" if project.get("private") else text


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tier", choices=("fast", "full"), default="full", help="fast runs only pidp11-io-expander (from the fixture cache, like full); full (default) runs every corpus project")
    parser.add_argument("--cache", type=Path, default=fetch.DEFAULT_CACHE)
    parser.add_argument("--node", default=shutil.which("node"))
    parser.add_argument("--fetch", action="store_true", help="download missing pinned fixtures (default: offline)")
    parser.add_argument("--only", nargs="*", help="project IDs to run")
    parser.add_argument("--mutations", action="store_true", help="also prove each mutation turns the suite red")
    parser.add_argument("--update-limits", action="store_true", help="tighten tests/e2e/known-failures.json limits to the measured metrics (never loosens; a regression still exits 1)")
    parser.add_argument("--strict", action="store_true", help="also exit 1 for a stale known failure: a listed check that now passes or measures below its limit")
    parser.add_argument("--json", type=Path, help="write the full results here")
    parser.add_argument("--folder", type=Path, help="run each subfolder of this folder as a project instead of the corpus (a manual aid, for example "
                        "~/.cache/waffle/permissive-corpus/kicad): projects are named after their subfolders and their details printed; "
                        "they have no known-failure entries, so every failing check prints FAIL")
    parser.add_argument("--write-modules", action="store_true")
    args = parser.parse_args()
    prepare_modules()
    if args.write_modules:
        return 0
    if not args.node:
        parser.error("Node.js 24 is required")
    known_path = HERE / "known-failures.json"
    known_data = json.loads(known_path.read_text())
    known = known_data["failures"]
    projects = folder_projects(args.folder.expanduser(), "--folder", private=False) if args.folder else corpus() + private_projects()
    if args.only:
        projects = [p for p in projects if p["id"] in args.only]
    elif args.tier == "fast" and not args.folder:
        projects = [p for p in projects if p["id"] == "pidp11-io-expander"]
    all_mutations = json.loads((HERE / "mutations.json").read_text())["mutations"]
    mutation_applied = {m: 0 for m in all_mutations}
    non_private_ran = 0
    status, results, limit_changes = 0, [], 0
    for project in projects:
        t0 = time.monotonic()
        try:
            request = request_for(project, args.cache, offline=not args.fetch)
        except Exception as error:  # a missing fixture is a failure of the full tier, not a skip
            print(f"FAIL  {project['id']}: fixtures unavailable ({type(error).__name__}); run with --fetch")
            status = 1
            continue
        report = run_one(args.node, request)
        report["seconds"] = round(time.monotonic() - t0, 1)
        results.append(report)
        status |= summarise(report, known, project, args.strict)  # always against the limits as recorded
        if args.update_limits:
            tightened, refused = tighten_limits(report, known, project["id"])
            limit_changes += len(tightened)
            for line in tightened:
                print("      limit tightened: " + scrub(line, project))
            for line in refused:
                print("      limit NOT raised: " + scrub(line, project) + " (a regression; fix it, the limit only tightens)")
            if refused:
                status = 1
        if args.mutations and not project.get("private"):
            non_private_ran += 1
            # Side by side: each is a process of its own that reads the clean run's project and writes its own folder.
            with ThreadPoolExecutor(MUTATION_JOBS) as pool:
                runs = list(pool.map(lambda mutation: run_one(args.node, request, mutation), all_mutations))
            for mutation, mutated in zip(all_mutations, runs):
                applied = mutated.get("mutationApplied")
                if applied is True:
                    mutation_applied[mutation] += 1
                red = newly_red(report, mutated)
                if applied is None:
                    verdict = "FAIL: could not evaluate mutation"
                    status = 1
                elif applied and not red:
                    verdict = "STILL GREEN"
                    status = 1
                else:
                    verdict = "red" if red else "not applicable"
                print(f"      mutation {mutation:<20} {verdict}" + (f"  ({', '.join(red[:6])})" if red else ""))
                if mutated.get("crash"):
                    print("          " + mutated["crash"])
                results.append({"id": project["id"], "mutation": mutation, "applied": applied, "newFailures": red})
    if args.mutations and non_private_ran:
        status |= mutation_coverage(mutation_applied, subset=bool(args.only) or args.tier == "fast")
    if args.update_limits:
        if limit_changes:
            known_path.write_text(json.dumps(known_data, indent=1) + "\n")
        print(f"--update-limits: {limit_changes} limit(s) tightened" + ("" if limit_changes else "; known-failures.json unchanged"))
    if args.json:
        args.json.write_text(json.dumps([r for r in results if not str(r.get("id", "")).startswith("private-")], indent=1))
    return status


def mutation_coverage(applied, subset):
    """Status for mutations that applied nowhere. On the whole corpus that is a stale selector or a
    refactored symbol. On a subset (--only, --tier fast) a mutation may simply not fit the boards
    that ran; the full tier still checks its selector, so the subset only needs one that applied."""
    status = 0
    unapplied = [m for m, count in applied.items() if count == 0]
    if not subset:
        for mutation in unapplied:
            print(f"FAIL  mutation {mutation}: applied on 0 projects (stale selector or refactored symbol)")
            status = 1
    elif len(unapplied) == len(applied):
        print("FAIL  mutations: none applied on the projects that ran, so this run proves nothing")
        status = 1
    elif unapplied:
        print(f"note  mutations not applicable on this subset (the full tier checks them): {', '.join(unapplied)}")
    return status


# Regression-bound metrics. Numbers are worse when higher; lists (kinds of defect) are worse when they
# gain an entry, so a count cannot hide one defect swapped for another; maps (per class or per file)
# are worse when any entry is. Mirrors pipeline.cjs WORSE.
WORSE = ("xorMm2", "missing", "extra", "wrong", "wrongSize", "netMismatch", "changed", "rewritten", "missingMm2", "addedMm2", "errors",
         "maxOffsetMm", "maxRotDeg", "errorKinds", "changedLines", "maxDeviation")


def extract_limit(metric):
    """Extract regression-bound fields from a failing check's metric dict."""
    out = {}
    for k in WORSE:
        v = metric.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            out[k] = round(v, 3) if k.endswith("Mm2") and isinstance(v, float) else v
        elif isinstance(v, dict):
            sub = {sk: (round(sv, 3) if (k.endswith("Mm2") or sk.endswith("Mm2")) and isinstance(sv, float) else sv)
                   for sk, sv in v.items() if isinstance(sv, (int, float)) and not isinstance(sv, bool)}
            if sub:
                out[k] = sub
        elif isinstance(v, list):
            out[k] = sorted(v)
    return out


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _tighten(limit, metric, prefix, tightened, refused):
    """Lower each numeric bound in limit (in place) to the measured value when that is smaller.
    A measured value above its bound (or missing) is never written; it is returned in refused.
    Every WORSE number is higher-is-worse, as in worse(); a rise within worse()'s 0.05 mm2 slack
    is neither a regression nor a tightening and leaves the bound as it is. A list bound drops the
    entries no longer measured and never gains one."""
    for k, bound in list(limit.items()):
        name = f"{prefix}{k}"
        if isinstance(bound, list):
            val = metric.get(k) if isinstance(metric, dict) else None
            if not isinstance(val, list):
                refused.append(f"{name} missing/null (limit {bound})")
                continue
            new, kept = sorted(set(val) - set(bound)), [x for x in bound if x in val]
            if new:
                refused.append(f"{name} new {new}")
            if len(kept) < len(bound):
                tightened.append(f"{name} {bound} -> {kept}")
                limit[k] = kept
            continue
        if isinstance(bound, dict):
            sub = metric.get(k) if isinstance(metric, dict) else None
            if not isinstance(sub, dict):
                refused.append(f"{name} missing/null (limit {bound})")
                continue
            # A map entry no longer measured measures 0 and leaves the map (an absent entry is bounded at 0).
            _tighten(bound, {**{sk: 0 for sk, b in bound.items() if _num(b)}, **sub}, name + ".", tightened, refused)
            for sk in [sk for sk, b in bound.items() if _num(b) and b == 0]:
                del bound[sk]
            continue
        if not _num(bound):
            continue
        val = metric.get(k) if isinstance(metric, dict) else None
        if val is None and "." in k and isinstance(metric, dict):  # dotted bound, e.g. "xorMm2.GTL"
            parent, child = k.split(".", 1)
            sub = metric.get(parent)
            val = sub.get(child) if isinstance(sub, dict) else None
        mm2 = any(part.endswith("Mm2") for part in name.split("."))
        if not _num(val):
            refused.append(f"{name} missing/null (limit {bound})")
            continue
        new = round(val, 3) if mm2 and isinstance(val, float) else val
        if val > bound + (0.05 if mm2 else 0):
            refused.append(f"{name} {val} > {bound}")
        elif new < bound:
            tightened.append(f"{name} {bound} -> {new}")
            limit[k] = new


def tighten_limits(report, known, project_id):
    """--update-limits: tighten the recorded limits of this project's failing known checks to the
    measured metric. Returns (tightened, refused) description lists; refused bounds stay as they are.
    An entry with no limit yet records its first one (worse() fails it until then)."""
    tightened, refused = [], []
    for r in report.get("results", []):
        if not r.get("gating") or r.get("pass"):
            continue
        k = next((k for k in known if k["project"] == project_id and k["check"] == r["id"]), None)
        if k is None:
            continue
        metric = r.get("metric", {})
        if k.get("limit") is None:
            k["limit"] = extract_limit(metric)
            tightened.append(f"{r['id']}: recorded first limit {json.dumps(k['limit'])}")
            continue
        t, f = [], []
        _tighten(k["limit"], metric, "", t, f)
        unrecorded = []  # a WORSE metric the limit lacks is bounded at 0 / []; recording it would raise that
        for key in WORSE:
            if key not in k["limit"]:
                _check_extra_worse(key, metric.get(key), k["limit"], unrecorded)
        f.extend(f"{line} (not in the limit: add it by hand to accept)" for line in unrecorded)
        tightened.extend(f"{r['id']}: {line}" for line in t)
        refused.extend(f"{r['id']}: {line}" for line in f)
    return tightened, refused


def _check_extra_worse(prefix, val, limit, out):
    """Check numeric leaves in val not explicitly bounded in limit against 0 (+0.05 mm2 slack), and lists against empty."""
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        slack = 0.05 if prefix.endswith("Mm2") or prefix.split(".")[-1].endswith("Mm2") else 0
        if val > slack:
            out.append(f"{prefix} {val} > 0")
    elif isinstance(val, list) and val:
        out.append(f"{prefix} new {sorted(val)}")
    elif isinstance(val, dict):
        for sk, sv in val.items():
            sub_key = f"{prefix}.{sk}"
            if sub_key not in limit:
                _check_extra_worse(sub_key, sv, limit, out)


def worse(metric, limit):
    """Return regression descriptions when metric exceeds limit (0.05 mm2 slack on Mm2 keys; a list may not gain an entry)."""
    if limit is None:
        return ["no recorded limit; run with --update-limits"]
    out = []
    if "error" in metric and "error" not in limit:
        out.append("error: " + str(metric["error"])[:120])
    if "reason" in metric and "reason" not in limit:
        out.append("reason: " + str(metric["reason"])[:120])
    for k, bound in limit.items():
        if isinstance(bound, list):
            val = metric.get(k)
            if not isinstance(val, list):
                out.append(f"{k} missing/null (limit {bound})")
            elif set(val) - set(bound):
                out.append(f"{k} new {sorted(set(val) - set(bound))}")
        elif isinstance(bound, dict):
            sub = metric.get(k)
            if not isinstance(sub, dict):
                out.append(f"{k} missing/null (limit {bound})")
                continue
            for sk, b in bound.items():
                if isinstance(b, (int, float)) and not isinstance(b, bool):
                    sv = sub.get(sk, 0)  # an entry no longer measured (a file now identical) measures 0
                    if not isinstance(sv, (int, float)) or isinstance(sv, bool):
                        out.append(f"{k}.{sk} missing/null (limit {b})")
                    else:
                        slack = 0.05 if k.endswith("Mm2") or sk.endswith("Mm2") else 0
                        if sv > b + slack:
                            out.append(f"{k}.{sk} {sv} > {b}")
            for sk, sv in sub.items():
                if sk not in bound:
                    _check_extra_worse(f"{k}.{sk}", sv, limit, out)
        elif isinstance(bound, (int, float)) and not isinstance(bound, bool):
            val = metric.get(k)
            if val is None and "." in k:
                parent, child = k.split(".", 1)
                sub = metric.get(parent)
                val = sub.get(child) if isinstance(sub, dict) else None
                is_mm2 = parent.endswith("Mm2") or child.endswith("Mm2")
            else:
                is_mm2 = k.endswith("Mm2")
            if not isinstance(val, (int, float)) or isinstance(val, bool):
                out.append(f"{k} missing/null (limit {bound})")
            else:
                slack = 0.05 if is_mm2 else 0
                if val > bound + slack:
                    out.append(f"{k} {val} > {bound}")
    for k in WORSE:
        if k in limit:
            continue
        _check_extra_worse(k, metric.get(k), limit, out)
    return out


def newly_red(clean, mutated):
    """Checks the mutation made red, or (already failing) measurably worse. Mirrors pipeline.cjs newlyRed."""
    before = {r["id"]: r for r in clean.get("results", [])}
    def grew(k, v, was):
        if isinstance(v, list) and isinstance(was, list):
            return bool(set(v) - set(was))
        if isinstance(v, dict) and isinstance(was, dict):
            return any(grew(k, sv, was.get(sk, 0)) for sk, sv in v.items())
        return _num(v) and _num(was) and v > was + (0.05 if k.endswith("Mm2") else 0)
    out = []
    for r in mutated.get("results", []):
        if not r["gating"] or r["pass"]:
            continue
        old = before.get(r["id"])
        if not old or old["pass"] or any(grew(k, r["metric"].get(k), old["metric"].get(k)) for k in WORSE):
            out.append(r["id"])
    return out


def stale_limit(metric, limit):
    """What a failing listed check measures below its limit (what --update-limits would tighten)."""
    tightened = []
    if limit:
        _tighten(copy.deepcopy(limit), metric, "", tightened, [])
    return tightened


def summarise(report, known, project, strict=False):
    pid = report["id"]
    if report.get("crash"):
        print(f"FAIL  {pid}: pipeline crashed: {scrub(report['crash'], project)}")
        return 1
    status = 0
    lines = []
    for r in report["results"]:
        k = next((k for k in known if k["project"] in (pid, "*") and k["check"] == r["id"]), None)
        over = worse(r.get("metric", {}), k.get("limit")) if (r["gating"] and not r["pass"] and k) else []
        if not r["gating"]:
            tag = "info"
        elif r["pass"] and k and k["project"] == pid:
            tag, status = "STALE", status | strict
        elif r["pass"]:
            tag = "ok"
        elif k and not over:
            tag = "known"
        else:
            tag, status = "FAIL", 1
        metric = json.dumps(r["metric"], ensure_ascii=False)
        shown = tag != "ok" or "note" in r["metric"]  # a passing check can still say what it could not compare
        lines.append(f"  {tag:<5} {r['id']:<28} {scrub(metric[:220], project) if shown else ''}")
        if over and not project.get("private"):
            lines.append("          worse than limit: " + "; ".join(over[:4]))
        if tag in ("FAIL", "known") and r["detail"] and not project.get("private"):
            lines.extend("          " + d[:200] for d in r["detail"][:3])
        if tag == "known":
            lines.append("          known failure: " + k["bug"])
            below = stale_limit(r.get("metric", {}), k.get("limit"))
            if below:
                status |= strict
                lines.append("          stale limit: " + scrub("; ".join(below[:4]), project) + " (run with --update-limits)")
        if tag == "FAIL" and k:
            lines.append("          exceeded known-failure limit: " + k["bug"])
        if tag == "STALE":
            lines.append("          stale known failure: now passes, remove the entry from tests/e2e/known-failures.json (" + k["bug"] + ")")
    timing = " ".join(f"{k}={v / 1000:.1f}s" for k, v in report.get("timings", {}).items())
    print(f"{'FAIL' if status else 'ok  '}  {pid} ({report['seconds']}s; {timing})")
    if report.get("cpuMs"):  # CPU time per stage; the JSON report has the peak resident size after each stage
        rss, before, rises = report.get("peakRssMb", {}), 0, []
        for k, v in rss.items():
            rises.append((v - before, k))
            before = v
        rise = max(rises, default=(0, ""))
        print("  cpu: " + " ".join(f"{k}={v / 1000:.1f}s" for k, v in report["cpuMs"].items())
              + (f"; peak RSS {before} MB, largest rise in {rise[1]} (+{rise[0]} MB)" if rss else ""))
    acc = report.get("accounting", {})
    if acc:
        total = {k: sum(v.get(k, 0) for v in acc.values()) for k in ("kept", "approximated", "dropped")}
        lossy = sorted((k for k, v in acc.items() if v.get("approximated") or v.get("dropped")), key=lambda k: -(acc[k]["approximated"] + acc[k]["dropped"]))
        most = ", ".join("%s %d/%d" % (k, acc[k]["approximated"], acc[k]["dropped"]) for k in lossy[:4])
        print(f"  translator: kept {total['kept']}, approximated {total['approximated']}, dropped {total['dropped']}"
              + ("" if project.get("private") or not most else f" (most approximated/dropped: {most})"))
    print("\n".join(lines))
    return status


if __name__ == "__main__":
    raise SystemExit(main())
