# Working with MCAD (IDX, IDF, STEP)

Waffle exchanges the board with mechanical CAD in three ways:

- **IDX** (ProSTEP iViP EDMD XML): the incremental format of SolidWorks PCB, Creo ECAD-MCAD Collaboration, NX, Fusion and Altium MCAD CoDesigner. Changes go both ways, item by item, and each one can be accepted or rejected.
- **IDF 3.0** (`.emn` board and `.emp` library): the older fallback that every MCAD tool reads.
- **STEP**: an enclosure as a reference body, its clearance to the components, and a board shape a mechanical engineer edited.

Everything lives in **File › Import**, **File › Export** and the **MCAD panel** (Window › Panels › MCAD).

## The frame of the files

Every file has millimetres, X to the right and Y up seen from the top, and angles that turn counterclockwise. Components on the bottom are mirrored. The height zero differs:

- **STEP**: the bottom of the board's lowest dielectric (the laminate, without copper and solder mask). An enclosure's offset and section heights use it too.
- **IDX**: the outside of the board's bottom, solder mask included.
- **IDF**: a mounting height counts from the board side the component is on.

Each file but IDF states this in words, with the step between the two zeros for the board's stackup: IDX in the board's `FRAME` property, STEP in its `FILE_DESCRIPTION`. The export report says it for all three.

## The IDX round trip

1. **File › Export › IDX baseline…** writes the board for MCAD, and Waffle records it as the baseline. The file contains:
   - the board outline (exact arcs), cutouts and thickness;
   - every component as a placed body: designator, value, package, height, side, a locked flag and its 3D model's file name. The body is one outline and one height: those of the 3D bodies on the component's own side, else of its 3D model, else of the body Waffle makes from the footprint. Altium stores 10 mil for a STEP body whose height was never set; Waffle reads such a height from the model, if it is loaded. The export report says which, and names the components left out because the variant does not fit them;
   - plated and non-plated holes: free holes, plus the non-plated holes of footprints (mounting pegs); a slot is its outline;
   - keep-outs and keep-ins with their heights;
   - on a flex board, its bends (angle, radius and the bend line), its rigid and flexible regions and its stiffeners, each with its own height; a part sits on the region or stiffener under it.
2. MCAD moves, rotates or flips components, changes the outline, and adds holes and keep-outs. It sends a change file back.
3. **File › Import › MCAD changes (IDX)…** reads it (IDF `.emn` files are accepted here too). The MCAD panel then lists one proposal per change:
   - Bends, regions and stiffeners that MCAD changed, added or removed are listed as notes. Edit them in Waffle.
   - What Waffle does not apply is listed as a note too: another board thickness, component height, mounting height or keep-out layer, and the components, pin holes and vias a complete file no longer has.
   - A complete file (a baseline) replaces the waiting proposals of earlier IDX files. A change file replaces only those for the objects it mentions, and a response replaces none. A new hole without an identifier counts as mentioned when the file repeats it, or has a new hole that overlaps it and is not closer to another hole of the same earlier file. A new keep-out without an identifier counts when the file has the same shape.
   - **Accept** applies it as one undo step. **Reject** leaves the board as it is.
   - A proposal says "Changed here since the import" when you edited its object after importing the file, and "Changed here since the last export" when you had edited it before the import and MCAD has not been sent that edit. Accepting it still applies the file's state over your edit.
   - "MCAD worked on an older version" means that MCAD started from a version older than the last one you sent: your later change is not in it.
   - "Made for the board …" means that the file belongs to another board: one of the project, or one that is not in it.
   - What the file has but Waffle can't read, such as a hole without a shape, stays as it is on the board and is named in a note. It is not taken for a removal. An area with one unreadable shape stays as it is whole. With an unreadable cutout the board keeps all its cutouts and holes.
   - A component that MCAD has in several places gives one proposal for each. Accept the right one on its own: Accept all leaves them, also when only one is waiting.
   - Hovering a proposal previews it on the canvas. Clicking it zooms there. For a component or a hole the status line then lists the nets of its pads and the nets whose copper is closer to it there than their Clearance rule allows. Poured copper is not counted, as it is poured again.
   - **Review…** opens the visual diff of the board with every pending proposal applied.
   - **Accept all** and **Reject all** apply or reject everything in one undo step.
4. **File › Export › IDX response…** sends the answer back: each change marked accepted or rejected, with the reason you typed. Each received file with decisions you have not sent yet gets its own response file.
5. Later Waffle edits go out with **File › Export › IDX changes…**. This exports only what changed since the baseline or the last change set (added, changed and deleted objects, each a new version of its IDX item).
   - When the board's thickness changed, what stands on its top face goes out again too, as its height in the file is another. A change file without a board is read with the thickness MCAD was last sent.
   - Versions go on over a new baseline, and an object that was deleted and restored is a new version.
   - What MCAD refused in a response is named with its reason, and goes out again with the next changes.
   - Undo brings the board back, but not the record of what was sent: a change you undo after sending it goes out as a change back.

If you accept an IDX proposal for an object with unsent local edits, Waffle sends that object once more on the next changes export. Waffle tracks changes per object, so even overlapping moves can trigger a resend. This keeps a placement decision from hiding a local package or height change.

Waffle compares the fitted package geometry as well as its name and height. For a component with a STEP model it compares the file itself, so another file of the same name counts as a change. Older baselines without this information can resend unchanged components once, on the first changes export. So can baselines from Waffle 0.8.9 and earlier for components with 3D bodies, whose heights and outlines were not those of the bodies.

**Identity.** Waffle keeps IDX identifiers stable across round trips:

- Waffle objects are numbered with their own ids (SystemScope `ATRIUM`), the board too. The board item also has the document's and the project's id as properties. A baseline from Waffle 0.8.9 or earlier called every board `board`; that number stays until the next baseline.
- Objects MCAD creates keep MCAD's SystemScope and Number, mapped to the Waffle object that was made for them.
- The map, the baseline and the received proposals are saved with the board (`doc.mcad`, project format 1.3).
- Components without a known identifier match by designator; holes and keep-outs match by position.

Accepting a change also records it as MCAD's state and version, so it is not sent back as a Waffle change, and the next version sent is one higher.

Files are named after the board. Two boards of one name get their id in the name too.

**What an accepted change becomes.**

- An outline or cutout keeps the lines and arcs of the file. A curve written as short lines becomes an arc when the arc stays within 0.01 mm of the lines (0.03 mm for a STEP file). Contours the file did not change stay exactly as they are on the board.
- A route keep-out blocks tracks, vias, pads and copper. A via keep-out blocks vias only. A component keep-out or a keep-in bounds component bodies and does not cut copper. The batch design rule check reports a body that enters a component keep-out of its side, lies partly outside the keep-ins of its side, or rises above one (Component Keep-outs, with the built-in checks). The placement tools do not steer clear of these areas.
- The heights of a component area count from the board's surface outwards. "From 3 mm up" bars every component taller than 3 mm, "up to 3 mm" bars all of them (the space between the board and 3 mm).
- Waffle 0.8.9 and earlier stored the height that an IDF file allows as "up to 3 mm" too. The check cannot tell the two apart, so in such a keep-out it reports a part that rises above the height and names one that stays below it as not checked. Import the file again to settle it.
- An area of several shapes is several keep-outs on the board and stays one object in MCAD. Openings in an area are not kept, and a note says so.
- Route, via, test point and thermal keep-ins, and test point and thermal keep-outs, keep their type and go back with it. Waffle does not check them and they block nothing.

## IDF 3.0

- **File › Export › IDF 3.0 (.emn, .emp)…** writes:
  - the outline (arcs as included angles);
  - drilled holes (PTH/NPTH, BOARD or the owning designator); IDF 3.0 holes are round, so a slot is a cutout loop on its outline;
  - place keep-outs (their height is the tallest component allowed; 0 allows none), route and via keep-outs, and keep-ins as `.PLACE_OUTLINE` with the most height a component may have. A keep-out that is only a layer of space, such as from the board up to 3 mm, is written with height 0, and the export report says so;
  - placements (locked parts are ECAD-owned);
  - no bends, regions or stiffeners: IDF 3.0 describes a board of one thickness, and the export report lists what was left out;
  - one `.ELECTRICAL` package per footprint, outline and height; a mirrored part has its own, reflected package.
- **Import.** Choose an `.emn` in File › Import › MCAD changes (IDX)…, together with its `.emp` to compare component heights as well. IDF has no identifiers, so components match by designator and holes by position and diameter.
  - IDF 3.0 and 2.0 are read; any other version is refused. IDF 2.0 does not state plating, so new holes are proposed as non-plated.
  - Waffle 0.8.9 and earlier counted the angle of a component on the bottom from the top side, and wrote the upper limit of a keep-out as its height. Waffle knows these files by their header and reads them as they were meant. When a mechanical tool has written such a file again without that header, a note tells you that the angles of the bottom components look counted the other way round. 0.8.9 itself does not read the new files that way, so exchange with the same version on both sides, and export a new file for MCAD after an update.
  - Components marked `UNPLACED` stay where they are.
  - `.PLACE_REGION` is the area of a group of components. Waffle has no such area and names it in a note. (Waffle 0.8.9 and earlier wrote their keep-ins there; those are still read.)
  - Keep-outs from an `.emn` imported with Waffle 0.8.9 or earlier were stored as the space below their height. They can't be told from real ones, so they stay as they are: import the file again to correct them.
  - Sections and incomplete records that are not read are named in a note.

## Enclosures and STEP

- **File › Import › Enclosure (STEP)…** shows the enclosure in the 3D view as a translucent reference body.
  - The MCAD panel places it: an X, Y, Z offset and a turn about Z, in the STEP export's frame (Y up, the bottom of the bare board at z = 0).
  - An enclosure drawn round a board STEP that counts from the board's origin, as Altium writes it, is placed at that origin.
  - The STEP file is stored with the project's imports. After the project is opened again, the MCAD panel, the 3D view, a full design rule check and a release read it from there. A project folder whose `.waffle/imports` was left out needs the file to be imported again.
  - Until the enclosure is loaded, the design rule check, `run_drc` and the release check say that it was not checked, and do not pass.
- **Clearance.** Every component body and the board are measured against the enclosure's triangles, in the MCAD panel, the design rule check and `mcad_status` alike:
  - A STEP model counts by its own shape. Other components count by their extruded body, or by an estimated one at the part height, which the 3D view and STEP do not always draw (see below).
  - Components closer than the clearance are listed and tinted red in 3D, and outlined on the canvas. A component wholly inside a wall counts as a collision.
  - The flat board may touch the enclosure it rests in, along a curved edge too. It is reported where it goes more than 0.03 mm into it.
  - The board's holes are open, so a pin or a screw post may stand in one. A mounting hole without plating, a body or a model has no part body of its own.
  - A board with bends is checked flat and folded; folded, the board keeps the clearance too.
  - A Component Clearance rule can set another enclosure clearance for the components it names, or exempt them. Without such a rule the enclosure's own clearance holds. The panel lists these components, and `mcad_status` names them in `by_rule`.
  - Online DRC checks Component Clearance while you edit, and finds what a full design rule check finds. The enclosure is included on a board that has a Component Clearance rule; without one, only **Run DRC** checks the enclosure. A moment after an edit it measures the components that the edit changed against their neighbours. The first check of a board, and one after a change to the rules, the library, the stack-up or the enclosure, measures all of them.
  - Online DRC reads the 3D models that the Component Clearance and Height rules need in the background, once. Until then, and while components wait to be measured, **Problems** says so and the status bar does not show "0 problems". When a model cannot be read, Problems says how many components were not fully checked, and **Run DRC** lists them. The Online box of Component Clearance, under **Check selection** in the design rules, turns this off.
  - Components without a 3D body, and those whose body or 3D model is missing, only partly read, scaled or of a kind Waffle cannot draw, are listed as not checked in full. A component that the bill of materials leaves out, or a net tie, with no body, model or height has nothing standing on the board and is not listed.
- **Derive** proposes board geometry from the enclosure:
  - **Section** cuts the enclosure just above a height (default 0.5 mm above the surface that components stand on). The wall round the board, pulled in by the inset, becomes the outline, and what stands inside it becomes keep-outs. Parts that touch count as one, so a wall of several parts is a wall. The wall is the smallest one that holds the whole board. When none does, it is the one that holds most of it, and a note says how much of the board lies outside. With no closed wall, a note says so.
  - **Face** picks a horizontal face over the board. A downward one, such as a lid or the underside of a boss, limits the parts under it to its height above the surface they stand on: one over the whole board becomes a keep-in, any other a component keep-out for taller parts. An opening in the face is left free, and a note names the parts of the enclosure that reach lower than the face. An upward one, such as the top of a post, keeps components out only where the enclosure is solid down to the board. A lid or a bridge has room under it, so a note points to its underside.
  - Limits are derived for the top of the board only.
- **File › Import › Board outline (STEP)…** reads a board that MCAD edited and saved as STEP:
  - The board is a flat slab: an upward face over a downward one of about the same size. Of the three largest, the one with the most holes and cutouts is taken. A note names other flat bodies that can be boards or parts of one, such as the second board of an assembly or the other rigid part of a rigid-flex board.
  - The board must lie flat, with Z up. One that stands on edge is refused.
  - Sections through the board, one for each depth at which its openings differ, give the outline and its inner loops. Round loops up to 6.5 mm become holes; other loops become cutouts.
  - Most exports leave out the vias, or drills below a size. A drill size that the file lacks, with every smaller size lacking too, is taken as left out: those holes are kept and named in a note, not proposed for removal. Vias are judged apart from the other holes.
  - A file that counts from another origin, such as the board's own (Altium) or the drill origin (KiCad, on request), is moved to the board when its outline or its holes only fit there. A note gives the distance, and says when only the shape of the outline tells it. In a file that Waffle wrote, an outline that moved without the holes is a change.
  - The changes come in as proposals. Plating is not in a STEP file, so new holes are proposed as non-plated.
  - Blind and buried vias and back-drills are recognised. A new opening that goes only part of the way through the board is named in the list and not applied.
- **What is read from STEP.** B-rep solids and shells on planes, cylinders, cones, spheres, tori, B-spline surfaces and surfaces of revolution and linear extrusion. Faces on other surfaces are drawn flat or left out, tessellated solids are left out, and a scaled or mirrored placement is drawn without its scale; the import report counts them. Compressed files (`.stpz`) are not opened.
- **Re-exporting STEP** keeps entity names stable so MCAD can re-link:
  - Each component's product and placement are named by designator, and the placement has the property `Waffle ID` with the ID of the part. The board's placement has the ID of the board document.
  - A 3D model that a KiCad part only names is read from the KiCad 3D model folders you chose (see [importing](importing.md#kicad)). The preview names a file that was not found, and a body drawn from the footprint stands in for it.
  - A part that names no 3D model is drawn from the body outline of its footprint, or from the courtyard round its terminals. Where the footprint has neither, as for a hole, a fiducial, a test point or a connector of pads alone, the 3D view and STEP show the pads and no body, as Altium does. The 3D view says how many parts have no 3D body, and the STEP preview names them.
  - A STEP file holds a model at any size, but not stretched by a different amount in each direction. A box of the stretched size stands in for such a model, and the preview says so. The 3D view and GLB show it stretched.
  - The export is byte-stable for an unchanged design: the header date is fixed unless a date is given, as MCP `export_step` and Output Jobs do.

## MCP

| Tool | What it does |
|---|---|
| `mcad_status` | Read-only. Baseline, changes since it, pending proposals (`changed_here` marks one whose object was edited since the import or the last export, `outdated` one MCAD made from an older version, `other_board` one of a file for another board), what MCAD refused, the files whose decisions were not sent (`unanswered`) and the identity map. `affected` adds the nets each pending component or hole touches at its new place. With `enclosure` (a STEP inside the project folder): the clearance of the components and the board, flat and folded, with `complete: false` and the parts that could not be checked in full (`incomplete`), and `derive` proposals. |
| `import_mcad_changes` | Reads an IDX, IDF or STEP file (`path` inside the project folder, or `text`) and returns the proposals. `library` is an IDF board's `.emp`. `accept` / `reject` take ids or `"all"`. Finishes as a proposal file, or a write with `mode: "write"` on an `--allow-write` server. |
| `export_idx` | `kind`: baseline, changes, response or idf. Writes into `<project>-outputs/mcad/`. `pin_holes` and `vias` add plated footprint holes and vias; later change sets keep to what the baseline had. Recording a baseline or change set is a proposal (or write). A response answers one received file (`batch`) and is recorded as sent only with `record: true`; `stats.others` lists the files still to answer. |

## Security

Imported files are untrusted:

- **XML** is read by Waffle's own reader (`app/shared/parsers/mcad-xml.js`):
  - A DOCTYPE or any entity declaration is refused.
  - Only the five predefined entities and character references are decoded.
  - Size, element, depth, attribute and text caps apply.
- **STEP** is read by the bounded reader in `app/packages/mcad-dxf/step-import.js`.
- **No fetches.** Nothing a file references (3D models, schema locations) is ever fetched.
- **MCP** reads input files only from inside the project folder, and writes only into `<project>-outputs/`.

## Format notes and uncertainty

IDX support was written from public knowledge of the EDMD 3.0 schemas (PSI 5, IDX 3.0/4.0 "simplified" representation), not from the XSDs. Files are checked against a structural schema in `app/packages/mcad-dxf/mcad-idx.js`: elements, children, required fields, enumerations, unique ids and resolved references. The structure has not yet been verified in a commercial MCAD tool. The details least certain are:

- **Change entries.** Each change is written as one `computational:Changes` element (`NewItem`, `PredecessorItem`, `IsAttributeChanged`, `Comment`). Responses add `Accepted`. The reader also accepts nested `Change` elements.
- **Arcs** are written as `d2:EDMDArc` with start, mid and end points. `Circle3Point` and `Line` are read.
- **Bottom-side components** are written as a mirrored 2D transformation (determinant −1), a zOffset of 0 and a `SIDE` user property. Their bodies extend downward from the board bottom.
- **3D models** are referenced by a `foundation:Model3D` (`pdm:EDMDModel3D`) with the file name only.
- **Keep-outs.** Copper-layer keep-outs are written as `KEEPOUT_AREA_ROUTE` and all-layer keep-outs as `KEEPOUT_AREA_COMPONENT`. Keep-ins are `KEEPIN_AREA_COMPONENT`, for keep-out graphics with `mcadKind: "keepin"`. An unbounded height is written as 1000 mm. Heights count from the board's surface, those under the board as negative numbers, as a bottom component's body does. An area on one side has that side's zOffset; one for both sides has none. The reader takes an area with a zOffset in the board's frame, one without from the surface.
