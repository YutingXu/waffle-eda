# Format versioning (for contributors)

A native project is a folder whose `.waffle` manifest and native text members carry their
format version in a bounded first-line header. A PCB, schematic, component definition,
drawing or panel is one regular file with the corresponding `.wpcb`, `.wsch`, `.wlib`,
`.wdraw` or `.wpanel` suffix. The first public native version and the amended writer's
version are both `2.0`. Opening an existing file leaves its bytes and version intact.

## Native folder compatibility

The manifest must cover every live native member's minor version within the same major.
Archived snapshot members retain their own versions. Scoped opens check the same live
member rule as full project verification. A writer stamps newly authored native owners
with the current native version. A scoped edit preserves the file's existing header
unless the header itself changes or an eligible upgrade is published.

| Saved content | Reader behavior |
|---|---|
| Known current content | Validate and open. Newly written document and definition headers carry a `requires` array. An older saved header may omit it. |
| Additive same-major content | Project the known fields and keep opaque optional records and fields, including `x-*` values, at their authored locations. Preserve raw key and value spans, whole opaque rows and physical line endings through unrelated edits. Pass untouched opaque members through by digest. Refuse a change that cannot retain the unknown bytes. |
| Unknown required feature in a representable owner | Open the known subset read-only. Report the exact token and its minimum native reader format from `readerRequires` when present. Otherwise report the file's actual format. The version entry supplies a diagnostic, and the reader still needs the feature implementation. |
| Future major | Refuse unless `compatibleWith` declares a subset the reader supports and can validate. A valid subset opens read-only. |
| Required `continuation-parts-v1` | Refuse directly from the header with the token and the declared format. The current format has no continuation reader or writer. |
| Malformed supported data | Fail validation, including when a recognized row also carries opaque fields. |

Use the published schema's `header` definition for the first physical row and its
owner-specific record definition for known data rows. Use `amendedOwnerHeader` when
testing new output from the amended writer. The full file validation also checks
encoding, capabilities, membership, ID and record ordering, and digests.
[Native format](format-2.md#canonical-records-and-dimensions) · [Record schema](../integrations/vscode/schema/waffle-folder-record.schema.json)

## Save-only minor upgrades

The first public way to write format 2.0 has no prior released native minor to upgrade.
When a later release needs a value-level adjustment, register a pure function for
each adjacent pair, from version X.Y to X.(Y+1). Pass a private value copy of the
header and records, keep the owner's kind, ID and references stable, and validate
the result. A missing step in the chain cannot be treated as a successful upgrade.
The registry is in `app/format-2-upgrades.js`.

Open uses the transformed projection for reading while retaining the original saved
byte identity and tokens. The only operation that can publish the upgraded owner
is an explicit Save of the eligible active document. Its saved manifest must cover
the new version and the transaction must verify the original raw digest. Unrelated
owners keep their versions and bytes. If unknown bytes cannot be carried through
the transformation, leave that owner unupgraded and preserve its raw syntax for
ordinary supported edits. Open, preview, idle hydration, autosave, recovery, Save All
and headless reads never migrate authored files. A public major migration requires
a documented workflow and a verified complete backup or a new folder.

Save and recovery use the local file protocol and perform zero Git operations.
The Git panel, CLI or MCP can act on Git only through their explicit commands.
Recovery descriptors, archive discovery, proposals and user stores have independent
versions. [Durable save and recovery](format-2.md#durable-save-and-roll-forward-recovery)

The desktop release table in `app/shell/workbench/update-check.js` and the headless writer registry
in `mcp/automation.py` identify the first release of a public format. Update both,
the schema, the independent reader checks and the guards when publishing a change
to the contract. Add physical fixtures with new digests. Keep released fixtures,
including synthetic future formats, locked to their original bytes and stamps.

Before Apricot's first publication, its 2.0 rule representation was frozen as native query language v1. Six **unreleased** fixture manifests contained 108 private selector tuples on 100 rules. The freeze ledger records every affected manifest and complete project digest before and after replacing those scope fields. The regression reconstructs the exact earlier bytes, including the future-minor annotation, and verifies that the new reader diagnoses the retired tuples. It also checks a bound scope and a one-row manifest edit. The 33 retired single-file design fixtures retain their historical hashes. [Scope format](format-2.md#rule-scopes) · [Scope freeze ledger](../tests/fixtures/format-2/apricot-rule-scope-freeze.json) · [Verification](../tests/checks/apricot-rule-scope-format.cjs)

Apricot Preview freezes [the engineering notebook records](format-2.md#engineering-notebook) in native **2.0**, with notebook features on or off. The preference changes editing and presentation. With notebook features off, the notebook remains readable and read-only. The ordinary writer retains each supported notebook record, its ID, references and authored fallback during unrelated edits. Reopening with notebook features on resumes editing the same data. A project ZIP includes the verified saved asset closure in either preference state.

The immutable `notebook` fixture covers sheet text, equations, calculations and a manifest rule, table and To-do widget state, a shared Review thread and reply, the Notes print default, sticky notes, callouts, ink, attached images and a PDF clip. It includes a missing extension widget's retained image fallback. The compatibility guard locks the actual owner and asset bytes. The native compatibility test opens the fixture through desktop and headless projection and verifies that a one-row electrical edit keeps the notebook and shared assets. [Physical project](../tests/fixtures/format-2/notebook)

The immutable `instrument` project includes a 2 × 2 PNG, the repository's
tray STEP model under two model names, an unresolved mechanical model, and released
revision A beside draft B with its edited library pad. Its retained KiCad source records a footprint angle beyond
native nanodegree precision. The archive and CLI tests reopen the project, save a
single-owner edit and compare the archived assets byte for byte. The editor test
discards and restores the retained precision through ordinary Save and Undo.
[Physical project](../tests/fixtures/format-2/instrument)

The immutable `schematic-curves` project carries the optional schematic fields that a 2.0 reader
keeps as ordinary item and shape values: a symbol circle, a symbol editor arc, ellipses
(`ellipse {a, b, sweep}`) and Bézier curves (`bezier {controlPoints}`) beside their points, a sheet
arc in the board form, and the signal, polarity, tags, netClass and diffPair directive fields on wires
and net labels. Releases 0.8.0 to 0.8.10 open, draw and re-save it with those fields intact.
[Physical project](../tests/fixtures/format-2/schematic-curves) · [Curves](../app/packages/schematic-authoring/sch-curves.js)

The immutable `auto-junctions` project carries the optional junction field `auto: true`, which marks a junction
that automatic junctioning placed, so it is pruned when its wires no longer need it. A junction without the field
is manual, as every imported junction is. A 2.0 reader without the field keeps it as an ordinary item value and
treats the junction as manual. [Physical project](../tests/fixtures/format-2/auto-junctions) · [Junctions](../app/packages/schematic-authoring/wire-edit.js)

The immutable `flipped-models` project was written by 0.8.7, which drew the attached 3D model of a flipped part half a
turn off its pads. The correction is a projection used for reading, so opening writes nothing: a model nobody placed is
shown over its pads, and a pose placed by hand on a part, or stored on an older mirrored definition, is shown as it
was. A part's pose that differs from its definition's only in height is a standoff and places nothing. Two optional
fields are written since: `modelTurned` on a mirrored definition, and `placed` on the pose of a part's `model3d`:
true for one that may equal the definition's and is still placed by hand, false for one that includes the half turn
though nobody placed it, so that a merge with a branch that flips the part leaves the model over its pads. A 2.0
reader without them keeps them as ordinary values, shows stored poses alike and shows the other models of flipped
parts half a turn off, as it always did.
[Physical project](../tests/fixtures/format-2/flipped-models) · [Models on flipped parts](../app/kernel/model/model.js)

The immutable `turned-over-footprints` project carries the optional field `turnedOver: true` on a definition whose bottom
footprint was turned over left to right and which mirrors no other definition, as EAGLE and EasyEDA Standard boards import.
An EAGLE import also writes `false`, for a package that was not turned over: without the field, the side of its parts tells.
A flip here turns a footprint over the same way and is known by `mirrorOf`. Altium, KiCad and EasyEDA Pro turn it over top
to bottom, which is half a turn round from that, so the field decides the rotation that files for them, pick and place
files and fabrication data state. The geometry is stored as drawn either way. Releases 0.8.0 to 0.8.9 open, draw and re-save
the project with the field intact, and state those rotations half a turn off, as they always did.
[Physical project](../tests/fixtures/format-2/turned-over-footprints) · [Sides and rotations](../app/kernel/model/model.js)

The immutable `folded-bends` project carries the optional field `bendAngle` on a bend of `stackup.bends`. A bend's
`angle` is a fold from -180° to 180°, up when positive, and is stored as every clockwise angle is, in [0, 360): 270° for a
fold of 90°, 90° for one of -90°. That says the direction of every fold but a half turn, so a half turn down is stored with
`bendAngle: -180000000000` beside it. The field counts only beside an `angle` of half a turn. Releases 0.8.0 to 0.8.8 open
and re-save the project with the field intact; they show a fold down as a half turn up, as they always did, and an edit of
the stack in them saves that. A half turn saved without the field reads as a fold up.
[Physical project](../tests/fixtures/format-2/folded-bends) · [Folds](../app/kernel/format2/format-2-values.js)

The immutable `pour-minimum-clearance` project carries the optional field `clearanceMode: "minimum"` on a polygon. A
polygon's `clearance` replaces the gaps of the clearance rules. With the field it is only the least the pour keeps: a
larger rule gap applies, a rule that goes below another replaces it, and the pour fills to the edge of keep-outs, as a
KiCad zone does. Releases 0.8.0 to 0.8.8 open and re-save the project with the field intact;
they refill such a pour with its own clearance alone, and their check of the copper reports where a rule asks for more.
[Physical project](../tests/fixtures/format-2/pour-minimum-clearance) · [Pours](../app/packages/pcb-pours/polygon-pour.js)

The immutable `altium-details` project carries the optional field `sourceDetailVersion: 1` on a sheet and a board. An Altium
import writes it since it reads details that earlier imports left out or read otherwise, among them: the alternate functions of a
pin and the switches of its own text places, the fill, colours and text height of a text frame, a colour or pin type that the file leaves
out because it is 0, texts in the record of another part of a component, mask openings set by a rule, the colours and loss
tangents of the layer stack, and the colours of nets. A copy of the original Altium file compares the design with the same
reading, so a design without the field copies as 0.8.10 read it ([stored imports](../tests/fixtures/altium/reads-0.8.10)). When a
release has the field, a reading that changes later needs a new field and a stored import of that release. Releases 0.8.0 to 0.8.10 open, check and re-save the project with the field and the details
intact, but refuse an Altium copy where the details differ from their own reading. The other fields of this kind (`sourceSheetVersion`, `sourceRecordVersion` and
their like) must not get a new value: a release that does not know the value opens the file, and then refuses the design in
every function that checks the whole model.
[Physical project](../tests/fixtures/format-2/altium-details) · [Altium copies](../app/packages/translator-worker/source-copy.js)

A layer stack edit in an older release loses flex data. Releases 0.8.0 to 0.8.8 keep the whole stack through every other
edit of the board. Saving their Layer Stack Manager writes a stack of what they know, which leaves out free-standing
stiffeners (`stackup.stiffeners`), the region that stays flat (`fixed` on a region) and every field they do not know, and
turns a fold down into a half turn up. Edit the layer stack of a flexible board in a release that has these features. From
0.8.9 on, a stack edit keeps the unknown fields of the stack and its rows, the bends, stiffeners and regions it
cannot read, and the name of a substack the board does not have.
[Layer stack](../app/packages/pcb-stackup/stackup.js)

## Board revisions

Each board revision is one project setting, `boardRevision.<id>`, tagged `waffle-revision-2`, which names the deterministic-gzip chunk packs it reads ([Board revisions](format-2.md#board-revisions)). No 0.8.x reader is keyed to these names. They need no new record kind and leave the manifest at 2.0, so every released reader and native host writes the project. Releases 0.8.0 to 0.8.7 keep the settings as they are through their own edits and carry the packs in a ZIP; they show no frozen revision. A later Waffle that changes a revision's shape uses a new tag: this one then shows that revision as unavailable, keeps its letter and its setting, and opens the project. A revision's snapshot is the native files of its design, read as a project of the format version they were written in: the native upgrades ([Save-only minor upgrades](#save-only-minor-upgrades)) raise an older snapshot as they raise an older project. A release those versions saved is a `release` row with a snapshot asset: readers keep it byte for byte, read its letter only, never convert it, and no new revision takes its letter.

The immutable `revisions` project has Rev A and Rev B released, with Rev A in one pack and Rev B reading that pack and its own (which holds only the chunks A's lacks), and Rev C as the working draft. Rev A has a logo image the working design dropped: Rev A names the asset and the project keeps it. The independent reader rebuilds both snapshots' files from the packs and checks them with the code that checks a project's own. [Physical project](../tests/fixtures/format-2/revisions)

## Butter optional project metadata

Saved queries, saved views, slides, links, link anchors, datasheet references
and datasheet annotations are optional 2.1 manifest records. The manifest
advances when the first such record is authored. Its existing 2.0 document
and library members retain their version and bytes. Removing the last
optional record preserves the published manifest version. These records
need no `requires` token. A 2.0 reader can edit other data while retaining
the optional lines with their original bytes.

The feature switches govern authoring and use in the editor and MCP.
Validation and retention apply even when the features are disabled.
[Physical fixture with all seven record kinds](../tests/fixtures/format-2/butter-project-metadata)

### Required native tables and optional rows

A full table requires `notebook.table.v1` on its schematic and project manifest.
The manifest reference also declares the feature on each affected schematic.
The first upgrade commits both owners together. Ordinary cell edits keep the
manifest untouched.

An existing optional 2.1 project can add the table requirement. Its table
manifest holds `tableBaseVersion: "2.1"` so that removing the last table restores
the original version even if the optional collection later becomes empty.
A project that started at 2.0 records no `tableBaseVersion`: without its last
table it returns to 2.0, or to 2.1 if it then holds an optional record.

[Mixed table and saved-query fixture](../tests/fixtures/format-2/butter-table-query)

Each save is either ordinary or guarded, decided once for its manifest and
members. It is ordinary when this version knows the kind of every row and the
type of every document, both in the saved manifest and in the new one; the header
declares no `compatibleWith` and no requirement other than the table's; and no
file the save changes is itself a 2.1 member without a table. An ordinary save of
a 2.1 project works as in a 2.0 one: settings, sheets, library parts, revisions
and attachments of any type can change, alone or together with the first optional
record, the first table or the removal of the last table.

Any other save of a 2.1 project without a table is guarded. In the manifest only
the seven optional record kinds may change, a 2.1 member keeps its header and the
fields this version does not know, and the only new attachment is a datasheet PDF
the manifest names. So a setting cannot change in the same save as a 2.1 member.
The first table can still be added and the last one removed, with no other change
to the manifest.

A row of an unknown kind keeps its bytes in every 2.1 project. In a project with
a table that is the only limit such a row sets: its known rows and its members
change as usual.

Without a table to remove, a return from 2.1 to 2.0 is always refused. So are an
unsupported version, a new required token other than the table's and, outside a
project that already has a table, an unknown field in a changed optional record.
Recovery decides again from the files it finds, and also finishes a save that an
earlier version acknowledged. In a conflict review, keeping the file on disk for
every path is accepted while this version can write the project, because it
overwrites nothing. Required document capabilities follow their own owner and manifest
rules. One list of cases holds
the three native writers and the browser tests' stand-in hosts to this:
`native/tests/host-conformance/cases.json`.
[Saved query records and consumer APIs](query-language.md#native-record-and-exchange)

## Compatibility fixtures

The native positive and forward-compatibility examples are in
`tests/fixtures/format-2/`. Each project is reopened from physical files against its
expected closure digest. Native opaque records, unknown required features and future
majors follow the native policy above.

Run `scripts/compat-guard.py --check` and
`python3 tests/formats/format-2-independent-reader.py`. The independent reader uses
Python's standard library to verify the disk fixtures, header policy, byte
retention and the published project digest. [Independent reader](../tests/formats/format-2-independent-reader.py)
For an additive native contract change, append a physical example and its digest,
then review `scripts/compat-guard.py --update`. A behavior-preserving code refactor
can record its reason with `--refactor`. Every prior design file and store fixture
remains byte-identical.

## Other persisted data

Each store has its own reader and version. Import checks each store’s supported versions.
Stored values from a newer build retain their original data when this build cannot read them.

| Store | Version | Notes |
|---|---|---|
| Project transaction and private draft | independently versioned | Bound to a native project and its saved member hashes. |
| Preferences | `atrium-prefs` 1 | newer files refused on import; a stored value this build can't read (a new choice) is not used but kept on save until this build sets that key |
| Settings bundle | `atrium-settings` 1 | reads preferences-only files too; newer refused |
| Key map | `atrium-keys` 1 | Unversioned files read as 1. `bindings` holds each changed command's whole key list in the chosen set, as Waffle 0.8.7 and earlier read it. `changes` holds the keys added and removed, which apply in every set, and counts while its copy of the list still equals `bindings`. Opening a file never writes it. A newer version's file is refused on import and left unchanged in the store. |
| Theme | `atrium-theme` 1 | files without the key read as 1; newer refused |
| Workspace layouts | `v: 1` in each layout | unversioned layouts normalised to 1 |
| Library folder index | 7 | Version 1 remains readable offline. Versions 1 to 6 are rescanned into version 7, which keeps each definition’s lifecycle state and the names and unused symbols of EAGLE libraries. Rescanning a folder rebuilds its search metadata and commits the new index atomically. A newer index stays intact. |
| Clipboard history | `atrium-clip-history` 1 | the storage key carries the version, so versions never overwrite each other |
| Extension manifest | `apiVersion` 1 | an unsupported apiVersion is refused by name; an installed extension this build can't load stays in the index (`atrium.extensions.v1`) unchanged |
| MCP proposals | `atrium-ai` | Accepted for a native project only with its saved folder base. |
| ECO files | `atrium-eco` 2 (reads 1) | |

When you change one: bump its version, keep reading the old one (an upgrader in its reader), add a fixture to `tests/fixtures/compat/stores/` and a check to
`tests/formats/compat-stores.cjs`. For local storage, either keep the old layout readable or move to a
new key, so a rollback still finds its data.

## Updates

`app/shell/workbench/update-check.js` (lazy `WaffleUpdate`, prefetched when idle) shows What’s new after an update
and runs the opt-in update check (docs/upgrading.md). Follow the [release signing instructions](ci.md#release-files-for-install-update)
for key custody, signing and rotation. Only the public pin `PUBLIC_KEY` is committed.
The macOS, Windows and Linux hosts read it from
that one line to check Install update, and `scripts/compat-guard.py` checks its format and that it
is a canonical key of prime order.

Upload `waffle-release.json` and `waffle-release.json.sig` with the release. The manifest lists
each file's SHA-256 and size, the project format the release writes and the extension API versions
it provides; the app shows the compatibility notes from it. A build whose `PUBLIC_KEY` is empty
fetches and trusts nothing. When releasing a new format, add it to
`FORMATS` in `app/shell/workbench/update-check.js` with the first Waffle version that writes it.
