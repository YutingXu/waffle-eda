"""In-app updates for the Debian package (docs/upgrading.md, "Checking for updates").

app/shell/workbench/update-check.js owns the flow and asks only after the user clicks Install Update.
The host trusts nothing the page says about the package. It verifies the release manifest's Ed25519
signature with the key in the installed update-check.js, applies the page's manifest rules, checks the
version and the .deb asset, checks the bytes against the signed size and SHA-256, and then hands the
package manager a sealed in-memory copy that no process can change: pkexec runs dpkg as root on it,
with the normal polkit prompt. Nothing else runs as root. The package manager's own atomicity is the
rollback story. The Windows host makes the same checks (native/windows/src/Core/SelfUpdate.cs), and
tests/fixtures/compat/release/ holds the cases all three share.
"""
import base64
import fcntl
import gzip
import hashlib
import io
import json
import lzma
import math
import os
from pathlib import Path
import re
import subprocess
import tarfile

PACKAGE = "waffle-eda"
INSTALLED = Path("/usr/share/waffle")   # scripts/build-deb.py
PKEXEC, DPKG, DPKG_QUERY = "/usr/bin/pkexec", "/usr/bin/dpkg", "/usr/bin/dpkg-query"
LAUNCHER = "/usr/bin/waffle"
REPOSITORY_LINE = re.compile(r'^  const RELEASE_REPOSITORY = "([A-Za-z0-9_-]+/[A-Za-z0-9_.-]+)";$', re.M)
RELEASE_PATH = re.compile(r"(?:latest/download|download/v[0-9]+\.[0-9]+\.[0-9]+)/[A-Za-z0-9_+-][A-Za-z0-9_.+-]{0,119}")
KEY_LINE = re.compile(r'^  const PUBLIC_KEY = "([0-9a-f]{64})";$', re.M)
VERSION = re.compile(r"(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})")
HEX64 = re.compile(r"[0-9a-f]{64}")
SIGNATURE = re.compile(r"[A-Za-z0-9+/]{85}[AQgw]==")   # 64 bytes, padded, canonical last character
ASSET_NAME = re.compile(r"[A-Za-z0-9_.+-]{1,120}")
ASSET_URL = re.compile(r"https://(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)/")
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
IDENTITY = bytes([1]) + bytes(31)


def verify(message, signature, public_key):
    """True only for a valid signature of message by public_key (32 bytes). A small-order key, which
    with R = identity and S = 0 would verify any message, is refused."""
    if not isinstance(signature, bytes) or len(signature) != 64 or not isinstance(public_key, bytes) or len(public_key) != 32:
        return False
    a, r, s = _decode(public_key), _decode(signature[:32]), int.from_bytes(signature[32:], "little")
    if a is None or r is None or s >= L or _encode(_times(a, 8)) == IDENTITY:
        return False
    return _encode(_times(BASE, s)) == _encode(_add(r, _times(a, _hash(signature[:32], public_key, message))))


# ---- the host's own checks ----------------------------------------------------------------------------
def _settings(root):
    try:
        return (Path(root) / "app/shell/workbench/update-check.js").read_text(encoding="utf-8")
    except OSError:
        return ""


def public_key(root):
    """PUBLIC_KEY in the installed update-check.js: the one key the page also checks."""
    match = KEY_LINE.search(_settings(root))
    if not match:
        raise UpdateError("This build has no release signing key, so it can't install updates.")
    return bytes.fromhex(match[1])


def release_url(repository, url, redirect=False):
    """Only the configured release feed. GitHub's asset hosts are redirect targets only."""
    if not repository or not isinstance(url, str) or not ASSET_URL.match(url):
        return False
    if not url.startswith("https://github.com/"):
        return redirect
    prefix = f"https://github.com/{repository}/releases/"
    return url.startswith(prefix) and bool(RELEASE_PATH.fullmatch(url[len(prefix):]))


def read_update_file(root, request):
    # GitHub's release redirects aren't readable by the webview. No cookies, credentials or referrer.
    from urllib.error import HTTPError
    from urllib.request import HTTPRedirectHandler, build_opener

    match = REPOSITORY_LINE.search(_settings(root))
    repository = match[1] if match else None
    url, limit = request.get("url"), request.get("limit")
    if not _integer(limit, 1, MAX_ASSET) or not release_url(repository, url):
        raise UpdateError("Invalid release file request.")

    class Redirect(HTTPRedirectHandler):
        max_redirections = 5

        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if not release_url(repository, newurl, redirect=True):
                raise UpdateError("Unexpected release download redirect.")
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    try:
        with build_opener(Redirect).open(url, timeout=60) as response:
            result = {"status": response.status}
            if response.status == 200 and int(response.headers.get("Content-Length", 0)) <= limit:
                data = response.read(int(limit) + 1)
                if len(data) <= limit:
                    result["data"] = base64.b64encode(data).decode("ascii")
            return result
    except HTTPError as error:
        error.close()
        return {"status": error.code}


def parse_version(text):
    match = VERSION.fullmatch(text) if isinstance(text, str) else None
    return tuple(int(n) for n in match.groups()) if match else None


def installed_version(root):
    text = (Path(root) / "app/VERSION").read_text(encoding="ascii").strip()
    if parse_version(text) is None:
        raise UpdateError("This build's version could not be read.")
    return text


def signature_bytes(text):
    """The .sig file's text: None unless it is exactly one canonical signature (trailing whitespace allowed)."""
    trimmed = text.rstrip(" \t\r\n") if isinstance(text, str) else None
    return base64.b64decode(trimmed) if trimmed is not None and SIGNATURE.fullmatch(trimmed) else None


def _integer(value, low, high):
    """A JSON number with an integer value, as JavaScript's Number.isInteger: 5 and 5.0, never true."""
    return (type(value) is int or (type(value) is float and value.is_integer())) and low <= value <= high


def _refuse(constant):
    raise ValueError(constant)


def _finite(text):
    """A JSON number as every reader holds it: a double, so 1e400 or 400 digits is no number."""
    if math.isinf(float(text)):
        raise ValueError(text)
    return float(text) if any(c in text for c in ".eE") else int(text)


def _readable(value, depth=0):
    """No value more than 64 levels below the top, as the Windows host's JSON reader."""
    if depth > 64:
        return False
    children = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
    return all(_readable(child, depth + 1) for child in children)


def parse_manifest(data):
    """WaffleUpdate.readManifest's rules, or UpdateError."""
    unusable = UpdateError("The release manifest is not usable, so nothing was installed.")
    if not isinstance(data, bytes) or len(data) > MAX_MANIFEST:
        raise unusable
    try:
        m = json.loads(data.decode("utf-8"), parse_constant=_refuse, parse_float=_finite, parse_int=_finite)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise unusable from None
    if (not _readable(m) or not isinstance(m, dict) or m.get("format") != "atrium-release" or not _integer(m.get("version"), 1, 1) or
            parse_version(m.get("app")) is None or not isinstance(m.get("assets"), list) or len(m["assets"]) > 50):
        raise unusable
    for asset in m["assets"]:
        if (not isinstance(asset, dict) or not isinstance(asset.get("name"), str) or not ASSET_NAME.fullmatch(asset["name"]) or
                not isinstance(asset.get("url"), str) or not ASSET_URL.match(asset["url"]) or
                not isinstance(asset.get("sha256"), str) or not HEX64.fullmatch(asset["sha256"]) or
                not _integer(asset.get("size"), 1, MAX_ASSET)):
            raise unusable
    notes = m.get("notes")
    # The page counts UTF-16 units.
    if notes is not None and not (isinstance(notes, list) and all(
            isinstance(n, str) and len(n.encode("utf-16-le", "surrogatepass")) <= 1000 for n in notes)):
        raise unusable
    return m


def verify_offer(manifest, signature, key, installed):
    """The signed offer of the .deb, or UpdateError: a bad or missing signature, another key, an
    unusable manifest, the same or an older version, or no single Debian package."""
    raw = signature_bytes(signature)
    if not isinstance(manifest, bytes) or raw is None or not verify(manifest, raw, key):
        raise UpdateError("The release manifest's signature is not valid, so nothing was installed.")
    m = parse_manifest(manifest)
    app = m["app"]
    offered, current = parse_version(app), parse_version(installed)
    if current is None:
        raise UpdateError("This build's version could not be read.")
    if offered == current:
        raise UpdateError(f"Waffle {app} is already installed.")
    if offered < current:
        raise UpdateError(f"Waffle {app} is older than this Waffle ({installed}), so it was not installed.")
    name = package_name(app)
    matches = [a for a in m["assets"] if a["name"] == name]
    if len(matches) != 1 or matches[0].get("platform") != "linux":
        raise UpdateError(f"The signed release has no single Debian package for Waffle {app}.")
    return {"version": app, "name": name, "size": int(matches[0]["size"]), "sha256": matches[0]["sha256"]}


def package_name(version):
    """The .deb's name for a plain x.y.z version (scripts/build-deb.py), else None."""
    return f"{PACKAGE}_{version}_all.deb" if parse_version(version) else None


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


def system_plan(root, query=None):
    """(None, the installed package's Depends) when this host can run dpkg itself, or (why not, None).
    Runs dpkg-query: call it off the main thread."""
    if Path(root).resolve() != INSTALLED:
        return "This copy of Waffle was not installed from the Debian package. Download the update and install it yourself.", None
    if not all(os.access(path, os.X_OK) for path in (PKEXEC, DPKG, DPKG_QUERY)):
        return "Installing needs pkexec and dpkg. Download the update and install it with your package manager.", None
    if not SEALING:
        return "This system can't hand the update to the package manager safely. Download the update and install it yourself.", None
    run = query or (lambda: subprocess.run([DPKG_QUERY, "-W", "-f", "${db:Status-Abbrev}\t${Version}\t${Depends}", PACKAGE],
                                           capture_output=True, text=True, errors="replace", timeout=30))
    try:
        listed = run()
    except (OSError, subprocess.SubprocessError):
        listed = None
    status, version, depends = ((listed.stdout.split("\t") + ["", "", ""])[:3] if listed and listed.returncode == 0 else ("", "", ""))
    if status.strip() != "ii" or version != installed_version(root):
        return "The installed Debian package doesn't match this copy of Waffle. Download the update and install it yourself.", None
    return None, depends


def install_plan(root, offer, data, query=None):
    """None when this host can install the .deb itself, or why not (the page then offers Download)."""
    reason, depends = system_plan(root, query)
    if reason:
        return reason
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
        done = run(install_command(fd), stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace")
    except OSError as error:
        raise UpdateError(f"The package manager could not be started: {error.strerror}.") from None
    if done.returncode == 0:
        return "installed"
    if done.returncode == 126:
        return "cancelled"
    if done.returncode == 127:
        raise UpdateError("Waffle didn't get permission to install the update. Download it and install it with your package manager.")
    detail = " ".join((done.stderr or "").strip().splitlines()[-3:])[:400]
    # dpkg may stop part-way through unpacking or configuring; its own repair finishes or undoes that.
    raise UpdateError("The package manager could not install the update" + (f" ({detail})" if detail else "") +
                      ". If Waffle no longer starts, run “sudo dpkg --configure -a” in a terminal to repair it.")


# Relaunch after this process exits: GtkApplication would otherwise hand the new launch to this instance.
RELAUNCH = ("import os, sys, time\npid = int(sys.argv[1])\nfor _ in range(600):\n    try:\n        os.kill(pid, 0)\n"
            "    except OSError:\n        break\n    time.sleep(0.1)\nos.execv(sys.argv[2], [sys.argv[2]])\n")


def relaunch(python, popen=subprocess.Popen):
    popen([python, "-I", "-c", RELAUNCH, str(os.getpid()), LAUNCHER], start_new_session=True,
          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


class Installer:
    """One Install Update click: verify, confirm with the version, Save All, pkexec dpkg on the sealed
    copy, then quit and relaunch. ui supplies confirm(version, done), save_all(done), lock(locked),
    background(work, then) and restart(). The checks, the sealed copy and dpkg run in ui.background,
    never on the main thread. done(value, error) answers the page exactly once, and any failure
    unlocks the windows first."""

    busy = False

    def __init__(self, root, ui, plan=install_plan, seal=sealed_copy, run=install, system=system_plan):
        self.root, self.ui, self.plan, self.seal, self.run, self.system = Path(root), ui, plan, seal, run, system

    def capability(self, version=None):
        """Runs dpkg-query: call it off the main thread. asset: the one download for `version` it installs."""
        try:
            public_key(self.root)
            reason = self.system(self.root)[0]
        except UpdateError as error:
            reason = str(error)
        except Exception as error:   # noqa: BLE001 - runs on a thread: always answer
            reason = f"Waffle can't check whether it can install updates ({error})."
        return {"canInstall": reason is None, "platform": "linux", "reason": reason, "asset": package_name(version)}

    def start(self, request, done):
        if Installer.busy:
            done(None, "Waffle is already installing an update.")
            return
        Installer.busy = True
        state = {"locked": False, "answered": False}

        def answer(value, error=None, restarting=False):
            try:
                if state["locked"] and not restarting:
                    state["locked"] = False
                    self.ui.lock(False)
            finally:
                Installer.busy = restarting
                if not state["answered"]:
                    state["answered"] = True
                    done(value, error)

        def failed(error):
            answer(None, str(error) if isinstance(error, UpdateError) else f"Waffle couldn't install the update ({error}).")

        def attempt(work):
            """For ui.background: the result or the exception, never a dead thread."""
            def run():
                try:
                    return True, work()
                except Exception as error:   # noqa: BLE001 - every failure must reach the page
                    return False, error
            return run

        def step(then, background=False):
            """A step on the main thread; any failure there or in its background work answers the page."""
            def run(result=None):
                try:
                    if background:
                        ok, result = result
                        if not ok:
                            raise result
                    then(result)
                except Exception as error:   # noqa: BLE001
                    failed(error)
                return False   # GLib.idle_add: run once
            return run

        def decoded(key, cap):
            text = request.get(key)
            if not isinstance(text, str) or len(text) > (cap + 2) // 3 * 4:
                raise UpdateError("The update request is not valid.")
            try:
                return base64.b64decode(text, validate=True)
            except ValueError:
                raise UpdateError("The update request is not valid.") from None

        def check():
            offer = verify_offer(decoded("manifest", MAX_MANIFEST), request.get("signature"), public_key(self.root),
                                 installed_version(self.root))
            data = decoded("data", MAX_ASSET)
            check_package(offer, data)
            return offer, data, self.plan(self.root, offer, data)

        def checked(result):
            offer, data, reason = result
            if reason:
                answer({"outcome": "download", "reason": reason})
                return

            def confirmed(approved):
                if not approved:
                    answer({"outcome": "cancelled"})
                    return
                self.ui.save_all(step(saved))

            def saved(ok):
                if not ok:
                    answer({"outcome": "cancelled"})
                    return
                # The editor stays open but locked while dpkg replaces its files, so nothing new is typed.
                state["locked"] = True
                self.ui.lock(True)

                def work():
                    fd = self.seal(data, offer)
                    try:
                        return self.run(fd)
                    finally:
                        os.close(fd)
                self.ui.background(attempt(work), step(installed, background=True))

            self.ui.confirm(offer["version"], step(confirmed))

        def installed(outcome):
            if outcome != "installed":
                answer({"outcome": "cancelled"})
                return
            # Waffle is quitting: it stays locked and busy, so a second click can't install again.
            answer({"outcome": "restarting"}, restarting=True)
            try:
                self.ui.restart()
            except Exception:   # noqa: BLE001 - the new version is installed and starts next time
                state["locked"] = False
                Installer.busy = False
                self.ui.lock(False)

        try:
            self.ui.background(attempt(check), step(checked, background=True))
        except Exception as error:   # noqa: BLE001
            failed(error)
