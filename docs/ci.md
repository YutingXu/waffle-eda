# Continuous integration and release builds

Waffle EDA's CI splits work between **GitHub-hosted** standard runners and optional **self-hosted**
hardware runners:

- **GitHub-hosted** (`ubuntu-24.04`, `macos-15`, `xcode-27`, `windows-latest`): static checks, Rust/WebAssembly
  kernels, JavaScript/Node/MCP suites, format equivalency, Altium fidelity, WebKitGTK and `.deb`
  packaging, headless browser suites, five-minute editing suite, native macOS/Windows builds, and
  all release packaging jobs. These run on every push to `main` and every pull request (including
  forks).
- **Self-hosted** (`[self-hosted, macOS, ARM64, atrium]` and `[self-hosted, Windows, X64, atrium]`):
  hardware- and desktop-dependent checks only — macOS WKWebView interactive harness, hardware GPU
  pixel/lifecycle tests, frame-budget benchmarks, hardware-cohort performance tracking
  (`performance.yml`), and unlocked Windows WebView2 timing/title-bar/preview qualification.
  Automatic runs are opt-in via repository variables (`MACOS_RUNNER=true`, `WINDOWS_RUNNER=true`),
  and manual `workflow_dispatch` runs can target them directly. See [Security](#security) before
  registering any self-hosted runner on a public repository.

The workflows call repository scripts, so CI and a local run do the same thing.

| What | Where |
|---|---|
| CI on push to `main`, pull requests and manual runs | `.github/workflows/ci.yml` |
| Release builds on `v*` tags and manual runs | `.github/workflows/release.yml` |
| macOS steps (also run locally) | `scripts/ci-local.sh [jsc equiv rust mcp static swift windows harness click perf gpu]` (`e2e` aliases `equiv`) |
| Linux steps (GitHub-hosted direct mode and local containers) | `scripts/ci/setup-linux-hosted.sh`, `scripts/ci/linux-steps.sh`, `scripts/ci-linux.sh [images rust node mcp static native webkitgtk deb browser soak]` |
| Linux CI images (local container runs) | `scripts/ci/linux.Dockerfile`, `install-node.sh`, `package.json` + `package-lock.json` |
| Rust/WebAssembly kernels (`engine/`, `app/engine-core.js`) | `scripts/build-engine.py --check`; toolchain `engine/rust-toolchain.toml`, `scripts/ci/install-rust.sh` (macOS), `scripts/ci/setup-linux-hosted.sh` (hosted Linux), `rust` image stage (local `scripts/ci-linux.sh`) |
| Known test failures (one list for every runner) | `tests/known-failures.txt`, checked by `scripts/ci/check-results.py` |
| WebKitGTK UI probes (the Linux counterpart of the macOS harness's `ui.sh`) | `native/tests/linux-harness/ui.py` |
| The GTK app after its web process ends or hangs | `native/tests/linux-harness/restart.py` |
| Mouse thumb buttons in the real Linux host | `native/tests/linux-harness/thumb-buttons.py` |
| Installed Debian package UI and native bridge probes | `native/tests/linux-harness/package.py` |
| Registering and removing runners | `scripts/runners/` and its `README.md` |

## Build the developer preview locally

On macOS with Xcode, Python 3.9 or later and the pinned Rust toolchain, run `scripts/release-preview.sh` from the tested commit. The command generates the runtime assets from a clean Git archive. The command stages the universal app, disk image, macOS ZIP, Windows portable ZIP, and Debian package in a temporary directory. It uses the pinned .NET SDK for the Windows cross-build, or the SDK selected by `DOTNET`. Pass `--repository OWNER/REPO` to set the release feed that Help › Check for updates… reads (`scripts/release-manifest.py configure`) and to write the unsigned `waffle-release.json` for it; without it the packages cannot check for updates.

The command checks the packages before moving the complete set to `dist/preview-<version>`. The macOS ZIP must hold exactly the disk image's signed app. Pass a path to use a different new or empty folder. `SHA256SUMS` covers the downloadable packages, the manifest and the accompanying release notes. The macOS package uses ad hoc signing unless `WAFFLE_SIGN_IDENTITY` selects the stable identity (below). This command runs locally.

The package version comes from `app/VERSION`. When updating it, update the browser and native metadata mirrors and run `python3 scripts/release-version.py --check`. About and the disk image’s Read Me First show the full release name. For Coconut, `--name` returns `Coconut`, `--flavour` selects Coconut artwork and `--notes` selects the formal release notes.

## Stable macOS signing identity

Ad hoc signing makes the app's identity the hash of that exact build. macOS then treats every release as a new app: an earlier **Open Anyway** approval and granted permissions do not carry over. Release builds can instead sign with one self-signed certificate, so each release has the same designated requirement: `identifier "org.waffle.editor" and certificate leaf = H"<SHA-1>"`. The certificate's public SHA-1 is in `native/macos/signing-leaf.txt`, and the build fails if a signature carries another one.

- Create the identity once on the build Mac with `scripts/create-signing-identity.sh`. It writes its own keychain, a password-protected backup `.p12` in `~/Documents`, and both passwords in `~/Library/Application Support/waffle-release-signing`. Move the backup and its password to safe storage. Nothing goes into the checkout.
- Build with `WAFFLE_SIGN_IDENTITY="Waffle EDA" scripts/release-preview.sh`. Without the variable, builds stay ad hoc. Each app carries its certificate's SHA-1 as `Resources/signing-leaf.txt`, and Install update on macOS accepts only a new app signed with that certificate, so an ad hoc build offers Download instead.
- The certificate is not from Apple, so a browser download is still unnotarised and asks for **Open Anyway** on first launch. Developer ID signing and notarisation (`ATRIUM_SIGN_IDENTITY`, `ATRIUM_NOTARY_PROFILE`) would remove that prompt, but `build-dmg.sh` refuses them for now: they re-sign the app with a certificate other than the one it pins for Install update.
- Replacing the certificate changes the app's identity. Plan a [separate macOS handover](#rotate-the-update-key) before changing `signing-leaf.txt`.

## Release files for Install update

The desktop hosts fetch release files from the configured GitHub repository because the webviews cannot read GitHub's download redirects. The hosts check each redirect and limit each response to the size requested by the page. The page and installer each verify the manifest signature and package checksum.

Help › Check for updates… reads the latest release's `waffle-release.json` and its signature, and Install update downloads the package for the platform it runs on. So each release carries, beside the packages:

- `Waffle-<version>-macOS.zip`, which `scripts/build-dmg.sh` packs from the disk image's signed app;
- `waffle-release.json`, which lists the macOS ZIP, the Windows ZIP and the Debian package with their sizes and SHA-256;
- `waffle-release.json.sig`, its Ed25519 signature, made in a separate step with the update signing key. The preview build never reads the key.

On the trusted build Mac, run `WAFFLE_SIGN_IDENTITY="Waffle EDA" scripts/release-preview.sh --repository OWNER/REPO`. Transfer the release files as data to the [isolated signing account](#protect-the-update-key). Use a fresh, private staging directory. Check the version, repository, URLs, sizes and SHA-256 in the manifest against the approved build. Run only reviewed scripts from a trusted checkout.

From that checkout, with `manifest` set to the staged `waffle-release.json` path, run

```sh
python3 scripts/release-manifest.py sign --key "$HOME/.waffle-signing/update.pem" "$manifest" &&
python3 scripts/release-manifest.py verify "$manifest"
```

Stop on any failure. Check the printed public key against the installed release's pin. `verify` defaults to `PUBLIC_KEY` in this checkout's `app/shell/workbench/update-check.js`. Use the explicit old pin [during rotation](#rotate-the-update-key). Return only the signature to the publishing machine and verify again against the exact manifest to upload.

Upload to the release tagged `v<version>` in that repository: the disk image and its `.sha256`, the macOS ZIP, the Windows ZIP, the Debian package, `Release-Notes.md` and `SHA256SUMS`, then `waffle-release.json` and `waffle-release.json.sig` last, so the feed never names a file that isn't there yet.

### Rehearse Install update

Before shipping the first build with Install update, rehearse one install and one rollback on each platform. Use a disposable environment and disposable projects for every check. Both preview versions must include the installer and pin the same test key. Use a separate test feed, sign each manifest with that key and keep production signing material out of the rehearsal. On macOS, sign both apps with the same test certificate and pin its leaf in both builds.

1. In the older preview, open a saved test project. Change the symbol’s **Name** in a Symbol editor tab and leave the field without saving. Choose **Install update** in that same window. Check that the refusal names the edited symbol, the tab keeps the edit and the project stays clean.
2. On macOS only, leave that draft open and try the update from another window. Confirm the restart. Check that Waffle names the symbol and its window, keeps the edit and returns control to both windows.
3. Discard the tab edit, try the update again and cancel the restart. Confirm the installed version is unchanged.
4. On macOS and Windows, first offer a test package that fails to report ready. Confirm the older preview reopens and explains the rollback. Then offer the working package.
5. On each platform, install the working preview from the Start screen. Check the new version in About and compare the saved project files. On Linux, [restore the previous package](upgrading.md#rolling-back) with the package manager.

Record the OS, package hashes, versions before and after, any refusal or recovery message and the reason for each skipped check.

| Platform | Automated coverage | Check on the release platform |
| --- | --- | --- |
| macOS | `sh native/tests/updater/run.sh` exercises worker swaps with short waits. Add `--host` in a logged-in session for the signed WebKit install, rollback, restart lock and a quit while the restart question is up. | Try a translocated copy and an Applications folder the account cannot write. Both should offer Download. Leave a test editor running through the initial quit timeout and the worker's additional ten minutes. Check the alert and unchanged installation, then force quit the editor and open Waffle with the alert still up. |
| Windows portable ZIP | `dotnet run --project native/windows/tests -c Release` exercises the shared core. | Run the packaged application on Windows with Smart App Control enabled. Record any prompt or block and check recovery, retained settings and WebView2 data. |
| Linux Debian package | `python3 -B native/tests/self_update.py` on Linux with dpkg checks the sealed package and a private package database. | Use a desktop session with polkit. Dismiss the prompt once, then authorise the install. Check the installed version with `dpkg-query -W waffle-eda` after install and rollback. |

### Protect the update key

Neither the update key nor where it is kept is final. For now, use a passphrase-encrypted Ed25519 file on a dedicated signing account. Keep the signer off CI. Before provisioning and before each release, check repository and organisation runner registrations and local services, including launch agents. No runner should use the signing account, share its files or run on the signing machine. Keep PR code, builds, workflows, Actions secrets and shared backups away from the key. [GitHub warns that untrusted jobs can persist on self-hosted runners](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners). `keygen` and `sign` refuse nonempty `CI` or `GITHUB_ACTIONS` to catch accidental use. A job with account access can bypass that check.

Use a trusted OpenSSL 3 or later with Ed25519. The script checks `PATH`, then Homebrew, or uses `WAFFLE_OPENSSL` when set. For the conversion below, set `WAFFLE_OPENSSL` to the absolute path of that executable. The macOS system LibreSSL cannot sign these manifests. Use a unique, randomly generated passphrase, entered only at the hidden prompt. `--key` and `WAFFLE_UPDATE_KEY` take a **file path**. Keep the key outside checkouts and synced folders, in a private directory (0700) with owner-only file access (0600). The script doesn't check ACLs: on macOS, `ls -lde` on the directory and `ls -le` on the file should show no entries.

**Make a key.** Run `mkdir -m 700 "$HOME/.waffle-signing"`, then `python3 scripts/release-manifest.py keygen "$HOME/.waffle-signing/update.pem"`, and record the public key it prints.

**Encrypt an existing key without changing the pin.** If exposure is suspected, follow the incident steps below. Otherwise, on the isolated signer, set `old` to the existing file path. This uses [OpenSSL PKCS#8 conversion](https://docs.openssl.org/3.0/man1/openssl-pkcs8/#examples), which asks for the new passphrase twice, then once more to read the result back. It worked only if the last line starts with `Converted.` After a failure the original is untouched and the new directory is gone. A directory that already exists stops the block: find out what it holds first.

```sh
(
  set -euC
  umask 077
  dir="$HOME/.waffle-signing"
  test -r "$old"
  "$WAFFLE_OPENSSL" version
  mkdir "$dir"
  trap 'rm -f "$dir/update.pem" "$dir/old.pub" "$dir/current.pub"; rmdir "$dir"' EXIT
  trap 'exit 1' INT
  "$WAFFLE_OPENSSL" pkcs8 -topk8 -v2 aes-256-cbc -iter 1000000 -in "$old" > "$dir/update.pem"
  "$WAFFLE_OPENSSL" pkey -in "$old" -pubout -outform DER > "$dir/old.pub"
  "$WAFFLE_OPENSSL" pkey -in "$dir/update.pem" -pubout -outform DER > "$dir/current.pub"
  cmp "$dir/old.pub" "$dir/current.pub"
  trap - EXIT
  echo "Converted. Public key: $(tail -c 32 "$dir/current.pub" | od -An -v -tx1 | tr -d ' \n')"
)
```

Compare the printed public key with the installed pin. Test signing a private copy of the last approved manifest, outside the release folder because `sign` replaces the `.sig` beside it, and check it with `verify --public` and the installed pin. Keep an encrypted offline backup with recovery access held separately. Have the designated backup custodian restore and repeat the test before retiring any original. Opening the file is not enough: a damaged one can accept the passphrase and sign as another key. Account for all old plaintext copies, including snapshots and backups. Legacy unencrypted PKCS#8 files trigger a warning during migration. Re-encryption cannot undo prior disclosure.

### Rotate the update key

A build reads the feed only when its `update-check.js` has both a `PUBLIC_KEY` and a `RELEASE_REPOSITORY`. Until such a build is published, change the pin in an ordinary release and skip these steps.

1. While the current key is trusted and available, set `old_pin` to the public pin of a verified installed build (the `PUBLIC_KEY` line of its `update-check.js`). Agree on the handover release, how long it remains latest and the recovery channel. Create the next key with `python3 scripts/release-manifest.py keygen "$HOME/.waffle-signing/next.pem"`. Back it up and test recovery. Commit only its printed public key on the exact `PUBLIC_KEY` line in `app/shell/workbench/update-check.js`. Run `python3 scripts/compat-guard.py --check`.
2. Build a higher-version handover release with the **new pin** and the existing macOS identity. In the release folder on the build Mac, check that each package embeds the new pin, because `compat-guard.py` also accepts the old one:

   ```sh
   page=app/shell/workbench/update-check.js
   unzip -p Waffle-*-macOS.zip "Waffle.app/Contents/Resources/$page" | grep "const PUBLIC_KEY"
   unzip -p Waffle-*-windows.zip "$page" | grep "const PUBLIC_KEY"
   tar -xOf waffle-eda_*_all.deb data.tar.gz | tar -xzOf - "./usr/share/waffle/$page" | grep "const PUBLIC_KEY"
   ```

   Sign its manifest with the **old key**, still `update.pem`. Verify with `python3 scripts/release-manifest.py verify --public "$old_pin" "$manifest"`. Without `--public`, `verify` in the new checkout must say `signature INVALID`. If it says `signature OK`, the new key signed the handover and every installed copy would refuse it.
3. Rehearse both hops before publication. An old installation must accept the handover, then the handover must accept a higher version signed with the new key and reject old-key signatures. Test on every supported host. The handover itself can report an invalid signature while the old-signed manifest is latest.
4. Publish the handover with the key change, the deadline and reinstall instructions in its release notes, then switch signing to the new file and verify with the new pin. Rename `update.pem` to `retired.pem`, then `next.pem` to `update.pem`, the name the release steps use. The feed reads only `releases/latest`. Anyone who misses the handover or rolls back past it needs a manually installed, independently verified build. Preserve the handover downloads and instructions. Retire old key copies and access after the agreed recovery window. Record public pins, versions, custodians and restore-test dates separately from secrets.

**Loss or suspected compromise.** Pause publication, isolate the signer and assess access to the key, backups, releases and signing identities. For loss alone restore a trusted backup and verify its pin. Without a trusted old key there is no safe in-app handover. Notify users independently to stop using the old feed, distribute a clean build with a new pin and authenticate it through an independent trusted channel. A compromised key cannot establish trust in its successor.

**macOS certificate.** Install update separately requires the installed certificate leaf and designated requirement. A new manifest signature cannot authorise a different leaf. Plan a verified manual reinstall for a certificate change, including Developer ID, unless a separately reviewed transition is implemented and tested first. Current build scripts also block Developer ID re-signing.

## Release source privacy

The macOS and Linux static checks run the public scanner's synthetic tests without private data. To qualify a release locally, stage the exact candidate tree and run `python3 -B scripts/check-public-tree.py --require-policy`. The command reads the Git index. The same private policy must be used for the separate reachable-history check before transferring source or building packages for distribution.

For a local release, provide a runner-owned regular mode-0600 policy file outside the checkout. Set `WAFFLE_PRIVACY_POLICY_FILE` to its absolute path and `WAFFLE_PRIVACY_POLICY_SHA256` to its independently recorded SHA-256.

For GitHub Actions, provision `WAFFLE_PRIVACY_POLICY_JSON` and `WAFFLE_PRIVACY_POLICY_SHA256` as secrets in the protected `release` environment. Record the digest of the exact payload bytes, including any final newline. The reviewed release workflow pins the public scanner digest. It verifies the scanner as a regular file before passing private data to the verified bytes under isolated Python. Update the pin in the trusted workflow when reviewing a scanner change. Restrict the protected environment to reviewed workflow revisions. The preflight writes the payload to a temporary mode-0600 file and removes it when the check ends. Only this job receives the policy, and its diagnostics omit paths and contents. Keep untrusted jobs off the release runner's OS account on installations that allow them.

When publishing, the preflight qualifies the tag passed to the workflow, including dispatches from a branch. Otherwise it qualifies the triggering commit. The build jobs receive that immutable commit, and draft creation also checks that the tag still points to it. Keep the policy and digest outside the repository, build inputs and logs.

## Adding a JavaScript suite

Put a new standalone CommonJS suite directly under `tests/<feature>/` with a unique filename. Both default runners
discover it by filename, and the filename without `.cjs` is its report ID. Keep helper modules in `tests/support/`
or `tests/<feature>/support/`. Specialized test trees and probes keep their dedicated runners. Node also discovers
suites directly under `native/tests/`. [Shared discovery](../tests/support/suite-paths.py)

A browser suite requires `tests/support/playwright.cjs` instead of `playwright-core`. Its contexts and pages
then use locale en-US, time zone UTC and mains power unless the suite sets its own, so the result does not
depend on the host's language, `TZ` or battery. A suite that compares output written in local time requires
`tests/support/utc.cjs`. `scripts/test-jsc.sh` runs JavaScriptCore with `TZ=UTC`.

A suite that `require()`s app scripts by hand must not load a file that defines a global another loaded file reads
outside its module closure: the suite would pass where the editor throws. Load the module under test through
`WaffleLazy.files()` instead. `tests/core/module-closure.cjs` prints how many suites do this.

### Module closure

`tests/core/module-closure.cjs` checks that every `Waffle*` global an app script dereferences with no guard (`X.f`,
`X()`, `X[k]`, a local assigned from `X` and then dereferenced) is loaded on every path that runs it. A lazy file can
count only on the eager scripts and on what every module whose closure lists it loads: `app/lazy.js`, the
registrations in `index.html`, the literal `L.register("X", {scripts, deps})` calls of the app scripts and the Butter
catalogue's editor handlers. An eager file can count only on the eager scripts. A dereference also passes after a
`WaffleLazy.need()` earlier in the same or an enclosing function (including `if (!G.WaffleX) await need("WaffleX")`),
when every call of the local function around it follows such a load, or when a native host injects the global
(`HOST`). A guarded read takes another path instead; `tests/core/silent-fallbacks.cjs` judges those. Any read of
a global that no app script defines counts too (a typo, or a module renamed at its definition only). Every app
script must also run somewhere the check can see: a page context, a worker list or the headless module table
(`mcp/board_runner.py` and the `mcp/*.py` tables that extend it), `app/extensions/`, or `ELSEWHERE` with where it
loads. The check shares its scanner with `tests/core/lazy-need-names.cjs` (`tests/support/app-scripts.cjs`).

The dereferences on `main` are counted per file and global in `tests/core/module-closure-baseline.json`, which may only
shrink. A new one fails with its file and lines, the modules that load the file and the fix: declare the module in
`app/lazy.js` if every use needs it, or await it on the rare path that does (each declared dependency is loaded with
the whole module, so prefer the await for a large module needed rarely). When a fix removes dereferences,
`node tests/support/ratchet.cjs --update tests/core/module-closure.cjs tests/core/silent-fallbacks.cjs` lowers the counts; it never raises one, and a new case still fails.

### Silent fallbacks

`tests/core/silent-fallbacks.cjs` finds failures that app scripts hide from the user and from the tests. It checks
two shapes:

- **A test of a module the file's closure always loads.** Examples: `G.WaffleX?.f(x) || k`,
  `WaffleX.f ? WaffleX.f(x) : k`, `WaffleX.f?.(x) ?? k`, `if (WaffleX.f)`, `if (G.WaffleX)`. Because the module is
  always there, the test can only hide a renamed or removed function behind another value. Only files that load in
  the page alone count: a file in a worker list or the headless module table runs where the module may be absent. An
  integration that is optional by design goes in `ALLOW` with the reason. `if (!G.WaffleX && typeof require ===
  "function") require(…)`, which loads a module under Node, is not a fallback.
- **A handler that drops the error.** This is a `catch` block or a promise rejection handler (`.catch(e => …)`,
  `.catch(function () {…})`, `.catch(noop)` where `noop` does nothing, the second argument of `.then`, also when
  called optionally, as in `p?.catch?.(…)` or `p.then?.(ok, …)`) that neither
  rethrows, rejects, nor reports through the status or notice owner (`info`, `notify`, `report`, `toast`…;
  `console` and `warn()` do not count), and gives no reason. A reason is a comment in the handler, or right after it
  on the line it ends, from a fixed list: `// silent: optional-cache`, `best-effort-cleanup`, `probe` or `cancelled`.

  Generated bundles and vendored files are skipped.

The cases on `main` are counted per file and rule in `tests/core/silent-fallbacks-baseline.json`, which may only
shrink. A new case fails with its file and line. In a file that already has cases, the failure lists the rule's lines
in that file. It also gives the fix. `--update` lowers counts and never raises one. A failed reload of a folder
changed outside Waffle must reach the user as well. `tests/project/browser-live-equals-cold-open.cjs` checks that in
the browser, because a lint cannot follow the report through the watcher's promise chain.

### Baselines

`node tests/support/ratchet.cjs [--since-main] <checks>` runs the ratchet checks in one process, so `app/` is parsed once,
and reports each failure. The static step passes `--since-main` in a Git checkout: each baseline is compared with the
one at `git merge-base HEAD origin/main`, and a key that is new or a count that rose fails, so a hand edit cannot grow
a baseline unseen. Without a merge base, as in a shallow clone, the step fails: fetch `origin/main` with its history
(`linux-static-rust` and `macos-core` both check out with `fetch-depth: 0`). The JavaScriptCore run skips these checks.

A listed file may be split. Add `"moved": {"new/file.js": "old/file.js"}` to each baseline that lists it, spelled as in
its keys, and move the counts by hand. The two files then count together, per target: a split passes, and a new case in
either half fails. The entry works only while `main` lacks the new file. After that it does nothing, and `--update`
drops it.

The other checks with a baseline are in `tests/core/`; each file's header states its rules. They are `guarded-edits.cjs`,
`code-size.cjs`, `layer-direction.cjs` (shared and kernel code may not gain uses of the shell or a package),
`shell-direction.cjs` (shell code may not gain uses of a package, dual-layer globals in shell and packages are locked,
and `WaffleKernelHost` ports must have providers and list any package-provided port asked by shell),
`kernel-levels.cjs` (calls inside `app/kernel/` may not gain uses of a higher kernel level) and
`headless-code.cjs` (a script that MCP or a worker loads may not gain uses of page code).

### Every suite runs in CI

`tests/maintenance/ci-suites.py` (static step) fails when a suite under `tests/` is run by no CI entry point. A suite
is a `.py`, `.js`, `.cjs` or `.mjs` file outside a `support` or `fixtures` folder that is not in `NOT_SUITES` of
`tests/maintenance/async-suites.py` and that no other file loads with `require` or `import`. The check starts at
`scripts/ci-local.sh`, `scripts/ci-linux.sh`, `scripts/ci/` and `.github/workflows/` and follows every path they name,
then every path the files they reach name or load. Comments do not count. Once it reaches `scripts/test-jsc.sh` or
`scripts/ci/node-suites.sh`, the standalone suites of `tests/support/suite-paths.py` count too, except those the
Linux `node` step leaves out with `SKIP=` (a browser suite there must also be named in the `browser` step or a
runner such as `tests/integration-browser.cjs`). Maintenance lints read the files they name as data, so only their
imports count. Add a new suite to the step where its neighbours run; a suite that is run only by hand (it needs a
corpus, an installed tool or a Python package no CI image has, or it only measures) goes in `MANUAL` with the reason.
An entry that CI now runs, or that matches no unrun suite, fails too.
The check also fails when a group of `tests/integration-browser.cjs` is not in exactly one job of `ci.yml`.

### Live window equals a fresh open

Three browser suites in `tests/project/` hold an open folder project to what a fresh window opening the
same folder shows. They run in the `browser` step.

- **`browser-live-equals-cold-open.cjs`** changes the folder from outside Waffle and compares the open
  window with a fresh window after every change. The changes include real MCP writes through
  `tests/support/mcp_calls.py` (parts, wires, sheets, the project's name) and edits to the files
  themselves (the manifest, a part's value, a removed library member). The comparison uses
  `tests/support/browser-project-digest.cjs`, which digests three things:
  - the model: documents, items and the definitions they reference;
  - the schematic as the canvas artwork draws it, recorded as drawing calls, not pixels;
  - the chrome: title, tree, tabs and dirty marks.

  The default run replays fixed seeds. Seed 0 makes every kind of change once; `LIVE_COLD_SEEDS=0` replays
  only it, and `LIVE_COLD_SOAK=<n>` adds random seeds. On a difference, the suite prints the shortest
  sequence it found and the differing parts.

  One difference is by design (decision 103) and is checked as a named exception. A library member removed
  outside Waffle (file and manifest row) stays in the live window, marked missing, which still draws its
  parts. The status bar says it was removed, with no prompt and no conflict. A fresh window draws nothing
  for those parts and reports them once, by part and member. Any other difference still fails. With the
  member's row kept and its file gone, the one prompt's Restore saved copy makes a fresh open equal the live
  window. With the row removed, opening the folder again makes the window equal a fresh open.
- **`browser-project-name-agrees.cjs`** requires the name a user chooses to be the stored name and the
  shown name. It covers New project, the first Save, Save As, and Rename Document.
- **`browser-consumers-wait-for-members.cjs`** runs each command from `WaffleKeymap.commands()` that reads
  the whole project in a window that has not yet loaded every sheet. It requires every sheet and
  definition to be loaded by the time the command's result is up. A new command of that shape fails until
  it is added to `DRIVEN` or to `UNDRIVABLE` with its reason. Print and Export PDF work the other way:
  - the dialog opens at once, while a sheet's read is still held;
  - the output reads every sheet it draws, and not the board, which a truncated write left unreadable;
  - the output equals the PDF made with the whole project loaded;
  - with a sheet it draws unreadable, the output refuses and names the file.

All three use the disk-backed host double in `tests/support/browser-folder-host.cjs`.

## What runs where

**macOS (GitHub-hosted `macos-15` and `xcode-27` + optional self-hosted `[self-hosted, macOS, ARM64, atrium]`)**, via `scripts/ci-local.sh`:

Hosted jobs (`macos-jsc` and `macos-mcp`, sharded `1/2`, `2/2`, `macos-core`, and `macos-e2e-click` in `ci.yml`, plus `altium-fidelity.yml`) run the
list below. `macos-core` and the release's `macos` job use the `xcode-27` image (macOS 27): `native/macos` needs the macOS 27 SDK, which the
`macos-15` and `macos-26` images do not have.

- JS suites under JavaScriptCore (`scripts/test-jsc.sh`), each shard as two halves side by side. Only failures not listed in `tests/known-failures.txt` fail the job. `WAFFLE_SHARD=K/N` runs one part of the `jsc` or `mcp` step. The suite runners divide only a whole list: a suite asked for by name runs in every shard.
- `tests/automation/mcp.py`, `mcp_runner.py`, `headless-parity.py`, `eco-e2e.py`.
- **Format Equivalency (`equiv`, alias `e2e`)** covers import, edit round-trip, pour fidelity, and mutation self-tests across five sub-stages (fast tier runs offline on vendored fixtures; full tier adds the fetched pinned corpora under `~/.cache/waffle/altium-fidelity` and optional `WAFFLE_E2E_PRIVATE`):

| Sub-stage | Entry point | Scope & fast vs. full tier |
|---|---|---|
| Source Census | `tests/e2e/census.cjs` | Independent readers list every object and field in KiCad, Altium, Eagle, and EasyEDA (Standard and Pro) boards, in KiCad, Altium, EasyEDA, and OrCAD Capture schematics, and in KiCad, Altium, Eagle, and OrCAD Capture (`.olb`) component libraries; each must be held by the imported model, named in the Import Report and counted in `tests/e2e/census-reported.json`, or declared outside a design's meaning. A design format in `app/translators.json` that Waffle imports without a census, or without a written reason in `census.cjs`, fails. Losses known but not settled are in `tests/e2e/census-known-failures.json`. The fast tier (default) runs vendored fixtures; CI runs `--tier full`, which adds the cached corpora. `tests/formats/census-round-trip.cjs` takes the same census after an export and a second import (EasyEDA): what the first import held must be held again or named in the export report. |
| Import-to-Output Pipeline | `tests/e2e/run.py` + `tests/e2e/pipeline.cjs`; offline: `tests/integration/e2e-fidelity.cjs` | Checks an unedited import against an independent reader, ERC/DRC, the original tool's fabrication outputs (including IPC-2581, Gerber X2 attributes, and BOM quantities and MPNs), 2D copper renders, a native `.waffle` round-trip, and a foreign round trip (export to the source's own format, import that export: same model, byte-identical re-export, same outputs, deterministic export) (`tests/e2e/known-failures.json`). The JSON report records each stage's wall time, CPU time and peak resident size. `e2e-fidelity.cjs` runs the same pipeline on the PiDP-11 copy vendored in `tests/fixtures` (no cache, no Python; it runs under `scripts/test-jsc.sh`). `run.py --tier full` (the default; `--fetch` downloads) checks the pinned Altium and KiCad corpora; `run.py --tier fast` checks only PiDP-11, from the same fixture cache; `run.py --folder DIR` runs every project folder under DIR (a manual aid, not gated by the known failures of the corpus). See below for `--update-limits`. |
| Edit Round-Trip | `tests/e2e/edit-flow.py` | Edits each board through the MCP server (slide a via, drag, rotate, flip, duplicate, route), saves back as KiCad, Eagle XML, and Altium source copy, and verifies every saved file with the independent readers and outputs (`tests/e2e/edit-known-failures.json`). It also moves a schematic part and checks each saved schematic with `tests/e2e/sch-oracle.cjs`: components, pins, power-port directions, nets and the file's own structure (Eagle `<pinref>`s, ground glyphs, Altium record frames). Fast tier (default) runs vendored KiCad, Altium, and Eagle boards; `--tier full --fetch` adds pinned corpora (not gated yet). |
| Pour Oracle | `tests/formats/pour-oracle.cjs --require-corpus` | Repours PiDP-11 (fast tier omits `--require-corpus`) and the fetched Altium and KiCad corpora against the copper fills stored by the original tools. |
| Equivalency Mutation Self-Test | `--mutations` (`run.py`, `edit-flow.py`) & `tests/formats/census-*-rules.cjs` | `--mutations` injects model, source, and saved-file mutations during `equiv`; `census-altium-rules.cjs`, `eagle-census-rules.cjs`, `easyeda-census-rules.cjs`, `census-kicad-rules.cjs`, and the schematic `census-kicad-sch-rules.cjs`, `census-altium-sch-rules.cjs` and `census-orcad-rules.cjs` run under JS unit suites (`scripts/test-jsc.sh` / `node`) to prove census rules turn red when equivalence breaks. |

Two things are called the fast tier of the import-to-output pipeline. `tests/integration/e2e-fidelity.cjs` is the offline one: it reads the vendored PiDP-11 files, needs no fixture cache and runs with the JavaScriptCore suites. `python3 -B tests/e2e/run.py --tier fast` is the `run.py` runner limited to PiDP-11: it reads the pinned copy from the fixture cache, prints the same report as the full tier and takes the same flags. With `--mutations` on a subset (`--tier fast` or `--only`), a mutation that fits none of the boards that ran is noted rather than failed (the full tier still fails a mutation that applies nowhere, a stale selector), but at least one must apply. The gates' own self-test, `tests/e2e/test-gates.cjs`, runs in `node tests/run.cjs` and at the start of `equiv`.

`run.py` exits 1 when a gating check fails that `tests/e2e/known-failures.json` does not list, when a listed check exceeds its `limit` (counts, the worst pick-and-place offset and rotation exactly; areas in mm² with 0.05 mm² slack; a list such as the Gerber X2 `errorKinds` may not gain an entry, so a defect cannot be swapped for another at the same count; a map such as the foreign round trip's changes per class or per file may not grow in any entry; a file or class no longer in the map measures 0). A stale entry, a listed check that now passes or measures below its limit, is printed (`stale known failure: now passes, remove the entry`, or `stale limit`); `--strict` also exits 1 for it, so the list cannot rot. `--update-limits` first checks against the recorded limits, then lowers each limit to the measured value where that is smaller (a list drops the entries no longer measured) and prints what it tightened. It never raises a limit: a metric above its limit is printed as `limit NOT raised`, left out of the file, and the run still exits 1. To accept a worse result, edit the limit by hand in a reviewed change.

- Rust/WebAssembly kernels (`rust` step): `cargo test`, then `scripts/build-engine.py --check` (app/engine-core.js must equal a fresh, reproducible build), then `tests/core/engine.cjs`, `engine-pour.cjs`, `drc-equivalence.cjs` and `connectivity.cjs` under JavaScriptCore with `ATRIUM_ENGINE=wasm` and `=js`. The pinned toolchain is installed under `~/.cache/atrium-rust` on first use (`scripts/ci/install-rust.sh`, rustup-init checked by SHA-256). On hosted Linux, `linux-static-rust` runs `cargo test` and `--check` with the pinned toolchain installed by `scripts/ci/setup-linux-hosted.sh`; local containerized runs (`scripts/ci-linux.sh rust`) use the pinned `rust` image with no network.
- Static checks: `css-tokens.py`, `ci-suites.py` (see [Every suite runs in CI](#every-suite-runs-in-ci)), `tests/core/module-closure.cjs` (see [Module closure](#module-closure)) and `tests/core/silent-fallbacks.cjs` (see [Silent fallbacks](#silent-fallbacks)) in one process with [baselines](#baselines) that may not grow, `reachability.py --check`, `gen-shortcuts.py --check`, `startup-budget.sh --static`, `prepare-assets.py --check` (freshness), `prepare-assets.py --check-untracked` (Git hygiene), `gen-schema.py --check` (the VS Code JSON schema), `compat-guard.py --check` (format compatibility; see `docs/format-versioning.md`) and `scripts/typecheck.sh` (`tsc --noEmit` against `types/baseline.json`; see `docs/typing.md`). The type check installs the pinned Node and TypeScript under `~/.cache/atrium-ci` on first use.
- A Swift typecheck of `native/macos`, a full universal ad hoc signed build (`scripts/build-mac.sh` into a scratch folder), and `native/tests/*.py`.
- The Windows host cross-built on every push: its shared-core tests (`dotnet run --project native/windows/tests`), then `scripts/build-windows.sh`, which produces the portable zip. The .NET 8 SDK is pinned, checked with SHA-512 and installed in user space by `scripts/ci/install-dotnet.sh`.
- `scripts/click-through.sh pcb` and `schematic` (warm and cold) in headless Chrome.

Self-hosted macOS jobs (`macos-interactive` in `ci.yml` and `performance.yml`, enabled when repository variable `MACOS_RUNNER=true` or via manual dispatch) run:

- The macOS harness (`native/tests/macos-harness/run.sh`), which needs a logged-in GUI session.
- `scripts/perf-canvas.sh` and the other frame-budget probes (`perf` step), plus hardware-cohort performance tracking (`performance.yml`).
- The hardware GPU renderer pixel test, allocation lifecycle test, and WebKit GPU-process recovery (`gpu` step).

**Linux (GitHub-hosted `ubuntu-24.04`)**, via `scripts/ci/setup-linux-hosted.sh` and `scripts/ci/linux-steps.sh` (local containerized runs use `scripts/ci-linux.sh` and `scripts/ci/linux.Dockerfile`):

- `linux-static-rust`: `static` (including `--since-main` baseline ratchets and TypeScript type check) and `rust` (`cargo test` + reproducible `app/engine-core.js`).
- `linux-node` (sharded `1/3`, `2/3`, `3/3`): `node` (standalone CommonJS and native Node suites).
- `linux-mcp-native`: `mcp` (against JavaScriptCore-GTK and Node) and `native` (Python syntax, imports, `native/tests/*.py`).
- `linux-webkitgtk-deb`: `webkitgtk` (web view smoke test, `native/linux/waffle.py` under Xvfb, UI probes with real X input), `deb` (build and inspect), and `deb-install` (`sudo dpkg -i` and installed native smoke tests).
- `linux-browser-suites` (sharded `1/5` to `5/5`) and `linux-browser-integration` (split by group): Chromium reachability, click-through, standalone browser suites, `integration-browser`, `palette-actions.browser`, and `browser-format-2-git` (with `WAFFLE_SKIP_PERF=1` and `WAFFLE_SKIP_GPU=1` so strict frame-budget probes and macOS-calibrated GPU pixel checks stay on dedicated hardware). `integration-browser` runs each step in a process and browser of its own, carries on after a failure and ends with the names of the failed steps. `node tests/integration-browser.cjs --list-steps` prints the groups and steps. `--group NAME` runs one group and `--step NAME` one step. Each entry of the job's matrix in `ci.yml` names its groups, and `tests/maintenance/ci-suites.py` fails when a group is in no entry or in two. A group that comes near the step's 30 minutes is split in `tests/integration-browser.cjs`, and the new group gets an entry; the limit stays. The browser suites use `playwright-core` from the lockfile. The folder Git suite opens a real Git fixture in Chromium and its exit status directly determines its result. The interface font is Inter (`scripts/ci/interface-fonts.conf`); the setup fails when Chromium paints another.
- `editing-suite.yml`: five-minute Chromium editing suite (`editing-suite` step; `soak` alias kept for `scripts/ci-linux.sh`).

**Windows (GitHub-hosted `windows-latest` + optional self-hosted `[self-hosted, Windows, X64, atrium]`)**:

- `windows-build` runs on `windows-latest` on every push and pull request: sets up .NET 8 and isolated Python/Rust (`scripts/ci/windows-tools.ps1`), runs the core tests and Windows host conformance suite, builds the portable package with `-t:WafflePackage`, uploads `waffle-windows-ci`, and exercises the MCP server's extension host.
- Interactive desktop WebView2 jobs stay on the self-hosted Windows runner: `windows-view-feel` and `windows-exact-package` in `ci.yml` run on explicit `workflow_dispatch`, and `windows-title-bar.yml` runs automatically on `windows-test/**` pushes when `WINDOWS_RUNNER=true` or on explicit `workflow_dispatch`.

For an interactive GPU timing run, open **Actions › CI › Run workflow** and select **Measure PCB pan and
zoom on the unlocked Windows test desktop**. This runs the packaged WebView2 app on the public
GargantuRAM and PiDP-11 boards. Keep the monitor on and Waffle in the foreground for this run. Two
untraced trials supply the main-thread timings. A separate dense-board pass records WebView2
compositor feedback. The `waffle-windows-pcb-timing` artifact carries the package identity
and evidence, including measurements that exceeded the budget. The timing step fails when the workload cannot be measured.
Ordinary push and pull-request builds run unattended. [Windows timing runner](../scripts/ci/windows-view-feel.ps1)

On new Windows captures, `callbackFrameWork` reports the same observed main-thread work
grouped by the browser's animation-frame callback labels. Timers, input and other
callbacks stay with their actual start interval. An animation-frame callback whose label
is absent from the observed frames also stays with its start interval. The statistic is
separate from the existing start-interval budget and measures callback work, independent
of compositor feedback. Older receipts omit it.

`terminalWorkAttribution` records the terminal draw, its owning callback and both
intervals charged by these two measurements. Each interval shows other rAF callbacks,
callbacks without an rAF label and standalone draws separately. Work outside the
observed frame intervals is listed separately so totals can be reconciled back to the
recorded callback and standalone draw durations.

### Investigating a slow board view

Run `scripts/perf-view-feel.sh --json` for a repeatable wheel, pan and drag workload. The probe opens the PCB tab and hit-tests the input point before timing. In the GPU zoom results, each burst includes submitted board frames, grid-buffer allocations, memory-probe fences and completed driver-memory checks. The browser and native probes also report `retainedFrames` when available. Subtract it from `frames` to count frames drawn through the full renderer path. Both frame totals stay cumulative across resets of the legacy timing averages. Reading the counters issues no graphics commands. The issue report groups selected counters into ranges for the active PCB.

Compare builds with the same board, viewport, pixel ratio and input sequence. Check that each moves the camera and draws the same frames. Compare the settled images separately from timing because reading pixels can stall the driver. A main-thread draw duration measures work in the editor callback. WebContent CPU time can include other work, and a submitted frame alone cannot establish that the display showed it.

For a saved board on macOS, run `scripts/perf-view-feel.sh --native --bundle <signed-harness.app> --project <manifest.waffle> --display <display-id> --draw-work`. It sends native input, checks the board under the pointer, and reports the first and final stationary frame alongside the moving frames. The detailed output includes per-process CPU and, on builds with text raster counters, the rows and milliseconds spent sharpening the current view or preparing a wider view. Use `--hz 120` on an awake 120 Hz display to check presentation cadence. The default work budget is 8 ms at p95.

### Tracing editor interactions

With Chrome installed, run the three interaction suites against the local editor.

```sh
python3 scripts/prepare-assets.py
npm ci --prefix scripts/ci
NODE_PATH="$PWD/scripts/ci/node_modules" node scripts/perf-interactions.cjs --out /tmp/waffle-interactions
```

Use a fresh output directory or omit `--out` to create a temporary one. Set `CHROME` to select another Chromium executable. Each suite writes a JSON summary and the original compressed Chromium trace (`*.trace.json.gz`). Open the trace in Chrome DevTools Performance or Perfetto. The `waffle.start.` and `waffle.end.` marks bracket each action. The `waffle.input.` marks identify trusted events by surface, device and type. Raw traces can include local browser and project details.

- `--suite canvas` exercises a populated schematic and a drawing with 120 text labels and 120 lines. It checks camera changes at fit and detail zoom, mouse drag, trackpad pan and zoom, wheel notches, keyboard pan, touch pan and pinch, mouse and pen selection, object dragging and keyboard Undo. It also edits and commits a schematic property.
- `--suite notebook` opens a 1,000-row, 50-column notebook table with the table feature enabled in this browser profile. It exercises filter keystrokes and Tab to apply, sorting, formula entry and commit, cell selection and virtual scrolling. It also edits a rich-text note, draws a pressure-sensitive pen stroke and verifies Undo.
- `--suite shell` drives the menus, context menu, project tree, document tabs, command palette, Quick Open, preferences, themes, component catalogue and dock sash. It searches the library and drags a component onto a schematic. It also exercises the schematic bill of materials, 5,000 compiler messages and the Navigator. The checks verify filtered counts, sort order, row navigation and IME composition.
- `--suite manual` opens the schematic project in a visible editor. Use any tools, panels or dialogs in that window and press Enter in the terminal to save the trace. This also captures interactions in lazy-loaded features. Each run uses a fresh browser context.

The summaries include sample counts and p50, p95, p99 and maximum times in milliseconds. `captureDelayMs` measures from the trusted DOM event timestamp to the capture listener. `inputDelayMs` and `eventDurationMs` use Chromium's Event Timing processing start and duration where available. `dispatchMs` measures synchronous event dispatch. For the filter probes, `resultMs` measures from the triggering keydown timestamp until a DOM observer sees the updated count. This includes any debounce. The notebook column filter starts its result measurement at the Tab key that commits the change.

`latencyRecords` counts Chromium EventLatency events by input type. `compositorMs` includes paired records with display feedback in the same interaction window. Several inputs can share a frame or produce no display feedback. `laterFeedback` counts feedback arriving after the measurement window. `presentedIntervalMs` reports the time between distinct frames with presentation feedback during the action, excluding the settling period. It also reflects the rate at which the driver sends input. Measuring physical display latency requires a device measurement.

`workMs` covers layout, style, paint and animation-frame callbacks on the editor thread. `longTasks` counts tasks over 50 ms starting in the window. `callbacks` ranks inclusive callback time and `samples` ranks the nearest application function on sampled stacks. These measurements can overlap. `components` contains the editor's own timing records for each automated action.

### Timing input through a visible result

Run the result probes with the same Chromium and Playwright installation. The default runs 20 repetitions of each interaction, one suite at a time.

```sh
NODE_PATH="$PWD/scripts/ci/node_modules" node scripts/perf-results.cjs --out /tmp/waffle-results
```

Use `--help` for suite names or pass a comma-separated list to `--suite`. Each suite writes its observed results to JSON and records a compressed Chromium trace. Open the trace in DevTools Performance and look for the `waffle.result-input.` and `waffle.result-frame.` marks. The `git`, `query`, `queryFresh` and `rename` suites also emit `waffle.result-ready.` when the expected result appears in the panel or live check. Use `queryFresh` to type a different real designator on every trial. `--no-trace` runs the same assertions and records just the samples.

Each timer starts at a trusted browser event. The probe checks the requested result in an animation frame and records `frameMs` in a task posted from that frame. This measures a browser rendering opportunity. Search debounces start at the final key. Palette, Quick Open and library searches start at the first key in a burst paced at 24 ms per character and finish when the intended row is visible and enabled. Enter has its own timer.

Canvas probes check the scene at the end of the editor’s paint callback so an earlier animation callback cannot count an extra frame. The PDF probe checks the position of the matched text in a decoded page image. The Git picker calls the desktop Git helper on a temporary local repository. Review Comments uses locally stored threads. Navigator checks the destination sheet, selected pin owner and net highlight after drawing. The resize probe starts a recovery save during capture of the trusted pointer move. It verifies that the drawing receives the move before IndexedDB finishes writing the checkpoint.

The notebook probes check four on-screen formula results after paste and fill. They exercise Undo with the grid focused and again from the canvas after closing the table. A grid shortcut with no matching update during the one-second observation window is recorded as `no-result`. Percentiles use completed samples only.

### Profiling one action

`scripts/profile.cjs` runs actions in the real editor in headless Chrome. For each it prints what the action made happen as a tree, and the page tasks that took long with the call path that held them. With `--workers` it also says what each worker did.

```sh
export NODE_PATH="$PWD/scripts/ci/node_modules"
node scripts/profile.cjs sample move undo
node scripts/profile.cjs dense move repour --over 50 --keep out/
node scripts/profile.cjs path/to/Project.waffle release save
```

`--workers` makes the workers slower, often several times, so in such a run the times of worker requests, and of checks that wait for them, are not the user's: take those from a run without it.

A project folder is copied first. `--keep` also writes Chrome's own trace with our spans added, for DevTools or Perfetto; it has call paths only with `--workers`. Chrome puts the addresses of loaded files in it, so look before you share it. Run with `--help` for the other actions and options.

A browser test uses the same profiler and can count instead of timing. This is a whole one, in `tests/editor/`:

```js
"use strict";
const assert = require("node:assert/strict");
const {profiler, editor} = require("../../scripts/profile.cjs");
require("../support/async-suite.cjs")(async () => {
  const {page, open, close} = await editor("sample");
  try {
    const p = await profiler(page);
    await p.play("open", open);
    // The function runs in the page: it sees the page's globals, not the test's variables. Pass a value as the third argument.
    const run = await p.run("move a part", dx => {
      const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part");
      H.edit(() => { part.x += dx; }, "Move", [part]);
    }, 1);
    assert.equal(run.count("drc request"), 1, run.text);
    assert.deepEqual(run.blocks(100), [], run.text);
  } finally { await close(); }
});
```

`p.play(name, fn)` is for an action that Playwright performs, such as a drag with the real mouse: `fn` runs in the test. `profiler(page)` takes any page with the editor in it.

A line of the tree says what ran, whose it is, how it ended and how long it took, as in `check drc (drc), completed, 135 ms, held 6 ms, steps 4, longest 3 ms`:

| Word | Meaning | On a line that stands for several (`x25`) |
| --- | --- | --- |
| `x25` | 25 of the same kind that ended the same way | |
| the time | From asking to the end, waiting included | The longest |
| `held` | Page time of its own steps. Missing where nobody measured any | The sum |
| `steps` | How many turns the work took. Missing when each took one | The sum |
| `longest` | The longest single step | The longest |
| `lost` and other counts | How often it happened | The sum |

An action is over when no work is open and no check waits for its delay, and it has stayed so for 0.4 s. After 60 s the text names what is still open, also when that is the action itself. An action that fails throws its error. `blocks(ms)` counts processor time in the app's own code, so waiting for a busy machine does not count.

The tree is `WaffleTrace.tree()` of the recording described below. Work stands under the command, edit or check that asked for it. JavaScript cannot follow that through a promise, so work that starts after one can stand by itself. Inside a worker there are no spans, and call paths only with `--workers`.

### Recording component performance

Open **Help › Troubleshooting › Frame monitor** and reproduce the operation. The monitor shows the five operations with the longest p95 times. **Crash diagnostics…** previews the shareable report. The latest capture stays in memory after the monitor closes and is replaced when the next capture starts. A browser test can acquire its own recording lease. Closing the monitor or completing a test releases only that caller’s lease.

Crash diagnostics keeps six editor failure counts per UTC day for today and the previous six UTC days. The report contains only the combined count ranges. **Clear error counts** resets those counters for windows sharing the same local storage and updates the preview and subsequent copies and saves. On upgrade, the editor counts eligible entries from the previous detailed log once and removes that log. Older totals without dates are discarded because their retention window cannot be determined.

The Demo integration test exercises the production recorder across schematic and PCB edits, routing, library search, design checks, drawing and two browser saves. To keep its exact local JSON for comparison, run the following command with the normal Chromium test dependencies installed.

```sh
node tests/integration-browser.cjs --step demoProjectWorkflow --performance-snapshot waffle-performance.json
```

Other workloads use the same API. Acquire the lease immediately before the action and wait for the result that matters, such as a visible board submission or the native writer’s acknowledgement.

```js
await WaffleLazy.need("WafflePerformanceDiagnostics");
const capture = WaffleDiagnostics.startPerformance();
try {
  await runWorkload();
} finally {
  capture.stop();
}
const exact = WaffleDiagnostics.performanceSnapshot();
const shareable = WaffleDiagnostics.performanceSnapshot({shareable: true});
```

For a local PCB gesture trace, pass `{rendererStages: true}` to `startPerformance()`. The exact snapshot then includes rows for retained pan, retained zoom and full redraws. Use their run times to distinguish overlay painting from drawing. These stages report elapsed wall time on the editor thread. On an exact frame, `full-scope` times the layer ordering, `full-airwires` times the synchronous connection-line lookup and `full-draw` times the editor thread issuing the board draw to WebGL. Memory checks and the subsequent overlay are separate from those two measurements. Percentiles describe separate distributions. GPU completion and display presentation require separate probes. The shareable issue report omits the stage rows.

Within `full-text`, `full-text-caption-occlusion` measures the search for copper that can cover pad lettering. `full-text-upload` sums the time spent transferring the text bands for that frame, including the explicit Canvas reads measured by `full-text-readback`. A direct canvas upload reports zero explicit readback. When the renderer reuses the band and its occlusion result, all three stages report zero for that full frame.

After a gesture, `stationary-text-rows` measures each step that sharpens the current camera. `wide-text-rows` measures each step that prepares text outside the current view. Both reuse the scheduler’s elapsed time for painting and transferring a strip of rows, including restoring the visible overlay when needed. Waiting between steps, finding visible items, and the final copper coverage pass fall outside these samples.

For each foreground strip, `stationary-band-paint` measures grouping and drawing board artwork and captions. `stationary-text-upload` measures texture transfer, including time in `stationary-text-readback` when WebKit reads pixels back from the canvas. Direct canvas uploads report zero readback time. The three rows use the same painter and transfer counters as full redraws.

On browsers with MessageChannel, `stationary-text-dispatch` measures the time from posting foreground work until the browser enters its message handler. Each completed setup, paint or coverage step contributes one sample. Read this alongside `stationary-text-rows` to distinguish waiting for a task from drawing a strip.

Compare wheel notches and continuous zoom separately. The 2D editor can glide between notches, while pinch and precise Ctrl+wheel packets follow their input directly. Match the board, starting camera, zoom range and pointer anchor, and record the first pass and a warm repeat. A stationary secondary click opens the canvas menu in Select. A secondary drag pans, including with Control held.

With Frame Monitor open, the exact local snapshot can include `frame.wheelTail` for the trusted Ctrl+wheel sample at `wheelToDrawP95`. Its three durations belong to the same input and add up to that total. `stampToHandlerMs` runs from the event timestamp to the wheel handler, `handlerToDrawMs` ends when the first draw of the changed camera begins, and `drawMs` ends when the editor returns from that draw. When several physical notches contribute to one draw, the oldest contributing notch supplies the timestamp. `stampSource` distinguishes a DOM event from a signed notch reconstructed from a coalesced native packet. These measurements end at draw submission. Measuring display latency requires a separate presentation probe.

Both projections use snapshot version 1. Each row has a fixed component and operation, lifetime counts within this capture, and three elapsed times in milliseconds. **Queue** ends when work starts or is withdrawn. **Run** ends when the result is ready, or when execution finishes if it has a single completion point. **End-to-end** includes the wait for delivery. Each p95 uses the latest 128 eligible samples for that row and phase. Missing samples appear as `null` locally. Overlapping calls, worker waits and parent commands can span the same interval, so adding the rows gives a misleading estimate of CPU usage.

| Outcome | Evidence |
| --- | --- |
| Completed | The operation returned, a store accepted the result, or the browser accepted a download. |
| Visible | The renderer submitted a complete view to a foreground editor pane. Physical display timing requires a presentation measurement. |
| Durable | The native writer acknowledged the save. |
| Cancelled or failed | Work was superseded, withdrawn, or ended with an error. Work still in flight at Stop retains its started or queued count. |

The recorder covers editor commands and follow-up work, solver and worker requests, 2D and 3D rendering, design and fabrication checks, routing and pours, library and notebook operations, history and collaboration, project storage, manufacturing, extensions and headless tools. A worker or native request measures elapsed time through the reply. A capture taken with Frame Monitor open also contains its latest two-second frame summary. Use native probes to attribute process CPU, driver work or display timing. The CLI and MCP default to the shareable projection and can return exact measurements for tests. [Headless performance diagnostics](mcp-and-cli.md#performance-diagnostics)

When adding work, use its existing command, scheduler, worker or transaction boundary. A service with its own asynchronous result can call `WaffleDiagnostics.performance?.queue(component, operation, name)`, `start()`, optionally `ready()`, and `end(outcome)` where work actually changes state. For synchronous work, `span.run(fn, ...args)` preserves the return value and thrown errors. The recorder accepts only fixed component and operation names. The optional name appears only in the trace below and must be a constant from the code: a command id, a check, a phase. Keep identifiers, arguments, paths, and error messages in their owning operation. The shared issue report contains count and duration ranges.

**Release** (`release.yml`, all jobs on GitHub-hosted runners):

- `privacy` (`ubuntu-24.04`, `release` environment) verifies the pinned `scripts/check-public-tree.py` digest and scans the exact commit/tag before any build runs.
- `macos` (`xcode-27`) generates the worker, extension, locale and other runtime assets, checks freshness and shortcut documentation, then builds:
  - `Waffle-<version>.dmg` (drag to Applications, with a "Read Me First.txt" for the first, unnotarised launch) and its `.sha256`, from `scripts/build-dmg.sh`;
  - `Waffle-<version>-macOS.zip` from the same step, the disk image's app (ad hoc signed here, so it doesn't install itself; signed release builds come from the build Mac, above);
  - the cross-built `Waffle-<version>-windows.zip`;
  - `Waffle-<version>-with-sources.zip`, which holds the app, the .deb, the Windows zip and the sources.
- `linux` (`ubuntu-24.04`) builds, inspects and test-installs `waffle-eda_<version>_all.deb`.
- `windows` (`windows-latest`) runs the core tests and builds the Windows package natively as a verification artifact (`waffle-windows-native`). The release uses the cross-built zip.
- Uploads everything as workflow artifacts (30 days) with SHA-256 sums.
- `publish` (`ubuntu-24.04`, `release` environment) creates a **draft** GitHub Release only from a manual dispatch with `publish: true` and a `tag`, and that job alone gets `contents: write`.
- Developer ID signing and notarisation are not set up; the secret names reserved for them are listed in a comment in `release.yml`.

## Security

**Read this before making the repository public.** GitHub's own guidance is that self-hosted
runners should almost never be used with public repositories. Anyone can open a pull request
from a fork, and a workflow that runs that pull request's code on your runner gives a stranger
code execution on your machine and its network. That code could reach files, credentials and
other hosts, and it could persist between jobs.
See [Security hardening for GitHub Actions: hardening for self-hosted runners](https://docs.github.com/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions#hardening-for-self-hosted-runners).
Keep self-hosted runners on a public repository only while fork pull-request workflows are
blocked as described below.

What the workflows do:

- **No unmodified fork code on self-hosted runners.** Every self-hosted job triggered by
  `pull_request` has
  `if: ... && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)`,
  so an unmodified pull request from a fork skips self-hosted jobs while GitHub-hosted jobs run
  normally. Nothing uses `pull_request_target`. **Important:** on `pull_request`, GitHub runs the
  workflow YAML from the fork's head commit, so a malicious fork PR can delete `if:` and `vars.*`
  checks and target registered self-hosted labels directly. Whenever *any* self-hosted runner is
  registered on a public repository (even with `MACOS_RUNNER` / `WINDOWS_RUNNER` unset), GitHub's
  **Require approval for all outside collaborators** setting — with review of `.github/workflows/`
  diffs before approving — is the sole enforcement boundary; otherwise unregister self-hosted
  runners from the public repository.
- **Least privilege.** The workflow token is `contents: read` everywhere. Only the release `publish` job gets `contents: write`. Checkout does not persist the token (`persist-credentials: false`), and CI uses no secrets. Release jobs intentionally skip `actions/cache` so release builds always bootstrap from fresh SHA-256/SHA-512-verified downloads rather than CI caches.
- **Pinned dependencies.**
  - Actions (only GitHub's own `checkout`, `cache`, `setup-dotnet`, `upload-artifact` and `download-artifact`) are pinned by full commit SHA.
  - Base images (for local container runs) are pinned by digest; Node by version and SHA-256; npm packages by lockfile integrity; the runner download by SHA-256.
  - Not pinned: apt packages come from the distribution's current archive.
- **Isolation on Linux.** GitHub-hosted Linux jobs run in fresh, ephemeral Ubuntu 24.04 VMs. Local container runs (`scripts/ci-linux.sh`) run each step in a new container that:
  - has no network (`--network none`);
  - runs as the runner user with all capabilities dropped and `no-new-privileges`;
  - has the checkout mounted read-only and prepares the assets in a writable tmpfs copy;
  - has memory and process limits.
  Only the package test runs as root, in its own network-less container.
- **Clean workspaces.** Hosted jobs run on ephemeral VMs; self-hosted jobs wipe the workspace before and after they run. A newer commit on a pull request cancels its run in progress. On `main` the run in progress finishes and only the newest push waits behind it. Targeted manual self-hosted dispatches in `ci.yml` and `performance.yml` use their own concurrency groups so they do not cancel active `push` runs. Every job and step has a timeout.

Repository settings to apply:

1. **Settings › Actions › General › Fork pull request workflows.**
   - Private repository: leave **Run workflows from fork pull requests** off.
   - Public repository: if **any** self-hosted runner is registered, **Require approval for all outside collaborators** is mandatory and you must inspect `.github/workflows/` changes before approving (the `if:`/`vars.*` checks only filter unmodified forks). If no self-hosted runners are registered, GitHub-hosted jobs run on ephemeral VMs with read-only permissions and no secrets.
2. **Settings › Actions › General › Actions permissions.** Choose **Allow OWNER, and select non-OWNER, actions and reusable workflows**, with **Allow actions created by GitHub** only.
3. **Settings › Actions › General › Workflow permissions.** Choose **Read repository contents and packages permissions**, and leave **Allow GitHub Actions to create and approve pull requests** off.
4. **Settings › Environments.** Create `release` and add yourself as a required reviewer, so publishing a draft needs a click. Required reviewers on private repositories need a paid plan; without one the environment still names the job.
5. **Rulesets.**
   - Protect `main`: require pull requests and the GitHub-hosted status checks (`Linux static & Rust (x64)`, `Linux Node suites (1/3..3/3)`, `Linux MCP & native (x64)`, `Linux WebKitGTK & .deb (x64)`, `Linux browser suites (1/5..5/5)`, each `Linux browser integration (...)`, `macOS JavaScriptCore suites (1/2, 2/2)`, `macOS MCP (1/2, 2/2)`, `macOS core & packaging (arm64)`, `macOS e2e & click-through (arm64)`, `Windows build & host tests (x64)`).
   - Restrict who can create `v*` tags, because tags start release builds.
6. **Variables.** Set `MACOS_RUNNER=true` only while a self-hosted Mac runner is online, and `WINDOWS_RUNNER=true` only while a self-hosted Windows runner is online.

Recommendations:

- [Keep signing machines and accounts off CI](#protect-the-update-key), including machines holding the macOS signing identity.
- Prefer **ephemeral** self-hosted runners (`--ephemeral`, one job per registration) or dedicated runner accounts. All Linux CI jobs now run on ephemeral GitHub-hosted `ubuntu-24.04` VMs. The optional self-hosted macOS job runs directly on the Mac in the runner user's account, so give the runner a dedicated macOS user without access to personal files or keychains if you can.
- Keep the runners on a network segment that cannot reach other machines you care about.
- Never add secrets to CI jobs that run on pull requests.

## Running the CI locally

```sh
scripts/ci-local.sh              # all macOS steps; or name some: scripts/ci-local.sh jsc static
scripts/ci-linux.sh              # all Linux steps on any Docker host (arm64 or x64)
scripts/ci-linux.sh node mcp     # selected steps
```

The JavaScriptCore runner prints a named `SKIP` for suites that need Node, LinkeDOM, or a real browser.
To include the three external Altium fixture suites in a Node run, set `ATRIUM_TEST_FIXTURES` to the
directory containing `Level.Shifter.SchDoc` and `qfsae-0.PcbDoc`. The runner names any missing file.

To change the known failures, edit `tests/known-failures.txt`. A suite listed there that starts
passing is reported as "now passes" so the entry can be removed.

### Checking an installed Debian package

In a disposable Linux container with networking disabled, install the preview package with
`dpkg -i`. Use the same GTK, WebKitGTK 4.1, Xvfb and xdotool dependencies as the Ubuntu CI
image. Run the probe as an unprivileged user.

```sh
dbus-run-session -- xvfb-run -a -s '-screen 0 1380x860x24' \
  python3 native/tests/linux-harness/package.py
```

The probe creates its own project files and settings. It selects files in native GTK
dialogs, edits a schematic, checks what Save and the three close buttons write, and
approves a synthetic external program. Two WebKitGTK windows exchange the project through
the packaged relay in its loopback test configuration. The probe also checks the message
shown by the default relay when a container has no eligible physical interface.

The shared menu, canvas and CSS probes use `UI_APP_DIR` to load the installed editor assets.
Set it to the directory containing the installed `index.html` when running
`native/tests/linux-harness/ui.py` under Xvfb. Use `UI_ONLY` to select groups that use
the available input devices. The shared suite also contains native trackpad and titlebar
checks for the macOS harness.

The macOS WKWebView and Linux WebKitGTK probes share a painted field-text test. It
compares the Inspector, Preferences, Find and Replace, and Footprint Wizard in light and
dark at 1× and 2×. The Linux `webkitgtk` step runs each scale with its own Xvfb screen
and GTK profile. Run the 2× case directly with this command.

```sh
UI_ONLY=field-text GDK_SCALE=2 xvfb-run -a -s '-screen 0 2760x1720x24' \
  python3 native/tests/linux-harness/ui.py redacted-local-path
```

The browser jobs exercise Chromium. The hosted `windows-build` job covers host core logic, host
conformance, packaging and the MCP extension host on every push and pull request. Painted field
text in native Windows WebView2 remains unverified.
