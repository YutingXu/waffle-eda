#!/usr/bin/env python3
"""Write and sign the release manifest that Help › Check for updates… reads (app/shell/workbench/update-check.js,
docs/upgrading.md). Uses only the Python standard library and an openssl command that signs with Ed25519: OpenSSL 3
or later, found on PATH or in Homebrew, or named by $WAFFLE_OPENSSL. macOS's own openssl (LibreSSL) cannot.

  scripts/release-manifest.py keygen <private.pem>
      Make a passphrase-protected signing key outside this checkout. Prints the public key (64 hex digits).
      Keep the private key off CI. See docs/ci.md before changing the installed PUBLIC_KEY.

  scripts/release-manifest.py build --version 0.7.0 --out waffle-release.json \\
        --url-base https://github.com/OWNER/REPO/releases/download/v0.7.0 \\
        [--notes "First line" --notes "Second line"] FILE...
      List each release file with its SHA-256 and size. The platform comes from the file name
      (macOS, windows, .deb). The format and extension API versions come from the native project codec and
      app/kernel/runtime/atrium-api.js, so the manifest states what the release reads and writes.
      Pass downloadable files only. Use --notes for the text the updater should show.

  scripts/release-manifest.py sign [--key <private.pem>] waffle-release.json
      Write waffle-release.json.sig (base64 Ed25519 signature of the exact manifest bytes). The key is
      a path (--key or $WAFFLE_UPDATE_KEY). Enter the passphrase only at the terminal prompt.

  scripts/release-manifest.py verify [--public <hex>] waffle-release.json
      Check the signature as the app and the Install update hosts do, with --public or the PUBLIC_KEY
      committed in app/shell/workbench/update-check.js; OpenSSL checks it too.

Upload waffle-release.json and waffle-release.json.sig to the GitHub Release with the builds.
"""
import argparse
import base64
import datetime
import getpass
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import warnings

ROOT = Path(__file__).resolve().parents[1]
ENCRYPTED_PEM = b"-----BEGIN ENCRYPTED PRIVATE KEY-----"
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


def passphrase(new=False):
    # getpass can fall back to echoed stdin. Never accept that fallback or a partial line.
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            secret = getpass.getpass("Update key passphrase: ").encode()
            if not 1 <= len(secret) <= 1023 or any(c in secret for c in (b"\r", b"\n", b"\0")):
                sys.exit("Use a nonempty, single-line passphrase up to 1023 bytes.")
            if new and secret != getpass.getpass("Confirm passphrase: ").encode():
                sys.exit("Passphrases did not match.")
        except (EOFError, getpass.GetPassWarning):
            sys.exit("Use an interactive terminal with hidden input.")
    return secret + b"\n"


def public_hex(private_pem, password):
    der = openssl("pkey", "-in", str(private_pem), "-passin", "stdin", "-pubout", "-outform", "DER", data=password)
    if len(der) != len(DER_PREFIX) + 32 or not der.startswith(DER_PREFIX):
        sys.exit("Expected an Ed25519 update signing key.")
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
    api = int(re.search(r"VERSION\s*[:=]\s*(\d+)", (ROOT / "app" / "kernel/runtime/atrium-api.js").read_text(encoding="utf-8")).group(1))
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


def keygen(args):
    if Path(args.out).resolve().is_relative_to(ROOT):
        sys.exit("Create the update key outside this checkout.")
    if os.path.lexists(args.out):
        sys.exit(args.out + " exists; not replaced.")
    if not Path(args.out).resolve().parent.is_dir():
        sys.exit("Create the key's private folder first: mkdir -m 700 " + str(Path(args.out).parent))
    password = passphrase(new=True)
    # Match the PKCS#8 migration in docs/ci.md. OpenSSL reads the passphrase line first,
    # then the generated PEM from the same pipe. Only the encrypted result goes to disk.
    key = openssl("pkcs8", "-topk8", "-v2", "aes-256-cbc", "-iter", "1000000", "-passout", "stdin",
                  data=password + openssl("genpkey", "-algorithm", "ed25519"))
    if not key.startswith(ENCRYPTED_PEM):
        sys.exit("OpenSSL did not produce an encrypted key.")
    # Private from the first byte, even with a permissive umask.
    with os.fdopen(os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
        out.write(key)
    print("public key (app/shell/workbench/update-check.js PUBLIC_KEY):", public_hex(args.out, password))


def checkout_pin():
    """The PUBLIC_KEY this checkout commits, or None."""
    line = re.search(r'^  const PUBLIC_KEY = "([0-9a-f]{64})";$', (ROOT / "app/shell/workbench/update-check.js").read_text(encoding="utf-8"), re.M)
    return line and line[1]


def sign(args):
    manifest = Path(args.manifest)
    key = args.key or os.environ.get("WAFFLE_UPDATE_KEY")
    # A path only: key text in --key or the variable must never reach openssl's argv or a traceback.
    if not key or "\n" in key or "PRIVATE KEY" in key or not os.path.isfile(key):
        sys.exit("Pass --key or set WAFFLE_UPDATE_KEY to the path of the update signing key file.")
    info = os.lstat(key)
    if not stat.S_ISREG(info.st_mode) or (os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077)):
        sys.exit("Use a regular key file owned by the signer with owner-only permissions (chmod 600).")
    target = Path(str(manifest) + ".sig")
    if target.is_symlink() or (target.exists() and target.samefile(key)):
        sys.exit("Unsafe signature destination. Use a clean release directory.")
    with open(key, "rb") as pem:
        header = pem.readline(128).strip()
    if header == b"-----BEGIN PRIVATE KEY-----":
        print("Warning: unencrypted update key. See docs/ci.md to protect it without changing the pin.", file=sys.stderr)
        password = b"\n"
    elif header == ENCRYPTED_PEM:
        password = passphrase()
    else:
        sys.exit("Expected a PKCS#8 PEM update signing key.")
    public = public_hex(key, password)
    signature = openssl("pkeyutl", "-sign", "-inkey", key, "-passin", "stdin", "-rawin", "-in", str(manifest), data=password)
    target.write_text(base64.b64encode(signature).decode() + "\n")
    print("wrote", target, "(public key %s)" % public)
    # A damaged key file can open with the right passphrase and hold another key: PKCS#8 encryption has no checksum.
    pin = checkout_pin()
    if public != pin:
        print(f"Note: this checkout pins another public key ({pin or 'none'}). Expect that only for a handover release "
              "or a test. Otherwise the key file is wrong or damaged.", file=sys.stderr)


def verify(args):
    manifest = Path(args.manifest)
    public = args.public
    if public is None:
        public = checkout_pin()
        if not public:
            sys.exit("No --public, and app/shell/workbench/update-check.js has no PUBLIC_KEY.")
    host, data, text = linux_host(), manifest.read_bytes(), Path(str(manifest) + ".sig").read_text(encoding="ascii", errors="replace")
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
                                asset.read_text(encoding="utf-8"), flags=re.M)
        if count != 1:
            parser.error("release repository setting missing from update-check.js")
        asset.write_text(source, encoding="utf-8")
        return 0
    if args.cmd in ("keygen", "sign") and (os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS")):
        sys.exit("Update keys must stay off CI. Use an isolated signing machine.")
    try:
        return {"keygen": keygen, "sign": sign, "build": build, "verify": verify}[args.cmd](args) or 0
    except subprocess.CalledProcessError:
        sys.exit("OpenSSL failed. Check the update key, passphrase and input file.")
    except OSError as error:
        if not error.filename:
            raise
        sys.exit(f"Cannot use {error.filename}: {error.strerror}.")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
