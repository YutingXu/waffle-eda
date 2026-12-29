# Product assemblies

A Waffle **product** is an ordinary Waffle project that brings together boards and sub-products from other Waffle projects, checks how they connect and fit in 3D, counts every board, cable and part across product variants, and produces manufacturing releases.

- **Child projects are never modified.** Reading, checking, viewing in 3D and releasing a product never writes to any child folder or leaves lock files behind.
- **No overhead on single-board projects.** A project without assembly rows loads no assembly modules and saves the exact same bytes.
- **Boards are found by project ID and proved by revision hash.** Paths are only hints; a pinned revision is verified against its content hash (`root`) every time it is read.

---

## 1. Creating a product

Any saved Waffle project can hold a product assembly — either a project dedicated to the product, for which one empty sheet is enough, or a project that also contains its own documents.

1. Open or create a Waffle project and choose **Tools › Assembly**.
2. The Assembly tab opens on **Overview** (the default view) with **Connections**, **Quantities** and **3D** beside it. When the product defines variants, a **Variants** tab appears automatically.
3. Opening a project never reads child projects in the background. Children are read only when you open the Assembly tab, run **Check design**, or start a release.

---

## 2. Publishing connectors on boards and sub-products

Connections join published **interfaces** (connectors or pad groups) rather than raw pad numbers, so moving or updating a footprint on a board keeps every connection intact.

- **On a board project:** open any PCB, optionally select the connector or pads, and choose **Tools › Publish interface…**. Name the interface, tick its contacts, optionally assign **roles** (for example `power`, `ground`, `spi_mosi`) and mark which contacts are **required**, then click **Publish**. This works directly from the board editor without opening the Assembly tab and applies in one undo step.
- **On a sub-product:** inside a product that installs other boards, choose **Add › Publish connector…** (or open **Contacts…**) and pick an installed board and one of its interfaces. Parent products connect to that published connector without naming boards inside the module.
- **For an already-released board without interfaces:** choose **Actions › Contacts…** on that board's source in the product to store a fallback contact list inside the product (never modifying the child).

---

## 3. Adding boards, sub-products and copies

1. Click **Add board…** (or **Add › Add board…** when variants or loose parts are present).
2. Choose a child project (either a project inside the product folder, a recent project, or via **Choose folder…**).
3. Choose either a **PCB** inside that project or **Whole product** (`pcb: null`) to install another product as a nested module (up to depth 8 and 2,000 boards).
4. Pick a **revision** (a released revision for production, or **Working** during development), an explicit **variant** (or **Base design** — a child's active editor variant is never followed automatically), and **Supply**:
   - **Made** (default): fabricated and released as part of this product.
   - **Bought**: purchased ready-made; counted in **Parts to buy** with its comment/MPN/manufacturer and skipped in the release ladder.
   - **Not supplied**: present for mechanical fit and clearance only (for example a customer enclosure or host board); not ordered and not released.
5. Set **Copies** to install multiple bays or modules at once (for example 4 copies named `Card 1` through `Card 4`). All copies share one **source** row and apply in a single undo step.

If a child project moves on disk, click **Locate board…** to point Waffle at its new folder. For a child inside a nested module, the located path is stored locally on your computer by project ID so the module itself is never modified. On desktop hosts, children stored inside the product folder are opened read-only via `folderOpenChild` without prompting again.

---

## 4. Product variants

A product uses the project's normal variants (**Project › Variants…**).

- **Synced switcher:** when a product has variants, the Assembly tab toolbar shows the active variant selector, synced directly with the status bar.
- **Variants matrix:** open the **Variants** tab to see every board, sub-product, connection, cable and loose part against **Base design** and each variant. Empty cells mean *As in the base design*.
- **Scope of edits:** with a variant active, changing whether an item is **installed**, its **child variant**, **revision**, **cable**, **harness**, **empty slots** or **loose part** writes a choice for that variant only. This holds for the matrix, the details and the **Edit connection** dialog, which names the variant. The name, the position, the boards, the kind of a connection and the pairs of a lead belong to all variants. An edit reads the boards as the active variant has them: a **joint** or cable statement is for the connector of the revision shown, and another revision with other pads keeps its own. A joint statement also holds wherever the board has the same connector, and a note names the boards that changed with it. **Seat from connection** stores the position for that variant only when it is another one there than in the base design, and the **Position** section then edits that one.
- **Not installed:** click **Leave out in \<Variant\>** to omit a board or cable in the active variant (shown struck out in the sidebar), or **Remove from all variants** to delete it from the product. Its connections go with it, and so does a cable that then joins no two boards; the message names them. With a connection or a loose part selected, **Delete** does the same as **Remove**. Selecting an omitted item shows **Why \<name\> is not installed**, tracing the decision down the tree with **Decided here** on this product's choice.

---

## 5. Connecting boards and cables

Click **Connect boards…** to join two or more installed boards or sub-products. Waffle supports five connection kinds:

| Kind | When to use | What Waffle checks |
| --- | --- | --- |
| **Touching** | Board-to-board headers, card edges, spring pins, soldered modules | One-to-one pin pairing (plated through-hole pins allow one board per side), roles, ERC pin matrix, supply clashes, joint height/alignment |
| **Wires (harness)** | Discrete wire leads or harnesses with optional inline parts (`via`, e.g. series resistor) and optional `length` | Roles, ERC pin matrix, supply clashes, inline part isolation, 3D wire length against distance/obstacles, BOM quantities |
| **Ribbon** | Flat ribbon cable with 2 to 16 IDC sockets (even ways ≥ 6) | Exact conductor-to-pad wiring from footprint pads, socket face (`front`/`back`) and pin-1 stripe (`first`/`last`), roles, supplies, 3D route/length/folds, maker's **Cable page…** |
| **FFC** | Flat flexible cable (2 ends, ≥ 2 ways), including flex-board edge fingers | Pad-order wiring from connector statements (`entry`, `contacts`, `first`), same-side vs opposite-side ends, roles, supplies, 3D route/length, **Cable page…** |
| **Table** | Ready-made or custom cables with an explicit contact-to-contact wire list across unequal connectors or pitches | Explicit wire list, roles, ERC pin matrix, supply clashes, open/missing contacts (no pitch or way-count mismatch errors), 3D clearance |

- **Connector statements:** Waffle never guesses physical connector orientation in silence. If a ribbon or FFC connector's entry side, contact side or pad-1 location is not stated, Waffle shows a proposal and asks you to confirm it once. If a ribbon key is unstated, Waffle marks it **Assumed** until confirmed.
- **Accept wiring:** once you have reviewed a ribbon or FFC cable's wire table and laid-flat strip drawing, click **Accept wiring** to lock the expected nets and roles; later board revisions flag any wiring drift.
- **Edit…:** changes how the boards are joined without losing the connection: its pairs, its variants and its loose parts stay. When several connections use one cable, **Change** says whether this connection gets a cable of its own or the cable changes everywhere. With a variant active, the dialog shows the cable or the lead of that variant and changes it for that variant only, unless you choose **Everywhere**. To join the boards in another way, switch to **Base design**.
- **Copy pairing…:** repeat a bay's contact pairing across other identical bays by contact name in one undo step.
- **Cable page…:** in **Quantities** or a cable's details panel, click **Cable page…** to export a standalone HTML specification sheet with the laid-flat drawing, socket table and wire-by-wire pinout.

---

## 6. Generic assemblies: joints, empty slots, folded flex and loose parts

- **Joint statements:** for right-angle headers, card-edge slots, M.2/PCIe cards, angled boards, or contactless parts (magnets, coils), select a connector in the details panel and click **Joint statement…** to state where the partner arrives (`opens`), the mating plane distance (`at`) and allowed `play`. **Seat from connection** and clearance checks use this statement instead of assuming bare lands lie flat over each other.
- **Stand-opposite relations:** a direct connection with zero paired pins (`pins: []`) records that two parts or boards stand opposite each other (such as a magnet over a sensor) without joining nets.
- **Mounted board as a host part:** mark a connection with `partIsBoard` when a footprint on the carrier board *is* the soldered module, so it is neither double-counted nor reported as colliding with itself.
- **Empty slots (`Stays empty`):** mark an intentionally unused connector on an installed board (or per variant) as **Stays empty** so its required contacts do not raise open-contact errors.
- **Folded rigid-flex boards:** child boards with valid rigid-flex bend lines are automatically folded via `WaffleFlexFold` when computing contact positions, seating, 3D meshes, clearance and whole-product STEP export.
- **Loose parts:** click **Add › Add loose part…** to add non-PCB items (mains leads, standoffs, compression interposers, busbars, magnets, labels). Give a loose part a quantity, part number, and optionally a connection (`on`), position (`pose`), `thickness`, or box/cylinder `body` so it appears in **Quantities**, **3D**, clearance checks and whole-product STEP export.

---

## 7. Reviewing child updates

When a child project publishes a new released revision:

1. Select the child source in the sidebar and click **Review update…**.
2. Pick the target revision. Waffle compares the product before and after the update as the active variant has it, and names the other variants in which something else changes, and the boards that use the same revision in the base design or in another variant and change with it. It lists every contact, net, role and finding that comes or goes.
3. Click **Accept** to update the source row for all bays that use it, **Accept for selected boards…** to split a subset of bays onto a new source row (in a variant that has a revision of its own, for that variant only), or **Keep** to leave the product unchanged.

---

## 8. 3D view, clearance and whole-product STEP export

Open the **3D** tab to inspect board positions, mechanical fit, cables and clearance:

- **Shared board meshes:** every unique `(child, board, variant)` is tessellated once and shared across all placed copies, with its stack-up solder mask colour, 3D STEP part models, folded flex geometry and child enclosures.
- **Placing and seating boards:** unplaced boards are listed under **No position** (never piled at the origin). Click **Place first board at origin** to start, then select any board to edit its **Offset (X/Y/Z)** and **Turn (X/Y/Z)** or click **Seat from connection** in the **Position** section to align it directly against a mated connector at a chosen height.
- **Picking nested boards:** clicking a board inside a nested sub-product selects the module first; a second click selects the board inside it.
- **Clearance rule:** adjust **Clearance** (default 1 mm) and **Severity** (`Fatal`, `Error`, `Warning`, `Hint`, `Off`) in the 3D toolbar. This saves a single `type: "clearance"` row in one undo step without modifying `.wpcb` rules or waivers. Nested modules keep their own stricter clearance rules for internal board pairs. Clearance findings appear as clickable 3D pins in the viewport and in the **Fit** section.
- **Whole-product STEP export:** open **Export › Product 3D (.step)…** from the Assembly tab toolbar to generate a single AP214 STEP assembly file in a background worker. Each unique board is written once as a STEP `PRODUCT` and instanced at every placed board's 4×4 transform, alongside routed/table cables, loose parts and child enclosures. Boards without a position cannot be in the file; the export and the release name them.

---

## 9. Shared findings and waivers

Assembly checks run as an engine of the shared findings service (`domain: "assembly"`):

- **One list everywhere:** the **Problems** panel, **Check design**, MCP `check`, MCP `assembly_report`, the **Assembly** tab and the **Release** gate all read the exact same findings, severities and waivers.
- **Electrical rules from ERC:** pin conflicts use the owning product's ERC connection matrix; supply clashes (`+5V` vs `GND`, `VBUS` vs `+3V3`, transitive shorts across joined nets, and crossed supplies) use the shared ERC supply rule.
- **Waivers:** waivable findings can be waived from the Assembly tab, the Problems inspector, or the Release dialog. Assembly waivers always require a written **reason** (printed in releases) and are stored in the product's `project.waivers` — never in a child. Waivers recorded in a released sub-product automatically carry up while they remain valid. Non-waivable findings (missing/unread boards, unknown cable wiring, unreleased children) must be fixed before releasing.

---

## 10. Nested releases and comparing builds

Click **Release assembly…** in the Assembly tab (board-only **Release revision** redirects you here on a product):

1. **Release ladder (deepest first):** every child project all the way down must be at a frozen released revision (or obsolete with a waiver). If any child is unreleased or changed, the dialog lists them deepest first with **Open \<Project\>** buttons so you release each child in its own window. A child left on **Working** whose saved design already equals its newest released revision is taken up automatically at that revision (shown in the dialog).
2. **Build quantities:** enter how many products to build (a single count on simple products, or per-variant counts plus optional **Also build the base design** on products with variants).
3. **Shared checks and waivers:** review all blocking findings across every built variant (and Base design). Entering a reason for a waivable check records a waiver on the draft copy **before** freezing the product revision so the frozen snapshot and `designHash` always agree.
4. **Release package:** Waffle generates one ZIP / folder containing:
   - fabrication and assembly packages for each unique PCB order across the tree;
   - `Connections.csv` (or `Connections/<Variant>.csv`) and `Quantities.csv`;
   - `Cables/<Name>.html` maker sheets for every ribbon, FFC and table cable;
   - `<Product>.step` (or `3D/<Variant>.step`) whole-product AP214 STEP assemblies for every placed build;
   - `assembly.json` manifest citing every revision, variant, order and waiver.
5. **History and comparison:** the build record is saved in `project.releases` (referencing children, never copying them). Click **Releases…** to **Compare…** any two assembly releases across variants or run **Check again** to verify whether the current children still match a past build.

---

## 11. MCP and command line

Every assembly workflow is also available headlessly through `mcp/server.py`:

- `assembly_report` (`findings`, `tree`, `instances`, `interfaces`, `connections`, `cables`, `variants`, `quantities`, `outputs`, `clearance`, `before_release`, `releases`, `why`, `trace`, `uses`, `try`, `compare`)
- `edit_assembly` (`add_board`, `add_part`, `set`, `remove`, `connect`, `copy_pairing`, `update_revision`, `place`, `seat`, `publish`, `choose`, `set_clearance`, `connect_cable`, `set_cable`, `set_connector`, `accept_wiring`)
- `release_assembly` (with `dry_run`, `build`, `freeze`, `overrides`, `jobs`)
- `check`, `waive`, `waivers` (with `domains: ["assembly"]` and `variant`)
- `run_command publish_interface`

See [MCP and command line](mcp-and-cli.md) for full tool arguments and examples.
