# Waffle EDA release codenames

Waffle EDA names each major release after a flavour. Previews and patch builds keep the flavour of their release. About and the installer notes show the release name and version. Package filenames and update checks use the numeric version.

| Version | Flavour | Release highlights |
| --- | --- | --- |
| 0.7.0 | Apricot Preview | Native format 2.0, source EDA importers, active-document saves, recovery, project hierarchy and infinite sheets. Notebook features were available behind a preference. |
| 0.8.0 | Butter | Query language, project history, macros, project windows, drag and drop, motion settings, PDF reading, tables, slides, Ask AI and ODB++ export. |
| 0.9.0 | Coconut | OrCAD schematics, an agent beside the drawing, colours of imported designs, net colours on schematics, and less memory on large boards. |

Apricot Preview introduced native format 2.0 and its compatibility policy. Designs from pre-release 1.x builds can be re-imported from their original Altium, KiCad or other source EDA project. [Format compatibility](format-versioning.md) · [Upgrading](upgrading.md)

[Coconut release notes](release-notes.md) · [Downloads](../../../releases)

Each release has the disk image, `Waffle-<version>-macOS.zip`, the Windows ZIP and the Debian package, with `SHA256SUMS` and the release notes. Help › Check for updates… reads the release's `waffle-release.json` and `waffle-release.json.sig`, and Install update downloads the ZIP or package for its platform. [Release files](ci.md#release-files-for-install-update)

The planned names after Coconut are Dark Chocolate, Espresso, Fig, Ginger and Hazelnut.
