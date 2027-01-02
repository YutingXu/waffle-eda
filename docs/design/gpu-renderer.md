# GPU board and schematic renderers

Status: **the default renderer where WebGL2 is hardware-accelerated** (Automatic, since 2026-11-19). Board views are drawn by `app/shell/canvas-host/canvas-gpu.js` and schematic views by `app/packages/schematic-authoring/sch-gpu-canvas.js` + `sch-gpu-emit.js`, sharing WebGL2 underlay and lifecycle utilities in `app/shell/canvas-host/canvas-gpu-core.js`. The choice is Preferences › Display and energy › Board and schematic views › Renderer (`display.renderer`: Automatic
(GPU when hardware-accelerated) / GPU (WebGL2) / 2D), decided by `app/shell/canvas-host/canvas-gpu-pref.js`. The 2D renderer in `canvas.js`
stays the fallback and draws print, PDF, exports, diff views, previews and thumbnails. Headless and MCP never load
the GPU files: without a page there is no probe, and views stay 2D.

Automatic uses hardware-backed WebGL2. Preferences can also select either renderer explicitly. The release calibration exercised ten fault injections. The 2026-11-20 Chromium rerun caught all ten. The native live-pour comparison also caught an intentionally unclipped tile. The six-board comparison exercised ranked layer overlaps, retained editing and selection, live repour patches, native high-DPI output and the visibility lifecycle. See the measurements below and §5.


## Retained rendering measurements, 2026-11-20

The Chrome hardware run used ANGLE on Apple M6 Metal at 59.9 Hz. The design contained 25,610 items and 22,917 pour vertices. Scripted camera samples accounted for every displayed frame.

| Gesture | Frames | Missed frames | Main-thread p95 |
| --- | ---: | ---: | ---: |
| Fit pan | 89 | 0 | 0.5 ms |
| Fit wheel reversal | 63 | 0 | 2.7 ms |
| Zoomed pan | 89 | 0 | 0.3 ms |
| Zoomed wheel reversal | 63 | 0 | 3.9 ms |

At fit, exact GPU redraw and readback measured 1.6 ms median and 2.8 ms p95. Zoomed, the figures were 2.0 and 3.4 ms. Via edits used 2.4 ms p95 of main-thread rendering at fit and 1.2 ms zoomed. The following presentation took 33.2 ms p95 at both scales. A zoomed frame skipped 50,901 of 85,308 retained slots. Moving the via uploaded 56 geometry and state bytes, with zero lettering or copper coverage uploads and zero dead slots. Accounted GPU allocations were 16.16 MiB at fit and 15.63 MiB zoomed.

The native Apple GPU repeated the 25,610-item workload with a visible 1663 × 1510 Retina backing store, macOS 27.2.1 and WebKit’s 60 Hz preference disabled. Exact redraw and readback took 6 ms median at both zoom levels, with 7 and 9 ms p95 at fit and zoom. Pan work was 1 ms p95 at both scales and wheel work was 3 and 1 ms p95. Via edit rendering was 5 and 2 ms p95. The following presentation took 37 and 31 ms p95. The zoomed view culled 49,365 of 85,308 slots and a moved via uploaded 56 bytes. GPU allocations were 30.10 MiB at fit and 25.36 MiB zoomed. Single-colour coverage used one byte per device pixel and reduced the fit figure from 44.47 MiB with four-channel coverage. A mixed-colour layer retains four channels. WebKit exposed 1 ms timers and a 4 ms median animation callback interval. At its 6 ms slow-frame threshold, fit and zoomed pan counted 8/89 and 14/89 slow intervals. Wheel reversal counted 6/63 and 1/63. These intervals measure WebKit animation callbacks. Physical display scan-out was outside this test.

In 180 CPU-mode edit/undo/redo cycles, two uninstrumented browser runs grew by 37.1 and 37.9 MB against the 40 MB budget, with 28 MB undo history and byte-identical dirty-region and full-scene route and marquee renders. In a separate native energy check, the board submitted zero GPU calls at rest or occluded. Automatic renderer idle CPU was 0.51% on the dense board and about 1.12% on an anonymized comparison board. The power test was on AC.

With the native macOS header and the full PiDP project open, changing the shortcut preset, toggling the cheat-sheet preference, recording Ctrl+Alt+Shift+J, and opening or closing the Preferences, binding editor and shortcut reference submitted zero board frames, draw calls, buffer uploads and texture uploads. The PiDP project parameters resolved on the board, and the 1663 × 992 board image had the same checksum before and after the UI sequence. Physically uncovering the native window separately produced two frames and 52 draw calls. The screen-space origin cross and ring resubmitted 272 bytes across those frames. The retained scene, copper and textures were reused, and the board then returned to zero draws.


The full numerical comparison passed every original limit on 157 Chromium frames and 193 WKWebView frames. WKWebView used a 1× backing store on the 2× display for the original numerical budgets. A separate native Retina sample passed all 16 comparisons with zero solid or interior mismatches and a maximum mean edge difference of 0.94. An anonymized comparison board passed all 36 frames with zero solid or interior mismatches. That board exercises thermal vias, pad lettering underneath later copper, and overlapping mechanical layers of equal rank.

The PiDP board's high-contrast fit comparison measured 0.90 mean edge difference against a 1.50 limit. Stored pours take the exact area they cover of each pixel on the GPU ([Pours](#pours-exact-area-coverage-no-tessellation)), on gesture frames and exact frames alike, so a clearance narrower than a device pixel keeps the weight Canvas gives it. Pad captions are glyph instances in their land's layer pass (§2).

Eleven edit and selection cases, including insertion, deletion, undo, redo, a growing polyline, coalesced edits and selected lettering under translucent copper, matched new GPU scenes byte-for-byte. A separate test moved two stored regions in place, preserving their object identity. It exercised a subpixel clearance texture and an independent GPU stencil fan against the same geometry in a fresh project view. The changed copper layer uploaded 31,857 bytes in Chromium and 36,226 in WKWebView, with zero upload on the next unchanged frame. On a separate physical Retina board with translucent copper, Repour All finished on identical pixels with animations Off and Full on both renderers. Each comparison covered 2,511,130 pixels and the stored copper also matched. After idle processing changes the displayed contour detail, the affected translucent bands refresh. The suite also verifies the normal renderer selection, context restoration, explicit memory fallback, split contexts and live drag tiles.

## Design and original release measurements

- **API: WebGL2** (§1). Submitting a whole board frame takes 0.1–0.3 ms of main-thread time.
- **The GPU draws** the workspace, line grid, board area and edge, origin marker, board-shape edit handles, poured
  copper (live pour tile patches included), tracks, pads and vias (pad stacks, via stacks, blind and buried drill
  colours), custom pads, footprint line art and bodies, filled graphics, connection lines and net colours.
- **Lettering, pad captions, keepouts, cutout guides and dimensions are retained geometry** (§2, "Static
  geometry"). What the 2D engine still paints (§2, "Text layer") is drawn on the view's canvas, copied into one
  texture per gap between GPU passes and composited by the GPU in layer order. The copy is cached: pointer, tool,
  selection frames and every pan or zoom gesture frame reuse it. Pad numbers, net names and selected part lettering keep their original layer order. Via marks, selection boxes and tools use the top overlay.
- **Pixel test** (§5): GPU against 2D on five boards × three views × thirteen cases (Board Planning and a live pour
  drag included), Chrome and WKWebView. Edge-tolerant comparison with strict interiors, per-object-class masks and
  per-case budgets from the real GPU output; a fault-injection suite of ten deliberate faults (hole colours, a layer
  1 px off, layer order, pad text, net colours, small vias, selection layering, tracks 10 % thin, pour patches,
  Board Planning) must each fail it. The native tile case recorded 37 interior differences and 76 solid differences against limits of 6 each. Robustness checks (lost context, memory cap, parked documents, split
  pane) pass in both.
- **2026-11-19 WKWebView results** (§4): exact frame at fit 44 → 5 ms; pan and wheel zoom 0 ms work and 0 dropped frames;
  repaint after an edit 41 → 6 ms; edit input-to-paint 83 → 48 ms; click select 0–1 ms (2D 1–2). `frame.sh` passes every WebKit budget with the
  GPU on (with 2D, `zoomed.moveDrag` drops 7 of 39 frames and fails).
- **Click-through** passes with Renderer GPU and 2D (pcb, warm and cold, 0 failures, 2026-11-20).

## 1. API choice: WebGL2 vs WebGPU

| Host | WebGL2 | WebGPU | Evidence |
|---|---|---|---|
| macOS WKWebView | yes | **yes** | Verified in the harness on WebKit 22625.2.8.11.9, macOS 27.2.1 (see below). |
| Linux WebKitGTK | yes, on current releases with working GL (ANGLE over EGL) | not shipped by default in the releases we know of; treat it as absent | Not verified here: the Linux runner was not reachable from this session. Check with the probe below. |
| Windows WebView2 | yes (ANGLE on D3D11) | yes (Chromium 113+, D3D12) | Chromium's platform support. WebView2 follows Edge stable. |
| Chrome (dev/tests) | yes | yes | Chrome 158 headless: "ANGLE Metal Renderer: Apple M6". WebGPU adapter "apple / metal-3". |

**WKWebView probe.** The harness ran `navigator.gpu` and `getContext("webgl2")` inside the real `Desktop` class:
- **WebGPU:** `navigator.gpu` is present. `requestAdapter()` returns vendor "apple", and `requestDevice()` succeeds.
  - Features include `timestamp-query`, `shader-f16`, `float32-blendable` and `primitive-index`.
  - `maxBufferSize` is 2 GiB.
  - So WebGPU did ship in Safari 26 / macOS 26-era WebKit, and it is on in WKWebView.
- **WebGL2:** the renderer is "Apple GPU", with 4× MSAA and an 8-bit stencil.

On the M6 Mac, both Waffle’s accelerated PCB view and its populated 3D view run on **Metal**. Waffle submits WebGL draws to WKWebView. WebKit’s ANGLE backend encodes them for Metal. The 2D overlay and the PCB fallback use Canvas 2D. [WebKit’s macOS backend selection](https://github.com/WebKit/WebKit/blob/e46f3646c7b27ad09d55adc845ca0708b6a0b1b4/Source/WebCore/platform/graphics/cocoa/GraphicsContextGLCocoa.mm#L80-L145)

Sampling the native app’s WebKit GPU process during camera movement showed the PCB’s instanced draws in `rx::ContextMtl::drawArraysInstanced` and the populated 3D view’s indexed draws in `rx::ContextMtl::drawElementsInstanced`. The 3D presentation stack continued into Apple’s GPU driver to commit a Metal command buffer. To repeat the check on another Mac, sample the WKWebView’s GPU process while moving each view and inspect the WebGL work queue for those calls. They identify the backend even when WebGL reports only “Apple GPU”.

**Why WebGL2.**

1. **It is everywhere we ship.** WebKitGTK is the open question for WebGPU. A renderer that only works on two of
   three platforms would need a second GPU backend or would fall back to 2D on Linux. The Linux runner (an aarch64
   NVIDIA machine) is exactly where a GPU path pays off.
2. **The workload is tiny for a GPU.** It is about 30 draw calls a frame: instanced quads, stencil fans for pours,
   and a full-screen grid. WebGL2 submission measured **0.07–0.3 ms** a frame in both browsers. All other frame
   time is JavaScript: the 2D overlay and the editor. WebGPU's advantages here would not show up in the numbers:
   - render bundles;
   - storage buffers;
   - compute;
   - less driver validation.
3. **Simpler failure handling.** WebGL2 contexts are synchronous to create and can be lost and restored. WebGPU's
   setup is asynchronous, so the first frame would need a 2D fallback anyway, and device loss works differently.
4. **There is precedent.** `view3d.js` already uses WebGL.

**Keep the door open.** The design keeps all geometry in flat typed arrays with fixed strides. A WebGPU backend
would upload the same arrays to storage buffers and draw them with the same shaders, translated to WGSL. Revisit
WebGPU when WebKitGTK ships it, or if GPU compute becomes useful, for example:
- tessellating or clipping pours on the GPU;
- GPU-side DRC heat maps.

**Fallback.** See §6. On Linux, WebKitGTK’s `hardware-acceleration-policy` controls access to hardware acceleration. Automatic uses the 2D renderer when WebGL reports a software driver. [Linux host](../../native/linux/waffle.py)

**Probe for Linux and Windows.** Run this in the app's web inspector console:
`[!!navigator.gpu, (c=>{const g=c.getContext("webgl2");const e=g&&g.getExtension("WEBGL_debug_renderer_info");return g&&g.getParameter(e?e.UNMASKED_RENDERER_WEBGL:g.RENDERER)})(document.createElement("canvas"))]`

## 2. Design

### Canvases

- **The WebGL2 canvas** (`.atrium-gpu-board`) is inserted just before the 2D `<canvas>` in its pane: absolutely
  positioned at the same place and device size, `pointer-events: none`; the 2D canvas gets `position: relative`.
  The context is `alpha: false`, `antialias: true` (4× MSAA), `stencil: true`, and Automatic asks
  `failIfMajorPerformanceCaveat`.
- **Resizing panes.** Reallocating the multisampled backing took 14 ms for a 1758 × 1568 pane in Chrome on Apple
  M5 Pro. A pane that resizes (a dock or split sash, the window, a panel shown or hidden) keeps a backing that holds
  its view and grows one with a quarter to spare each way; the view is drawn in the backing's bottom-left corner,
  placed and clipped (`clip-path`) to lie exactly under the 2D canvas. The frame at rest trims the backing to the
  view. The editor marks a frame whose only change is the pane's size as camera-only, so it is drawn like a zoom
  gesture frame: the world overlay, drawn for the old size, is moved to keep the centre,
  and the exact frame follows once the size rests.
- **Per frame** (`render(I, doc, defs, opts, gesture)`): scene update, GL draw of the retained geometry in layer
  order, then the top 2D layer.
- **Which frames.** Editor frames only: the active pane's (`reuseBase` in opts) and the other split pane's
  (`editorPane: true`, one flag added in `editor.js renderOther`). Print, PDF, diff, previews and thumbnails stay
  2D.
- **Hook into canvas.js:** `render()` offers the frame to `AtriumCanvasGPU.render(I, doc, defs, opts, g)` before the
  gesture blit (`g`: canvas.js's camera-only flag). `I` exposes `drawBoard`, `paintTop`, `query`, `pourState`,
  `airwireConnectivity` and `padText`. `drawBoard` takes `opts.gpu` (objects the GPU draws are skipped).

### Lettering, guides and the settled frame

Lettering (text objects, footprint text, designator and value labels), pad captions, keepouts, cutout guides
and dimensions are retained geometry in their layer's buffers
([Static geometry](#static-geometry-per-layer-instance-buffers)). The renderer used to have the 2D engine paint
them into textures that it composited between its layer passes; that path is gone, with its slicing, pan strips
and wide copies.

- **Until the modules load.** A board with lettering, keepouts or dimensions waits for the modules that lay
  them out (`WafflePCBText`, `WafflePCBDraw`): until they have loaded the 2D renderer keeps the view, and the
  GPU renderer takes over on the frame after they arrive. Text whose font module is still loading is retained
  in the stroke font, as canvas.js draws it meanwhile, and lettered again when that module arrives. A page that
  cannot rasterize the caption font draws no captions.
- **What the 2D engine still paints for the GPU.** Nothing of the board: only the top 2D layer.
- **After a gesture.** The frame that ends a zoom draws from retained geometry. A settle job then prepares the
  exact frame in one idle step (`settleSlices`): the view's scope. A camera, revision or visibility change
  abandons the job.
- **Layers that tie.** Layers with the same rank in `PCB.order` draw in the order canvas.js meets them in view
  (`paintOrder`). `scope` asks for that order only when layers tie and the view, selection or board changed,
  and stationary tool frames share one spatial query.

### Top 2D layer

Cleared every exact frame, it draws the world overlay and then the screen overlay:

- **World overlay** (`overlayWorld`): boxes of selected parts, pads, vias and text objects, and Board Planning's
  tints, bend lines and labels, over every GPU pass and under the settled connection lines.
  - It is painted for one camera. A pan moves it by whole device pixels and paints only the uncovered strips
    (`scrollOverlay`). A zoom scales the copy while it covers the view.
  - **Wide copy.** After 250 ms at rest, and only while there is a world overlay, the same overlay is painted
    once more for twice the area in idle steps. A zoom-out gesture scales that copy, and a gesture that runs
    past it paints the next one at once: one build per halving of the scale. The copy is keyed on what the
    overlay shows (selection, Board Planning, layer view), so a changed selection rebuilds it.
- **Settled connection lines**, drawn by canvas.js with its own stroke.
- **Screen overlay** (`paintTop`): net names, via marks, router preview, tuning, via fence, guides, DRC markers
  and caller overlays, route feel, marquee, measure, paste ghost, snap glyph.

### Static geometry: per-layer instance buffers

Each layer has twelve buffers: item triangles, segments and blobs, the same three for parts, three for keepout
and cutout guides, caption glyphs, and triangles and segments for lettering. Within a pass, part geometry draws
after item geometry, as in `drawBoard`, then guides, then captions, then lettering.

- **Segments** (8 floats an instance): `ax, ay, bx, by, width, minimum width in CSS px, kind, butt`.
  - Tracks, graphics, footprint line art, the board edge and connection lines all use this.
  - The vertex shader expands a 4-vertex strip around the segment, plus a margin of 1.5 device pixels.
  - The fragment shader evaluates the distance to the segment (round caps) or to a box (butt caps, for connection
    lines).
  - Round joins come from consecutive capsules, as Canvas's `lineJoin = "round"` does.
  - An authored circular track and its mask and paste strokes can each use one instance in the same layer batch.
    The GPU measures distance to the arc and its round caps inside a four-vertex strip. Camera movement reuses
    the instance. Long sweeps, thin arcs with a large bounding area and coordinates beyond the precision
    guard use the sampled stroke. Editing, clearance checks and fabrication read the original geometry.
  - Minimum widths match canvas.js: `max(1/scale, w)` for tracks, `max(.9/scale, w)` for line art, `1.25/scale`
    for the edge, and 1 or 1.5 px for connection lines.
- **Blobs** (12 floats an instance): pads, vias and footprint circles.
  - The fields are: `x, y, half-w, half-h, angle, shape, shape parameter, kind, drill radius, hole colour, —, npth`.
  - Shapes are signed distances:
    - an ellipse (round, oval, circle and ellipse are all ellipses in `drawPad`);
    - a rectangle;
    - a rounded rectangle (r = 0.18·min);
    - an octagon (chamfer 0.25·min);
    - a ring (a circle stroke).
  - The drill is composited in the shader, in the same order as `drawPad`: land, then the hole in the via-hole or
    pad-hole colour, then the drill edge for a non-plated hole.
- **Triangles** (3 floats a vertex): filled footprint bodies (in the board colour, as `drawShape` does) and filled
  graphics. These are small simple polygons, ear-clipped once.
- **Pad captions** (12 floats an instance, one per glyph): the pad number and net name `padText` draws on a
  land over 15 px.
  - **Atlas.** Captions use the system monospace font, whose outlines Canvas does not expose. Each character
    and weight is painted once at 144 px and stored as a signed distance to its outline in a 64 × 80 cell of
    one single-channel texture, shared by every view and uploaded when it grows. The fragment shader turns
    the distance into coverage, so a glyph is sharp at any size. Small captions sample a reduced mip level.
  - **Layout.** `captionGlyphs` follows `padText`: net over number once both reach 6 px, otherwise one line
    from 5 px. A caption's size in millimetres is fixed, so both layouts are emitted once with the scales each
    shows between, and the vertex shader picks. The caption stays upright and unmirrored on a flipped board.
  - **Ink.** Dark letters on a light land, otherwise the pad text colour, read each frame from the layer's
    ink, the via ink and the selection colour.
  - **Order.** Canvas paints a footprint's pads in turn, each land then its caption, so a later pad covers an
    earlier caption. Here every caption follows every land, so at build time each glyph is tested against the
    later lands of its footprint that can reach it, and a covered glyph is hidden (separately for the board
    as drawn and flipped, since the caption mirrors). A glyph is hidden whole, where Canvas would leave a
    sliver. Captions of two separate objects that overlap on one layer both draw.
  - **Changes.** Showing or hiding net names rebuilds the scene. A page that cannot rasterize glyphs draws no
    captions.
  - **Look.** The glyphs follow the font's true outline. macOS thickens small system text, so small captions
    are slightly thinner than the 2D engine's.
- **Keepouts and cutout guides** follow `WafflePCBDraw.drawKeepout` and `drawShape`, for keepout objects on a
  copper layer and for a footprint's keepout and cutout shapes.
  - **Hatched area.** The area's triangles carry a hatch coordinate (x + y from its box corner, in the shape's
    own axes, so a rotated or mirrored footprint turns its hatch). The fragment shader draws one-pixel lines at
    45 degrees, 8 CSS px apart or a 400th of the box where that is wider, so the pitch follows the zoom with
    no new geometry.
  - **Band.** A line or arc keepout is one stroke at 35 %: its segments are unioned through the same texture
    as translucent tracks, and only when a band is in view.
  - **Dashes.** A boundary, a band's spine and a cutout's outline are dashed in CSS pixels (6 on 4 off, or 4 on
    3 off for a cutout). Each segment instance carries the path's length before it, and the fragment shader
    places round-ended dashes from that, so the phase runs on around corners as Canvas dashes it.
  - On the 2D engine's frame of the same objects at two scales and on a flipped board, 2 to 5 pixels out of
    1,200 to 8,400 inked differed by more than 96 levels (`guides` check).
- **Dimensions.** A dimension's lines, arrowheads and value (`WafflePCBDraw.dimensionGeometry`, the value in
  `WafflePCBText` strokes) go in its layer's lettering buffers: lines at least one pixel wide, the value shown
  above 2.5 px tall. Changing the display units letters the values again.
- **Until the modules load.** The 2D renderer keeps a board with keepouts, cutouts or dimensions until
  `WafflePCBDraw` has loaded ([Lettering, guides and the settled frame](#lettering-guides-and-the-settled-frame)).
- **Lettering.** `WaffleCanvas.partVectorText` returns a part's footprint text and its designator and value
  labels, and `itemVectorText` a text object's, as the strokes and filled rings `WafflePCBText` lays out, in
  board coordinates. Strokes become round segments with a 0.8 px minimum width and fills become triangles,
  owned by the part or the text object, so a move, a selection or an edit updates them with the rest of its
  geometry and a camera move uploads nothing. A selected text object's box is drawn on the top layer.
  - Each instance carries the scale at which canvas.js starts to draw that text (2.4 px for a designator, 3.3 px
    for other labels, 3 px for footprint text). The vertex shader drops it at or below that scale, and a layer
    whose lettering is all unreadable submits no draw.
  - Footprint text has a second, faint rectangle that shows only at or below that scale, as `WafflePCBText.draw`
    paints.
  - The analytic coverage of these strokes differs slightly from Canvas's on glyphs a few pixels tall.
  - On the 78,237-item Marble board, a viewport-length pan at 25.5 px/mm in WKWebView on an Apple M6 took a
    median 31 to 38 ms with the 2D engine painting lettering and captions, of which 21 to 25 ms was stroking
    136 labels. With lettering and captions retained, and translucent layers drawn from their geometry, it
    takes 0 to 1 ms and uploads nothing, with every layer opaque or the bottom layer at half opacity (24 pans
    a process, two processes). The
    scene holds 400,502 instances against 147,393, building it took about 100 to 125 ms against 77 ms in an
    idle callback, and tracked GPU memory fell from 119 MB to 52 MB.

### Colour, order and opacity are uniforms

- **Colour.** Each frame, a layer pass reads its ink from `PCB.ink(layer, null, opts)`. That covers dim mode, the
  theme, View Configuration and user colours. The pass also reads the selection, hole, pad-hole and drill-edge
  colours.
- **Layer order.** It is `PCB.order` with the flipped-board side swap, the same sort as `drawBoard`.
- **Opacity.**
  - Per layer: `PCB.layerAlpha`.
  - Per object kind (track, via, pad, pour): `PCB.opacity`, applied with a kind code on each instance.
- **Upload.** Changing any of these uploads nothing.

### Camera

The camera uniforms carry the centre, device pixels per millimetre, flip and device size. The same geometry
buffers draw at each camera. The top 2D layer follows the reuse rules in [Top 2D layer](#top-2d-layer).

### Pours: exact area coverage, no tessellation

A poured region is an even-odd set of rings (outline plus clearance holes); here, 64 regions. A pour pixel takes
the fraction of its area the region covers, as Canvas computes it. A clearance or a neck narrower than a pixel
keeps its weight, and a frame during a gesture shows the same copper as the frame at rest.

- **Upload.** A ring with `n` vertices contributes `n−2` triangles. For finite rings of 32 or more
  vertices, the renderer joins neighbouring vertices at successively doubled strides. Each interior diagonal
  occurs twice and cancels. This reduces overdraw on long, winding contours. Smaller rings
  keep a fan from the first vertex, as do rings with non-finite Float32 coordinates. A region with up to
  65,535 vertices uses 16-bit indices. Larger regions use 32-bit indices. Each ring also keeps a closing vertex
  and, as a third float of every vertex, the side of its direction the fill lies on (`ringSides`): a point just off the middle of the ring's longest
  edge is tested against every ring through a band index. A ring may therefore be an outline, a hole or an
  island, and may run either way. The same vertex buffer then draws as edge instances.
- **The sum** (`areaFill`). A pixel's covered fraction is the winding at one reference point inside it plus a
  term for every contour edge that passes through it. Both are added into one half-float texture (`RG16F`) of
  the view's size, with additive blending.
  - **Winding (red).** The triangles add or subtract one by their facing and their ring's side. The geometry is
    shifted so that the pixel's sample reads the reference point. The sum is 1 inside the fill and 0 outside.
  - **Edges (green).** Each edge is an instanced quad that reaches 1.5 px around it. Its fragment clips the edge
    to the pixel and adds the signed area that crossing the edge changes on the way from the reference point
    along its column and then along the row. A pixel the edge misses gets nothing, so only edge pixels cost.
  - **No flat varyings.** What a triangle or an edge quad shares is given to every vertex alike, and the edge's
    endpoints reach the fragment measured from its own centre, which varies linearly. In WKWebView each vertex
    array drawn with a `flat` varying held about a megabyte of GPU memory: 1.3 GB on the AFC v4 board's 800
    regions, counted against the web process, which WebKit then ended in idle (measured 2026-12-03; with the
    plain varyings the web process owns 0.45 GB of graphics memory there, as before).
- **Composite.** One triangle over the view reads the sum, limits it to 0–1 and multiplies it by the pour's ink
  and opacity. Regions of one ink on a layer share a pass, so overlapping regions blend once. A highlighted net
  has an ink, and so a pass, of its own.
- **Rounding.** The rasteriser places an edge on its sub-pixel grid. Where an edge passes the reference point
  within that step, the winding may be off by one. The edge pass marks such a pixel (1/64 in red, exact beside a
  small whole number), and the composite takes the fractional part of the sum there.
- **Stencil fill.** A region with a live tile patch, a region in the Repour All reveal, and every region on a
  context that cannot draw to a half-float texture (`EXT_color_buffer_float` or
  `EXT_color_buffer_half_float`) is filled through the stencil instead, with the framebuffer's multisampling
  on its edges. Pass 1 draws the triangles with `INVERT` on stencil bit 1, so a sample inside an odd number of
  rings ends with the bit set. Pass 2 draws a four-vertex rectangle around the region: each set sample takes
  the pour colour and opacity once and has its stencil bit cleared.
- **Board outline.** It uses the stencil fill. Its stencil bit is left set while the board-grid pass draws, which
  clips the board grid to the board as canvas.js does with `clip(rule)`.
- **Caching.** The view keeps buffers by region and level of detail, reuses them across camera changes and
  releases regions removed by a repour.
- **Cost.** On this board: 11.0 MB of GPU memory, uploaded in 2.5–4 ms, plus a 5–11 ms one-time shader setup. Fan
  building is a loop over decoded rings. A worker is not needed at this size, but it is the natural next step for
  1M-vertex pours (see §7). The float texture takes four bytes for each pixel of the view.
- **Measured, 2026-12-02** (WKWebView on Apple M6, 1684 × 1484 backing, close zoom, a settled frame up to the
  GPU finishing it). AFC v4 (71,760 items; 843 pour regions with 398,557 vertices): 20–21 ms with the earlier
  2D-painted coverage, 6 ms now; with tracks at half opacity 23 ms before, 9–12 ms now. The editor thread spends
  2–3 ms of that. The same frames filled through the stencil take 5–6 ms and 9 ms, so exact coverage costs about
  1 ms or less there. The Marble board never needed 2D coverage at this zoom: its frame goes from 4.7–5.8 ms to
  5.2–5.7 ms, and from 6.2–7.1 ms to 7.8–8.6 ms with tracks at half opacity. Finding the sides of AFC's rings
  takes about 20 ms in total, once for each level of detail. Tracked GPU memory: AFC 56 → 61 MB, Marble
  54 → 64 MB (the float texture is 10 MB at this size, and every region now keeps a fan).
- **Against Canvas.** The mean edge difference from the 2D renderer on the dense board at fit fell from 18.1 to
  5.8 levels in Chrome and from 9.1 to 1.6 in WKWebView. A 0.55 px clearance keeps 0.450 of its pixel column in
  ink, where Canvas keeps 0.443. A case whose pours the 2D engine used to paint for the exact frame can differ
  by a little more than before (0.3 levels at most), since those pixels were Canvas's own.

### Grid

The grid is drawn by a fragment shader on a full-screen triangle.

- **Placement.** It reproduces `lineGrid` exactly:
  - lines at `round((origin + k·spacing)·dpr)`, `max(1, floor(dpr))` device pixels wide;
  - every fifth line coarse;
  - coarse painted over fine;
  - spacing doubled until it is at least 12 px.
- **Two passes.** The first draws the workspace colours everywhere. The second draws the board colours under the
  board stencil.
- **Verified.** Outside the board, the diff image is all zero (see §5).

### Incremental updates

The editor and both renderers share the change journal's committed changes. The view reads `recordedChanges()` without forcing an undo snapshot during paint. When a cursor is unavailable, it compares its own item snapshots. Project replacement, changed library geometry or unknown structural edits rebuild the affected view. The `prints` comparison mode remains available for benchmarks.

A retained view coalesces successive changes by item ID and keeps the union of their old and new paint bounds. Moving a track or pad overwrites its original slots. An insertion or expanded line that changes same-layer paint order reorders the affected buffer. The parked scene for another document remains available on return. A superseded scene for the same document releases its buffers immediately.

Repeated camera frames reuse geometry. Each sufficiently large layer buffer has world bounds for groups of 384 slots. A zoomed view draws consecutive visible groups in their original order. On a stationary camera, ordinary edits can upload only the affected text-band rectangle. A change to layer order, camera, transparency composition or planning regions refreshes the relevant full texture.

The earlier comparison measured 1.9–2.2 ms for a synchronous journal scan and 1.2 ms for comparing snapshots on the 25,600-object board. The November 20 revision removes that synchronous scan. The current interaction measurements appear below.

### Selection and highlight

- **Per-instance state.** Each instance has a state in its own small buffer: −1 hidden (dead, or hidden by the
  router's shove preview), 0 normal, 1 selected or on the highlighted net.
- **Highlight.** Highlighting compares a per-slot net number.
- **When it is recomputed.** Only when the selection or highlight key changes, and otherwise only for the slots an
  edit added. Above 64 selected objects, it is recomputed every frame (about 1 ms for 85k slots).
- **Pours.** A pour takes the highlight colour per region, as in the 2D path.

### Anti-aliasing

- **Segments and blobs.** Coverage is analytic, a linear ramp over one device pixel of signed distance. This is
  close to Canvas's area coverage for edges and round caps.
- **Pours.** Exact area coverage ([Pours](#pours-exact-area-coverage-no-tessellation)), as Canvas computes it.
- **Fills and the board area.** The renderer requests an antialiased stencil framebuffer. The driver
  chooses the sample count. Pours filled through the stencil take it too.
- **Grid.** It is not anti-aliased in either path, and the pixels are identical.


### Additions for parity

- **Pad and via stacks.** Objects whose land depends on the active layer (pads with `padStack` and a stack mode,
  vias with a stack mode through `AtriumViaStack.display`) are re-emitted when the active layer changes.
- **Custom pads** (`shape: "custom"`, `p.poly`) are ear-clipped into the triangle buffer (kind pad, so pad
  opacity applies); their drill is a blob with shape 5 (hole only).
- **Blind and buried vias.** Multi objects with a layer span get a bucket per span: visibility and dim ink follow
  `WaffleLayers.onLayer` with the object, and the drill is drawn in the span's two copper colours (second colour on the
  local +y half, from 3 px, not on dimmed spans), as `drawPad`.
- **Net colours.** A palette texture of `opts.netColors`; each slot's state carries a colour index, recomputed when
  the colours change. Tracks and polygons take them (not on dimmed layers), connection lines too (1.5 px, 2 px when
  highlighted).
- **Live pour patches** (polygon-pour.js tiles while a part is dragged): a patch region is filled inside its clip
  rectangles (stencil bit 2, rectangles snapped to device pixels), the stored regions of the patched pour outside
  them, with the patch's fade alpha. Pour buffers are freed when their region leaves the board.
- **Origin marker and board-shape handles** are screen-space blobs and segments drawn after the board edge and
  before copper, as canvas.js paints them (squares filled with the workspace or selection colour and a 1 px ring,
  circles likewise).
- **Opacity below 1.** A layer's segments are drawn with MAX blending into a texture and composited once with the
  layer alpha, so a track's joints are covered once (one Canvas stroke). Overlapping tracks of one layer are also
  unioned, where the 2D engine blends two strokes twice (§5).
  - Fills, pads, vias and captions blend one object at a time, as Canvas does. A caption takes its land's
    opacity.
  - This is the settled frame too: a translucent layer is no longer handed to the 2D engine as an ordered layer.
    One view-sized texture serves every translucent layer.
  - On the Marble board (same setup as [Lettering](#static-geometry-per-layer-instance-buffers)), a frame at a
    new camera with tracks at half opacity took 13 ms with the GPU's work included (a one-pixel read after each
    frame, three processes), against 89 ms when the 2D engine painted those layers (two processes); tracked GPU
    memory was 64 MB against 199 MB. With every layer opaque the same frame took 10 ms either way.
- **Selection.** Selected objects are drawn once, by the GPU in the selection colour in their own layer; a selected
  track's edit handles too (a selection-coloured square in a 1 px board-coloured ring, after the layer's segments);
  only the boxes of pads, vias and parts are on the top layer.
- **Filled polygons** (footprint bodies, filled graphics, custom pads) are ear-clipped; touching keyhole bridges and
  collinear spikes (imported text and logos) are handled as earcut does, so the fill is complete.

## 3. Files

| File | What |
|---|---|
| `app/shell/canvas-host/canvas-gpu.js` (lazy, 73 KB) | The renderer. API: `render(I, doc, defs, opts, gesture)`, `status(I?)`, `stats(I?, reset)`, `finish()`, `composite()`, `reset()`, `refresh()`, `loseContext(I?, restoreAfterMs)`, `enable(true | false | null)` (a session override for tests), `mode("prints" | "journal")`. |
| `app/shell/canvas-host/canvas-gpu-pref.js` (lazy) | Preferences › Display › Renderer, the hardware probe and the renderer choice. The editor requests the GPU after a visible PCB frame. AtriumPrefs stores the choice and migrates the old experimental switch. |
| `app/canvas.js` | `padText` on `I`, and the gesture flag passed to the hook. |
| `app/editor.js` | `editorPane: true` on the other split pane's render. |
| `app/about.js` | About shows "Board renderer: GPU (WebGL2, device)" or "2D: reason". |
| `tests/canvas/gpu-pixels.js`, `scripts/gpu-pixels.sh`, `scripts/gpu-pixels-report.py` | The pixel test in Chrome with its GPU (§5); `FAULTS=all` the fault matrix, `CALIBRATE=1` the budgets. |
| `tests/canvas/gpu-pixels-budgets.json` | Per-case, per-host budgets of the pixel test (calibrated from the real GPU output). |
| `native/tests/macos-harness/gpu-pixels.sh`, `gpu-pixels-probes.js` | The same in WKWebView through the real `Desktop` class. |
| `tests/canvas/gpu-pref.cjs` | The decision: software rasterizers by name and by caveat, GPU and 2D choices, no WebGL2, migration, no page. |
| `tests/canvas/perf-gpu.js`, `scripts/perf-gpu.sh`, `native/tests/macos-harness/gpu.sh` | The benchmark (§4). |
| `scripts/click-through.sh` | `RENDERER=gpu|2d|auto` sets the renderer for every page (gpu: Chrome with its GPU) and prints the renderer in use. |
| `native/tests/macos-harness/frame.sh` | `FRAME_RENDERER=2d|gpu|auto`. |
| `scripts/ci-local.sh` step `gpu`, `.github/workflows/ci.yml`, `scripts/ci/linux-steps.sh` (browser step) | Pixel test in Chrome (skipped cleanly without WebGL2) and WKWebView, click-through pcb with Renderer GPU. |

Eager JS is unchanged by the GPU files (both lazy); `tests/maintenance/startup-budget.py`: 1030.4 KB of 1050 KB.

## 4. Benchmarks

The 25.6k-object board (`tests/pcb/dense-board.js`) with 64 nets and ten poured polygons; both renderers in the same
session, 2D first. WKWebView: WebKit 22625.2.8.11.9, macOS 27.2.1, Apple GPU, 58.8 Hz display, canvas 875×755 at
dpr 1, 1 ms timers. Chrome 158 headless with its GPU (ANGLE Metal, Apple M6), 914×652 at dpr 1, 2D GPU-rastered.
`work` is the main-thread time of the editor's render; `lat` input to the frame after it; "flush" rows include a
readback. p50 (p95).

| Metric | Chrome 2D | Chrome GPU | WKWebView 2D | WKWebView GPU |
|---|---|---|---|---|
| First draw (flush; GPU includes context, shaders, build, uploads, text; 2026-11-20 runs, see below) | 21–47 | 33–59 | 45–79 | 34–55 |
| Exact frame at fit (flush) | 39 (44.6) | **4.1 (7.4)** | 44 (53) | **5 (9)** |
| Exact frame zoomed (flush) | 12.1 (14.4) | 3.6 (4.8) | 8 (12) | 4 (6) |
| Pan at fit: work; dropped of 89 | 0.5 (2.4); 2 | **0.3 (0.6); 0** | 1 (11); 4 | **0 (1); 0** |
| Wheel zoom at fit: work | 0.1 (0.7) | 0.1 (0.2) | 0 (1) | 0 (1) |
| Pan zoomed: work | 0.9 (1.6) | 0.1 (0.4) | 1 (2) | 0 (1) |
| Wheel zoom zoomed: work | 1.1 (3.4) | 0.2 (0.3) | 2 (6) | 0 (0) |
| Click select at fit: work (2026-11-20) | 0.5–0.8 | **0.4** | 1–2 | **0** |
| Edit at fit (via moved): render work | 14.7 | **7.8** | 25 | **7** |
| Edit at fit: input to paint | 30.8 | 28.1 | 83 (97) | **48 (54)** |
| Edit zoomed: render work; input to paint | 7.4; 30.5 | 6.9; 28 | 12; 55 (82) | 8; 42 (68) |
| Repaint after an edit (flush): fit / zoomed | 47.4 / 11.5 | **5.0 / 3.8** | 41 / 24 | **6 / 4** |
| The `edit()` call | 14.3 | 14.8 | 10 | 11 |
| GPU memory | — | 19 MB (pours 11, instances 5–6, text texture 2.3) | — | 19 MB |

**Click select** (2026-11-20): 0–0.4 ms at fit and about 1 ms zoomed on the GPU, against 0.5–2 ms for the 2D
path's selection shortcut. It was 3–5 ms: the benchmark's clicks land on parts as often as on vias, and selecting a
part redrew and re-uploaded the text layer (3 ms of it in WebKit). The text layer now draws everything unselected and
the selected objects' text and boxes go on the top 2D layer (§2), so a click is a GL frame plus the top layer.

**First draw.** In the app a view's first frame is the 2D renderer's: the context, shaders and scene are built in
idle time after it and the view then redraws on the GPU (`render` defers when the view has no GPU state yet; tests
and benchmarks with `noReuse` build at once). So the synchronous build (row above) is never on the first frame the
user waits for. Measured as a synchronous build it is 34–55 ms in WebKit against 45–79 ms for the 2D frame across
three runs on 2026-11-20 (the machine was shared with other test runs; the spread is run to run), so the old
"67 against 56" no longer holds either way. Exact frames with a flush were 7–10 ms (Chrome) and 8–9 ms (WebKit) at
fit in the same runs, against 4–5 ms on 2026-11-19; most of a flushed frame is the GPU finishing the pours, and the
2D numbers moved by as much between runs.

**`frame.sh` (WebKit budgets, the real editor)**, Automatic = GPU: every interaction passes; pan, wheel, pinch,
drag-pan, box drag and DRC pan at 0 ms work p50 and 0 dropped frames; move drag 4 ms, 0 dropped (2D: 7 of 39
dropped, FAIL); click 0–1 ms (2026-11-20); undo 9 ms; DRC hover at fit 9 ms (paintTop with 1,000 markers, every pointer frame).

### Where an exact GPU frame's time goes (WebKit, edit at fit)

`stats().acc`, ms a frame: update 1.6 (the changed objects' instances), GL 2.6 including the text layer 1.15
(redraw 0.1 plus copy), top 2D layer 0.04. Gesture frames: GL 0.1–0.3, nothing else.

### Edit to screen in WKWebView, broken down

From a timer-gap probe at fit (six edits each), measured from the input:

| | 2D | GPU |
|---|---|---|
| `edit()` call | 18–34 ms | 10–32 ms |
| Further main-thread tasks before the first rAF (live pour repour and connectivity) | about 15 ms and about 30 ms | about 15 ms and about 30 ms |
| First render starts at | 72–82 ms | 55–81 ms |
| First render takes | 24–26 ms | 4–6 ms |
| A second render after the deferred pour and connectivity work, at about 140 ms | 25 ms | 3 ms |

**What this means.**
- **The GPU removes about 20 ms from each of those two renders.** The live pour and connectivity work that runs
  before the first frame is untouched.
- **The 2D path's gesture shortcuts hide pan costs during the gesture.** They are the blit plus the exact repaint on
  idle. That idle repaint is 46 ms in WebKit at fit, a visible hitch whenever the user pauses and resumes. The GPU
  path has no such frame.
- **120 Hz.** Every GPU frame measured here fits in 8.3 ms of main-thread time.

**What this means.** Rendering is now 5–8 ms of an edit's 48 ms input-to-paint in WebKit; the rest is the
`edit()` call and the live pour and connectivity work before the first frame (the edit-latency work moves it after
the paint).

**Undo-store journal path, re-measured** after the idle scheduler and post-frame deferral landed (Chrome, GPU,
edit frames): journal mode 10.4 ms render work and 2.8 ms update against 7.8 and 1.9 for snapshot ("prints")
mode. `AtriumUndoStore.changed()` still runs the store's pending `sync()` when called, which moves the deferred
recording back into the edit frame. "prints" stays the default; journal mode would pay off only if `changed()` could
answer from entries recorded so far without syncing.

**How to reproduce.** Chrome: `scripts/perf-gpu.sh out.json` (`MODE=journal`, `ONLY=gpu`). WKWebView:
`HARNESS_INSTALL=$PWD/native/tests/macos-harness/target/gpu native/tests/macos-harness/gpu.sh <work>`, then delete
`target/`.

## 5. Pixel test

`tests/canvas/gpu-pixels.js` renders each case twice with the same options, 2D then GPU (`noReuse`, caller overlays such as
DRC markers left out), and compares the composited GPU frame (WebGL canvas plus 2D canvas) with the 2D frame.
Run: `scripts/gpu-pixels.sh [out.json]` (Chrome with its GPU) and `native/tests/macos-harness/gpu-pixels.sh <work>`
(WKWebView through the real `Desktop` class); env `IMAGES`, `BOARDS`, `CASES`, `VIEWS`, `BUDGET`, `BUDGETS=none`,
`CALIBRATE=1`, `CAPTURE_RASTER=board.view.case,...`, `FAULTS=all`.

The grid uses device-pixel positions rounded by the same JavaScript calculation as Canvas 2D. The GPU
draws those lines as one-pixel quads. At one device pixel, narrow track bodies use the area of the pixel
square between their edges. Settled connection lines share Canvas 2D's path rasterizer on the existing
tool canvas. During gestures, retained WebGL connection lines paint in the same order as their 2D tint
groups, and the first moving frame refreshes the tool overlay before scrolling it.

Chrome uses a 1440×813 CSS viewport independent of the outer browser window so the dense fit
fingerprints use the same fit geometry on each run. The layout resize check shrinks and restores
the live workbench and checks the 2D overlay, WebGL backing, drawing buffer and composite readback.
Use `ROBUSTNESS=layoutResize` to select it.

The WKWebView comparison pins `DPR=1` for its per-case budgets and records the canvas backing size and display
scale. Set `DPR=2` or `DPR=native` to view results at another scale using the general limits.

- **Boards:** the dense board plus objects it lacks (a T-M-B stacked via, tented, filled and back-drilled vias, a
  blind and a buried via, a custom pad, a large pad with a net name, an octagonal through-hole pad, a non-plated
  hole, a pad stack, a filled graphic); a 900-object board with its own two pours ("pours", for live pour patches);
  the starter board; the KiCad demo board; the PiDP-11 I/O Expander (Altium PcbDoc).
- **Views:** fit, zoomed (an eighth of the board), close (pads large enough for numbers and net names).
- **Cases (13):** base, dim, single (Bottom), flipped, selection (a track, a via, a part), highlight, net colours, a
  light canvas, the high-contrast canvas, board-shape handles, **Board Planning** (key 1: region tints and labels),
  opacity (tracks and pours 0.5, Bottom layer 0.6), and **pourDrag**: a frame in the middle of a part drag with live
  pour tile patches (zoomed; up to four parts nearest the middle are tried until the tiles patch the pours).
- **Determinism.** Connection lines are computed before each view and the 2D path's idle-time indexes are built
  first. Selecting `CASES` still runs prior paints and readbacks to keep the browser's Canvas raster backend
  consistent with a full run. Selecting `BOARDS` can change the window layout after fixture import.
  - **Chrome's canvas backend.** The Chrome run turns accelerated 2D canvases off
    (`--disable-accelerated-2d-canvas`). Asking for a read-back canvas was not enough: in most launches Chrome
    158 kept the editor's canvas accelerated, which rasterises one-pixel lines differently in both frames, so
    the dense board measured an edge mean of 9.41 in some launches and 6.15 in others. With the switch, ten
    launches in a row gave identical numbers, and the test fails if the editor's canvas does not rasterise like
    a read-back canvas.

### Metrics (2026-11-20)

The old metric (pixels over 8 levels, ≤ 40 % of the frame) let a frame with blind and buried hole colours missing
pass. It is replaced by:

| Metric | What |
|---|---|
| `interiorPx` | **Edge-tolerant, strict interiors.** The 2D frame's edges (a channel step over 16 levels to a neighbour) dilated by one pixel hold every anti-aliasing difference. Everywhere else the frames must agree within 24 levels; this counts the pixels that do not. A missing, extra, recoloured or reordered object shows here. |
| `c_hole`, `c_sel`, `c_top`, `c_bottom`, `c_inner`, `c_silk`, `c_conn`, `c_other` | **Per-object-class masks:** `interiorPx` split by the class whose colour the 2D pixel (else the GPU pixel) has, within 12 levels: via and pad holes and drill edges, the selection colour, Top / Bottom / inner copper (solid, or poured at the pour opacity over the board), silk and pad text, connection lines; "other" is blended, dimmed and highlighted colour. Each class has its own budget, so a small class (holes, the selection) cannot hide inside a case's total. |
| `edgeMean` | The mean difference on the dilated edge pixels: a shifted, thinner or reordered object raises it. |
| `solidPx` | Centres of 3×3 blocks all over 48 levels anywhere. |
| `over8`, `over48`, `meanAbs` | For information only. |

**Budgets are per case and per host** (`tests/canvas/gpu-pixels-budgets.json`, 157 Chrome and 157 WebKit cases: "starter"
has one view): from a calibration run of the real GPU output (`CALIBRATE=1 BUDGETS=none`), `interiorPx`, `solidPx`
and every `c_*` at 1.2 × measured + 6 px, `edgeMean` at 1.1 × measured + 0.15 levels. Ranges (Chrome; WebKit):

| Board, view | interiorPx | largest class budget | edgeMean | solidPx |
|---|---|---|---|---|
| Dense, fit | 6–32; 6–345 | 32 (conn); 336 (conn) | 3.0–20.0; 7.5–11.9 | 6–9; 6 |
| Dense, zoomed | 6; 6–13 | 6; 13 | 2.5–5.6; 3.7–6.3 | 6; 6 |
| Dense, close | 6–18; 6–22 | 18 (top); 22 | 2.0–2.9; 2.2–4.2 | 7–21; 6–20 |
| Pours, all views | 6 | 6 | 0.8–6.2; 0.4–2.6 | 6 |
| Starter | 6 | 6 | 0.15–0.17; 0.15 | 6 |
| KiCad demo | 6–63; 6–96 | 63; 96 (opacity) | 0.4–1.6; 0.4–1.2 | 6–97; 6–139 |
| PiDP-11 (Altium) | 6–129; 6–138 | 120; 129 (opacity) | 1.8–4.2; 1.4–2.5 | 6–374; 6–408 |

The table records the original calibration. The dense fit interior and connection-line limits were tightened
after sharing the settled stroke rasterizer. Dense Fit Single Layer and Net Colours also compare signed RGB
differences tile by tile at DPR 1. An unchanged aggregate can still fail if the residual changes in one tile.
`CAPTURE_RASTER` prints observations to the result JSON for review. `CALIBRATE` updates aggregate limits and
preserves the fixed tile fingerprints.

The focused probes check connection-line ink and track ink at four angles and two pixel phases, colour
ordering in settled and moving frames, and grid placement on both sides of a half-pixel boundary. The
`wireGeometry` and `wireTintOrder` faults must change residual tiles in their respective dense fit cases.

### Fault injection

`FAULTS=all` (both runners) reruns the suite once per fault; `app/shell/canvas-host/canvas-gpu.js` `fault()` breaks one thing on
purpose (`globalThis.__atriumGpuFault`, test pages only). Every fault must fail at least one case. Result
2026-11-20 (cases over budget; first cases caught):

| Fault | Chrome | WKWebView |
|---|---|---|
| holes: hole and pad-hole colours swapped, blind/buried two-colour holes off | caught, 86 (dense close.base: interiorPx 161 > 14, c_hole) | caught, 97 (dense close.base: interiorPx 137 > 16, c_hole) |
| offset: the Top layer 1 device px to the right | caught, 133 (dense fit.dim: solidPx 14636 > 6) | caught, 132 (dense fit.dim: solidPx 22671 > 6) |
| order: the Bottom layer drawn last | caught, 133 (dense fit.base: solidPx 48341 > 6) | caught, 132 (dense fit.base: solidPx 43801 > 6) |
| padText: pad numbers and net names missing | caught, 71 (pours zoomed.base: solidPx 35 > 6) | caught, 84 (pours zoomed.base: solidPx 40 > 6) |
| netColor: net colour channels rotated | caught, 12 (dense close.netColors: solidPx 2187 > 20) | caught, 12 (dense close.netColors: solidPx 2020 > 15) |
| smallVias: vias under 0.7 mm not drawn | caught, 107 (dense zoomed.base: edgeMean) | caught, 120 (dense zoomed.base: edgeMean) |
| selection: selected copper drawn again above every layer | caught, 7 (dense zoomed.selection: solidPx 58 > 7; pours close.selection: interiorPx 442 > 6) | caught, 6 (pours close.selection: interiorPx 349 > 6) |
| trackWidth: tracks 10 % thinner | caught, 83 (dense close.base: edgeMean 4.1 > 2.71) | caught, 114 (dense zoomed.base: edgeMean) |
| pourPatch: live pour patches drawn unclipped | caught, 1 (pours zoomed.pourDrag: interiorPx 48 > 6, c_bottom 15 > 6) | caught, 1 (pours zoomed.pourDrag: interiorPx 15 > 6, solidPx 83 > 6, c_bottom 9 > 6) |
| pourEdges: pours drawn without their edge coverage (2026-12-02) | caught, 109 (dense fit.base: edgeMean 10 > 6.48) | caught, 110 (dense fit.base: edgeMean 6.44 > 1.95) |
| planning: Board Planning tints missing | caught, 12 (dense zoomed.planning: interiorPx 60435 > 6) | caught, 12 (dense zoomed.planning: interiorPx 69854 > 13) |

Chrome: `PASS fault injection (Chrome): 0 fault(s) missed`. WKWebView: every fault caught (pourPatch since the fix below). Faults caught only by `edgeMean`
(smallVias at 0.7 mm, trackWidth −10 %, padText on some cases) are caught in 71–120 cases each, never by one margin.

**Live pour patches in WKWebView** (fixed 2026-11-20). The pourDrag case used to find no patch there: the tiles
re-solved every drag frame and the worker reported changed tiles, but the exact live repour cleared the patches
again at once. Every board frame calls `displayState`, which schedules the live job; in WebKit `idle()` is
`AtriumIdle.afterFrame`, so the job ran after every frame, found nothing stale (a drag moves items in place
without a new revision, so its cached answer for the revision still held) and called `tileSettled`, which drops
the patches as "exact". A real AppKit drag (NSEvent mouse down, dragged, up through the harness) showed the same:
no patch on any frame. `tileSettled` now leaves the patches alone while a drag is moving items (`H.drag().before`);
the drop's edit (or its "no change" frame) settles them as before. The copper after the drop is the same.

### Fixed by this test

- **Filled polygons with keyhole bridges** (imported text and logos: the PiDP-11 "open source hardware" logo, 227- and
  2272-point silk regions) lost part of their fill: the ear clipper stopped at touching bridge vertices. It now
  ignores vertices at a corner's coordinates, drops zero-area corners and, when stuck, cuts a convex corner (as
  earcut does); the clipped area matches the polygon's on every fill of the board.
- **Text order across layers.** One text texture under through-hole copper put Bottom-overlay text above Top-overlay
  line art (and Mechanical text above copper). The text layer was split into bands, one per gap between GPU
  passes, so each layer's text was under the next GPU pass above it. Lettering has since become retained
  geometry in its own layer's pass (§2), which orders it by construction.
- **Track handles.** A selected track's edit handles were on the top 2D layer, above later layers' copper; they are
  now drawn by the GPU in the track's layer, after its segments.
- **Board Planning on gesture frames** composited the text at through-hole order; the planning band is above every
  pass on both.

### Via lands and tenting marks, 2026-11-21

Headless Chrome 158 used hardware WebGL2 through ANGLE Metal on Apple M6, with an 836 × 708 canvas at DPR 1. Run the full comparison from the repository root.

```sh
DPR=1 scripts/gpu-pixels.sh --skip-if-no-webgl
```

The baseline and the corrected renderer each passed all 170 comparisons against the checked-in Chrome budgets. Twelve dense-board views and five views of the public PiDP-11 Altium board exceeded those budgets before correction.

| Board and view | Metric | Before correction | After correction | Existing limit |
| --- | --- | ---: | ---: | ---: |
| Dense, close | Interior pixels | 43 | 0 | 14 |
| Dense, close | Solid-difference pixels | 165 | 0 | 20 |
| PiDP-11, zoomed, dim | Interior pixels | 45 | 0 | 6 |
| PiDP-11, zoomed, single | Interior pixels | 40 | 0 | 28 |
| PiDP-11, close, dim | Interior pixels | 52 | 0 | 6 |
| PiDP-11, close, single | Interior pixels | 65 | 0 | 6 |

The dense board’s 1.2 mm via land disappeared around its 0.35 mm drill because 2D read its diameter-based stack row as a rectangular pad. Both renderers now use the same active-layer land. On PiDP-11, the GPU drew green tenting rings over connected traces. Compositing the marks in their copper layer restores the drawing order for active copper and Board Planning tints.

Tenting one via changed 191 output bytes and uploaded 15,984 texture bytes for the edited area. The GPU reused the scene. Both the edited frame and the frame with via marks hidden matched fresh renders byte for byte.

### Results, 2026-11-20 (worst case per board and view; interior px / edge mean / solid px)

| Board, view | Chrome | WKWebView |
|---|---|---|
| Dense, fit | 22 (base, connection lines) / 18.1 / 3 | 283 (contrast, connection lines) / 10.7 / 0 |
| Dense, zoomed | 0 / 4.9 / 1 | 6 / 5.6 / 2 |
| Dense, close | 10 / 2.5 / 13 | 14 / 3.7 / 12 |
| Pours (incl. pourDrag in Chrome) | 0 / 5.5 / 0 | 0 / 2.3 / 0 |
| Starter | 0 / 0.02 / 0 | 0 / 0 / 0 |
| KiCad demo | 48 (zoomed selection) / 1.4 / 76 (opacity) | 75 (opacity) / 1.0 / 111 (opacity) |
| PiDP-11 (Altium) | 103 (opacity) / 3.7 / 307 (opacity) | 110 (opacity) / 2.2 / 335 (opacity) |

Every case is within its budget in both, two runs in a row; robustness checks pass in both.

- **Robustness checks** on the last board: lost context (`WEBGL_lose_context`, restored after 300 ms: 2D meanwhile,
  GPU after, frames match), memory cap (1 MB: 2D with the reason; back on the GPU when lifted), document switch
  (the parked scene comes back, no rebuild), split pane (frames match while split and after closing). They wait for
  the idle-time first GPU frame (§6) after each reset.

**Antialiasing and draw order.**
1. **Anti-aliasing**, one or two levels on every edge: analytic coverage on a one-pixel ramp and 4× MSAA for fills,
   where Skia and CoreGraphics compute area coverage. Grid and workspace pixels are identical. On edges only.
2. **Hairlines.** Connection lines are one CSS pixel. Skia draws them lighter (hairline coverage); CoreGraphics
   strokes all connection lines as one path, so nearly coincident lines cover a pixel once. The GPU blends each line.
   MAX-blending them was tried and was worse in both engines. This is the `c_conn` budget at fit (WebKit 336 px).
3. **Copper overlaps.** Where net-coloured tracks share a copper layer with filled graphics, the fills and the
   track segments draw in document order, in runs: a fill covers the tracks before it and lies under the ones
   after, as Canvas paints one object at a time. A layer below full opacity draws from retained geometry: two
   overlapping tracks blend once, where Canvas blends them twice, so a joint of two translucent tracks shows
   no brighter dot. Pad numbers and net names use their pad's layer.
4. **Selection.** Track handles paint after their own track, so later artwork can cover them. A selected part's
   text keeps its layer order and its selection rectangle draws over the board geometry.

## 6. Robustness

- **Power and visibility.** Automatic requests WebGL2 with the low-power hint. An explicit GPU setting requests
  high performance. Home and Preferences can show the setting before a board needs any GPU work. Hidden windows
  pause editor frames and cancel pending GPU preparation. A restored WebGL context rebuilds its shaders and
  uploads buffers when its pane draws again in the foreground.
- **Starting without idle time.** The 2D renderer draws until the GPU renderer has been prepared, and preparation
  waits for an idle interval so that it does not land in the middle of input. Some pages never offer one: WebKit
  has no `requestIdleCallback`, and the stand-in in `idle.js` counts every animation frame as busy, so an animation
  that keeps drawing holds it off; a saturated headless Chrome gave 11 expired idle callbacks and none idle in
  20 s. The wait is therefore bounded. Six seconds after preparation was first asked for, the next expired idle
  callback prepares the renderer, unless a camera gesture frame was drawn in the last 300 ms or a drag is in
  progress, in which case it waits for the callback after that.
- **Software renderers.** `canvas-gpu-pref.js` probes each requested power hint with `failIfMajorPerformanceCaveat`
  and `WEBGL_debug_renderer_info`. Automatic uses the 2D renderer when the context needs the caveat or the renderer
  says SwiftShader, llvmpipe, softpipe, lavapipe, Mesa OffScreen, GDI Generic, Microsoft Basic Render Driver or
  "software". Renderer GPU uses any WebGL2. Headless Chrome with `--disable-gpu` (click-through, perf-canvas) gets
  "WebGL2 is not available here" and stays 2D.
- **Lost context.** `webglcontextlost` hides the GPU canvas and the 2D renderer draws; `webglcontextrestored`
  recreates programs and re-uploads everything on the next frame, on a fresh canvas: after a real GPU process
  restart Chrome never composites the restored canvas again (the view showed the overlays over an empty board).
  A loss also drops every retained 2D copy (zoom layers, board copies), whose surfaces lost their pixels with it;
  Chrome's `contextlost`/`contextrestored` on the view's 2D canvas do the same and redraw it in full
  (the `surfaces` case in `tests/canvas/browser-zoom-geometry.js` ends the GPU process mid-zoom). After four losses the view stays 2D.
- **Memory cap.** 768 MB a view (instances, pours, outline, the union texture and the pour area texture); parked scenes are dropped
  first; a board over the cap, or `OUT_OF_MEMORY` after an upload, falls back to 2D for that document with the
  reason in `status()`. Pour buffers of replaced regions are freed.
- **Device pixel ratio and resize.** The GPU canvas follows the 2D canvas's device size and offset every frame;
  textures are reallocated on a size change.
- **Views.** One context per view, at most six; a view whose canvas left the page (a closed split pane) gives its
  context back on the next frame. The other split pane renders on the GPU (`editorPane`).
- **Document switches.** Up to two scenes are parked per view, keyed by canvas.js's cache object (canvas-fast.js
  parks the same cache), so switching back costs no rebuild.
- **Errors.** Any exception while drawing turns the GPU renderer off for the session (`status()` gives the error).
- **Status.** Preferences › Display shows "In use: GPU (WebGL2, device)" or "In use: 2D: reason"; About shows the
  same line.

## 7. Parity: status per gap

| Gap (from the experiment) | Status |
|---|---|
| Pad numbers and net names on large pads | Done. Glyph instances from a distance-field atlas in the land's layer. A layer with a covered caption is drawn in order by the 2D engine |
| Pad stacks | Done (active layer's land, re-emitted on a layer change) |
| Via stack display and via marks | Done (stack lands on the GPU; marks on the top layer from 6 px, as canvas.js) |
| Custom-shape pads | Done (ear-clipped) |
| Blind and buried two-colour holes | Done (span buckets) |
| Net colours | Done (tracks, polygons, connection lines) |
| Pour patches while dragging | Done. The 2026-11-20 native and Chrome runs both rendered an active drag with tile patches against Canvas2D (§5) |
| Per-object visibility in dim and single-layer modes | Done (span buckets use `PCB.visible` / `WaffleLayers.onLayer` with the object) |
| Board-shape edit handles | Done (GPU, under copper as in canvas.js); Board Planning no longer falls back |
| Origin marker above copper | Done (GPU, under copper) |
| Track joint double-blend below opacity 1 | Done (union pass); overlapping tracks differ, §5.4 |
| Selected objects' layering | Done (drawn once in their layer, track handles too; pad, via and part boxes above) |
| Text | Lettering (text objects and part text), pad captions, dimensions, keepouts and cutout guides are retained geometry. The 2D engine paints them in bands between GPU passes only until their modules load (§2) |

## 8. What remains

- **Linux and Windows hardware.** Verified on macOS (WKWebView, Chrome). WebKitGTK on the Linux runner (NVIDIA) and
  WebView2 are untested on hardware; the Linux CI container has no GPU, so its pixel test is skipped (or runs on
  SwiftShader if that Chromium offers WebGL2) and Automatic stays 2D there.
- **Edit latency** is now dominated by the `edit()` call and the work before the first frame, not rendering.
- **DRC hover at fit** (9 ms with 1,000 markers) redraws `paintTop` every pointer frame on both paths; caching the
  caller overlays would help both.
- **Cross-platform live copper.** Current Chrome and WKWebView runs both exercise a live tile patch while dragging a component. Native Windows and Linux hardware still need equivalent runs.
- **Pour edges out of view.** Every edge of a visible region is submitted each frame and clipped by the GPU. On the Marble board (about 17 MB of pour buffers) the area passes add about 1 ms of GPU time to a frame. Submitting edges by page of the view, as the instance buffers do, would remove most of it.
- **Pours under a live edit.** A pour with a live tile patch and a pour in the Repour All reveal fill through the stencil, so their edges take the framebuffer's multisampling until the edit ends.
- **Repour All frames.** On AFC v4 (71,760 objects, 802 poured regions; Chromium 156 on an NVIDIA GB10) a Repour All draws about 670 reveal frames of 2.3 to 2.7 ms each, about 2 s of a 14.5 s run. Every frame draws the board again and repaints the settled connection lines on the top layer (about 0.7 ms of the frame), though only the reveal moved. Keeping the connection lines in a copy between such frames would remove that part. The first repour of an imported board used to add one 2 s frame: clearing `pcbDrawing.sourceFill` counted as a whole-board change, so every object was resolved and uploaded again. The Undo store now counts that flag apart (as it does meander records), the committed geometry treats it as a copper change, and the publish frame takes 170 to 290 ms.
- **WebGPU** later, as a second backend behind the same scene arrays, once WebKitGTK ships it (§1).
