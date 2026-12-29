# Interactive & differential pair routing

Waffle's PCB router handles single-ended tracks with live push-and-shove, dynamic re-routing when you drag placed parts, rule-checked ghost completions (Route Suggestions), and coupled differential pairs with live skew feedback and paired via transitions. Every mode reads the active layer stack and design rules directly, so clearances, widths, impedance profiles and via spans stay in sync with DRC.

Key sequences such as `P` `T` are pressed one key at a time (Altium-style default preset). `Mod` means Ctrl on Windows and Linux and ⌘ on macOS. For KiCad-like, Allegro-like or Modern (Mac) keys, see [Keyboard shortcuts](shortcuts.md).

## Interactive routing (`P T`)

Choose **Route › Route track** (`P` `T`, `Ctrl+W`, or `U` `T`), or pick the track tool on the Active Bar.

1. **Start.** Click any pad, via or existing track to pick up its net and start routing on the active copper layer.
2. **Anchor.** Click along the board to lock corners as you go.
3. **Retract.** Press **Backspace** (or **Delete**) to peel back the last anchored corner or via.
4. **Finish.** Click the destination pad (or copper of the same net), **Ctrl+click** to auto-complete the remaining path, or press **Esc** / right-click to end the track and keep anchored segments as one undo step. Press **Esc** again to return to Select.

![Interactive routing in Push mode shoving neighbouring tracks on the PiDP-11 I/O Expander](images/routing-push-shove.png)

### Controls while routing

| Input | What happens |
|---|---|
| `Shift+R` | Cycle the conflict mode: **Walkaround**, **Push**, **Hug** (*Hug and push*), **Stop** and **Ignore**. |
| `Space` / `Shift+Space` | Flip the bend direction (`Space`) or cycle the corner style (`Shift+Space`): **45°**, **45° with arc**, **90°**, **90° with arc**, and **Any angle**. Swap `Space` and `Shift+Space` in **Preferences › Routing › Space cycles corner style**. |
| `,` / `.` | Decrease or increase the arc radius when routing with rounded corners. |
| `*` | Switch to the next allowed signal layer (skipping plane layers and layers excluded by Routing Layers rules) and drop a via at the route head. On HDI boards (**Design › HDI via setup…**), the router places configured microvia spans and stacked or staggered microvia chains automatically. |
| `+` / `-` | Step to the next or previous allowed copper layer, dropping a via (using HDI microvia spans and stacks on HDI boards) and skipping excluded and plane layers. |
| `2` | Drop a through-via at the route head and stay on the current layer. |
| `3` / `Shift+W` | Cycle track width presets (`3`) or open the width picker (`Shift+W`). |
| `4` / `Shift+V` | Cycle via size presets (`4`) or open the via picker (`Shift+V`). |
| `Ctrl+click` | Auto-complete the connection to the target pad (walkaround first, then grid search). |
| `Tab` | Open routing properties (when no route suggestion is active, or always if **Preferences › Route suggestions › Properties key** is set to Altium). |
| `Backspace` / `Delete` | Retract the last anchored corner or via, undoing its shoves. |
| `Esc` / right-click | Commit anchored segments as one undo step and end the current route. |
| `Ctrl+Z` | Retract the last corner, as `Backspace` does. With none left it ends the route, and the next one undoes the last edit. |
| Another tool, document or command that edits the board | End the route as `Esc` does, then go on. |

### Conflict modes

- **Walkaround** (`Walkaround obstacles`): steers smoothly around pads, vias and other nets at the clearance rule. **Preferences › Routing › Walkaround jitter tolerance** controls how long the router sticks to one side of an obstacle before flipping.
- **Push** (`Push obstacles`): shoves unlocked tracks and vias on neighbouring nets out of the way while preserving clearances, falling back to walkaround when fixed copper or board edges block a shove.
- **Hug** (`Hug and push obstacles`): hugs adjacent tracks tightly at the clearance rule, pushing only when needed.
- **Stop** (`Stop at first obstacle`): clips the live head cleanly at the first obstacle.
- **Ignore** (`Ignore obstacles`): draws straight through obstacles and flags violations in the status bar.

### Neck-down, glossing and loop removal

- **Neck-down.** With **Preferences › Routing › Neck down at pads** enabled, tracks narrow automatically to the Width rule's minimum (within the neck-down length per end, default 2.5 mm) to enter fine-pitch pads cleanly.
- **Glossing and loop removal.** As you anchor and commit segments, redundant collinear steps are simplified, self-intersecting loops are cut out automatically, and shoved copper is tidied without violating rules.
- **Snapping and feedback.** **Preferences › Routing › Snapping and feedback** configures pad entry (**Pad centre**, **Nearest pad edge** or **Anywhere**), snap target labels, and the corner-style glyph beside the route head.

## Dynamic re-route on component drag

When **Route › Re-route on component drag** is on, dragging a placed component, via or pad dynamically re-routes its attached tracks from the new pad positions back to each track's first fixed anchor (the nearest via, branch point or pad, or the configured re-route depth).

- **Conflict modes and pairs.** Drag re-route uses the router's active conflict mode (including pushing neighbouring unlocked tracks) and routes attached differential pairs as coupled ribbons at their rule gap.
- **Length feedback.** Dragging parts connected to matched-length nets displays live length Δ beside the moving components.
- **Undo and cancel.** Dropping commits the moved parts, re-routed tracks (glossed) and any shoves as one undo step. Pressing **Esc** cancels the drag and leaves the board untouched.
- **Preferences.** **Preferences › Routing › Dynamic re-route on drag** selects **On**, **On with Shift** or **Off**, along with **Live re-route limit** (default 32 connections; connections above the limit rubber-band during the drag and route on drop) and **Re-route depth** (default 2 mm).

![Dragging U1 upward on the PiDP-11 I/O Expander while 11 attached tracks re-route live around neighbouring copper](images/routing-drag-reroute.png)

## Route Suggestions

Route Suggestions previews rule-checked ghost completions while you hover an unrouted pad or pause mid-route. Every candidate is audited against the active design rules before it is shown.

![Mid-route ghost completion preview on the PiDP-11 I/O Expander showing via count, length and learned layer preference](images/route-suggest-0-live-route.png)

| Input | What happens |
|---|---|
| `Tab` (or `Alt+Enter`) | Accept the shown suggestion and commit it as one undo step. |
| `Shift+Tab` (or `Alt+]`) | Cycle to the next alternative (for example, a shorter route or fewer vias). |
| `Alt+[` | Cycle to the previous alternative. |
| `Mod+→` | Partial accept: commit the suggestion up to the next bend or via and keep routing from there. |
| `Esc` | Dismiss the current suggestion. |

1. **Hover or pause mid-route** to preview the primary suggestion with its via count and routed length.
2. **Cycle alternatives** with `Shift+Tab` when multiple legal paths exist.
3. **Accept** with `Tab` to lay the copper and, with **Suggest the next connection after accepting** on, preview the adjacent unrouted net right away.

![Hovering an unrouted pad previews candidate 1/2](images/route-suggest-1-ghost.png)
![Pressing Shift+Tab cycles to alternative 2/2 (shorter path)](images/route-suggest-2-alternative.png)
![Pressing Tab commits the route in one undo step](images/route-suggest-3-accept-settle.png)
![Moving to the adjacent pin immediately previews the next connection with updated learned habits](images/route-suggest-4-next.png)

### Routing habits and privacy

Open **Route › Routing habits…** (or **Preferences › Route suggestions**) to turn suggestions on or off, choose whether ghosts appear on hover or only after starting a route, choose what the **Properties key** does while a suggestion shows, and optionally enable **Learn my routing habits**.

- **Rules always win.** Learned habits only weigh legal choices (preferred layer per net class, direction bias, corner style, pad exit, via fanout); they never weaken a clearance, width or corner rule.
- **Local only.** The profile is stored solely in local storage (for you across projects, or per project). It is never written into the project file unless you choose **Export…**, and **Reset habits…** clears it at any time.

## Interactive differential pair routing (`P I`)

Choose **Route › Interactive differential pair routing** (`P` `I`, or `U` `I`), then click either pad, via or track of a differential pair. Both legs launch together and route as a coupled parallel pair at the width and gap from the active **Differential Pairs Routing** rule (or impedance profile).

![Live coupled differential pair routing of MIPI DSI pair DSI1_D0 exiting J2 on the TV070WXM Display HAT, with live skew readout and the Declare pair offer in the status bar](images/diffpair-live-route.png)

### Declared pairs vs name-matched pairs

- **Declared pairs.** Declare differential signals in **Window › Panels › Signals**, via schematic **Signal** / **Polarity** directives, or by right-clicking a net on the board and choosing **Declare differential pair**. Declared signals can span series parts (AC-coupling capacitors, termination resistors or common-mode chokes) so one differential signal covers every coupled stage (see [High-speed design › Signals and tags](high-speed.md#signals-and-tags)).
- **Name-matched pairs.** Clicking a pair that matches only by net name (such as `DSI1_D0_P` / `DSI1_D0_N`, `USB_D+` / `USB_D-`, `CK_t` / `CK_c`) routes it coupled without silently mutating the project. While routing, the status bar offers a **Declare pair** button so you can promote it to a declared differential signal in one undo step.

### Coupled routing, live skew HUD and layer transitions

- **Live status readout.** As you move the cursor, the status bar reports the active conflict mode, corner style, track width, layer, and **live intra-pair skew** (`Skew`), plus notes whenever auto-shrink or pad-entry uncoupling is active.
- **Bend geometry and conflict modes.** `Space` / `Shift+Space` flip the bend and cycle corner styles (including rounded arcs) while keeping both legs concentric and coupled. `Shift+R` cycles **Walkaround**, **Push**, **Hug**, **Stop** and **Ignore**.
- **Layer transitions and paired vias.** Pressing `2`, `*`, `+` or `-` drops a **via pair** at the route head and switches to the next allowed copper layer, applying that layer's width, gap and impedance profile automatically. Use `3` / `4` to cycle width and via presets.

![Paired via transition from Top Layer (red) to Bottom Layer (blue) on the TV070WXM Display HAT, continuing coupled diagonally up the MIPI DSI channel with live skew tracking](images/diffpair-layer-vias.png)

### Neck-down, auto-shrink and transitions

- **Pad entry neck-down.** Near pads whose pitch is tighter than the coupled pair width, each leg fans into its pad at a legal narrower width within the rule's **Neck-down length per end** (default 2.5 mm) and **Max uncoupled length**.
- **Auto-shrink.** When a coupled pair passes through a tight pin field or channel, auto-shrink reduces the pair's width and gap only across the pinched span and restores the nominal geometry immediately beyond it. When governed by an impedance profile, auto-shrink stops at the profile's **warn window** (default ±5 %), staying inside the ±10 % threshold that DRC flags. Toggle auto-shrink from the command palette (**Toggle diff pair auto-shrink**, `route-autoshrink`).
- **Width and gap transitions.** Cycle how width and gap steps taper with **Cycle width/gap transitions** (`route-transition` in the command palette): **mitered** (45° taper, default), **rounded**, or **stepped**.

### Post-routing differential pair tools

| Command | Menu path | What it does |
|---|---|---|
| **Retrace differential pair…** | **Route › Differential pairs › Retrace differential pair…** (or right-click a pair track) | Rebuilds selected pair tracks at the rule's `min`, `max`, `preferred` or `current` gap, or a custom gap (for example `0.12mm`), in one undo step. |
| **Smooth pair width and gap transitions** | **Route › Differential pairs › Smooth pair width and gap transitions** | Glosses stepped width and gap changes along selected pair tracks into mitered or rounded transitions. |
| **Interactive diff pair length tuning** (`T I`) | **Route › Interactive diff pair length tuning** | Adds coupled meanders to match a pair's total length or delay to its group. |
| **Diff pair skew tuning** | **Route › Diff pair skew tuning** | Adds a local bump on the shorter leg to zero out intra-pair skew. |
| **Interactive phase tuning** / **Static phase matching** | **Route › Interactive phase tuning** / **Route › Static phase matching** | Corrects local dynamic phase skew along a pair or matches pairs across matched-length groups automatically. See [High-speed design › Length tuning](high-speed.md#length-tuning). |
| **Tabbed routing** | **Route › Tabbed routing › T tabs** / **Trapezoid tabs** | Adds T or trapezoid impedance-compensation tabs along selected tracks in tight pin fields. |

## MCP

The same routing and pair-editing engines are available headless over MCP (returning proposals by default unless `--allow-write` is enabled; see [MCP and command line](mcp-and-cli.md)):

| Tool | What it does |
|---|---|
| `route_connection` | Routes one connection between two pads or coordinates using the interactive router (walkaround first, then grid search). |
| `suggest_route` | Returns the best legal Route Suggestion completion and up to three alternatives for a connection. |
| `run_command` (`diffpair_retrace`) | Retraces selected differential pair tracks at `min`, `max`, `preferred`, `current` or a `custom` gap with `mitered`, `rounded` or `step` transitions. |
| `run_command` (`diffpair_gloss`) | Smooths differential pair width and gap transitions (`mitered` or `rounded`). |
| `run_command` (`route_tabs`) | Adds `T` or `trapezoid` impedance tabs along selected tracks. |

## Related guides

- [Interactive bus routing](bus-routing.md) — route byte lanes, fly-by address/command groups and matched buses as one ribbon with via arrays and hop-by-hop tuning.
- [High-speed design](high-speed.md) — signals and tags, xSignals, time-domain matching, return paths, crosstalk screening, 2D field solver and length tuning.
- [Autorouter and fanout](autorouter.md) — BGA/HDI fanout and full-board autorouting (Engine v1 and Engine v2).

## Open-hardware boards shown

| Board | Author / Project | Source | Licence |
|---|---|---|---|
| **PiDP-11 I/O Expander** | Steven Stallion | [sstallion/PCB-PiDP11IOExpander](https://github.com/sstallion/PCB-PiDP11IOExpander) | BSD-2-Clause |
| **TV070WXM Display HAT** | Scandent LLC | [ScandentLLC/tv070wxm-hat](https://github.com/ScandentLLC/tv070wxm-hat) | CC0-1.0 |
