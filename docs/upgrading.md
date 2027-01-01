# Upgrading Waffle EDA

Waffle EDA 0.7.0 Apricot Preview opens native 2.0 project folders. To bring forward a design from Waffle 1.x, re-import its original EDA project, such as the Altium or KiCad source.

## What happens to your projects

Installing the editor leaves your projects in place. Select the project folder or its `.waffle` manifest to open it. An ordinary Save writes the active document and any new assets it references. Save All includes the other dirty documents.

Keep or copy the whole project folder, including its manifest, sheets, boards, libraries, models, assets and hidden `.waffle` directory when present. Save as Zip creates a portable copy of the saved design. Help › Check for updates… lists the native file format for the installed version. [Native project format](format-2.md)

## Settings, key maps, layouts and themes

Everything you export or that Waffle keeps for you carries a version, and newer Waffle versions
read every older one:

| Data | Where | Version |
|---|---|---|
| Preferences | `waffle-preferences.json` from older versions (`atrium-prefs`) | 1 |
| All settings | Preferences › General › Settings sync › Export all settings… (`atrium-settings`: preferences, appearance, key map, panel layout) | 1 |
| Key map | Keyboard shortcuts › Export… (`.waffle-keys`) | 1 (files without a version are read as 1) |
| Theme | the theme gallery's Export theme (`atrium-theme`) | 1 (files without the format key are read as 1) |
| Workspace layouts | stored as preferences (`workbench.layout`, `workbench.layouts`) | 1 |
| Clipboard history | this computer only (`atrium.clipboard.v1`) | 1 |
| Recovery snapshots | this computer only | 2 (version 1 workspaces are migrated) |

A settings file from a *newer* Waffle is refused with "These settings come from a newer Waffle";
nothing is applied, so your current settings stay as they are.

## Extensions

Extensions declare their API major in `waffle-extension.json` using `apiVersion`. Waffle provides version 1. The registry index carries the numeric API major. A package's own `version` identifies its release. Waffle names an unsupported API version before activating the package.

Within API v1, existing method names, command and widget IDs, argument meanings and result fields keep their meanings. New optional fields and contributions are additive. An incompatible change requires a new API major and upgrade notes. Stored widget records refer to their extension and widget by ID, so keep both IDs stable when updating a package. [API reference](extension-api.md) · [Sheet widget contract](extension-api.md#sheet-widgets)

A widget's installed declaration controls which saved properties its callbacks receive. When adding a primitive property, give it a default so existing widgets can render. New list properties appear empty. An older package can update its declared values while the host retains unfamiliar saved properties, including values on surviving list row IDs. Changing a property's type or tightening its bounds requires checking the saved values and planning any migration.

Extensions, console scripts and MCP scripts share the v1 scripting API. Access is checked by the calling host. A widget interaction can update its declared state in one Undo step. An AI provider can propose a design edit through the approved tool path. Explicit write authority is required to apply it. [Scripting](scripting.md)

## Checking for updates

Help › Check for updates… shows your version, its project format and extension API, and the
compatibility notes above.

- **Off by default.** Waffle makes no network request for updates until you turn on
  **Check daily**. Then it contacts github.com at most once a day, and
  **Check now** checks immediately.
- **Signed.** Waffle reads the release manifest from the project's GitHub Releases and verifies
  its signature with a public key built into the app. A manifest that is unsigned, or whose
  signature doesn't match, is ignored. A build with no signing key (development builds) cannot
  check for updates and says so.
- **Installs only when you click.** When an update is available, Waffle shows its notes and a
  download button. The download starts only when you click; Waffle checks its size and SHA-256
  against the signed manifest and discards it if they differ; then it asks where to save it.
  You install it yourself:
  - macOS: open the download and move Waffle.app to Applications, replacing the old one.
  - Linux: install the downloaded `waffle-eda_<version>_all.deb` with `sudo apt install ./<downloaded-file>.deb`.
  - Windows: unzip it and replace the old Waffle folder.
- **Install update (macOS, Windows portable ZIP, Linux Debian package).** These builds also show
  **Install update**. Waffle checks the manifest's signature, the version and the download again
  itself, refuses an older or the same version, and asks to restart; Cancel is the default answer.
  Waffle saves your open documents first; Cancel leaves everything as it was.
  - macOS: Waffle checks that the new app is signed with the same certificate as the copy you run,
    quits, swaps the new Waffle.app in place of the old one in a single step and opens it. If the
    new version doesn't start, Waffle puts the previous one back and says so. If Waffle takes more
    than two minutes to quit, nothing is installed, and Waffle reopens and says so. If it still hasn't quit
    ten minutes later, an alert says so: Force Quit Waffle and open it again. Waffle downloads the
    update itself, so macOS doesn't ask for **Open Anyway** again. Install update isn't offered
    when macOS runs Waffle from a temporary location (move it to Applications and open it from
    there), from a read-only volume such as the installer disk, or from a folder you can't write,
    or for a build that isn't signed with Waffle's release certificate; those offer the download.
    The checks protect against a changed download, not against another program running as you:
    one that can write the folder Waffle.app is in can already replace Waffle itself, and it could
    also change the new version between Waffle's check and the swap.
  - Windows: Waffle quits, swaps the new folder in beside the old one and starts the new version.
    If the new version doesn't start, Waffle puts the previous one back and says so. Your settings
    and the WebView2 data in `%LOCALAPPDATA%\Waffle` are not touched. Install Update isn't offered
    for a folder Waffle can't write, an MSIX install, or a folder holding anything Waffle didn't
    ship: the Waffle folder lists every file it installed, and Waffle names the first other file or
    folder it finds, at any depth, so you can move it out. Waffle never deletes a file that list
    doesn't name: if you save a file into the Waffle folder while it updates, Waffle keeps the old
    folder with that file in it and tells you where it is. The new version gets the old folder's
    permissions, so every account that could start Waffle still can. Smart App Control or
    SmartScreen may ask about the new `Waffle.exe` the first time it starts, as for any download.
  - Linux: your system asks for permission (polkit), then `dpkg` installs the package and Waffle
    restarts. A release that needs other system packages, or a copy not installed from the
    Debian package, offers the download instead. If `dpkg` fails part-way, Waffle shows its
    message; run `sudo dpkg --configure -a` to repair the package.
- **What’s new.** The first time a new version starts, it shows Help › What’s new with a line
  saying which version you updated from.

## When the signature is not valid

Each Waffle version trusts one signing key. **The release manifest's signature is not valid** means the
latest release isn't signed with the key your version trusts. Waffle ignores that release and installs
nothing. Your projects are not affected. The usual reasons:

- **The key changed after your version.** Your version can't update itself past the change. The notes of
  the release that changed the key say so and explain how to reinstall Waffle and check the download.
- **You already have the release that changed the key.** It can show this message until the next release
  is out. Nothing is wrong with your copy.

If neither applies, don't install anything from that release, and tell the Waffle maintainers.

## Rolling back

To go back to an earlier Waffle:

1. Quit Waffle.
2. Install the earlier build from a trusted copy. Replace Waffle.app, install the earlier Debian package with your package manager, or extract the earlier Windows ZIP. Install update never installs an older version.
   If a macOS update stopped part-way, a `.waffle-update.…` folder beside Waffle.app may hold the previous version as `archive/Waffle.app`. Waffle removes that folder the next time it starts and opens a window; to go back before then, quit Waffle and move that app in place of Waffle.app.
   If a Windows update stopped part-way (for example, power was lost), the `.waffle-update-…` folder beside the Waffle folder holds what Waffle needs. What the next start of Waffle does:
   - The new version had not moved in: Waffle removes the update folder. The installed version is the one you had.
   - The new version had moved in: that start is the new version. Once its window has opened, Waffle removes the previous version. If it doesn't get that far, the start after says where the previous version is (`previous` in the update folder).
   - A restore had begun: the new version is still installed and the previous one is in `previous` or `previous.ready`. Waffle doesn't move it back itself; it tells you once where it is.
   - The Waffle folder is missing: no Waffle can start. Rename `previous` or `previous.ready` back to the Waffle folder's name. During a restore the new version sits in `failed`; during the swap it is `stage.ready`.
   To go back by hand, quit Waffle, move the Waffle folder aside, and move the previous version to the Waffle folder's name. A folder holding files Waffle didn't install is never deleted: move those files, then delete the folder.
3. Check that the installed version supports your project format before opening the project. Apricot Preview is the first supported release for native 2.0. Keep the original source EDA project and a copy of the complete saved folder.
4. Export your settings from Preferences › General › Settings sync before updating if you may roll back. An older
   Waffle refuses a settings file from a newer one rather than applying part of it.

Your preferences, key map and theme stay where they are when you roll back; values the older
version doesn't know are ignored, not deleted.
