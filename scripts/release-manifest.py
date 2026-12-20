#!/usr/bin/env python3
"""Write and sign the release manifest that Help › Check for updates… reads (app/shell/workbench/update-check.js,
docs/upgrading.md). Uses only the Python standard library and an openssl command that signs with Ed25519: OpenSSL 3
or later, found on PATH or in Homebrew, or named by $WAFFLE_OPENSSL. macOS's own openssl (LibreSSL) cannot.

  scripts/release-manifest.py keygen <private.pem>
      Make a signing key. Prints the public key (64 hex digits) to put in app/shell/workbench/update-check.js
      PUBLIC_KEY. Keep the private key out of the repository (a GitHub Actions secret).

  scripts/release-manifest.py build --version 0.7.0 --out waffle-release.json \\
        --url-base https://github.com/OWNER/REPO/releases/download/v0.7.0 \\
        [--notes "First line" --notes "Second line"] FILE...
      List each release file with its SHA-256 and size. The platform comes from the file name
      (macOS, windows, .deb). The format and extension API versions come from the native project codec and
      app/kernel/runtime/atrium-api.js, so the manifest states what the release reads and writes.
      Pass downloadable files only. Use --notes for the text the updater should show.

  scripts/release-manifest.py sign [--key <private.pem>] waffle-release.json
      Write waffle-release.json.sig (base64 Ed25519 signature of the exact manifest bytes). The key is
      --key or $WAFFLE_UPDATE_KEY; nothing else reads it, and the preview build never needs it.

  scripts/release-manifest.py verify [--public <hex>] waffle-release.json
      Check the signature as the app and the Install update hosts do, with --public or the PUBLIC_KEY
      committed in app/shell/workbench/update-check.js; OpenSSL checks it too.

Upload waffle-release.json and waffle-release.json.sig to the GitHub Release with the builds.
"""
import argparse
import base64
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DER_PREFIX = bytes.fromhex("302a300506032b6570032100")  # SubjectPublicKeyInfo for a raw Ed25519 key
# Match WaffleUpdate.parseManifest before writing a manifest that will be signed.
ASSET_BASENAME = re.compile(r"[A-Za-z0-9_.+-]{1,120}")
MAX_ASSET_BYTES = 2_000_000_000
# What every reader accepts (update-check.js parseManifest, the Install Update hosts): x.y.z, no pre-release.
APP_VERSION = re.compile(r"(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})")


def signs_ed25519(command):
    """Whether this openssl makes an Ed25519 key and signs raw bytes with it (a throwaway key in a temporary folder)."""
    with tempfile.TemporaryDirectory() as tmp:
        key, message = Path(tmp) / "probe.pem", Path(tmp) / "probe"
        message.write_bytes(b"probe")
        try:
            made = subprocess.run([command, "genpkey", "-algorithm", "ed25519", "-out", str(key)], capture_output=True, timeout=20)
            if made.returncode != 0:
                return False
            signed = subprocess.run([command, "pkeyutl", "-sign", "-inkey", str(key), "-rawin", "-in", str(message)],
                                    capture_output=True, timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            return False
        return signed.returncode == 0 and len(signed.stdout) == 64


OPENSSL = []


def openssl_command():
    """An openssl that signs with Ed25519: $WAFFLE_OPENSSL when set, else the first on PATH or in Homebrew that can.
    macOS's own /usr/bin/openssl is LibreSSL, which cannot, and would call a good signature invalid."""
    if not OPENSSL:
        named = os.environ.get("WAFFLE_OPENSSL")
        found = [named] if named else [shutil.which("openssl"), "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl",
                                       "/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/local/opt/openssl@3/bin/openssl"]
        usable = next((c for c in dict.fromkeys(found) if c and os.path.isfile(c) and signs_ed25519(c)), None)
        if not usable:
            sys.exit("No openssl here signs with Ed25519 (macOS's own is LibreSSL, which cannot). Install OpenSSL 3 "
                     "(brew install openssl@3) or set WAFFLE_OPENSSL to the path of one.")
        OPENSSL.append(usable)
    return OPENSSL[0]


def openssl(*args, data=None):
    return subprocess.run([openssl_command(), *args], input=data, capture_output=True, check=True).stdout


def public_hex(private_pem):
    der = openssl("pkey", "-in", str(private_pem), "-pubout", "-outform", "DER")
    return der[-32:].hex()


def platform_of(name):
    low = name.lower()
    if low.endswith(".deb") or "linux" in low:
        return "linux"
    if "windows" in low or low.endswith((".exe", ".msi")):
        return "windows"
    if "macos" in low or low.endswith(".dmg"):
        return "macos"
    return "source"


def versions():
    codec = (ROOT / "app" / "kernel/format2/format-2-codec.js").read_text(encoding="utf-8")
    fmt = re.search(r'^  const FORMAT = "(\d+\.\d+)";$', codec, re.M).group(1)
    api = int(re.search(r"VERSION\s*[:=]\s*(\d+)", (ROOT / "app" / "kernel/runtime/atrium-api.js").read_text()).group(1))
    return fmt, api


def build(args):
    if not APP_VERSION.fullmatch(args.version):
        sys.exit(f"Cannot publish {args.version!r} to the updater. Use a plain version such as 0.9.0.")
    if any(len(note.encode("utf-16-le", "surrogatepass")) > 1000 for note in args.notes or []):
        sys.exit("Each --notes line must be at most 500 characters.")
    fmt, api = versions()
    assets = []
    for f in args.files:
        path = Path(f)
        name = path.name
        if not ASSET_BASENAME.fullmatch(name):
            sys.exit(f"Cannot list {name!r} as an update download. Use 1 to 120 ASCII letters, digits, "
                     "periods, underscores, plus signs or hyphens. Use --notes for release note text.")
        data = path.read_bytes()
        if not 1 <= len(data) <= MAX_ASSET_BYTES:
            sys.exit(f"Cannot list {name!r} as an update download. Its size must be 1 to {MAX_ASSET_BYTES} bytes.")
        if any(a["name"] == name for a in assets):
            sys.exit(f"{name!r} is listed twice. Pass each file once.")
        assets.append({"platform": platform_of(name), "name": name, "url": args.url_base.rstrip("/") + "/" + name,
                       "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
    manifest = {"format": "atrium-release", "version": 1, "app": args.version,
                "published": args.date or datetime.date.today().isoformat(),
                "formats": {"writes": fmt, "reads": fmt}, "apiVersions": [api],
                "notes": args.notes or [], "assets": assets,
                "rollback": args.url_base.split("/releases/", 1)[0].rstrip("/") + "/blob/main/docs/upgrading.md#rolling-back"}
    data = (json.dumps(manifest, indent=2) + "\n").encode()
    # Every reader applies the same rules (tests/fixtures/compat/release/manifest-rules.json): check with the Linux host's.
    host = linux_host()
    try:
        host.parse_manifest(data)
    except host.UpdateError:
        sys.exit("Waffle would not read this manifest (too large, or outside the rules in tests/fixtures/compat/release/manifest-rules.json).")
    Path(args.out).write_bytes(data)
    print("wrote", args.out, "(%d assets, format %s, API %d)" % (len(assets), fmt, api))


def linux_host():
    """native/linux/self_update.py: the rules every Waffle reader applies (tests/fixtures/compat/release/)."""
    spec = importlib.util.spec_from_file_location("waffle_self_update", ROOT / "native/linux/self_update.py")
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)
    return host


def sign(args):
    manifest = Path(args.manifest)
    key = args.key or os.environ.get("WAFFLE_UPDATE_KEY")
    # A path only: key text in --key or the variable must never reach openssl's argv or a traceback.
    if not key or "\n" in key or "PRIVATE KEY" in key or not os.path.isfile(key):
        sys.exit("Pass --key or set WAFFLE_UPDATE_KEY to the path of the update signing key file.")
    signature = openssl("pkeyutl", "-sign", "-inkey", key, "-rawin", "-in", str(manifest))
    Path(str(manifest) + ".sig").write_text(base64.b64encode(signature).decode() + "\n")
    print("wrote", str(manifest) + ".sig", "(public key %s)" % public_hex(key))


def verify(args):
    manifest = Path(args.manifest)
    public = args.public
    if public is None:
        line = re.search(r'^  const PUBLIC_KEY = "([0-9a-f]{64})";$', (ROOT / "app/shell/workbench/update-check.js").read_text(), re.M)
        if not line:
            sys.exit("No --public, and app/shell/workbench/update-check.js has no PUBLIC_KEY.")
        public = line[1]
    host, data, text = linux_host(), manifest.read_bytes(), Path(str(manifest) + ".sig").read_text()
    signature = host.signature_bytes(text)
    ok = signature is not None and host.verify(data, signature, bytes.fromhex(public))
    if ok:
        try:
            host.parse_manifest(data)
        except host.UpdateError:
            print("signature OK, but Waffle would not read this manifest")
            return 1
        with tempfile.TemporaryDirectory() as tmp:
            pub, sig = Path(tmp) / "pub.der", Path(tmp) / "sig"
            pub.write_bytes(DER_PREFIX + bytes.fromhex(public))
            sig.write_bytes(signature)
            ok = subprocess.run([openssl_command(), "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", str(pub), "-rawin",
                                 "-in", str(manifest), "-sigfile", str(sig)], capture_output=True).returncode == 0
    print(("signature OK (public key %s)" if ok else "signature INVALID (public key %s)") % public)
    return 0 if ok else 1


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("configure", help="set the signed release feed in a release checkout")
    c.add_argument("repository", help="GitHub owner/repository")
    k = sub.add_parser("keygen")
    k.add_argument("out")
    b = sub.add_parser("build")
    b.add_argument("--version", required=True)
    b.add_argument("--out", required=True)
    b.add_argument("--url-base", required=True)
    b.add_argument("--date")
    b.add_argument("--notes", action="append")
    b.add_argument("files", nargs="+")
    s = sub.add_parser("sign")
    s.add_argument("--key")
    s.add_argument("manifest")
    v = sub.add_parser("verify")
    v.add_argument("--public")
    v.add_argument("manifest")
    args = parser.parse_args(argv)
    if args.cmd == "configure":
        if not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+", args.repository):
            parser.error("expected a GitHub owner/repository")
        asset = ROOT / "app" / "shell/workbench/update-check.js"
        source, count = re.subn(r'^  const RELEASE_REPOSITORY = "[^"]*";$',
                                "  const RELEASE_REPOSITORY = " + json.dumps(args.repository) + ";",
                                asset.read_text(), flags=re.M)
        if count != 1:
            parser.error("release repository setting missing from update-check.js")
        asset.write_text(source)
        return 0
    if args.cmd == "keygen":
        if Path(args.out).exists():
            sys.exit(args.out + " exists; not replaced.")
        key = openssl("genpkey", "-algorithm", "ed25519")
        # Private from the first byte: the file is created with mode 600, never widened and narrowed.
        with os.fdopen(os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
            out.write(key)
        print("public key (app/shell/workbench/update-check.js PUBLIC_KEY):", public_hex(args.out))
        return 0
    return {"build": build, "sign": sign, "verify": verify}[args.cmd](args) or 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
