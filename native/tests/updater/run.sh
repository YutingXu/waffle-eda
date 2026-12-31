#!/bin/sh
# Install update on macOS (native/macos/Updater.swift) with real universal Mach-O signatures. The two throwaway
# self-signed identities live in a scratch keychain that is deleted at the end; `security` and `codesign` run with
# HOME in the scratch folder, so the keychain never joins the user's search list.
#
#   sh native/tests/updater/run.sh
#   sh native/tests/updater/run.sh --host [universal-harness.app]
# The latter runs a quit at the question, the WebKit install and rollback in a logged-in GUI session. Without a bundle it builds its own.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/waffle-updater-test.XXXXXX")
home="$work/home"
keychain="$work/signing.keychain-db"
volume="$work/read-only" fat="$work/fat"
mkdir -p "$home"
sec() { HOME="$home" security "$@"; }
cleanup() {
    for v in "$volume" "$fat"; do if [ -d "$v" ]; then hdiutil detach -quiet -force "$v" >/dev/null 2>&1 || true; fi; done
    if [ -f "$keychain" ]; then sec delete-keychain "$keychain" >/dev/null 2>&1 || true; fi
    chmod -R u+w "$work" 2>/dev/null || true
    rm -rf "$work"
}
trap cleanup EXIT
umask 077

# A runner's PATH may have only Apple's LibreSSL. Use the manifest verifier's Ed25519 probe.
manifest_script="$root/scripts/release-manifest.py"
WAFFLE_OPENSSL=$(python3 -I -B -c 'import runpy, sys; print(runpy.run_path(sys.argv[1])["openssl_command"]())' "$manifest_script")
export WAFFLE_OPENSSL

# Bundles: NAME VERSION [C source]
bundle() {
    mkdir -p "$work/$1/Contents/MacOS" "$work/$1/Contents/Resources"
    python3 - "$work/$1/Contents/Info.plist" "$2" <<'PY'
import plistlib, sys
with open(sys.argv[1], "wb") as file:
    plistlib.dump({"CFBundleIdentifier": "org.waffle.editor", "CFBundleExecutable": "Waffle", "CFBundleShortVersionString": sys.argv[2],
                   "CFBundleVersion": "1", "CFBundlePackageType": "APPL"}, file)
PY
    TMPDIR="$work" xcrun clang -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 "${3:-$work/exit.c}" -o "$work/$1/Contents/MacOS/Waffle"
}
printf 'int main(void) { return 0; }\n' > "$work/exit.c"
# Started by the worker as the new version: reports ready, then stays until the worker removes the update folder.
cat > "$work/ready.c" <<'C'
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 3 || strcmp(argv[1], "--waffle-update-ready")) return 1;
    char parent[PATH_MAX], stage[PATH_MAX], marker[PATH_MAX];
    if (!realpath(argv[0], parent)) return 2;
    for (int i = 0; i < 4; ++i) *strrchr(parent, '/') = 0;
    snprintf(stage, sizeof(stage), "%s/%s", parent, argv[2]);
    snprintf(marker, sizeof(marker), "%s/ready", stage);
    FILE *file = fopen(marker, "w");
    if (!file) return 3;
    fprintf(file, "%d", getpid());
    fclose(file);
    for (int i = 0; i < 200 && !access(stage, F_OK); ++i) usleep(50000);
    return access(stage, F_OK) == 0 ? 4 : 0;
}
C

# A new version whose start fails: it reports so at once, then keeps running until it is stopped (SIGTERM).
cat > "$work/failing.c" <<'C'
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 3 || strcmp(argv[1], "--waffle-update-ready")) return 1;
    char parent[PATH_MAX], marker[PATH_MAX];
    if (!realpath(argv[0], parent)) return 2;
    for (int i = 0; i < 4; ++i) *strrchr(parent, '/') = 0;
    snprintf(marker, sizeof(marker), "%s/%s/ready", parent, argv[2]);
    FILE *file = fopen(marker, "w");
    if (!file) return 3;
    fputs("failed", file);
    fclose(file);
    sleep(100);
    return 0;
}
C

identity() {
    printf '%s\n' '[req]' 'distinguished_name=dn' 'x509_extensions=ext' 'prompt=no' '[dn]' "CN=$1" '[ext]' \
        'basicConstraints=critical,CA:false' 'keyUsage=critical,digitalSignature' 'extendedKeyUsage=critical,codeSigning' > "$work/$2.cnf"
    "$WAFFLE_OPENSSL" req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -keyout "$work/$2.key" -out "$work/$2.pem" -config "$work/$2.cnf" 2>/dev/null
    "$WAFFLE_OPENSSL" pkcs12 -export -inkey "$work/$2.key" -in "$work/$2.pem" -out "$work/$2.p12" -passout pass:fixture \
        -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1
    sec import "$work/$2.p12" -k "$keychain" -P fixture -T /usr/bin/codesign >/dev/null
    "$WAFFLE_OPENSSL" x509 -in "$work/$2.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr 'A-F' 'a-f'
}
sec create-keychain -p fixture "$keychain"
sec unlock-keychain -p fixture "$keychain"
leaf=$(identity "Waffle Updater Test" test)
other=$(identity "Waffle Updater Other" other)
sec set-key-partition-list -S apple-tool:,apple: -s -k fixture "$keychain" >/dev/null
sign() { HOME="$home" codesign --force --sign "$1" --keychain "$keychain" --timestamp=none --identifier org.waffle.editor "$work/$2"; }

# A throwaway Ed25519 key: the 32-byte seed and public key end their DER encodings.
"$WAFFLE_OPENSSL" genpkey -algorithm ed25519 -outform DER -out "$work/update-key.der"
tail -c 32 "$work/update-key.der" > "$work/update-seed"
public=$("$WAFFLE_OPENSSL" pkey -inform DER -in "$work/update-key.der" -pubout -outform DER | tail -c 32 | xxd -p -c 64)

if [ "${1:-}" = --host ]; then
    # Both the installed app and its replacement have the harness id, no document roles, private
    # preferences and ephemeral WebKit data. The stage is a sibling of the installed app, never /Applications.
    work=$(cd "$work" && pwd -P)
    export HARNESS_SUITE=update HARNESS_BACKGROUND=1 HARNESS_EPHEMERAL=1 HARNESS_WORK="$work/profile"
    export HARNESS_INSTALL="$work/installed" HARNESS_OUT="$work/build"
    installed="$HARNESS_INSTALL/WaffleHarness.app"
    if [ -n "${2:-}" ]; then
        # CI already built the universal harness. Only sign and swap our private copy.
        test "$(plutil -extract CFBundleIdentifier raw "$2/Contents/Info.plist")" = org.waffle.editor.harness
        ditto "$2" "$installed"
    else
        HARNESS_UPDATE_BUILD=1 "$root/native/tests/macos-harness/build.sh"
    fi
    candidate="$work/Waffle.app"
    feed="$work/waffle-release.json"
    archive="$work/Waffle-1.2.0-macOS.zip"
    sed -i '' "s/^  const PUBLIC_KEY = .*/  const PUBLIC_KEY = \"$public\";/" "$installed/Contents/Resources/app/shell/workbench/update-check.js"
    printf '%s\n' "$leaf" > "$installed/Contents/Resources/signing-leaf.txt"
    host_sign() {
        plutil -replace CFBundleShortVersionString -string "$2" "$1/Contents/Info.plist"
        HOME="$home" codesign --force --sign "Waffle Updater Test" --keychain "$keychain" --timestamp=none "$1"
    }
    host_sign "$installed" 1.1.0
    for scenario in quit rollback install; do
        ditto "$installed" "$candidate"
        if [ "$scenario" = rollback ]; then
            # An incomplete launch: the start dialog appears without a workbench. The real
            # updateReady failure in Desktop should make the worker restore and reopen 1.1.0.
            echo '<!doctype html><dialog open class="sp-dialog">Failed workbench</dialog>' > "$candidate/Contents/Resources/app/index.html"
        fi
        host_sign "$candidate" 1.2.0
        ditto -c -k --keepParent --norsrc --noextattr --noqtn --noacl "$candidate" "$archive"
        python3 -B "$manifest_script" build --version 1.2.0 --out "$feed" \
            --url-base https://github.com/example/fixture/releases/download/v1.2.0 "$archive"
        # Sign with the disposable DER fixture above. The release signer stays off CI.
        "$WAFFLE_OPENSSL" pkeyutl -sign -inkey "$work/update-key.der" -keyform DER -rawin -in "$feed" -out "$work/fixture.sig"
        "$WAFFLE_OPENSSL" base64 -A -in "$work/fixture.sig" -out "$feed.sig"
        python3 -B "$manifest_script" verify --public "$public" "$feed"
        rm -f "$work/result"
        HARNESS_UPDATE="$scenario" timeout 150 "$installed/Contents/MacOS/Waffle"
        for i in $(seq 1 150); do [ ! -f "$work/result" ] || break; sleep 1; done
        cat "$work/result"
        grep -qx "PASS  $scenario" "$work/result"
        codesign --verify --strict --deep "$installed"
        rm -rf "$candidate" "$archive"
    done
    exit 0
fi

bundle New.app 1.2.0
bundle Ready.app 1.2.0 "$work/ready.c"
bundle Failing.app 1.2.0 "$work/failing.c"
bundle Installed.app 1.1.0
# The installed build's own pins: its page's key line and its signing leaf.
mkdir -p "$work/Installed.app/Contents/Resources/app/shell/workbench"
printf '  const PUBLIC_KEY = "%s";\n' "$public" > "$work/Installed.app/Contents/Resources/app/shell/workbench/update-check.js"
printf '%s\n' "$leaf" > "$work/Installed.app/Contents/Resources/signing-leaf.txt"
ditto "$work/New.app" "$work/AdHoc.app"
ditto "$work/New.app" "$work/Other.app"
ditto "$work/New.app" "$work/OtherRequirement.app"
ditto "$work/Installed.app" "$work/Unsigned.app"
sign "Waffle Updater Test" New.app
sign "Waffle Updater Test" Ready.app
sign "Waffle Updater Test" Failing.app
sign "Waffle Updater Test" Installed.app
sign "Waffle Updater Other" Other.app
sign - AdHoc.app
HOME="$home" codesign --force --sign "Waffle Updater Test" --keychain "$keychain" --timestamp=none --identifier org.waffle.editor \
    -r="designated => identifier \"org.waffle.editor\" and certificate leaf = H\"$leaf\" and identifier \"org.waffle.editor\"" \
    "$work/OtherRequirement.app"
# As scripts/build-dmg.sh packs Waffle-<version>-macOS.zip.
for app in New Other AdHoc; do
    mkdir "$work/zip-$app" && ditto "$work/$app.app" "$work/zip-$app/Waffle.app"
    ditto -c -k --keepParent --norsrc --noextattr --noqtn --noacl "$work/zip-$app/Waffle.app" "$work/$app.zip"
done
# The installed copy on a read-only volume.
mkdir "$work/volume" && ditto "$work/Installed.app" "$work/volume/Waffle.app"
hdiutil create -quiet -srcfolder "$work/volume" -format UDZO "$work/volume.dmg"
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$volume" "$work/volume.dmg"
# The installed copy on a writable volume that can't swap two folders in one rename (FAT).
hdiutil create -quiet -size 20m -fs MS-DOS -volname WAFFLEFAT "$work/fat.dmg"
hdiutil attach -quiet -nobrowse -mountpoint "$fat" "$work/fat.dmg"
ditto "$work/Installed.app" "$fat/Waffle.app"

xcrun swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" -module-cache-path "$work/module-cache" \
    "$root/native/macos/Updater.swift" "$root/native/tests/updater/tests.swift" -o "$work/tests"
"$work/tests" "$work" "$leaf" "$other" "$root"
