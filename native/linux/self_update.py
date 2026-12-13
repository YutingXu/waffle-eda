"""In-app updates for the Debian package (docs/upgrading.md, "Checking for updates").

app/shell/workbench/update-check.js owns the flow and asks only after the user clicks Install Update.
The host trusts nothing the page says about the package. It verifies the release manifest's Ed25519
signature with the key in the installed update-check.js, checks the version and the .deb asset, checks
the bytes against the signed size and SHA-256, and then hands the package manager a sealed in-memory
copy that no process can change: pkexec runs dpkg as root on it, with the normal polkit prompt. Nothing
else runs as root. The package manager's own atomicity is the rollback story. The Windows host makes
the same checks (native/windows/src/Core/SelfUpdate.cs).
"""
import base64
import fcntl
import gzip
import hashlib
import io
import json
import lzma
import os
from pathlib import Path
import re
import subprocess
import tarfile

PACKAGE = "waffle-eda"
INSTALLED = Path("/usr/share/waffle")   # scripts/build-deb.py
PKEXEC, DPKG, DPKG_QUERY = "/usr/bin/pkexec", "/usr/bin/dpkg", "/usr/bin/dpkg-query"
LAUNCHER = "/usr/bin/waffle"
KEY_LINE = re.compile(r'^  const PUBLIC_KEY = "([0-9a-f]{64})";$', re.M)
VERSION = re.compile(r"(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})")
HEX64 = re.compile(r"[0-9a-f]{64}")
MAX_MANIFEST = 512 * 1024
MAX_ASSET = 2_000_000_000
SEALING = hasattr(os, "memfd_create") and hasattr(fcntl, "F_ADD_SEALS")   # Linux 3.17+


class UpdateError(ValueError):
    pass


# ---- Ed25519 signature verification (RFC 8032), verification only. As WaffleUpdate.verify ----------
P = 2 ** 255 - 19
L = 2 ** 252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def _decode(data):
    if len(data) != 32:
        return None
    sign = data[31] >> 7
    y = int.from_bytes(data[:31] + bytes([data[31] & 127]), "little")
    if y >= P:
        return None
    y2 = y * y % P
    x2 = (y2 - 1) * pow(D * y2 + 1, P - 2, P) % P
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P or (x == 0 and sign):
        return None
    if x & 1 != sign:
        x = P - x
    return (x, y, 1, x * y % P)


def _add(p, q):
    a = (p[1] - p[0]) * (q[1] - q[0]) % P
    b = (p[1] + p[0]) * (q[1] + q[0]) % P
    c = p[3] * 2 * D * q[3] % P
    d = p[2] * 2 * q[2] % P
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _times(point, n):
    result = (0, 1, 1, 0)
    while n:
        if n & 1:
            result = _add(result, point)
        point = _add(point, point)
        n >>= 1
    return result


def _encode(point):
    z = pow(point[2], P - 2, P)
    x, y = point[0] * z % P, point[1] * z % P
    return (y | (x & 1) << 255).to_bytes(32, "little")


def _hash(*parts):
    return int.from_bytes(hashlib.sha512(b"".join(parts)).digest(), "little") % L


BASE = _decode(bytes([0x58] + [0x66] * 31))


def verify(message, signature, public_key):
    """True only for a valid signature of message by public_key (32 bytes)."""
    if not isinstance(signature, bytes) or len(signature) != 64 or not isinstance(public_key, bytes) or len(public_key) != 32:
        return False
    a, r, s = _decode(public_key), _decode(signature[:32]), int.from_bytes(signature[32:], "little")
    if a is None or r is None or s >= L:
        return False
    return _encode(_times(BASE, s)) == _encode(_add(r, _times(a, _hash(signature[:32], public_key, message))))


# ---- the host's own checks ----------------------------------------------------------------------------
def public_key(root):
    """PUBLIC_KEY in the installed update-check.js: the one key the page also checks."""
    try:
        text = (Path(root) / "app/shell/workbench/update-check.js").read_text(encoding="utf-8")
    except OSError:
        text = ""
    match = KEY_LINE.search(text)
    if not match:
        raise UpdateError("This build has no release signing key, so it can't install updates.")
    return bytes.fromhex(match[1])


def parse_version(text):
    match = VERSION.fullmatch(text) if isinstance(text, str) else None
    return tuple(int(n) for n in match.groups()) if match else None


def installed_version(root):
    text = (Path(root) / "app/VERSION").read_text(encoding="ascii").strip()
    if parse_version(text) is None:
        raise UpdateError("This build's version could not be read.")
    return text


def asset_name(platform, version):
    """The package each host installs (scripts/release-manifest.py lists both)."""
    return {"windows": f"Waffle-{version}-windows.zip", "linux": f"{PACKAGE}_{version}_all.deb"}.get(platform)


def verify_offer(manifest, signature, key, installed, platform="linux"):
    """The signed offer for this platform, or UpdateError: a bad or missing signature, another key,
    an unusable manifest, the same or an older version, or no package for this platform."""
    try:
        raw = base64.b64decode(signature.strip(), validate=True) if isinstance(signature, str) and len(signature) <= 128 else None
    except ValueError:
        raw = None
    if not isinstance(manifest, bytes) or len(manifest) > MAX_MANIFEST or raw is None or not verify(manifest, raw, key):
        raise UpdateError("The release manifest's signature is not valid, so nothing was installed.")
    unusable = UpdateError("The release manifest is not usable, so nothing was installed.")
    try:
        m = json.loads(manifest.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise unusable from None
    if not isinstance(m, dict) or m.get("format") != "atrium-release" or m.get("version") != 1:
        raise unusable
    app, assets = m.get("app"), m.get("assets")
    offered, current = parse_version(app), parse_version(installed)
    if offered is None or current is None or not isinstance(assets, list) or len(assets) > 50:
        raise unusable
    if offered == current:
        raise UpdateError(f"Waffle {app} is already installed.")
    if offered < current:
        raise UpdateError(f"Waffle {app} is older than this Waffle ({installed}), so it was not installed.")
    name = asset_name(platform, app)
    matches = [a for a in assets if isinstance(a, dict) and a.get("name") == name]
    if len(matches) != 1 or matches[0].get("platform") != platform:
        raise UpdateError(f"The signed release has no {platform} package for Waffle {app}.")
    asset = matches[0]
    size, sha = asset.get("size"), asset.get("sha256")
    if type(size) is not int or not 1 <= size <= MAX_ASSET or not isinstance(sha, str) or not HEX64.fullmatch(sha):
        raise unusable
    return {"version": app, "name": name, "size": size, "sha256": sha}


def check_package(offer, data):
    """The downloaded package must be exactly the signed one."""
    if not isinstance(data, bytes) or len(data) != offer["size"]:
        raise UpdateError("The downloaded update has the wrong size, so nothing was installed.")
    if hashlib.sha256(data).hexdigest() != offer["sha256"]:
        raise UpdateError("The downloaded update does not match the signed checksum, so nothing was installed.")


# ---- the Debian package -----------------------------------------------------------------------------------
def deb_control(data):
    """The control fields of a .deb (an ar archive with control.tar.gz or .xz)."""
    try:
        return _control(data)
    except (ValueError, OSError, EOFError, tarfile.TarError, lzma.LZMAError, UnicodeDecodeError, AttributeError):
        raise UpdateError("The update is not a Debian package, so nothing was installed.") from None


def _control(data):
    if not data.startswith(b"!<arch>\n"):
        raise ValueError("not an ar archive")
    offset = 8
    while offset + 60 <= len(data):
        header = data[offset:offset + 60]
        name, size = header[:16].decode("ascii", "replace").strip().rstrip("/"), int(header[48:58].decode("ascii").strip() or 0)
        body = data[offset + 60:offset + 60 + size]
        offset += 60 + size + (size & 1)
        if name in ("control.tar.gz", "control.tar.xz"):
            raw = gzip.decompress(body) if name.endswith(".gz") else lzma.decompress(body)
            with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
                member = next((m for m in tar if m.isfile() and m.name in ("./control", "control")), None)
                text = tar.extractfile(member).read().decode("utf-8") if member else ""
            fields, key = {}, None
            for line in text.splitlines():
                if line[:1] in (" ", "\t") and key:
                    fields[key] += "\n" + line.strip()
                elif ":" in line:
                    key, value = line.split(":", 1)
                    fields[key] = value.strip()
            return fields
    raise ValueError("no control archive")


def install_plan(root, offer, data, query=None):
    """None when this host can install the .deb itself, or why not (the page then offers Download)."""
    if Path(root).resolve() != INSTALLED:
        return "This copy of Waffle was not installed from the Debian package. Download the update and install it yourself."
    if not all(os.access(path, os.X_OK) for path in (PKEXEC, DPKG, DPKG_QUERY)):
        return "Installing needs pkexec and dpkg. Download the update and install it with your package manager."
    if not SEALING:
        return "This system can't hand the update to the package manager safely. Download the update and install it yourself."
    run = query or (lambda: subprocess.run([DPKG_QUERY, "-W", "-f", "${db:Status-Abbrev}\t${Version}\t${Depends}", PACKAGE],
                                           capture_output=True, text=True, timeout=30))
    try:
        listed = run()
    except (OSError, subprocess.SubprocessError):
        listed = None
    status, version, depends = ((listed.stdout.split("\t") + ["", "", ""])[:3] if listed and listed.returncode == 0 else ("", "", ""))
    if status.strip() != "ii" or version != installed_version(root):
        return "The installed Debian package doesn't match this copy of Waffle. Download the update and install it yourself."
    fields = deb_control(data)
    if (fields.get("Package"), fields.get("Version"), fields.get("Architecture")) != (PACKAGE, offer["version"], "all"):
        raise UpdateError(f"The update is not the {PACKAGE} {offer['version']} package, so nothing was installed.")
    # dpkg installs no dependencies. A release with new ones goes through the system package manager.
    if fields.get("Depends", "") != depends:
        return f"Waffle {offer['version']} needs other system packages. Download it and install it with your package manager."
    return None


def sealed_copy(data, offer):
    """A memory file sealed against every write, then checked again through the descriptor root will read."""
    fd = os.memfd_create(offer["name"], os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS, fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE | fcntl.F_SEAL_SEAL)
        digest, size = hashlib.sha256(), 0
        os.lseek(fd, 0, os.SEEK_SET)
        while chunk := os.read(fd, 1 << 20):
            digest.update(chunk)
            size += len(chunk)
        if size != offer["size"] or digest.hexdigest() != offer["sha256"]:
            raise UpdateError("The downloaded update does not match the signed checksum, so nothing was installed.")
        return fd
    except BaseException:
        os.close(fd)
        raise


def install_command(fd):
    """pkexec shows the polkit prompt; dpkg reads the sealed copy through this process's descriptor."""
    return [PKEXEC, DPKG, "--install", f"/proc/{os.getpid()}/fd/{fd}"]


def install(fd, run=subprocess.run):
    """'installed', 'cancelled' (the prompt was dismissed), or UpdateError with dpkg's reason."""
    try:
        done = run(install_command(fd), stdin=subprocess.DEVNULL, capture_output=True, text=True)
    except OSError as error:
        raise UpdateError(f"The package manager could not be started: {error.strerror}.") from None
    if done.returncode == 0:
        return "installed"
    if done.returncode == 126:
        return "cancelled"
    if done.returncode == 127:
        raise UpdateError("Waffle didn't get permission to install the update. Download it and install it with your package manager.")
    detail = " ".join((done.stderr or "").strip().splitlines()[-3:])[:400]
    raise UpdateError("The package manager could not install the update" + (": " + detail if detail else "."))


# Relaunch after this process exits: GtkApplication would otherwise hand the new launch to this instance.
RELAUNCH = ("import os, sys, time\npid = int(sys.argv[1])\nfor _ in range(600):\n    try:\n        os.kill(pid, 0)\n"
            "    except OSError:\n        break\n    time.sleep(0.1)\nos.execv(sys.argv[2], [sys.argv[2]])\n")


def relaunch(python, popen=subprocess.Popen):
    popen([python, "-I", "-c", RELAUNCH, str(os.getpid()), LAUNCHER], start_new_session=True,
          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


class Installer:
    """One Install Update click: verify, confirm with the version, Save All, pkexec dpkg on the sealed
    copy, then quit and relaunch. ui supplies confirm(version, done), save_all(done), lock(locked),
    background(work, then) and restart(). done(value, error) answers the page once."""

    busy = False

    def __init__(self, root, ui, plan=install_plan, seal=sealed_copy, run=install):
        self.root, self.ui, self.plan, self.seal, self.run = Path(root), ui, plan, seal, run

    def capability(self):
        try:
            public_key(self.root)
        except UpdateError as error:
            return {"canInstall": False, "platform": "linux", "reason": str(error)}
        if self.root.resolve() != INSTALLED:
            return {"canInstall": False, "platform": "linux", "reason": "This copy of Waffle was not installed from the Debian package."}
        return {"canInstall": True, "platform": "linux", "reason": None}

    def start(self, request, done):
        def decoded(key, cap):
            text = request.get(key)
            if not isinstance(text, str) or len(text) > (cap + 2) // 3 * 4:
                raise UpdateError("The update request is not valid.")
            try:
                return base64.b64decode(text, validate=True)
            except ValueError:
                raise UpdateError("The update request is not valid.") from None
        offer = verify_offer(decoded("manifest", MAX_MANIFEST), request.get("signature"), public_key(self.root),
                             installed_version(self.root))
        data = decoded("data", MAX_ASSET)
        check_package(offer, data)
        reason = self.plan(self.root, offer, data)
        if reason:
            done({"outcome": "download", "reason": reason}, None)
            return
        if Installer.busy:
            raise UpdateError("Waffle is already installing an update.")
        Installer.busy = True

        def finish(value, error=None):
            Installer.busy = False
            done(value, error)

        def confirmed(approved):
            if not approved:
                finish({"outcome": "cancelled"})
                return
            self.ui.save_all(saved)

        def saved(ok):
            if not ok:
                finish({"outcome": "cancelled"})
                return
            try:
                fd = self.seal(data, offer)
            except (OSError, UpdateError) as error:
                finish(None, str(error))
                return
            # The editor stays open but locked while dpkg replaces its files, so nothing new is typed.
            self.ui.lock(True)

            def work():
                try:
                    return self.run(fd), None
                except UpdateError as error:
                    return None, str(error)
                finally:
                    os.close(fd)

            self.ui.background(work, installed)

        def installed(result):
            outcome, error = result
            if outcome == "installed":
                finish({"outcome": "restarting"})
                self.ui.restart()
                return
            self.ui.lock(False)
            finish({"outcome": "cancelled"} if outcome == "cancelled" else None, error)

        self.ui.confirm(offer["version"], confirmed)
