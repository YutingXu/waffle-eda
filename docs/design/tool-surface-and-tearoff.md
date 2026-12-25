# Architecture & API Spec: Real WaffleDock Tools + OS Tear-Off Windows

This specification defines the settled architecture, APIs, multi-instance invariants, and phased implementation plan for two coupled capabilities:

- **Workstream A — Real `WaffleDock` Integration & Drag-to-Dock** for all 8 interactive CAD tools (moving them onto `<section class="ui-tool-surface">` inside `WaffleDock` and making Update PCB / ECO and Component Classes modeless).
- **Workstream B — True Multi-Monitor OS Tear-Off Windows (`WaffleToolWindow`)** across macOS (`WKWebView`), Windows (`WebView2`), Linux (`WebKitGTK`), and Web — scoped to the 8 CAD tools first (`tearable: true`), with core dock panels deferred to Phase 5.

## Architectural Overview

### Four Core Principles

1. **Strict Modal vs. Tool Separation**
   - `<dialog>.showModal()` is reserved exclusively for blocking decisions, wizards, and global pickers (5 dialogs, plus secondary modal sub-dialogs such as `Design › Sync settings…` and Board Shape's numeric sub-dialog).
   - Interactive, canvas-coupled tools (8 tools) are `<section class="ui-tool-surface">` panels managed by `WaffleShell.openTool(...)` and owned by `WaffleDock`, eliminating `<dialog>` top-layer / `[open]`-vs-`[hidden]` / `:modal { translate: -50% }` mismatches.
2. **One DOM Root, Four Hosts, Zero Feature Branching**
   - Each tool builds its DOM once via `build(ctx)`. `WaffleDock` / `WaffleToolWindow` reparents that exact DOM node across `float`, `left`, `right`, `bottom`, and `window` without re-mounting or recreating state.
   - Tools access `ctx.doc()` and `ctx.win()` instead of global `document` or `window` so they operate identically inside the main editor document or a torn-off satellite `Document`.
3. **CSS Container Queries = The Design / Engineering Boundary**
   - `.ui-tool-surface` sets `container-type: inline-size; container-name: ui-tool;` plus `data-dock-host="float|left|right|bottom|window"` and `data-dock-tabbed="true|false"`.
   - Tools never branch layout in JS on `if (docked)`. Dedicated docked designs adapt via `@container ui-tool (...)` and `[data-dock-host=...]` / `[data-dock-tabbed=...]` as the user drags `.dock-sash` or resizes a window.
4. **Same-Realm Satellite Windows for OS Tear-Off (Aligned with Multi-Instance & `butter.windows`)**
   - Waffle's `workspaceWindow` system (`app/shell/project-io-staging/project-window-client.js`, `WorkspaceWindows.cs`, `main.swift`, `waffle.py`) spawns separate WebViews with separate JS heaps and JSON snapshot RPC for full **document** windows (Schematic on Monitor 1, PCB on Monitor 2).
   - For **tool** windows (Via Fencing, PDN, Thermal, SI, ECO, Board Shape, Panelize, Component Classes), native engines share one JS heap/event loop with the owning parent window via `window.open("about:blank", ...)` + `childDoc.adoptNode(rootEl)`, enabling synchronous `H.setPreview`, `H.highlightNet`, and undo edits with zero serialization.

### Modality Classification

| Category | Host Mechanism | Tools / Dialogs |
| --- | --- | --- |
| **Dockable & Tearable CAD Tools (8)** | `WaffleShell.openTool(...)` (`<section class="ui-tool-surface">`, opens floating by default or remembers `workbench.toolSlots`) | Board Shape (`app/packages/pcb-editing/board-shape-ui.js`), Panelize (`app/packages/panelize/panel-ui.js`), Update PCB / ECO (`app/packages/eco-netlist/eco.js` — modeless), Signal Integrity (`app/packages/si/si.js`), Via Fencing (`app/packages/pcb-editing/via-fence.js`), Component Classes (`app/packages/pcb-editing/component-classes.js` — modeless), PDN Analyzer (`app/packages/pdn/pdn-view.js`), Thermal Analysis (`app/packages/thermal/thermal-view.js`) |
| **True Modal Dialogs (5 + sub-dialogs)** | `<dialog>.showModal()` via `WaffleShell.adoptDialog(...)` | xSignals Wizard (`app/packages/pcb-routing/xsignals.js`), Design Rule Sets (`app/packages/drc/rule-sets.js`), Theme Picker (`app/shell/prefs-theme-i18n/theme-picker.js`), Export Design (`app/shell/project-io-staging/export-design.js`), Variant Management (`app/packages/bom/variants.js`), plus `Design › Sync settings…` (`eco.js`) and Board Shape's secondary `Board perimeter` sub-dialog |

> [!IMPORTANT]
> **Modeless ECO & Component Classes**: `app/packages/eco-netlist/eco.js` and `app/packages/pcb-editing/component-classes.js` both move from `showModal()` to `WaffleShell.openTool(...)`. While open, both subscribe to `H.on("change")`: ECO marks its diff stale with a quiet inline `.ui-notice` + **Re-compare** button if the board/schematic changes mid-ECO, and Component Classes refreshes its class/member lists live.

---

## Multi-Instance & Multi-Display Invariants

Because Waffle supports both `butter.windows` (Writer + Mirror windows for one project across displays) and multiple independent Waffle instances side-by-side, the following invariants are mandatory:

1. **Per-Instance Native Ownership (Zero Process-Global State)**
   - Every editor window (`Desktop` in `main.swift`, `MainWindow` in `MainWindow.cs`, `create_editor_window` closure in `waffle.py`) owns its own armed single-use authorization slot and its own `toolWindows` map. Closing Instance A closes only Instance A's torn-off tool windows, never Instance B's.
   - In web browsers, `window.open` target names are scoped with a per-tab `instanceId` (`waffle-tool:<instanceId>:<panelId>`) so two open Waffle tabs never hijack each other's popup.
2. **Disambiguating Window Titles (`"<Tool> — <Project>"`)**
   - Dock tabs keep the short tool title (`"Via Fencing"`) so dock tab strips stay compact.
   - A tool is a dock panel like any other, so in a dock and in a floating window its tab carries the short title and the close (a floating window's tab strip is its title bar). The tool's own header shows neither, and the strip also carries the tool's controls (see "Float stacking & chrome" below). Torn-off OS utility windows display `"<Title> — <Project>"` (and append `" · <Document>"` when a multi-window session distinguishes documents).
   - `WaffleToolSurface` listens for document switches and project replacement (not for every edit) and updates the OS window title through `WaffleHost.toolWindow({ operation: "update", title })`.
3. **macOS `NSPanel` Deactivation Policy**
   - Torn-off `NSPanel` windows MUST set `hidesOnDeactivate = false` and `isFloatingPanel = false` so focusing a second Waffle instance, a datasheet viewer, or another app never makes torn-off CAD tools vanish.
4. **Owner-Scoped Redock Hit-Testing**
   - `moved` / `dropped` events from a torn-off OS window route exclusively to its owning parent window and hit-test only against that parent window's bounds (same-realm `adoptNode` cannot cross into a different process/WebView).
   - **Wayland / Browser Graceful Dock-Back**: On Linux Wayland (where global window coordinates cannot be read or set) and web popups, drag-back redock is unavailable; the tool header's explicit **Dock back** button and `Window › Move panel…` remain first-class redock paths everywhere.
5. **Non-Fighting Preferences (`workbench.toolSlots`)**
   - Transient CAD tool placements are stored under `workbench.toolSlots` (via `WafflePref`), never mixed into `workbench.layout` or saved named layouts (`Window › Layouts`).
   - `WaffleDock`'s cross-window `prefChanged` handler ignores `workbench.toolSlots` so docking or tearing off a tool in Instance A never disrupts Instance B.
6. **Multi-Document Tools in `butter.windows` (`requiresWriter: true`)**
   - Single-board tools (Board Shape, Via Fencing, Component Classes, SI, PDN, Thermal) run locally in a detached PCB Mirror window.
   - Multi-document tools (**ECO** and **Panelize**) set `requiresWriter: true`. When invoked from a Mirror window, `WaffleToolSurface` forwards `{ kind: "tool-action", action, args }` to the Writer window via `WaffleProjectWindowClient.forward(...)`, focusing the Writer and opening the tool there; executing changes broadcasts `change` back to refresh the Mirror live. The Writer accepts `eco`, `eco-reverse`, `sync-settings` and `panelize`. `args.docId` names the board or panel the Mirror shows, so the tool opens for that document and not for whatever the Writer has in front.
7. **Unified Multi-Monitor Bounds Schema**
   - Native tool window bounds are `{ display?, x, y, w, h }` in CSS pixels (the hosts also accept `left`/`top`/`width`/`height`), clamped to visible display rects (`NSScreen.screens`, `Screen.AllScreens`, `Gdk.Display`) so unplugged monitors never orphan windows off-screen.
   - The last window rectangle is kept in `workbench.toolSlots` (as the slot itself while the tool is in a window, and under `win` once it docks back), so **Pop out** reopens the window where it was.

---

## Workstream A: `WaffleToolSurface` & `WaffleDock` Contract

### 1. Public API (`app/shell/ui/tool-surface.js` via `WaffleShell.openTool`)

`WaffleShell.openTool(spec)` is a tiny lazy wrapper in `app/shell/workbench/shell.js` that loads `WaffleToolSurface` via `WaffleLazy.need("WaffleToolSurface")` and returns a `Promise<ToolHandle | null>`:

```js
const handle = await WaffleShell.openTool({
  id: "via-fence",                    // stable WaffleDock panel ID
  title: "Via Fencing",               // short title (the dock tab); the OS window adds " — <Project>"
  scope: "pcb",                       // optional: "pcb" | "schematic" | "panel" | "any" | string[]
  defaultHost: "float",               // "float" | "right" | "left" | "bottom"
  defaultSize: { w: 760, h: 560 },    // initial floating / OS window size
  minSize: { w: 300, h: 280 },        // enforced by float resize, dock clamp, and OS window
  preferredDockArea: "right",         // quick-dock destination when floating
  rememberPosition: true,             // restore/save slot in WafflePref "workbench.toolSlots"
  tearable: true,                     // Phase 1-4: enabled for the 8 CAD tools
  requiresWriter: false,              // true for ECO & Panelize (forwards from Mirror to Writer)
  action: "via-fence",                // optional action ID (used when forwarding requiresWriter)
  args: null,                         // optional invocation options passed to onReuse(ctx, args)
  className: "ui-split-dialog",       // optional extra classes on the surface root
  footer: null,                       // optional footer node (or return { content, footer } from build)
  build(ctx) {
    // ctx.doc()                     -> current ownerDocument (main or torn-off OS window)
    // ctx.win()                     -> current ownerDocument.defaultView
    // ctx.close()                   -> idempotent close (deferred to the end of build when called inside it)
    // ctx.setTitle(str)             -> updates short title + formatted window title
    // ctx.setBadge(node)            -> live status pill (null clears); the surface places it in the
    //                                  tab strip or the header row
    // ctx.setHeaderActions(nodes)   -> tool-specific controls, placed the same way
    // ctx.setFooterHidden(bool)     -> hide the footer for a view that has no actions
    // ctx.hostState()               -> { host, tabbed, width }
    return contentEl;                // Element or { content, footer }
  },
  focus(args) {},                     // optional: gives the keyboard to the tool's own field on every open
  onReuse(ctx, args) {},              // the open instance's hook, called with a second open's args;
                                      // return false to have the surface rebuild in place from that open's spec
  onHostChange(state) {},             // called when moving between float / dock / window
  onResize({ width, height }) {},     // the surface changed size (dock sash, float or window resize)
  onClose() {},                       // cleanup: clear previews, cancel solvers, unbind listeners
});

// Handle methods
handle.id;
handle.root;                          // <section class="ui-tool-surface">
handle.isOpen();
handle.reveal(focus = true);          // focus / bring to front (including OS window)
handle.dock(area = "right");          // dock into WaffleDock area
handle.float(rect);                   // float inside main viewport
handle.detach(bounds);                // pop out into OS window (Phase 3/4)
handle.close();                       // idempotent close & onClose()
handle.hostState();
```

### 1a. A tool lives while the design changes

A dialog blocked the editor; a tool does not. These rules keep a tool honest about the design it shows.

- **One instance, reused.** A second `openTool` for an open id never builds. The surface calls the **open instance's** `onReuse(ctx, args)` with the new call's `args` (a tool keeps its reuse state in variables that only `build` sets, so the hook of a spec that never built knows nothing). When the hook returns `false` (the second open is for another board, say), the surface calls the old `onClose`, clears the content, footer, badge and header actions, and builds the new spec into the same root. The tool stays where it is hosted: float, dock or OS window.
- **Read the design at each use.** Undo, redo and a Mirror's forwarded edits can replace the project object. A tool looks its document up when it acts (`WaffleNavHost.currentProject()`), and follows the host's `change`, `replace` (`sameProject`) and `document` events to repaint or plan again. Via Fencing re-plans and moves to another board that comes to the front; Board Shape repaints the tabs that show the current outline; ECO marks its change list stale and holds **Validate** and **Execute** until **Re-compare**.
- **Another project or draft closes every tool.** Every spec passes `isCurrent`, the predicate its own writes check (usually `WaffleProjectSession.command(host, {live: true}).isCurrent`). The surface opens nothing when it is false, and closes the tool on `replace` without `sameProject` and on any `change` after which it is false: the tool was built for the old design.
- **Keys stay in the tool.** The editor treats a key typed inside `.ui-tool-surface` as it treats one typed inside a dialog: Delete, arrow nudges, single-letter tool shortcuts and the design clipboard do not run. Undo and redo are forwarded from a torn-off window.
- **Scope hides, it does not close.** A `scope: "pcb"` tool is hidden on a schematic and comes back with the board. Applying a layout while it is hidden keeps its place.
- **Focus.** A tool takes the keyboard when it opens, unless the user has moved it since asking: `openTool` takes the editor's `watchFocus()` as it is called, so call it as the command starts, or take `watchFocus()` then and pass the answer as `focusMoved`. Closing a tool that held the focus returns the keyboard to the editor. Escape in a field of a floating tool leaves the field and keeps focus in the tool, so a second Escape closes it.

### 2. Extensions in `app/shell/workbench/dock.js` & `app/shell/workbench/dock.css`

- **Transient tool registry**: `registerTool(spec)`, `unregisterTool(id)`, `setToolTitle(id, title)`, `setHostState(id, host, extra)`, `dockTool(id, area)`, `floatTool(id, rect)`, `focusTool(id)`, `toolSlot(id)`.
- **Clean layout persistence**: `stripTransient(layout, ids)` strips all `transient: true` IDs when `snapshot()` saves `workbench.layout` or named layouts. Tool slots save separately under `workbench.toolSlots`.
- **Unified drag handling**: `.ui-tool-head` (and `.ui-split-head` when used) joins `HANDLE`; interactive children (`input,select,textarea,a,[contenteditable],[role=tab],[data-no-drag],.dock-tab-close,button:not(.dock-tab)`) never start drags. Dragging a single-panel floating tool moves the float smoothly while live-testing dock landing zones (`left`, `right`, `bottom`, group tabs).
- **Float stacking & chrome**: `.dock-float` instances live inside `.dock-floats { position: relative; z-index: var(--z-float); }` so clicking/focusing promotes a float above sibling floats while staying strictly below `--z-toast`, `--z-popover`, and `:modal`. A float's tab strip is its title bar, for a tool as for any panel, so the tool header does not repeat the title or the close. The strip carries the front tool's chrome as well: every group strip has two slots (`.ui-tool-strip-lead` after the tabs, `.ui-tool-strip-end` before Dock and ⋯), and `fillGroup()` calls the tool's `placeChrome({lead, end})` (registered with `registerTool`) for the front tool and `placeChrome(null)` for a tool behind another tab. `WaffleToolSurface` then moves its own nodes: Float and Pop out into `end`; in a wide strip (a floating window, the bottom bar, where `lead` is given) the status badge into `lead` and the header actions into `end`, leaving no header row; in a side bar (`lead` is null) the badge and header actions stay in a slim header row. Torn off, or closed, the surface takes everything back first. Only nodes that are out of place move, so a render does not drop the focus. Keys typed on these controls stay in the tool, as for the surface itself.
- **Host attributes**: `fillGroup()` stamps `data-dock-host="float|left|right|bottom"` and `data-dock-tabbed="true"` (every group shows its tab strip, one tab or many) and emits `ui-tool-host-change` + `onHostChange`. In a torn-off window the root carries `data-dock-host="window"` and `data-dock-tabbed="false"`.
- **External drop preview**: `previewExternalDrop(panelId, vx, vy)` and `clearExternalDrop()` drive `.dock-preview` for OS window redock.

### 3. The CSS Container Query Contract (`app/shell/ui/components.css`)

```css
.ui-tool-surface {
  container-type: inline-size;
  container-name: ui-tool;
  display: flex;
  flex-direction: column;
  inline-size: 100%;
  block-size: 100%;
  min-inline-size: 0;
  min-block-size: 0;
  overflow: hidden;
  background: var(--surface);
  color: var(--ink);
}
/* Breakpoints driven by actual panel inline size:
 *   >= 720px  : wide floating / wide window 2-column layout
 *   <= 719px  : split workspaces and managers stack into one column
 *   <= 599px  : compact header and content padding
 *   <= 419px  : narrow docked sidebar layout
 */
@container ui-tool (max-width: 719px) { ... }
@container ui-tool (max-width: 599px) { ... }
@container ui-tool (max-width: 419px) { ... }
```

Note: `app/shell/ui/analysis-panels.css` keeps only the body pieces PDN and Thermal still use (`.ui-tool-status`, `.ui-tool-grid`, `.ui-tool-table`, the legend). The old `.ui-tool-panel` frame went with the migration, so nothing there competes with `.ui-tool-surface > .ui-tool-head`.

---

## Workstream B: Cross-Document UI & OS Tear-Off Windows

### 1. Multi-Document UI Lifecycle (`app/shell/ui/host-documents.js`)

Shared UI subsystems (`dialog.js`, `kit.js`, `select-popup.js`, `tooltip.js`, `overlay-scroll.js`, `owner-layer.js`, `context-menu.js`, `shell.js`, `workbench.js`) attach per-document listeners and portals via `WaffleHostDocuments.attach(doc)` / `detach(doc)` and use `WaffleHostDocuments.isElement(n)` (`n?.nodeType === 1`) instead of `instanceof HTMLElement`.

### 2. Native Security-First Handshake (`native/bridge.js` & Native Hosts)

None of `WKWebView` (`WKNavigationAction`), `WebView2` (`CoreWebView2NewWindowRequestedEventArgs`), or `WebKitGTK` (`WebKitNavigationAction`) expose `window.open`'s `targetName` parameter in their new-window callbacks. Instead, security uses a **per-parent single-use armed slot**:

1. Renderer calls `await WaffleHost.toolWindow({ operation: "authorize", panelId, title, targetName, bounds: { display?, x, y, w, h }, minSize: { w, h }, theme })` -> native host arms a single-use, 2-second TTL slot on **that specific parent window instance**. A `close` for the armed panel disarms the slot, so an abandoned request cannot be taken by a later `window.open`.
2. Renderer immediately calls `window.open("about:blank", "waffle-tool:" + instanceId + ":" + panelId + ":" + nonce, features)`. The call runs after the host's reply, outside the click, so the hosts allow scripted windows (`javaScriptCanOpenWindowsAutomatically` on macOS, `javascript-can-open-windows-automatically` on Linux); the gate below is what admits a window.
3. Native host rejects the popup unless: (a) the opener is the trusted main editor frame of that parent window, (b) the URL is `about:blank` (or empty `Uri` for `about:blank` on WebView2), and (c) an unexpired armed slot exists on that parent. The slot is consumed immediately, a clean `WKUserContentController` (on macOS, avoiding `bridge.js`/`launchSettleScript` re-injection) + locked-down navigation/UI delegate are attached so the child can never navigate away.
4. Control operations: `"update"` (`title`, `minSize`, `theme`), `"focus"`, `"close"`. Each replies `true`, or `false` when the host has no such window.
5. Push events (routed only to the owning parent): `{ type: "toolWindow", event: { kind: "moved" | "dropped" | "closed", panelId, clientX, clientY, bounds: { x, y, w, h } } }`.
6. **A resize is not a drag.** Resizing from the left or top edge also changes a window's position. The hosts report `moved` and `dropped` only for a move that keeps the window's size, and the renderer ignores a gesture whose size changed, so releasing a resize over a dock never docks the tool. On Linux only a move made with the button held counts; the window manager's own placement does not.
7. **A window that goes away without a `closed` event.** A host closes its tool windows itself when it hides the Writer window. The renderer notices on the next `focus` (the host answers `false`), or when the editor window regains focus and the child window is gone, and brings the tool back into the dock.
8. **WebKitGTK frame names.** The `create` signal carries no frame name for `window.open`, so the Linux gate treats a missing name as unknown and refuses only a different, non-empty one. Linux cannot see which frame asked; the armed slot and the `about:blank` URI stand in for that check there.

---

## Phased Parallel Work Plan

| Phase | Scope | Key Files |
| --- | --- | --- |
| **Phase 0** *(Done — compile check)* | macOS `WKWebView` `createWebViewWith:` + clean `WKUserContentController` + `NSPanel` (`hidesOnDeactivate = false`) + bottom-left/top-left screen coordinate helper verified with `swiftc`; runtime `file://` `<link>` vs `adoptedStyleSheets` check deferred to Phase 4 interactive macOS session. | Spike only (no repo changes) |
| **Phase 1** *(Settled Foundation)* | `WaffleHostDocuments`, `WaffleToolSurface` (`WaffleShell.openTool`), `WaffleDock` transient tool extensions, `.ui-tool-surface` CSS contract, `#i-popout`, Gallery + `docs/ui-library.md`, `dock.cjs` + `browser-tool-surface.cjs`. | `app/shell/ui/host-documents.js`, `app/shell/ui/tool-surface.js`, `app/shell/workbench/shell.js`, `app/shell/workbench/dock.js`, `app/shell/workbench/dock.css`, `app/shell/ui/components.css`, `app/shell/ui/analysis-panels.css`, `app/index.html`, `app/lazy.js`, `app/shell/ui/gallery.js`, `docs/ui-library.md`, `tests/editor/dock.cjs`, `tests/ui/browser-tool-surface.cjs` |
| **Phase 2** *(8 CAD Tools + Writer Forwarding)* | Migrate Board Shape, Panelize, ECO (modeless + stale notice; Sync Settings stays modal), SI, Via Fencing, Component Classes (modeless + live change sync), PDN, Thermal to `WaffleShell.openTool(...)`; wire `requiresWriter` forwarding in `project-window-client.js`. | `app/packages/pcb-editing/board-shape-ui.js`, `app/packages/panelize/panel-ui.js`, `app/packages/eco-netlist/eco.js`, `app/packages/si/si.js`, `app/packages/pcb-editing/via-fence.js`, `app/packages/pcb-editing/component-classes.js`, `app/packages/pdn/pdn-view.js`, `app/packages/thermal/thermal-view.js`, `app/shell/project-io-staging/project-window-client.js` |
| **Phase 3** *(Portal Manager & Multi-Doc UI)* | Wire `WaffleHostDocuments` into `dialog.js`, `kit.js`, `select-popup.js`, `tooltip.js`, `overlay-scroll.js`, `owner-layer.js`, `context-menu.js`, `shell.js`, `workbench.js`; build lazy `app/shell/workbench/tool-window.js` + `native/bridge.js` `toolWindow` API + `tests/ui/browser-tool-window.cjs`. | `app/shell/workbench/tool-window.js`, `native/bridge.js`, `app/shell/ui/*.js`, `app/shell/workbench/context-menu.js`, `app/shell/workbench/shell.js`, `app/shell/workbench/workbench.js`, `tests/ui/browser-tool-window.cjs` |
| **Phase 4** *(Native Tear-Off Hosts)* | Per-instance authorized child tool windows across macOS (`main.swift`), Windows (`MainWindow.cs` / `Host.cs` / `ToolWindowGate.cs` / `ToolWindowForm.cs`), Linux (`waffle.py`); runtime verify `file://` stylesheet mirroring in `WKWebView` / `WebKitGTK` and `about:blank` in `WebView2`. | `native/macos/main.swift`, `native/windows/src/Win/MainWindow.cs`, `native/windows/src/Win/ToolWindowForm.cs`, `native/windows/src/Core/Host.cs`, `native/windows/src/Core/ToolWindowGate.cs`, `native/linux/waffle.py` |
| **Phase 5** *(Later)* | Opt-in `tearable: true` for core dock panels (Layers, Messages, Properties after decoupling `document.getElementById("inspector")` in `editor.js`) + cross-window focus follow if desired. | `app/shell/workbench/editor.js`, core panel modules |
