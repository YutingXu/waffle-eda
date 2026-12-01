# Architecture & API Spec: Real WaffleDock Tools + OS Tear-Off Windows

This specification defines the settled architecture, APIs, multi-instance invariants, and phased implementation plan for two coupled capabilities:

- **Workstream A — Real `WaffleDock` Integration & Drag-to-Dock** for all 8 interactive CAD tools (moving them onto `<section class="ui-tool-surface">` inside `WaffleDock` and making Update PCB / ECO and Component Classes modeless).
- **Workstream B — True Multi-Monitor OS Tear-Off Windows (`WaffleToolWindow`)** across macOS (`WKWebView`), Windows (`WebView2`), Linux (`WebKitGTK`), and Web — scoped to the 8 CAD tools first (`tearable: true`), with core dock panels deferred to Phase 5.

## Architectural Overview

### Four Core Principles

1. **Strict Modal vs. Tool Separation**
   - `<dialog>.showModal()` is reserved exclusively for blocking decisions, wizards, and global pickers (5 dialogs, plus secondary modal sub-dialogs such as `Design › Sync Settings…` and Board Shape's numeric sub-dialog).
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
| **True Modal Dialogs (5 + sub-dialogs)** | `<dialog>.showModal()` via `WaffleShell.adoptDialog(...)` | xSignals Wizard (`app/packages/pcb-routing/xsignals.js`), Design Rule Sets (`app/packages/drc/rule-sets.js`), Theme Picker (`app/shell/prefs-theme-i18n/theme-picker.js`), Export Design (`app/shell/project-io-staging/export-design.js`), Variant Management (`app/packages/bom/variants.js`), plus `Design › Sync Settings…` (`eco.js`) and Board Shape's secondary `Board perimeter` sub-dialog |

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
   - Floating tool headers and torn-off OS utility windows automatically display `"<Title> — <Project>"` (and append `" · <Document>"` when a multi-window session distinguishes documents).
   - `WaffleToolSurface` listens for project/document changes (`Save As`, rename, document switch) and updates both the tool header and `WaffleHost.toolWindow({ operation: "update", title })`.
3. **macOS `NSPanel` Deactivation Policy**
   - Torn-off `NSPanel` windows MUST set `hidesOnDeactivate = false` and `isFloatingPanel = false` so focusing a second Waffle instance, a datasheet viewer, or another app never makes torn-off CAD tools vanish.
4. **Owner-Scoped Redock Hit-Testing**
   - `moved` / `dropped` events from a torn-off OS window route exclusively to its owning parent window and hit-test only against that parent window's bounds (same-realm `adoptNode` cannot cross into a different process/WebView).
   - **Wayland / Browser Graceful Dock-Back**: On Linux Wayland (where global window coordinates cannot be read or set) and web popups, drag-back redock is unavailable; the tool header's explicit **Dock back** button and `Window › Move Panel…` remain first-class redock paths everywhere.
5. **Non-Fighting Preferences (`workbench.toolSlots`)**
   - Transient CAD tool placements are stored under `workbench.toolSlots` (via `WafflePref`), never mixed into `workbench.layout` or saved named layouts (`Window › Layouts`).
   - `WaffleDock`'s cross-window `prefChanged` handler ignores `workbench.toolSlots` so docking or tearing off a tool in Instance A never disrupts Instance B.
6. **Multi-Document Tools in `butter.windows` (`requiresWriter: true`)**
   - Single-board tools (Board Shape, Via Fencing, Component Classes, SI, PDN, Thermal) run locally in a detached PCB Mirror window.
   - Multi-document tools (**ECO** and **Panelize**) set `requiresWriter: true`. When invoked from a Mirror window, `WaffleToolSurface` forwards `{ kind: "tool-action", action, args }` to the Writer window via `WaffleProjectWindowClient.forward(...)`, focusing the Writer and opening the tool there; executing changes broadcasts `change` back to refresh the Mirror live.
7. **Unified Multi-Monitor Bounds Schema**
   - Native tool window bounds use the same `{ display, left, top, width, height }` shape as `WaffleWindowWorkspace` (`app/shell/project-io-staging/window-workspace.js`), clamped to visible display rects (`NSScreen.screens`, `Screen.AllScreens`, `Gdk.Display`) so unplugged monitors never orphan windows off-screen.

---

## Workstream A: `WaffleToolSurface` & `WaffleDock` Contract

### 1. Public API (`app/shell/ui/tool-surface.js` via `WaffleShell.openTool`)

`WaffleShell.openTool(spec)` is a tiny lazy wrapper in `app/shell/workbench/shell.js` that loads `WaffleToolSurface` via `WaffleLazy.need("WaffleToolSurface")` and returns a `Promise<ToolHandle | null>`:

```js
const handle = await WaffleShell.openTool({
  id: "via-fence",                    // stable WaffleDock panel ID
  title: "Via Fencing",               // short title (tabs); float/OS window adds " — <Project>"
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
  build(ctx) {
    // ctx.doc()                     -> current ownerDocument (main or torn-off OS window)
    // ctx.win()                     -> current ownerDocument.defaultView
    // ctx.close()                   -> idempotent close
    // ctx.setTitle(str)             -> updates short title + formatted window title
    // ctx.setBadge(node)            -> live status pill in header (null clears)
    // ctx.setHeaderActions(nodes)   -> tool-specific header controls
    // ctx.hostState()               -> { host, tabbed, width }
    return contentEl;                // Element or { content, footer }
  },
  onReuse(ctx, args) {},              // called instead of creating a duplicate when already open
  onHostChange(state) {},             // called when moving between float / dock / window
  onClose() {},                       // cleanup: clear previews, cancel solvers, unbind listeners
});

// Handle methods
handle.id;
handle.root;                          // <section class="ui-tool-surface">
handle.isOpen();
handle.reveal();                      // focus / bring to front (including OS window)
handle.dock(area = "right");          // dock into WaffleDock area
handle.float(rect);                   // float inside main viewport
handle.detach(bounds);                // pop out into OS window (Phase 3/4)
handle.close();                       // idempotent close & onClose()
handle.hostState();
```

### 2. Extensions in `app/shell/workbench/dock.js` & `app/shell/workbench/dock.css`

- **Transient tool registry**: `registerTool(spec)`, `unregisterTool(id)`, `setToolTitle(id, title)`, `setHostState(id, host, extra)`, `dockTool(id, area)`, `floatTool(id, rect)`, `focusTool(id)`, `toolSlot(id)`.
- **Clean layout persistence**: `stripTransient(layout, ids)` strips all `transient: true` IDs when `snapshot()` saves `workbench.layout` or named layouts. Tool slots save separately under `workbench.toolSlots`.
- **Unified drag handling**: `.ui-tool-head` (and `.ui-split-head` when used) joins `HANDLE`; interactive children (`input,select,textarea,a,[contenteditable],[role=tab],[data-no-drag],.dock-tab-close,button:not(.dock-tab)`) never start drags. Dragging a single-panel floating tool moves the float smoothly while live-testing dock landing zones (`left`, `right`, `bottom`, group tabs).
- **Float stacking & chrome**: `.dock-float` instances live inside `.dock-floats { position: relative; z-index: var(--z-float); }` so clicking/focusing promotes a float above sibling floats while staying strictly below `--z-toast`, `--z-popover`, and `:modal`. Single-tool floats stamp `data-tool-float="true"` to hide the duplicate `.dock-float-bar`.
- **Host attributes**: `fillGroup()` stamps `data-dock-host="float|left|right|bottom"` and `data-dock-tabbed="true|false"` and emits `ui-tool-host-change` + `onHostChange`.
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
 *   >= 600px  : wide floating / wide window 2-column layout
 *   420-599px : medium split / compact side layout
 *   <= 419px  : narrow docked sidebar layout
 */
@container ui-tool (max-width: 599px) { ... }
@container ui-tool (max-width: 419px) { ... }
```

Note: Legacy analysis panel rules in `app/shell/ui/analysis-panels.css` (`.ui-tool-panel`, `.ui-tool-head`, `.ui-tool-body`, etc.) are scoped under `.ui-tool-panel` so they never collide with `.ui-tool-surface > .ui-tool-head` while PDN/Thermal are migrated.

---

## Workstream B: Cross-Document UI & OS Tear-Off Windows

### 1. Multi-Document UI Lifecycle (`app/shell/ui/host-documents.js`)

Shared UI subsystems (`dialog.js`, `kit.js`, `select-popup.js`, `tooltip.js`, `overlay-scroll.js`, `owner-layer.js`, `context-menu.js`, `shell.js`, `workbench.js`) attach per-document listeners and portals via `WaffleHostDocuments.attach(doc)` / `detach(doc)` and use `WaffleHostDocuments.isElement(n)` (`n?.nodeType === 1`) instead of `instanceof HTMLElement`.

### 2. Native Security-First Handshake (`native/bridge.js` & Native Hosts)

None of `WKWebView` (`WKNavigationAction`), `WebView2` (`CoreWebView2NewWindowRequestedEventArgs`), or `WebKitGTK` (`WebKitNavigationAction`) expose `window.open`'s `targetName` parameter in their new-window callbacks. Instead, security uses a **per-parent single-use armed slot**:

1. Renderer calls `await WaffleHost.toolWindow({ operation: "authorize", panelId, title, bounds: { display, left, top, width, height }, minSize: { width, height } })` -> native host arms a single-use, 2-second TTL slot on **that specific parent window instance**.
2. Renderer immediately calls `window.open("about:blank", "waffle-tool:" + instanceId + ":" + panelId, features)`.
3. Native host rejects the popup unless: (a) the opener is the trusted main editor frame of that parent window, (b) the URL is `about:blank` (or empty `Uri` for `about:blank` on WebView2), and (c) an unexpired armed slot exists on that parent. The slot is consumed immediately, a clean `WKUserContentController` (on macOS, avoiding `bridge.js`/`launchSettleScript` re-injection) + locked-down navigation/UI delegate are attached so the child can never navigate away.
4. Control operations: `"update"` (`title`, `minSize`), `"focus"`, `"close"`.
5. Push events (routed only to the owning parent): `{ type: "toolWindow", event: { kind: "moved" | "dropped" | "closed", panelId, display?, left?, top?, width?, height?, screenX?, screenY?, dragging? } }`.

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
