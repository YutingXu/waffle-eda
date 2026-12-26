# Working with MCAD (IDX, IDF, STEP)

Waffle exchanges the board with mechanical CAD in three ways:

- **IDX** (ProSTEP iViP EDMD XML): the incremental format of SolidWorks PCB, Creo ECAD-MCAD Collaboration, NX, Fusion and Altium MCAD CoDesigner. Changes go both ways, item by item, and each one can be accepted or rejected.
- **IDF 3.0** (`.emn` board and `.emp` library): the older fallback that every MCAD tool reads.
- **STEP**: an enclosure as a reference body, its clearance to the components, and a board shape a mechanical engineer edited.

Everything lives in **File › Import**, **File › Export** and the **MCAD panel** (Window › Panels › MCAD).

## The IDX round trip

1. **File › Export › IDX baseline…** writes the board for MCAD, and Waffle records it as the baseline. The file contains:
   - the board outline (exact arcs), cutouts and thickness;
   - every component as a placed body: designator, value, package, height, side, a locked flag and its 3D model's file name;
   - plated and non-plated holes: free holes, plus the non-plated holes of footprints (mounting pegs); a slot is its outline;
   - keep-outs and keep-ins with their heights;
   - on a flex board, its bends (angle, radius and the bend line), its rigid and flexible regions and its stiffeners, each with its own height; a part sits on the region or stiffener under it;
   - mechanical constraints (maximum component height, top and bottom).
2. MCAD moves, rotates or flips components, changes the outline, and adds holes and keep-outs. It sends a change file back.
3. **File › Import › MCAD changes (IDX)…** reads it (IDF `.emn` files are accepted here too). The MCAD panel then lists one proposal per change:
   - Bends, regions and stiffeners that MCAD changed, added or removed are listed as notes. Edit them in Waffle.
   - What Waffle does not apply is listed as a note too: another board thickness, component height or keep-out layer, and the components, pin holes and vias a complete file no longer has.
   - A complete file (a baseline) replaces the waiting proposals of earlier IDX files. A change file replaces only those for the objects it mentions, and a response replaces none. A new hole without an identifier counts as mentioned when the file repeats it, or has a new hole that overlaps it and is not closer to another hole of the same earlier file. A new keep-out without an identifier counts when the file has the same shape.
   - **Accept** applies it as one undo step. **Reject** leaves the board as it is.
   - A proposal says "Changed here since the import" when you edited its object after importing the file, and "Changed here since the last export" when you had edited it before the import and MCAD has not been sent that edit. Accepting it still applies the file's state over your edit.
   - Hovering a proposal previews it on the canvas. Clicking it zooms there.
   - **Review…** opens the visual diff of the board with every pending proposal applied.
   - **Accept All** and **Reject All** apply or reject everything in one undo step.
4. **File › Export › IDX response…** sends the answer back: each change marked accepted or rejected, with the reason you typed.
5. Later Waffle edits go out with **File › Export › IDX changes…**. This exports only what changed since the baseline or the last change set (added, changed and deleted objects, each a new version of its IDX item).

If you accept an IDX proposal for an object with unsent local edits, Waffle sends that object once more on the next changes export. Waffle tracks changes per object, so even overlapping moves can trigger a resend. This keeps a placement decision from hiding a local package or height change.

Waffle compares the fitted package geometry as well as its name and height. Older baselines without this information can resend unchanged components once, on the first changes export.

**Identity.** Waffle keeps IDX identifiers stable across round trips:

- Waffle objects are numbered with their own ids (SystemScope `ATRIUM`).
- Objects MCAD creates keep MCAD's SystemScope and Number, mapped to the Waffle object that was made for them.
- The map, the baseline and the received proposals are saved with the board (`doc.mcad`, project format 1.3).
- Components without a known identifier match by designator; holes and keep-outs match by position.

Accepting a change also records it as MCAD's state and version, so it is not sent back as a Waffle change, and the next version sent is one higher.

**What an accepted change becomes.**

- An outline or cutout keeps the lines and arcs of the file. A curve written as short lines becomes an arc when the arc stays within 0.01 mm of the lines (0.03 mm for a STEP file). Contours the file did not change stay exactly as they are on the board.
- A route keep-out blocks tracks, vias, pads and copper. A via keep-out blocks vias only. A component keep-out or a keep-in bounds component bodies and does not cut copper. The batch design rule check reports a body that enters a component keep-out of its side, lies partly outside the keep-ins of its side, or rises above one (Component Keep-outs, with the built-in checks). The placement tools do not steer clear of these areas.
- The height of a component keep-out can mean the height a part may have there (IDF) or the space that must stay free (IDX). A part that rises above it is reported either way. One that stays below it is named in a note as not checked.

## IDF 3.0

- **File › Export › IDF 3.0 (.emn, .emp)…** writes:
  - the outline (arcs as included angles);
  - drilled holes (PTH/NPTH, BOARD or the owning designator); IDF 3.0 holes are round, so a slot is a cutout loop on its outline;
  - place, route and via keep-outs and place regions, with heights;
  - placements (locked parts are ECAD-owned);
  - no bends, regions or stiffeners: IDF 3.0 describes a board of one thickness, and the export report lists what was left out;
  - one `.ELECTRICAL` package per footprint and height; a mirrored part has its own, reflected package.
- **Import.** Choose an `.emn` in File › Import › MCAD changes (IDX)…. IDF has no identifiers, so components match by designator and holes by position and diameter.
  - IDF 3.0 and 2.0 are read; any other version is refused. IDF 2.0 does not state plating, so new holes are proposed as non-plated.
  - Components marked `UNPLACED` stay where they are.
  - Sections and incomplete records that are not read are named in a note.

## Enclosures and STEP

- **File › Import › Enclosure (STEP)…** shows the enclosure in the 3D view as a translucent reference body.
  - The MCAD panel places it: an X, Y, Z offset and a turn about Z, in the STEP export's frame (Y up, board bottom at z = 0).
  - Enclosures up to 2 MB are stored in the project; larger ones must be imported again after reopening.
  - Until a larger one is loaded, the design rule check, `run_drc` and the release check say that the enclosure was not checked, and do not pass.
- **Clearance.** Every component body and the board are measured against the enclosure's triangles, in the MCAD panel, the design rule check and `mcad_status` alike:
  - A STEP model counts by its own shape. Other components count by their extruded body, or by an estimated one at the part height.
  - Components closer than the clearance are listed and tinted red in 3D, and outlined on the canvas. A component wholly inside a wall counts as a collision.
  - The flat board may touch the enclosure it rests in, along a curved edge too. It is reported where it goes more than 0.03 mm into it.
  - The board's holes are open, so a pin or a screw post may stand in one. A mounting hole without plating, a body or a model has no part body of its own.
  - A board with bends is checked flat and folded; folded, the board keeps the clearance too.
  - A Component Clearance rule can set another enclosure clearance for the components it names, or exempt them. Without such a rule the enclosure's own clearance holds. The panel lists these components, and `mcad_status` names them in `by_rule`.
  - Components without a 3D body, and those whose body or 3D model is missing, only partly read or of a kind Waffle cannot draw, are listed as not checked in full.
- **Derive** proposes board geometry from the enclosure:
  - **Section** cuts the enclosure at a height (default 0.5 mm above the board). The wall round the board, pulled in by the inset, becomes the outline, and islands inside it become keep-outs.
  - **Face** picks a horizontal face (a boss or rib underside). Its loops become component keep-outs whose height is the face's distance above the board.
- **File › Import › Board outline (STEP)…** reads a board that MCAD edited and saved as STEP:
  - The board top is the largest upward face. A section half way through the board gives the outline and its inner loops.
  - Round loops up to 6.5 mm become holes; other loops become cutouts.
  - The changes come in as proposals. Plating is not in a STEP file, so new holes are proposed as non-plated.
- **Re-exporting STEP** keeps entity names stable so MCAD can re-link:
  - Each component's product and placement are named by designator, and the placement's description carries `atrium:<id>`.
  - The export is byte-stable for an unchanged design: the header date is fixed unless a date is given, as MCP `export_step` and Output Jobs do.

## MCP

| Tool | What it does |
|---|---|
| `mcad_status` | Read-only. Baseline, changes since it, pending proposals (`changed_here` marks one whose object was edited since the import or the last export) and the identity map. With `enclosure` (a STEP inside the project folder): the clearance of the components and the board, flat and folded, with `complete: false` and the parts that could not be checked in full (`incomplete`), and `derive` proposals. |
| `import_mcad_changes` | Reads an IDX, IDF or STEP file (`path` inside the project folder, or `text`) and returns the proposals. `accept` / `reject` take ids or `"all"`. Finishes as a proposal file, or a write with `mode: "write"` on an `--allow-write` server. |
| `export_idx` | `kind`: baseline, changes, response or idf. Writes into `<project>-outputs/mcad/`. `pin_holes` and `vias` add plated footprint holes and vias; later change sets keep to what the baseline had. Recording a baseline or change set is a proposal (or write). |

## Security

Imported files are untrusted:

- **XML** is read by Waffle's own reader (`app/mcad-xml.js`):
  - A DOCTYPE or any entity declaration is refused.
  - Only the five predefined entities and character references are decoded.
  - Size, element, depth, attribute and text caps apply.
- **STEP** is read by the bounded reader in `app/step-import.js`.
- **No fetches.** Nothing a file references (3D models, schema locations) is ever fetched.
- **MCP** reads input files only from inside the project folder, and writes only into `<project>-outputs/`.

## Format notes and uncertainty

IDX support was written from public knowledge of the EDMD 3.0 schemas (PSI 5, IDX 3.0/4.0 "simplified" representation), not from the XSDs. Files are checked against a structural schema in `app/mcad-idx.js`: elements, children, required fields, enumerations, unique ids and resolved references. The structure has not yet been verified in a commercial MCAD tool. The details least certain are:

- **Change entries.** Each change is written as one `computational:Changes` element (`NewItem`, `PredecessorItem`, `IsAttributeChanged`, `Comment`). Responses add `Accepted`. The reader also accepts nested `Change` elements.
- **Arcs** are written as `d2:EDMDArc` with start, mid and end points. `Circle3Point` and `Line` are read.
- **Bottom-side components** are written as a mirrored 2D transformation (determinant −1), a zOffset of 0 and a `SIDE` user property. Their bodies extend downward from the board bottom.
- **3D models** are referenced by a `foundation:Model3D` (`pdm:EDMDModel3D`) with the file name only.
- **Keep-outs.** Copper-layer keep-outs are written as `KEEPOUT_AREA_ROUTE` and all-layer keep-outs as `KEEPOUT_AREA_COMPONENT`. Keep-ins are `KEEPIN_AREA_COMPONENT`, for keep-out graphics with `mcadKind: "keepin"`. An unbounded height is written as 1000 mm.
