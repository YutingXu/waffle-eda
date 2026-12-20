#!/usr/bin/env python3
"""Installing an update from the Debian package (native/linux/self_update.py), without GTK or root.

The host's own checks: the manifest's Ed25519 signature against the installed key (the vectors and
manifest rules in tests/fixtures/compat/release/ that update-check.js and the Windows host share),
the version, the .deb asset, the size and SHA-256, the package's control fields, and the sealed
in-memory copy dpkg reads. The flow: Cancel, Save All cancelled, the polkit prompt dismissed, dpkg
failing, any exception on the way, and success with the relaunch. The sealed copy needs Linux.
Where dpkg is installed it also reads the sealed copy into a private, temporary package database.
"""
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

NATIVE = Path(__file__).resolve().parents[1]
RELEASE_FIXTURES = NATIVE.parent / "tests/fixtures/compat/release"
spec = importlib.util.spec_from_file_location("waffle_self_update", NATIVE / "linux" / "self_update.py")
su = importlib.util.module_from_spec(spec)
spec.loader.exec_module(su)


def unhex(text):
    return bytes.fromhex(text)


# A test-only RFC 8032 signer over the module's own arithmetic; the host only verifies.
def _scalar(seed):
    h = bytearray(hashlib.sha512(seed).digest()[:32])
    h[0] &= 248
    h[31] &= 127
    h[31] |= 64
    return int.from_bytes(h, "little")


def public_of(seed):
    return su._encode(su._times(su.BASE, _scalar(seed)))


def sign(seed, message):
    prefix = hashlib.sha512(seed).digest()[32:]
    r = su._hash(prefix, message)
    big_r = su._encode(su._times(su.BASE, r))
    s = (r + su._hash(big_r, public_of(seed), message) * _scalar(seed)) % su.L
    return big_r + s.to_bytes(32, "little")


RELEASE = unhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")   # RFC 8032 test 1
OTHER = unhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")     # RFC 8032 test 2
KEY = public_of(RELEASE)


def manifest(app, *assets):
    return json.dumps({"format": "atrium-release", "version": 1, "app": app, "notes": [], "assets": list(assets)}).encode()


def asset(platform, name, data):
    return {"platform": platform, "name": name, "url": "https://github.com/example/waffle/releases/download/v/" + name,
            "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def signed(m, seed=RELEASE):
    return base64.b64encode(sign(seed, m)).decode()


def deb(version, package="waffle-eda", depends="python3, gir1.2-webkit2-4.1", compress="gz"):
    """A minimal .deb: ar with debian-binary, control.tar.{gz,xz} and an empty data.tar."""
    control = (f"Package: {package}\nVersion: {version}\nArchitecture: all\nMaintainer: Waffle tests <test@localhost>\n"
               f"Depends: {depends}\nDescription: Waffle\n multi-line\n").encode()
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:" + compress) as tar:
        info = tarfile.TarInfo("./control")
        info.size = len(control)
        tar.addfile(info, io.BytesIO(control))
    members = [("debian-binary", b"2.0\n"), ("control.tar." + compress, raw.getvalue()), ("data.tar", b"\0" * 1024)]
    out = b"!<arch>\n"
    for name, body in members:
        out += f"{name + '/':<16}{0:<12}{0:<6}{0:<6}{100644:<8}{len(body):<10}`\n".encode() + body + (b"\n" if len(body) & 1 else b"")
    return out


def install_tree(root, version, key=KEY):
    (root / "app/shell/workbench").mkdir(parents=True)
    (root / "app/VERSION").write_text(version + "\n")
    (root / "app/shell/workbench/update-check.js").write_text(
        "\"use strict\";\n" + (f'  const PUBLIC_KEY = "{key.hex()}";\n' if key else '  const PUBLIC_KEY = "";\n'))


def raises(fn, fragment, what):
    try:
        fn()
    except su.UpdateError as error:
        assert fragment in str(error), (what, str(error))
        return
    raise AssertionError(what + ": no error")


def test_ed25519():
    assert su.verify(b"", unhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
                     unhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"))
    assert su.verify(unhex("72"), unhex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
                     unhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"))
    assert su.verify(unhex("af82"), unhex("6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
                     unhex("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025"))
    abc = hashlib.sha512(b"abc").digest()
    good = unhex("dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704")
    assert su.verify(abc, good, unhex("ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf"))
    assert not su.verify(abc[:-1], good, unhex("ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf"))
    assert KEY.hex() == "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
    assert sign(RELEASE, b"").hex().startswith("e5564300c360ac72")
    assert not su.verify(b"x", sign(RELEASE, b"x")[:63], KEY) and not su.verify(b"x", bytes(64), KEY)
    # RFC 8032, non-canonical S, R and A, the eight small-order points as key and as R, small-order keys refused, mixed order.
    vectors = json.loads((RELEASE_FIXTURES / "ed25519-vectors.json").read_text())["vectors"]
    assert len(vectors) > 60
    for v in vectors:
        assert su.verify(unhex(v["msg"]), unhex(v["sig"]), unhex(v["pub"])) is v["expect"], v["name"]


def test_offer():
    package = deb("0.9.0")
    m = manifest("0.9.0", asset("windows", "Waffle-0.9.0-windows.zip", b"zip"), asset("linux", "waffle-eda_0.9.0_all.deb", package))
    offer = su.verify_offer(m, signed(m), KEY, "0.8.5")
    assert offer == {"version": "0.9.0", "name": "waffle-eda_0.9.0_all.deb", "size": len(package), "sha256": hashlib.sha256(package).hexdigest()}
    assert su.verify_offer(m, signed(m) + "\n", KEY, "0.8.5") == offer, "the .sig file's trailing newline is allowed"
    tampered = m.replace(b"0.9.0_all", b"0.9.1_all")
    raises(lambda: su.verify_offer(tampered, signed(m), KEY, "0.8.5"), "signature is not valid", "tampered manifest")
    raises(lambda: su.verify_offer(m, None, KEY, "0.8.5"), "signature is not valid", "missing signature")
    raises(lambda: su.verify_offer(m, "!!", KEY, "0.8.5"), "signature is not valid", "garbled signature")
    raises(lambda: su.verify_offer(m, signed(m)[:40] + "\n" + signed(m)[40:], KEY, "0.8.5"), "signature is not valid", "wrapped signature")
    raises(lambda: su.verify_offer(m, signed(m).rstrip("="), KEY, "0.8.5"), "signature is not valid", "unpadded signature")
    raises(lambda: su.verify_offer(m, signed(m, OTHER), KEY, "0.8.5"), "signature is not valid", "another key")
    identity = bytes([1]) + bytes(31)
    raises(lambda: su.verify_offer(m, base64.b64encode(identity + bytes(32)).decode(), identity, "0.8.5"), "signature is not valid",
           "a small-order key verifies nothing")
    raises(lambda: su.verify_offer(m, signed(m), KEY, "0.9.0"), "already installed", "same version")
    raises(lambda: su.verify_offer(m, signed(m), KEY, "0.10.0"), "older than this Waffle", "downgrade, numerically")
    windows_only = manifest("0.9.0", asset("windows", "Waffle-0.9.0-windows.zip", package))
    raises(lambda: su.verify_offer(windows_only, signed(windows_only), KEY, "0.8.5"), "no single Debian package", "no .deb")
    relabelled = manifest("0.9.0", asset("windows", "waffle-eda_0.9.0_all.deb", package))
    raises(lambda: su.verify_offer(relabelled, signed(relabelled), KEY, "0.8.5"), "no single Debian package", "the .deb labelled for another platform")
    twice = manifest("0.9.0", asset("linux", "waffle-eda_0.9.0_all.deb", package), asset("linux", "waffle-eda_0.9.0_all.deb", b"x"))
    raises(lambda: su.verify_offer(twice, signed(twice), KEY, "0.8.5"), "no single Debian package", "two assets with the package's name")
    beta = manifest("0.9.0-beta", asset("linux", "waffle-eda_0.9.0-beta_all.deb", package))
    raises(lambda: su.verify_offer(beta, signed(beta), KEY, "0.8.5"), "not usable", "non-numeric version")
    whole = json.loads(m)
    whole["assets"][1]["size"] = float(len(package))
    as_float = json.dumps(whole).encode()
    assert type(su.verify_offer(as_float, signed(as_float), KEY, "0.8.5")["size"]) is int, "a size written as 5.0 is the integer 5"
    su.check_package(offer, package)
    raises(lambda: su.check_package(offer, package[:-1]), "wrong size", "truncated download")
    raises(lambda: su.check_package(offer, package[:-1] + b"x"), "signed checksum", "wrong hash")
    # The .sig and manifest rules the page and the Windows host apply identically.
    rules = json.loads((RELEASE_FIXTURES / "manifest-rules.json").read_text())
    for case in rules["downloads"]:
        assert su.release_url("o/r", case["url"], case["redirect"]) is case["ok"], case["url"]
    for case in rules["signatures"]:
        assert (su.signature_bytes(case["text"]) is not None) is case["ok"], "signature rule: " + case["name"]
    for case in rules["manifests"]:
        try:
            su.parse_manifest(base64.b64decode(case["base64"]))
            accepted = True
        except su.UpdateError:
            accepted = False
        assert accepted is case["ok"], "manifest rule: " + case["name"]
    # At most 512 KiB, as the page and the Windows host.
    small = manifest("0.9.0", asset("linux", "waffle-eda_0.9.0_all.deb", package))
    assert su.parse_manifest(small.ljust(su.MAX_MANIFEST))["app"] == "0.9.0", "a manifest of 512 KiB is read"
    raises(lambda: su.parse_manifest(small.ljust(su.MAX_MANIFEST + 1)), "not usable", "a manifest one byte over 512 KiB")
    big = small.ljust(su.MAX_MANIFEST + 1)
    raises(lambda: su.verify_offer(big, signed(big), KEY, "0.8.5"), "not usable", "a signed manifest over 512 KiB")
    assert su.package_name("0.9.0") == "waffle-eda_0.9.0_all.deb" and su.package_name("0.9.0-beta") is None and su.package_name(None) is None
    with tempfile.TemporaryDirectory() as folder:
        install_tree(Path(folder), "0.8.5", key=None)
        raises(lambda: su.public_key(folder), "no release signing key", "a build without a key")
        script = Path(folder) / "app/shell/workbench/update-check.js"
        for line, readable, what in ((f'  const PUBLIC_KEY = "{KEY.hex()}";', True, "the exact key line"),
                                     (f'  const PUBLIC_KEY = "{KEY.hex().upper()}";', False, "upper-case key hex"),
                                     (f'  const PUBLIC_KEY = "{KEY.hex()}"; // release key', False, "a comment after the key")):
            script.write_text('"use strict";\n' + line + "\n")
            try:
                read = su.public_key(folder) == KEY
            except su.UpdateError:
                read = False
            assert read is readable, "key line: " + what


def test_download():
    from unittest.mock import patch
    from urllib.response import addinfourl

    url = "https://github.com/o/r/releases/latest/download/waffle-release.json"
    cdn = "https://release-assets.githubusercontent.com/file"
    replies = []

    def respond(handler, request):
        expected, code, headers, data = replies.pop(0)
        assert request.full_url == expected
        response = addinfourl(io.BytesIO(data), headers, expected, code)
        response.msg = "fixture"
        return response

    with tempfile.TemporaryDirectory() as folder, patch("urllib.request.HTTPSHandler.https_open", respond):
        install_tree(Path(folder), "0.8.5")
        def read(limit):
            return su.read_update_file(folder, {"url": url, "limit": limit})

        raises(lambda: read(3), "Invalid release", "no repository")
        (Path(folder) / "app/shell/workbench/update-check.js").write_text('  const RELEASE_REPOSITORY = "o/r";\n')
        raises(lambda: read(True), "Invalid release", "boolean length")
        replies.extend([(url, 302, {"location": cdn}, b""), (cdn, 200, {}, b"abc")])
        assert read(3) == {"status": 200, "data": "YWJj"}
        replies.append((url, 200, {}, b"abcd"))
        assert read(3) == {"status": 200}, "count the bytes even without Content-Length"
        replies.append((url, 302, {"location": "https://example.org/x"}, b""))
        raises(lambda: read(3), "Unexpected release", "untrusted redirect")


def test_committed_key():
    """scripts/compat-guard.py checks a committed PUBLIC_KEY once: canonical and of prime order."""
    spec = importlib.util.spec_from_file_location("waffle_compat_guard", NATIVE.parent / "scripts/compat-guard.py")
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    problems = lambda key: guard.release_key_problems(f'"use strict";\n  const PUBLIC_KEY = "{key}";\n')
    assert problems("") == [] and problems(KEY.hex()) == [], "no key, or the RFC 8032 key"
    for key, what in (("01" + "00" * 31, "the identity"), ("9158312a9a8d6e3b34c891d6d61444f8b8211c5117ebad15bdb0bd68b07e0245", "a mixed-order key"),
                      ("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "an order-2 point"),
                      ("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "y = p, not canonical"),
                      ("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa", "an order-8 point")):
        assert problems(key) and "prime order" in problems(key)[0], what
    assert "exactly as" in guard.release_key_problems('  const PUBLIC_KEY = "AB";\n')[0]


def test_control_and_plan():
    for compress in ("gz", "xz"):
        fields = su.deb_control(deb("0.9.0", compress=compress))
        assert fields["Package"] == "waffle-eda" and fields["Version"] == "0.9.0" and fields["Depends"] == "python3, gir1.2-webkit2-4.1", fields
        assert fields["Description"] == "Waffle\nmulti-line"
    raises(lambda: su.deb_control(b"PK\3\4 not a deb"), "not a Debian package", "not a .deb")
    broken = deb("0.9.0").replace(b"control.tar.gz/", b"control.tar.xz/")
    raises(lambda: su.deb_control(broken), "not a Debian package", "a damaged control archive")
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder) / "waffle"
        install_tree(root, "0.8.5")
        tools = Path(folder) / "bin"
        tools.mkdir()
        for name in ("pkexec", "dpkg", "dpkg-query"):
            (tools / name).write_text("#!/bin/sh\n")
            (tools / name).chmod(0o755)
        package = deb("0.9.0")
        offer = {"version": "0.9.0", "name": "waffle-eda_0.9.0_all.deb", "size": len(package), "sha256": hashlib.sha256(package).hexdigest()}
        listed = lambda status="ii", version="0.8.5", depends="python3, gir1.2-webkit2-4.1": (
            lambda: subprocess.CompletedProcess([], 0, f"{status}\t{version}\t{depends}", ""))
        assert "not installed from the Debian package" in su.install_plan(root, offer, package, listed())
        assert "not installed from the Debian package" in su.system_plan(root, listed())[0]
        saved = su.INSTALLED, su.PKEXEC, su.DPKG, su.DPKG_QUERY, su.SEALING
        su.INSTALLED = root.resolve()
        try:
            su.DPKG, su.DPKG_QUERY = str(tools / "dpkg"), str(tools / "dpkg-query")
            for missing in ("PKEXEC", "DPKG", "DPKG_QUERY"):
                kept = getattr(su, missing)
                setattr(su, missing, str(tools / "missing"))
                assert "needs pkexec and dpkg" in su.install_plan(root, offer, package, listed()), missing
                assert "needs pkexec and dpkg" in su.Installer(root, None).capability()["reason"], "capability: " + missing
                setattr(su, missing, kept)
            su.PKEXEC = str(tools / "pkexec")
            su.SEALING = False
            assert "can't hand the update" in su.install_plan(root, offer, package, listed())
            assert "can't hand the update" in su.Installer(root, None).capability()["reason"]
            su.SEALING = True
            assert su.install_plan(root, offer, package, listed()) is None, "the installed .deb can install the new one"
            assert su.system_plan(root, listed()) == (None, "python3, gir1.2-webkit2-4.1")
            assert su.Installer(root, None, system=lambda r: su.system_plan(r, listed())).capability("0.9.0") == {
                "canInstall": True, "platform": "linux", "reason": None, "asset": "waffle-eda_0.9.0_all.deb"}, "the one download it installs"
            assert "doesn't match" in su.install_plan(root, offer, package, listed(status="rc"))
            assert "doesn't match" in su.Installer(root, None, system=lambda r: su.system_plan(r, listed(status="rc"))).capability()["reason"]
            assert "doesn't match" in su.install_plan(root, offer, package, listed(version="0.8.4"))
            assert "needs other system packages" in su.install_plan(root, offer, package, listed(depends="python3"))
            other = deb("0.9.0", package="something-else")
            raises(lambda: su.install_plan(root, offer, other, listed()), "not the waffle-eda 0.9.0 package", "another package")
            raises(lambda: su.install_plan(root, offer, deb("0.9.1"), listed()), "not the waffle-eda 0.9.0 package", "another version inside")
        finally:
            su.INSTALLED, su.PKEXEC, su.DPKG, su.DPKG_QUERY, su.SEALING = saved


def test_sealed_copy():
    if not hasattr(os, "memfd_create"):
        print("self_update: sealed copy skipped (needs Linux memfd)")
        return
    data = deb("0.9.0")
    offer = {"version": "0.9.0", "name": "waffle-eda_0.9.0_all.deb", "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    fd = su.sealed_copy(data, offer)
    try:
        for change in (lambda: os.pwrite(fd, b"x", 0), lambda: os.ftruncate(fd, 1), lambda: os.write(fd, b"more")):
            try:
                change()
            except PermissionError:
                continue
            raise AssertionError("the sealed copy changed")
        with open(f"/proc/{os.getpid()}/fd/{fd}", "rb") as path:
            assert path.read() == data, "dpkg reads exactly the checked bytes"
        assert su.install_command(fd) == ["/usr/bin/pkexec", "/usr/bin/dpkg", "--install", f"/proc/{os.getpid()}/fd/{fd}"]
    finally:
        os.close(fd)
    raises(lambda: su.sealed_copy(data[:-1] + b"x", offer), "signed checksum", "the copy is checked again")


def test_dpkg():
    """Exercise the actual /proc handoff. Only the package manager may roll back to an older build."""
    if not su.SEALING or not all(os.access(tool, os.X_OK) for tool in (su.DPKG, su.DPKG_QUERY)):
        print("self_update: package transaction skipped (needs Linux and dpkg)")
        return
    with tempfile.TemporaryDirectory() as folder:
        # Neither pkexec nor the system package database is used, even when CI runs as root.
        install = [su.DPKG, "--root=" + folder, "--force-not-root", "--install"]

        def version():
            output = subprocess.check_output([su.DPKG_QUERY, "--admindir=" + folder + "/var/lib/dpkg", "-W",
                                              "-f", "${db:Status-Abbrev} ${Version}", su.PACKAGE], text=True)
            status, installed = output.split()
            assert status == "ii", output
            return installed

        old = Path(folder) / "previous.deb"
        old.write_bytes(deb("0.8.7", depends=""))
        subprocess.run([*install, old], check=True, capture_output=True)
        before = version()
        assert before == "0.8.7"
        data = deb("0.9.0", depends="")
        m = manifest("0.9.0", asset("linux", su.package_name("0.9.0"), data))
        offer = su.verify_offer(m, signed(m), KEY, before)
        fd = su.sealed_copy(data, offer)
        try:
            assert su.install(fd, lambda cmd, **kw: subprocess.run([*install, cmd[-1]], **kw)) == "installed"
        finally:
            os.close(fd)
        assert version() == offer["version"]
        subprocess.run([*install, old], check=True, capture_output=True)
        assert version() == before


def test_install_codes():
    ran = []
    def run(code, stderr=""):
        def runner(command, **options):
            ran.append((command, options))
            return subprocess.CompletedProcess(command, code, "", stderr)
        return runner
    assert su.install(7, run(0)) == "installed"
    assert ran[0][0][:3] == [su.PKEXEC, su.DPKG, "--install"] and ran[0][0][3].endswith("/fd/7") and ran[0][1]["stdin"] == subprocess.DEVNULL
    assert su.install(7, run(126)) == "cancelled", "a dismissed polkit prompt is a cancel"
    raises(lambda: su.install(7, run(127)), "didn't get permission", "not authorized")
    raises(lambda: su.install(7, run(1, "dpkg: error: something\nlast line")), "could not install the update (dpkg: error: something last line)", "dpkg failed")
    raises(lambda: su.install(7, run(1, "")), "sudo dpkg --configure -a", "a failed dpkg says how to repair the package")


class FakeUi:
    """As waffle.py's UpdateUi: background work runs, then its callback runs later from the main loop."""
    def __init__(self, approve=True, saved=True):
        self.approve, self.saved, self.locks, self.restarted, self.asked, self.threads = approve, saved, [], 0, None, 0
        self.idle, self.escaped = [], []

    def confirm(self, version, done):
        self.asked = version
        done(self.approve)

    def save_all(self, done):
        done(self.saved)

    def lock(self, locked):
        self.locks.append(locked)

    def background(self, work, then):
        self.threads += 1
        self.idle.append((then, work()))

    def main_loop(self):
        """GLib logs an exception that escapes an idle callback and carries on; the page then waits forever."""
        while self.idle:
            then, result = self.idle.pop(0)
            try:
                then(result)
            except Exception as error:   # noqa: BLE001
                self.escaped.append(error)

    def restart(self):
        self.restarted += 1


def test_installer():
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        install_tree(root, "0.8.5")
        package = deb("0.9.0")
        m = manifest("0.9.0", asset("linux", "waffle-eda_0.9.0_all.deb", package))
        request = {"manifest": base64.b64encode(m).decode(), "signature": signed(m), "data": base64.b64encode(package).decode()}
        seals = []

        def seal(data, offer):
            seals.append(data)
            return os.open(os.devnull, os.O_RDONLY)

        def run_flow(ui, outcome="installed", plan=lambda *_: None, req=request, sealing=seal):
            answers = []
            su.Installer(root, ui, plan=plan, seal=sealing, run=lambda fd: outcome if isinstance(outcome, str) else outcome()).start(
                req, lambda value, error: answers.append((value, error)))
            ui.main_loop()
            assert not ui.escaped, ui.escaped
            return answers

        ui = FakeUi(approve=False)
        assert run_flow(ui) == [({"outcome": "cancelled"}, None)] and ui.asked == "0.9.0" and not seals, "Cancel at the question"
        ui = FakeUi(saved=False)
        assert run_flow(ui) == [({"outcome": "cancelled"}, None)] and not seals and not ui.locks, "Save All cancelled"
        ui = FakeUi()
        assert run_flow(ui, "cancelled") == [({"outcome": "cancelled"}, None)] and ui.locks == [True, False] and not ui.restarted, "polkit dismissed"

        def failed():
            raise su.UpdateError("The package manager could not install the update.")
        ui = FakeUi()
        assert run_flow(ui, failed) == [(None, "The package manager could not install the update.")] and ui.locks == [True, False], "dpkg failed"
        # Any other exception, on a thread or on the main thread, still unlocks the windows and answers once.
        def undecodable():
            b"\xff".decode("utf-8")
        ui = FakeUi()
        answers = run_flow(ui, undecodable)
        assert len(answers) == 1 and "couldn't install the update" in answers[0][1] and ui.locks == [True, False] and not su.Installer.busy, answers

        def broken_seal(data, offer):
            raise MemoryError("no memory for the sealed copy")
        ui = FakeUi()
        answers = run_flow(ui, sealing=broken_seal)
        assert len(answers) == 1 and answers[0][0] is None and ui.locks == [True, False] and not su.Installer.busy, answers

        class FailingQuestion(FakeUi):
            def confirm(self, version, done):
                raise RuntimeError("no display")
        answers = run_flow(FailingQuestion())
        assert len(answers) == 1 and "no display" in answers[0][1] and not su.Installer.busy, answers
        ui = FakeUi()
        assert run_flow(ui, plan=lambda *_: "Download it instead.") == [({"outcome": "download", "reason": "Download it instead."}, None)] and ui.asked is None
        ui = FakeUi()
        assert run_flow(ui) == [({"outcome": "restarting"}, None)] and ui.locks == [True] and ui.restarted == 1 and seals[-1] == package, "installed"
        assert ui.threads == 2, "the checks and dpkg both run off the main thread"
        assert su.Installer.busy, "Waffle is quitting: a second click installs nothing"
        assert run_flow(FakeUi()) == [(None, "Waffle is already installing an update.")]
        su.Installer.busy = False

        class FailingRestart(FakeUi):
            def restart(self):
                raise OSError("no python")
        ui = FailingRestart()
        assert run_flow(ui) == [({"outcome": "restarting"}, None)] and ui.locks == [True, False] and not su.Installer.busy, \
            "a relaunch that fails unlocks the windows; the new version starts next time"

        def refused(req, fragment, what):
            answers = run_flow(FakeUi(), req=req)
            assert len(answers) == 1 and answers[0][0] is None and fragment in answers[0][1] and not su.Installer.busy, (what, answers)
        refused(dict(request, data=base64.b64encode(package[:-1]).decode()), "wrong size", "truncated download through the flow")
        refused(dict(request, signature=signed(m, OTHER)), "signature is not valid", "wrong key through the flow")
        refused(dict(request, data="not base64!"), "not valid", "garbled data")
        refused(dict(request, data=request["data"][:8] + "!" + request["data"][8:]), "not valid", "base64 with a character outside its alphabet")
        refused(dict(request, manifest="A" * ((su.MAX_MANIFEST + 2) // 3 * 4 + 4)), "not valid", "a manifest longer than any the host reads")
        capability = su.Installer(root, None).capability()
        assert capability == {"canInstall": False, "platform": "linux", "asset": None,
                              "reason": "This copy of Waffle was not installed from the Debian package. Download the update and install it yourself."}


def test_question():
    """waffle.py's native question (Install Update, conflict choices, external programs and tools): Cancel is the default."""
    spec = importlib.util.spec_from_file_location("waffle_linux_question", NATIVE / "linux" / "waffle.py")
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)
    made = []

    class Dialog:
        def __init__(self, **options):
            self.options, self.buttons, self.default, self.destroyed = options, None, None, False
            made.append(self)
        def format_secondary_text(self, text): self.detail = text
        def add_buttons(self, *buttons): self.buttons = buttons
        def set_default_response(self, response): self.default = response
        def run(self): return self.default    # Enter
        def destroy(self): self.destroyed = True

    class Gtk:
        MessageDialog = Dialog
        class MessageType:
            QUESTION = "question"
        class ResponseType:
            CANCEL, YES = "cancel", "yes"
    assert host.question(Gtk, None, "Restart Waffle to install Waffle 0.9.0?", "detail", "Restart") is False, "Enter at the question cancels"
    assert made[0].default == Gtk.ResponseType.CANCEL and made[0].buttons == ("Cancel", "cancel", "Restart", "yes") and made[0].destroyed


def test_relaunch():
    started = []
    su.relaunch("/usr/bin/python3", popen=lambda args, **options: started.append((args, options)))
    args, options = started[0]
    assert args[:3] == ["/usr/bin/python3", "-I", "-c"] and args[4:] == [str(os.getpid()), su.LAUNCHER] and options["start_new_session"]
    with tempfile.TemporaryDirectory() as folder:
        marker = Path(folder) / "started"
        target = Path(folder) / "waffle"
        target.write_text(f"#!/bin/sh\necho started > '{marker}'\n")
        target.chmod(0o755)
        gone = subprocess.Popen([sys.executable, "-c", "pass"])
        gone.wait()
        subprocess.run([sys.executable, "-I", "-c", su.RELAUNCH, str(gone.pid), str(target)], timeout=30, check=True)
        assert marker.read_text().strip() == "started", "the relaunch starts the new version once the old process is gone"


for test in (test_ed25519, test_offer, test_download, test_committed_key, test_control_and_plan, test_sealed_copy, test_dpkg,
             test_install_codes, test_installer, test_question, test_relaunch):
    test()
print("self_update: ok")
