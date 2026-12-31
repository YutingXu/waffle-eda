"""Run by update-check.cjs. Use only disposable keys, including under CI."""
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("release_manifest", ROOT / "scripts/release-manifest.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class SigningTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.key = str(Path(temp.name) / "test.pem")
        self.manifest = str(Path(temp.name) / "example.json")
        shutil.copyfile(ROOT / "tests/fixtures/compat/release/atrium-release.json", self.manifest)
        self.signature = Path(self.manifest + ".sig")
        env = patch.dict(os.environ, CI="", GITHUB_ACTIONS="", WAFFLE_UPDATE_KEY=self.key)
        env.start()
        self.addCleanup(env.stop)
        prompt = patch.object(release.getpass, "getpass", return_value="disposable test passphrase")
        self.prompt = prompt.start()
        self.addCleanup(prompt.stop)

    def test_ci_refuses_private_operations(self):
        for marker in ("GITHUB_ACTIONS", "CI"):
            with patch.dict(os.environ, {marker: "true"}):
                for args in (["keygen", self.key], ["sign", self.manifest]):
                    with self.assertRaisesRegex(SystemExit, "off CI"):
                        release.main(args)
        self.prompt.assert_not_called()
        self.assertFalse(Path(self.key).exists())

    def test_keygen(self):
        with self.assertRaisesRegex(SystemExit, "outside this checkout"):
            release.main(["keygen", str(ROOT / "test.pem")])
        self.prompt.side_effect = [release.getpass.GetPassWarning(), "", "one", "two"]
        for message in ("hidden input", "nonempty", "did not match"):
            with self.assertRaisesRegex(SystemExit, message):
                release.main(["keygen", self.key])
        self.assertFalse(Path(self.key).exists())

        # Check the mode before the first write, even without OpenSSL on this platform.
        self.prompt.side_effect = None
        original = os.fdopen

        def checked(fd, mode):
            if os.name == "posix":
                self.assertEqual(os.fstat(fd).st_mode & 0o777, 0o600)
            return original(fd, mode)

        mask = os.umask(0)
        try:
            with patch.object(os, "fdopen", checked), patch.object(release, "openssl", return_value=release.ENCRYPTED_PEM), \
                    patch.object(release, "public_hex", return_value="00" * 32):
                release.main(["keygen", self.key])
        finally:
            os.umask(mask)
        with self.assertRaisesRegex(SystemExit, "exists"):
            release.main(["keygen", self.key])

    def test_sign_verify(self):
        try:
            release.openssl_command()
        except SystemExit as error:
            self.skipTest(str(error))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            release.main(["keygen", self.key])
        public = output.getvalue().split()[-1]
        key = Path(self.key)
        self.assertTrue(key.read_bytes().startswith(b"-----BEGIN ENCRYPTED PRIVATE KEY-----"))
        params = release.openssl("asn1parse", "-in", self.key)
        self.assertIn(b"PBKDF2", params)
        self.assertRegex(params, rb"INTEGER\s*:0*F4240\b")  # 1,000,000 iterations, as in docs/ci.md.
        if os.name == "posix":
            self.signature.symlink_to(key)
            with self.assertRaisesRegex(SystemExit, "Unsafe signature"):
                release.main(["sign", self.manifest])
            self.signature.unlink()
            key.chmod(0o644)
            with self.assertRaisesRegex(SystemExit, "owner-only"):
                release.main(["sign", self.manifest])
            key.chmod(0o600)
        self.prompt.return_value = "wrong"
        with self.assertRaisesRegex(SystemExit, "OpenSSL failed"):
            release.main(["sign", self.manifest])
        self.assertFalse(self.signature.exists())
        self.prompt.return_value = "disposable test passphrase"
        release.main(["sign", self.manifest])
        with patch.dict(os.environ, CI="true"):
            self.assertEqual(release.main(["verify", "--public", public, self.manifest]), 0)

        # An old installation needs a signature made with the old key, even during handover.
        old = key.with_name("old.pem")
        with os.fdopen(os.open(old, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as pem:
            pem.write(release.openssl("genpkey", "-algorithm", "ed25519"))
        with contextlib.redirect_stderr(io.StringIO()) as warning:
            release.main(["sign", "--key", str(old), self.manifest])
        self.assertIn("unencrypted", warning.getvalue())
        self.assertIn("pins another public key", warning.getvalue())
        self.assertEqual(release.main(["verify", "--public", public, self.manifest]), 1)
        self.assertEqual(release.main(["verify", "--public", release.public_hex(old, b"\n"), self.manifest]), 0)


if __name__ == "__main__":
    unittest.main()
