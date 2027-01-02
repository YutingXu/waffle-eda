// Ambient declarations for Waffle's globals: every `globalThis.WaffleX = ...` in app/*.js, and the
// native host bridge (window.WaffleHost, native/bridge.js). See docs/typing.md.
//
// Load order: app/index.html loads the eager modules, app/lazy.js the rest on first use, and the
// headless runners, workers and tests load their own subsets. These declarations do not depend
// on any of that: each global is a plain `var`, declared once here and never inferred from the
// file that defines it, so checking any subset of files sees the same types. A lazy module may
// still be absent at run time; code keeps guarding with `globalThis.WaffleX?.` or WaffleLazy.need.
//
// Most globals are WaffleGen<"WaffleX">: the members of the object the module returns, each
// `any` (types/gen-globals.py writes them on every scripts/typecheck.sh run, so they track the
// code). That is enough to catch a misspelt member. Modules worth more get a hand-written
// interface (here or in their own types/*.d.ts) and a `declare var` naming it.
// types/gen-globals.py --check fails when a global in app/ is missing here.

/** Member lists of the app modules, filled in by the generated file (empty without it). */
interface WaffleGenerated {}
/** The generated shape of a module global, or `any` when its export could not be read. */
type WaffleGen<K extends string> = K extends keyof WaffleGenerated ? WaffleGenerated[K] : any;

// ------------------------------------------------------------------ native host (native/bridge.js)

/** A File the host picked; library files picked for reloading carry their canonical path. */
type HostFile = File & {path?: string; folderProject?: {grant: string; draftScope?: string}};
/**
 * window.WaffleHost exists only inside the native apps (WKWebView, WebKitGTK, WebView2), and is
 * frozen. In a browser it is undefined: always test `globalThis.WaffleHost` (or `?.`) first.
 * Like the module globals it is declared as present (see the note at the top); members marked
 * optional are not provided by every host or every version.
 */
interface WaffleHostAPI {
  butterDropEnabled?(enabled: boolean): void;
  cancelTypedDrop?(token: string): void;
  finishTypedDrop?(token: string, handled: boolean): void;
  /** Help › Troubleshooting › Input Diagnostics. A read never starts collection. */
  inputDiagnostics?(operation?: "start" | "read" | "stop"): Promise<{rows: {event: string; source: string; route: string; count: number}[]}>;
  macShortcutGlyphs?(labels: string[]): Promise<Record<string, {png: string; width: number; height: number; descent: number}>>;
  macShortcutIntent?(): void;
  macShortcutBadge?(node: HTMLElement, visual: HTMLElement, spoken: string): void;
  open(extensions?: string[], options?: {into?: boolean}): Promise<HostFile[]>;
  finishedOpening(success: boolean): void;
  acceptHistorySource(files: File[]): void;
  importSaveKey?(file: File): string | null;
  bindImportSave?(selection: {file: File; files?: File[]}): string | null;
  reselectImportSave?(selection: {sourceKey: string; format?: string; signal?: AbortSignal}): Promise<HostFile[] | null>;
  bindRestoredImportSave?(selection: {id: string; sourceKey: string; format: string}): boolean;
  importSaveChoice?(choice: {file?: File; id?: string; sourceKey?: string; name: string; format: string; canExport?: boolean; signal?: AbortSignal;
    labels: {title: string; save: string; export?: string; cancel: string; detail?: string}}): Promise<"waffle" | "export" | "cancel">;
  writeImportExport?(output: {file: File; sources?: File[]; name: string; bytes?: Uint8Array;
    files?: {name: string; bytes: Uint8Array}[]; destination?: string; signal?: AbortSignal}): Promise<false | {destination: string; name: string; preferenceError?: string}>;
  rememberImportExport?(selection: {file: File; destination: string}): Promise<boolean>;
  recalledImportExport?(selection: {file: File}): Promise<{destination: string; name: string} | null>;
  forgetImportExport?(selection: {file: File}): Promise<boolean>;
  readonly folderGitGrant?: string | null;
  readonly historyPath: string | null;
  readonly projectGeneration: number;
  clearProjectPath(): void;
  /** macOS: shows the window's saved project file in Finder (Projects panel › Reveal in Finder). */
  readonly canRevealProject?: boolean;
  revealProject?(): Promise<unknown>;
  writeSelection(packet: unknown): Promise<unknown>;
  readSelection(): Promise<unknown>;
  gitHead(): Promise<unknown>;
  gitHistory(): Promise<unknown>;
  gitRevision(revision: string): Promise<unknown>;
  gitRefs?(): Promise<unknown>;
  pickFile(extensions: string[], options?: {multiple?: false}): Promise<HostFile | null>;
  pickFile(extensions: string[], options: {multiple: boolean}): Promise<HostFile[] | HostFile | null>;
  /** Text exports travel as UTF-8; binary ones (zip, xlsx) as bytes. */
  exportFile(name: string, data: string | Uint8Array, options?: {diagnostics?: boolean}): Promise<unknown>;
  printPDF(name: string, bytes: Uint8Array): Promise<unknown>;
  exportBinaryCopy(name: string, bytes: Uint8Array, file: File): Promise<unknown>;
  /** Lock and presence sidecars beside the adopted native project. */
  collabLocks?(grant?: string): Promise<{session: string; machine: string; now: number; project?: {size: number; modified: number; inode?: number}; locks: {key: string; text: string; modified: number}[]}>;
  collabLockWrite?(grant: string, key: string, data: Record<string, unknown>, mode: "create" | "replace" | "takeover"): Promise<{written: boolean; exists?: boolean; missing?: boolean; owner?: boolean}>;
  collabLockRemove?(grant: string, key: string): Promise<{removed: boolean; owner?: boolean}>;
  // Same-network sessions (native/macos/LanRelay.swift, native/linux/lan_relay.py); false in the Windows app.
  lanAvailable?: boolean;
  lanStart?(room: string, salt: string, name: string, options?: {includeTailscale?: boolean; allowCidrs?: string[]; blockCidrs?: string[]; host?: string; proto?: number | null}): Promise<{port: number; addresses: string[]; primary?: string | null; tailscale?: string[]; networks?: {address: string; kind?: string; iface?: string}[]; advertised: boolean; name: string}>;
  lanSocket?(options?: {includeTailscale?: boolean; allowCidrs?: string[]; blockCidrs?: string[]}): Promise<typeof WebSocket>;
  sshAvailable?: boolean;
  sshSocket?(): Promise<typeof WebSocket>;
  lanHost?(host: string): Promise<{ok: boolean}>;
  lanStop?(): Promise<{stopped: boolean}>;
  lanBrowse?(options?: {includeTailscale?: boolean}): Promise<{sessions: {name: string; address: string; port: number}[]}>;
  setDirty(dirty: boolean, projectName?: string | null): void;
  crashHistory(): Promise<unknown[]>;
  supportDiagnostics?(): Promise<{
    platform: "macos" | "windows" | "linux";
    architecture: "arm64" | "x64" | "unknown";
    displayCount?: "one" | "two" | "three-or-more" | "unknown";
    rendererTerminations?: Partial<Record<"exited" | "unresponsive" | "browserExited" | "memoryLimit" | "terminated", number>>;
  } | null>;
  startRecoverySession(session: string): void;
  recentFiles(): unknown[];
  refreshRecentFiles(): Promise<unknown[]>;
  linkRecentProjects(projectId: string): Promise<{name: string; path: string}[]>;
  folderClose(o: {grant: string}): Promise<unknown>;
  openRecent(entry: {path: string} | string, options?: {activate?: boolean}): Promise<HostFile[]>;
  readFile(path: string): Promise<HostFile>;
  /** run:external (app/external-tools.js): programs the user chose; the host keeps the paths. */
  externalToolList(): Promise<{platform: string; tools: Record<string, {path: string; name: string}>}>;
  externalToolProbe(paths: string[]): Promise<string[]>;
  externalToolChoose(o: {id: string; name?: string; path?: string}): Promise<{path: string} | null>;
  externalToolForget(id: string): Promise<boolean>;
  externalRun(run: object): Promise<any>;
  externalCancel(runId: string): boolean;
  openURL?(url: string): unknown;
  /** Git queries for revision review (revision-panel.js): op names the query. */
  gitQuery?(op: string, args?: Record<string, unknown>, options?: {advisory?: boolean}): Promise<unknown>;
  historyQuery?(op: "sourceLog" | "projectLog" | "projectBlobs" | "sourceRevision", args?: Record<string, unknown>): Promise<unknown>;
  launchDiff?(): Promise<unknown>;
  mcpServerPath?: string;
}
declare var WaffleHost: WaffleHostAPI;

// ------------------------------------------------------------------ hand-typed core modules

interface ViaDimensions { diameter: number; drill: number; }
interface ViaSizeLimits {
  minDiameter: number; maxDiameter: number;
  minDrill: number; maxDrill: number;
  ring: number;
}

/** app/model.js: the project model, geometry helpers and the project validator. */
interface WireStretchState {
  base: Point[];
  path: Point[];
  spur: boolean;
}
interface WireStretchSession {
  points: Point[];
  spur: boolean;
  apply(start?: Point | null, end?: Point | null): Point[];
  retract(start: Point | null | undefined, end: Point | null | undefined, far: boolean): (route: (from: Point, to: Point) => Point[] | null) => boolean;
}
interface SchematicAttachmentOptions {
  query?: (box: Box) => Item[];
  lines?: Point[];
}
interface SchematicAttachmentSession {
  affected: Item[];
  /** How many wires, dots and stationary branches the moving terminals meet. */
  readonly linked: number;
  apply(targetFor: (point: Point) => Point | null | undefined, turn?: {pins: Point[]; step: number}): Item[] | null;
  reroute(targetFor: (point: Point) => Point | null | undefined, route: (from: Point, to: Point) => Point[] | null, options: {only: Set<Item>; far?: boolean; reverse?: boolean}): boolean;
  finish(): boolean;
}
interface WaffleBoardTransform {
  at(p: readonly number[]): Point;
  /** A direction under the placement: mirrored and turned, not moved or snapped. */
  vector(v: readonly number[]): Point;
  turn: number;
  mirror: boolean;
  layer(name: string): string;
  angle(degrees?: number): number;
  inner: number;
}
type AssemblyVariant = NonNullable<Project["variants"]>[number];
type VariantRef = string | {id: string} | null;
/** A length, an area or a point said in a sentence, in millimetres; `digits` of a millimetre are kept; style: "+" with its sign, "0" with its zeros, "#" without its unit. */
interface Figure {mm?: number; mm2?: number; at?: readonly number[]; digits?: number; style?: string}
/** Text and figures by turns; a bare number is a length. */
type Said = string | number | Figure | null | undefined | Said[];
interface WaffleModelAPI {
  /** An authored notebook item, including its compatibility representation in the editor. */
  notebookItemKind(item: {kind?: string} | null | undefined): string | null;
  /** True when a textframe carries rich notebook, markup, sketch or checklist content. */
  isRichTextFrame(item: {kind?: string} | null | undefined): boolean;
  /** True when a schematic textframe is classified as a Note (plain note, sticky, callout or ink). */
  isNoteTextFrame(item: {kind?: string} | null | undefined): boolean;
  /** True for the 3D body record of an Altium cylinder that stands upright. */
  isUprightCylinder(body: {modelType?: string; rotation: number[]}): boolean;
  notebookImage: {
    readonly MEDIA: ReadonlySet<string>;
    valid(image: object): boolean;
    validMark(mark: object): boolean;
    extentOK(extent: unknown): boolean;
    regionOK(region: unknown): boolean;
    displayName(name: unknown): boolean;
    refOK(reference: NotebookAssetRef | null | undefined, allowed: ReadonlySet<string>): boolean;
  };
  /** Altium's component types, by their number. */
  COMPONENT_KINDS: readonly string[];
  /** The component type of a part, else of its definition. */
  componentKind(item: {componentKind?: string | number} | null | undefined, def?: {componentKind?: string | number} | null, other?: unknown): string;
  partParameters: {
    clean(value: unknown): string;
    upper(value: unknown): string;
    paramKey(key: unknown): string;
    parameters(item?: {parameters?: unknown} | null, def?: {parameters?: unknown} | null): Record<string, string>;
    fieldOf(params: Record<string, string>): Record<"mpn" | "manufacturer" | "supplier" | "supplierPn", string>;
    orderNumber(def?: {name?: string, parameters?: unknown} | null, item?: {parameters?: unknown} | null): string;
    FIELD_KEYS: Record<"mpn" | "manufacturer" | "supplier" | "supplierPn", RegExp>;
    fallbackParameters(params: Record<string, string>, fallback?: Record<string, string>): Record<string, string>;
    isDnp(item: object, def?: object): boolean;
    notInBOM(item: object, def?: object, params?: Record<string, string>): boolean;
  };
  projectNumber(value: number): number;
  id(): string;
  withRevisionIds<T>(digest: string, read: () => T): T;
  /** A deep copy through JSON (drops undefined, functions, Maps). */
  clone<T>(value: T): T;
  /** Gives a buffer's memory back now; every view of it has length 0 afterwards. */
  freeBuffer(buffer: ArrayBuffer): void;
  /** Compare authored geometry independently of the native record identities used by links. */
  terminalGeometry<T extends object>(terminal: T): Omit<T, "nativeId" | "nativeIdOwner">;
  terminalId(owner: string, pin: {id?: unknown}, number: string, occurrence: number): string;
  similarProperties(reference: readonly {key: string; value: unknown}[], criteria: Record<string, unknown>): (read: (key: string) => unknown) => boolean;
  definitionGeometry<T>(definition: T): T;
  /** Whether two plain values hold the same fields and numbers, in any order of the fields. */
  sameGeometry(a: unknown, b: unknown): boolean;
  pcbMirror: {
    layer(name: string | null | undefined, inner?: number): string | null | undefined;
    /** Whether a text's lettering is drawn mirrored: its own choice, else as its side reads. */
    lettering(item: {mirrored?: unknown; layer?: string}, layer?: string | null): boolean;
    /** A part's source label rows as they read on the other side. */
    labelRows<R extends object>(rows: readonly R[], inner?: number): R[];
    /** Turns a part's own text (refAt, valueAt, designator, label rows) to the other side, in place. */
    partText(part: object, inner?: number): void;
    pad<T extends object>(pad: T, inner?: number, legacy?: boolean): T;
    padArtwork<T extends object>(pad: T, inner: number): T;
    rotatedSlot(pad: {drill?: number; slotLength?: number; slotAngle?: number}): boolean;
    namesSide(pad: object): boolean;
    shape<T extends object>(shape: T, inner?: number): T;
    footprint<T>(footprint: T, inner?: number, legacy?: boolean): T;
    /** A 3D body turned over to the other side with its part's pads. */
    body<T extends object>(body: T): T;
    /** Whether the part now stands on the other side than its body was drawn for (ownerSide). */
    bodyFlipped(part: {layer?: string} | null | undefined, body: {ownerSide?: string}): boolean;
    /** The body as its part now stands. */
    bodyOn<T extends object>(part: {layer?: string} | null | undefined, body: T): T;
    /** The attached model with its pose turned half round; one that goes about Y when turned over (flip "y") is left. */
    halfTurn<T extends {flip?: string}>(model: T): T;
    /** A mirrored definition from Waffle 0.8.7 or before whose model has a pose of its own: shown as it was then. */
    keepsOldPose(def: any, model: any, defs?: Map<string, Definition> | Record<string, Definition>): boolean;
    /** The object with the model's file: the part's own model, or base, the one of its footprint. */
    modelHolder(part: any, base: any): any;
    /** Whether two models have the same file, as far as both name one. */
    sameModel(own: any, base: any): boolean;
    /** Whether the part's model was placed by hand: its pose is not just its definition's at another height. */
    modelPlaced(part: any, base: any): boolean;
    /** The attached model with its pose in the frame of the part as it stands. */
    modelOn(part: any, def: any, base: any, defs?: Map<string, Definition> | Record<string, Definition>): any;
    /** The definition cut loose from the one it mirrors, its model turned as it was shown. */
    standalone(def: any, defs?: Map<string, Definition> | Record<string, Definition>): any;
    /** def => the side of the board its footprint lies on as it is drawn, told by the project's parts. */
    lying(project: any): (def: any) => "Top" | "Bottom";
    /** Whether a definition's footprint is drawn half a turn round from the drawing part rotations count from: a bottom one turned over left to right. part: the part that has it, or its layer. */
    turned(def: any, defs?: Map<string, Definition> | Record<string, Definition>, part?: any): boolean;
    /** A part's rotation as Altium and KiCad count it: degrees counter-clockwise, seen from the top, for both sides. */
    rotation(part: any, defs?: Map<string, Definition> | Record<string, Definition>, def?: any): number;
    /** The angle a part of this definition has for a rotation, and the rotation for its angle. */
    angleAt(def: any, defs: Map<string, Definition> | Record<string, Definition> | undefined, rotation: number | null | undefined, part?: any): number;
    /** A part's source label rows once its footprint's drawing is half a turn round. */
    labelsTurned<R extends object>(rows: readonly R[]): R[];
    /** The part standing as it did, once its footprint's drawing is half a turn round. base: the model of its definition. */
    halfTurnedPart(part: any, base?: any): any;
    /** The part and its footprint in the drawing a format counts from: turned over left to right (over) or top to bottom. */
    framed(part: any, footprint: any, def: any, defs?: Map<string, Definition> | Record<string, Definition>, over?: boolean): {item: any; footprint: any; spun: boolean};
    /** The footprint as the library draws it: on the top, seen from there. bottom: whether it is on the bottom now. */
    drawing(footprint: any, def: any, defs: Map<string, Definition> | Record<string, Definition> | undefined, bottom: boolean, inner?: number): any;
    /** 3D bodies and a model, as shown on the definition, on that drawing. */
    bodiesDrawn(own: {bodies3d?: any[]; model3d?: any}, def: any, defs: Map<string, Definition> | Record<string, Definition> | undefined, bottom: boolean): {bodies3d?: any[]; model3d?: any};
    /** layer => the mechanical layer that has the same drawing on the other side. names: the layerNames of the definition's board. */
    mechanicalTwin(def: any, names?: Record<string, string>): (layer: string) => string;
    /** def => the definition as a library holds it, whichever side of an imported board its parts lie on. */
    libraryDrawings(project: any): (def: any) => any;
    /** The definition turned over to the other side. */
    mirrored(def: any, inner?: number): any;
    /** other as it lies in the place of a part of def: on its side, and in the drawing the part's angle counts from. */
    inPlaceOf(other: any, def: any, defs: Map<string, Definition> | Record<string, Definition>, bottom: boolean): any;
    /** The definition a mirrored one was made from. */
    original(def: any, defs?: Map<string, Definition> | Record<string, Definition>): any;
    placed<I extends {mirror?: boolean}, F>(item: I, footprint: F): {item: I | (Omit<I, "mirror"> & {mirror: false}); footprint: F};
    placedShape<T extends object>(shape: T): T;
  };
  inFootprint(feature: {parent?: any; item?: any; art?: any; of?: any}): string;
  aboutKey(finding: {id?: string | null; otherId?: string | null; within?: string; copper?: string}): string;
  about(a: any, b?: any, part?: string): {id: string | null; otherId?: string | null; within?: string};
  footprintPadKeys(definition: string, pad: PadDef, index: number, count: number): {padKey: string; padFallback?: string};
  padCornerRatio(pad?: {roundrectRadiusRatio?: number} | null): number;
  /** A pin orientation's body-to-tip direction in the symbol's own axes. */
  readonly PIN_DIR: Readonly<Record<string, readonly number[]>>;
  /** A symbol pin's line, inversion bubble and clock wedge, each marked pinArt. */
  pinArt(pin: {x: number; y: number; inverted?: boolean; clock?: boolean}, dir: readonly number[], length: number, tag?: object): Shape[];
  /** The pin names and numbers a definition shows on the sheet (its stored pin text), or none. */
  shownPinText(def: any): any[];
  /** The stored pin text of one pin, each text used once. */
  pinTextFor(pin: any, text: any[], used: Set<any>, byTip?: Map<string, any[]>): any;
  /** The looks that a pin's name and number can have of their own in the stored pin text. */
  PIN_TEXT_PAINT: readonly string[];
  /** Whether an exporter writes each pin's name and number as shown. */
  pinTextShown(def: any, pins: any[]): Map<any, {name: boolean, number: boolean}>;
  /** A symbol text shape that draws a pin's name or number, written on the pin instead. */
  isPinText(shape: any): boolean;
  padNumericSpec(field: string): {unit: string; storageUnit?: string; min?: number; max?: number; period?: number; nanometres?: boolean; positiveWrap?: boolean; omitZero?: boolean} | undefined;
  padDimensions<T extends {w: number; h: number; drill?: number; layer?: string}>(pad: T, field: "w" | "h" | "drill", value: number): T;
  /** Point identity at 0.1 µm. */
  pointKey(p: readonly number[]): string;
  same(a: readonly number[], b: readonly number[]): boolean;
  /** Combine matching authored limits while retaining the rule's optional preferred pair. */
  viaLimits(
    style: Partial<ViaDimensions> & {land?: {diameterMin?: number; diameterMax?: number} | null; hole?: {holeMin?: number; holeMax?: number} | null},
    bore?: {min?: number; max?: number} | null, annulus?: {min?: number} | null,
  ): Partial<ViaDimensions & ViaSizeLimits>;
  /** Select the rule's preferred dimensions or the caller's stock fallback. */
  preferredViaSize(
    limits: readonly Partial<ViaDimensions & ViaSizeLimits>[], fallback: ViaDimensions & {landGap?: number},
    requested?: Partial<ViaDimensions> | null,
  ): ViaDimensions & ViaSizeLimits & {legal: boolean};
  /** Intersect the via rules in millimetres. A fixed pair is checked at its requested dimensions. */
  viaSize(limits: readonly Partial<ViaSizeLimits>[], preferred: ViaDimensions, fixed?: boolean): ViaDimensions & ViaSizeLimits & {legal: boolean};
  /** Snap to a grid step, exact in whole nanometres. A step <= 0 returns v. */
  snap(v: number, step: number): number;
  /** A document's snap step: doc.grid, or 0 on a schematic sheet whose snap is off. */
  snapStep(doc: {kind?: string; grid?: number; snapGridOn?: boolean} | null | undefined): number;
  units: {
    MIL: number;
    MIN_GRID: number;
    normal(unit?: string): "mm" | "mil";
    toMm(value: number, unit?: string): number;
    fromMm(mm: number, unit?: string): number;
    value(mm: number, unit?: string, digits?: number): number;
    format(mm: number, unit?: string, digits?: number): string;
    /** NaN when the text is not a length. */
    parse(text: unknown, unit?: string): number;
    readout(mm: number, unit?: string, digits?: number): string;
    reading(mm: number, unit?: string, digits?: number): string;
    fromMm2(mm2: number, unit?: string): number;
    toMm2(value: number, unit?: string): number;
    length(mm: number, digits?: number, style?: string): Figure;
    area(mm2: number, digits?: number, style?: string): Figure;
    point(at: readonly number[], digits?: number, style?: string): Figure;
    sentence(said: Said, unit?: string): string;
    phrase(t: (key: string, args?: object) => string, key: string, args: object): Said[];
    record<T extends object>(x: T, ...fields: (string | number)[]): T;
    refusal(said: Said, props?: object): Error;
    plain(x: unknown): string;
    told(x: object, field: string | number, unit?: string): string;
    gridLimits(kind: string): {min: number; max: number};
    /** Whether the values of this item field are lengths in mm. */
    isLength(field: string): boolean;
    presets(unit?: string, kind?: "pcb" | "schematic" | string): number[];
  };
  rad(degrees: number): number;
  rotate(p: readonly number[], degrees: number): Point;
  /** Local -> world for a placed item (mirror, angle, x, y). */
  world(p: readonly number[], item: {x: number; y: number; angle?: number; mirror?: boolean}): Point;
  placement(item: {x: number; y: number; angle?: number; mirror?: boolean}, paint?: boolean): {angle: number; at(p: readonly number[]): Point; mirror: boolean};
  /** Drill center for a round hole, or the routed tool centerline endpoints for a slot. */
  drillCore(pad: {drill?: number; slotLength?: number; slotAngle?: number}, center: Point, angle: number, mirror?: boolean): Point[];
  arcPoint(arc: {c:readonly number[]; r:number}, angle: number): Point;
  arcSweep(arc: {start:number; end:number; ccw:boolean}): number;
  arcProjection(arc: Omit<CircularArc, "kind"|"c"> & {c:readonly number[]}, step?: number): Point[];
  /** The arc as a native project file holds it: centre and radius to 1 nm, start and sweep to the nanodegree. */
  fileArc<T extends CircularArc>(arc: T): T;
  transformArc(arc: CircularArc, place: (p:Point) => readonly number[], rotation?: number, mirrorX?: boolean): CircularArc;
  /** A rigid board placement: X mirrored about `from`, turned by `turn` degrees (part angle sense), `from` moved to `to`. */
  boardTransform(from: readonly number[], to: readonly number[], turn?: number, mirror?: boolean, inner?: number): WaffleBoardTransform;
  /** A board item placed by a boardTransform (points, arcs, region outlines, dimensions, x/y, angle; layers, spans, lettering and part text when mirrored). */
  transformItem<T extends object>(item: T, transform: WaffleBoardTransform, boardLayer?: (item: any) => string | null | undefined): T;
  /** A dimension's reference to an object that the transform placed. */
  transformRef<R extends object>(ref: R, transform: WaffleBoardTransform): R;
  copiedDimension(dimension: any, ids: Map<string, string>): any;
  alongAxis(dimension: any, points: Point[]): boolean;
  pathArc(item: object): CircularArc | null;
  pathLength(item: object): number;
  readonly keepoutBits: Readonly<{via: number; track: number; copper: number; smdPad: number; throughPad: number}>;
  keepoutBlocks(item: object, kind: "via"|"track"|"copper"|"smdPad"|"throughPad"): boolean;
  /** The rule of locked objects and the work that is exempt from it (model.js). */
  readonly locks: {
    is(item: object | null | undefined): boolean;
    readonly AUTOMATIC: Readonly<Record<string, string>>;
    readonly OPEN: Readonly<Record<string, string>>;
    holds(field: string): boolean;
    begin(): void;
    automatic(why: string, items?: Iterable<{id: string}>): void;
    declared<T>(why: string, fn: () => T): () => T;
    held(project: object): {id: string; items: string[]}[];
    changes(held: {id: string; items: string[]}[], project: object): {before: any; after: any}[];
    refused(changes: readonly {before: any; after: any}[]): any[];
    named(items: readonly object[]): string;
    message(items: readonly object[]): string;
    headlessMessage(items: readonly object[]): string;
    kept(count: number, more?: {opened?: number; followed?: readonly object[]}): string;
    settled(changes: readonly {before: Item; after: Item | null}[]): void;
    followed(): readonly Item[];
    watch(): (left: readonly string[], opened?: number) => string;
    group<T extends object>(items: readonly T[], options?: {moves?: Set<string> | null}): {items: readonly T[]; held: T[]; refusal: string | null; blame: string; opened: () => number; readonly kept: string};
  };
  /** Parsed JSON; throws "This is not a valid <what>." when the text is damaged. */
  readJSON(text: string, what: string, reviver?: (key: string, value: any) => any): any;
  /** host.edit for a panel that reports its own result: throws the reason when the edit was refused. */
  isCoordinate(value: unknown): boolean;
  /** Throws reason, with a hint for a caller of the MCP server. The Error keeps reason and help for the agent in the app. */
  refuse(reason: string, hint?: string, help?: "documents" | "objects" | "rules" | "lock"): never;
  editOrThrow(host: object, fn: () => unknown, label?: string, touched?: unknown, scope?: unknown): void;
  nearSegment(p: readonly number[], a: readonly number[], b: readonly number[]): number;
  offsetPoly(points: readonly (readonly number[])[], by: number): [number, number][] | null;
  landWithin(round: boolean, w: number, h: number, ring: readonly (readonly number[])[]): boolean;
  triangulateRing<T extends readonly number[]>(points: readonly T[], area?: number, mode?: "paint"): T[][];
  triangulateRing<T extends readonly number[]>(points: readonly T[], area: number, mode: "complete"): T[][] | null;
  mergeConvex<T extends readonly number[]>(triangles: readonly (readonly T[])[], isConvex: (piece: readonly T[]) => boolean): T[][];
  pathBetween(a: Point, b: Point, pcb?: boolean): Point[];
  sheet<K extends DocumentKind>(kind: K, name: string): DocumentBase & {kind: K};
  documentMetadata(documents: readonly DocumentMetadata[]): DocumentMetadata[];
  sameDocumentMetadata(documents: readonly DocumentMetadata[], previous?: readonly DocumentMetadata[] | null): boolean;
  /** A new project with one schematic and one board. (Literal fields are widened: model.js builds it untyped.) */
  project(name: string, library?: Definition[]): Built<Project, "format" | "version">;
  /** A new schematic sheet that joins its nets as the sheet beside it does (its parent, else the project's first). */
  projectSheet(project: Project, name: string, beside?: DocumentBase): DocumentBase & {kind: "schematic"};
  findDocument<D extends DocumentMetadata>(project: {documents: readonly D[]}, ref: D | string | null | undefined, kind?: DocumentKind): D | null;
  boardSelection(project: Project, set: {board?: string; panel?: string},
    panelSources?: (project: Project, panel: PanelDocument) => PcbDocument[],
    options?: {panel?: PanelDocument | string | null}):
    {board: PcbDocument | undefined; boards: PcbDocument[]; panel: PanelDocument | null; sourceBoards: PcbDocument[]};
  currentBoard(project: Project, active?: DocumentMetadata | string | null | undefined): PcbDocument | null;
  readonly variants: {
    readonly LIMIT: Readonly<Record<"variants" | "name" | "description" | "parts" | "params" | "key" | "text", number>>;
    sameName(a: string, b: string): boolean;
    checkEntry(entry: unknown, where: string, lenient?: boolean): void;
    validate(list: unknown): AssemblyVariant[];
    list(project: Project): AssemblyVariant[];
    byName(project: Project, name: string): AssemblyVariant | null;
    find(project: Project, ref: VariantRef): AssemblyVariant | null;
    current(project: Project, requested?: VariantRef): AssemblyVariant | null;
    /** The name of the variant a project is read as; null for the base design. */
    nameOf(project: Project | null | undefined, requested?: VariantRef): string | null;
    /** What an output that follows the active variant says when that variant is gone, else "". */
    lost(project: Project): string;
    outputVariant(project: Project, requested?: VariantRef): AssemblyVariant | null;
    forOutput(project: Project, requested?: VariantRef): Project;
  };
  preferredDocument<D extends DocumentBase>(project: {documents: D[]}, kind: DocumentKind, activeId?: string | null): D | null;
  /** One placed component by ID or designator (case-insensitive; an ID wins); throws on a miss or a shared designator. */
  findPart(doc: {name: string; items: Item[]}, key: string, arg?: string): PartItem;
  childSheet<D extends DocumentBase>(project: {documents?: D[]} | null | undefined, doc: {id?: string} | null | undefined, symbol: {sheet?: string} | null | undefined): D | null;
  pristineImportPlaceholder(doc: DocumentBase): boolean;
  isOffsheet(item: {kind: string; schPaint?: any}): boolean;
  offsheetAngle(item: {angle?: number; schPaint?: any}): number;
  offsheetIO(value?: unknown): PortIO;
  /** The definition's footprints: its active `footprint` first when `footprints` lists alternatives without it. */
  footprintsOf(def: Definition | undefined | null): FootprintDef[];
  /** The footprint a part uses: its `footprintName` (or the name given) among the definition's footprints, else the active one. */
  resolveFootprint(def: Definition | undefined | null, item?: string | {footprintName?: unknown} | null): FootprintDef | null;
  /** The footprint a placed part uses (resolveFootprint), a legacy-saved mirror definition's pads read corrected. */
  placedFootprint(defs: Map<string, Definition> | Record<string, Definition> | undefined | null, part: {def?: string; footprintName?: unknown} | undefined | null, doc?: WaffleDocument | DocumentBase | null): FootprintDef | null;
  /** The definition with the placed footprint (placedFootprint) in it, for helpers that take a whole definition. */
  placedDefinition(defs: Map<string, Definition> | Record<string, Definition> | undefined | null, part: {def?: string; footprintName?: unknown} | undefined | null, doc?: WaffleDocument | DocumentBase | null): Definition | undefined;
  /** The definition a mirror definition was derived from, when its stored geometry is still that derivation. */
  retainedMirrorSource(def: Definition | undefined | null): string | null;
  /** The symbol, or on a board the footprint `item` resolves to (resolveFootprint). */
  geometries(def: Definition | undefined | null, kind: DocumentKind, item?: string | {footprintName?: unknown} | null): Geometry | undefined;
  /** A symbol's display mode names ("Normal", "De Morgan", ...). */
  displayModesOf(sym: SymbolDef | undefined | null): string[];
  /** The display mode a pin or shape belongs to, or null for every mode. */
  itemDisplayMode(x: {displayMode?: unknown; alt?: unknown} | undefined | null): number | null;
  /** The display mode a placed part shows (0 = Normal). */
  partDisplayMode(item: {displayMode?: unknown; alt?: unknown} | undefined | null): number;
  /** The net a hidden power pin joins implicitly, or "". */
  implicitPowerNet(pin: Partial<PinDef> | undefined | null): string;
  /** Whether `item` may take designator `nextRef` on `doc` (distinct gates of one multi-gate definition share a ref), and the link to share. */
  canShareDesignator(doc: {items?: Item[]} | null | undefined, item: PartItem, nextRef: unknown, defs?: Map<string, Definition> | null): {ok: boolean; link: string | null};
  gate<G extends Geometry | undefined | null>(g: G, item?: Partial<PartItem> | null, count?: number | Definition | null): G;
  unitOf(item?: {unit?: unknown; part?: unknown} | null): number | null;
  unitCount(def?: {unitCount?: unknown; symbol?: {parts?: number} | null} | null): number | null;
  designatorPrefix(ref?: unknown, def?: {prefix?: unknown} | null, suffix?: string): string;
  /** A pad that takes the net of a pin: numbered, and not one of the footprint's own vias. */
  isPinPad(p: {number?: unknown; thermalVia?: unknown; kind?: unknown}): boolean;
  /** The nets of a new part from this footprint: none of its pins has one yet. */
  newPinNets(fp: FootprintDef | null | undefined): Record<string, string>;
  gateLabel<T extends {ref?: string}>(item: T, def?: Definition | null): T;
  parseGateRef(raw: unknown, count?: number | Definition | null): {ref: string; unit: number | null; explicit: boolean; letter: string; outOfRange: boolean};
  /** A document as a detached window holds it when it is not the window's own: its parts' names and its ports. */
  named(document: WaffleDocument): Pick<WaffleDocument, "id" | "kind" | "name" | "items">;
  /** The other documents of the project (by id) this window shows one document of. */
  setElsewhere(project: string, documents?: Pick<WaffleDocument, "id" | "kind" | "name" | "items">[]): void;
  /** The project's documents, with those this window holds by name only. */
  everyDocument(project?: Project | null): WaffleDocument[];
  packageTracker(proj?: Project | null): {
    used: Map<string, any[]>;
    packages: Map<string, any>;
    reserve(ref: string, entry: any, fresh?: boolean): void;
    finalize(): void;
    freeUnit(p: any, unit: number | null | undefined, autoUnit?: boolean): number;
    findFit(entry: any, opts?: {match?: (pkg: any, unit: number) => boolean; preferSheet?: string | null}): {pkg: any; unit: number} | null;
  };
  /** `item` selects the part's footprint (resolveFootprint) and so its pin map. */
  padsForPin(def: Definition | undefined | null, pinNum: string | number | null | undefined, item?: string | {footprintName?: unknown} | null): string[];
  pinForPad(def: Definition | undefined | null, padNum: string | number | null | undefined, item?: string | {footprintName?: unknown} | null): string | null;
  fieldReference(text: unknown): {whole: boolean; name?: string; eagle?: boolean} | null;
  partText(text: string, item?: {ref?: string; value?: string; parameters?: unknown} | null, def?: Definition | null): string;
  special<S>(s: S, item?: {ref?: string; value?: string; parameters?: unknown} | null, def?: Definition | null): S;
  projectText(project: {parameters?: unknown} | null | undefined, text: string): string;
  pins(item: Item, def: Definition | undefined | null, kind: DocumentKind): PlacedPin[];
  symbolPoints(g: Partial<SymbolDef & FootprintDef> | undefined | null): Point[];
  itemPoints(item: Item, def: Definition | undefined | null, kind: DocumentKind): Point[];
  bounds(points: Iterable<readonly number[]>): Box | null;
  docBounds(doc: WaffleDocument | DocumentBase, definitions: Map<string, Definition>): Box;
  nextRef(proj: Project, prefix: string): string;
  /** A new part for `def` at p, with the next free designator (or other's ref, value and link). */
  instantiate(proj: Project, def: Definition, p: Point, angle?: number, other?: {ref?: string; value?: string; link?: string} | null): Built<PartItem, "kind">;
  /** A later gate takes its package's link, value and parameters; the given value and parameters win. */
  joinGate<T extends object>(item: T, pkg: any, own?: {value?: string; parameters?: Record<string, any>}): T;
  /** Designates pasted parts: the gates of one copied package keep one new designator (allocate gives it) and join its first gate. */
  packageRefs(defs: Map<string, Definition>): (item: PartItem, sourceRef: string | undefined, allocate: () => string) => void;
  /** A wire's connecting vertices: its ends and bends, without collinear pass-through points (app/model.js). */
  wireVertices<T extends readonly number[]>(points: readonly T[]): T[];
  /** The kinds isNetTag accepts. */
  readonly NET_TAG_KINDS: readonly string[];
  /** Net label, power port, port or off-sheet connector: an object whose text names the net at its point. */
  isNetTag(item: unknown): boolean;
  /** The net name a net tag gives its point; "" for a bus name, a harness port or any other object. */
  netTagName(item: unknown): string;
  /** The net one object is on; on a sheet nets() gives the connectivity a wire, net tag or junction is read from. */
  itemNet(doc: {kind?: string; items?: Item[]} | null | undefined, item: Item | null | undefined, nets?: () => Partial<SheetConnectivity> | null | undefined): string;
  /** Register every document in a project as owned by that project (level 2 WeakMap). */
  attachProject<T extends Project | null | undefined>(project: T): T;
  /** Bind a document (or derived view when opts.derived is true) to its owning project. */
  bindProjectOwner<T extends object | null | undefined>(doc: T, project: Project | null | undefined, opts?: {derived?: boolean}): T;
  /** Return the owning project of a document (or derived view), or null if unattached. */
  projectOf(doc: unknown): Project | null;
  /** A board's stored scope: the IDs of the sheets Update PCB was run for, or "*" when none is stored. */
  boardScope(project: Project, board: WaffleDocument | DocumentBase | null | undefined): "*" | string[];
  /** The IDs of the schematic sheets a board implements (its stored scope, or every sheet no other board's scope claims). */
  boardSheets(project: Project, board: WaffleDocument | DocumentBase | null | undefined): Set<string>;
  /** The same for a scope the board would have: "*" or sheet IDs. */
  scopeSheets(project: Project, scope: "*" | readonly string[], board?: WaffleDocument | DocumentBase | null): Set<string>;
  /** The keys placed parts are matched by: their links, and their designators upper-cased. */
  partKeys(items: readonly {link?: string; ref?: string}[]): {links: Set<string>; refs: Set<string>};
  /** Whether keys from partKeys hold a part, by one of its links or else its designator. */
  holdsPart(keys: {links: Set<string>; refs: Set<string>}, part: {link?: string; links?: readonly string[]; ref?: string}): boolean;
  /** The populated boards with no stored scope: they share the sheets no stored scope claims. */
  sharedBoards(project: Project): (WaffleDocument | DocumentBase)[];
  /** What a board expects: its sheets, the keys other shared boards hold, and whether it expects a part of its sheets. */
  boardExpects(project: Project, board: WaffleDocument | DocumentBase, scope?: "*" | string[]): {sheets: Set<string>; away: {links: Set<string>; refs: Set<string>} | null; print: string;
    expects(part: {link?: string; links?: readonly string[]; ref?: string}): boolean};
  /** What an output or a command for one board is about: its documents, the parts it expects and the findings on some documents. No board: the whole project. */
  coverage(project: Project, board: WaffleDocument | DocumentBase | null | undefined): {board: WaffleDocument | DocumentBase | null; sheets: Set<string> | null;
    hasDocument(doc: WaffleDocument | DocumentBase): boolean; hasPart(part: {link?: string; links?: readonly string[]; ref?: string}): boolean;
    concerns(documents: (WaffleDocument | DocumentBase | undefined)[]): boolean};
  connectivity(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, nodes?: [string, string][] | null): SheetConnectivity;
  sheetEntry(project: Project, doc: WaffleDocument | DocumentBase, defs?: Map<string, Definition>, host?: any): any;
  sheetNets(project: Project, doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, host?: any): SheetConnectivity;
  /** An Altium sheet's name for an unnamed net from its [designator, pin] pairs (NetC1_2), or "" for other sheets. */
  autoNetName(doc: {sourceName?: string} | null | undefined, pins: [string, string | number][]): string;
  readonly AUTO_NET_NAME: RegExp;
  isAutoNetName(name: unknown, pins?: SheetConnectivity | ReadonlyArray<readonly [string | undefined, string | number | undefined]>): boolean;
  moveItem(item: Item, dx: number, dy: number, source?: {x?: number; y?: number; points?: Point[]; arc?: boolean | CircularArc; regionShape?: PcbRegionShape}): void;
  wireStretch(wire: WireItem, anchors?: Point[], options?: {spur?: boolean}): WireStretchSession;
  wireStretchState(wire: WireItem): WireStretchState | undefined;
  restoreWireStretch(wire: WireItem, state?: WireStretchState): void;
  schematicAttachments(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, terminals: Point[], selected: Set<string>, options?: SchematicAttachmentOptions): SchematicAttachmentSession;
  /** `wires` may also list pin tags (pinTags) to carry with their pins. avoidPinShorts defaults to true. */
  transformPart(doc: WaffleDocument | DocumentBase, item: PartItem, def: Definition | undefined, change: Partial<PartItem>, wires?: (WireItem | PowerItem | PortItem | OffSheetItem | NetLabelItem)[], options?: {defs?: Map<string, Definition>; query?: (box: Box) => Item[]; avoidPinShorts?: boolean; selected?: Iterable<string>}): (PartItem | WireItem | JunctionItem | PowerItem | PortItem | OffSheetItem | NetLabelItem)[];
  /** Power ports, ports, off sheet connectors and net labels placed on one of a part's pins alone. */
  pinTags(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, item: PartItem, selected?: Set<string>, query?: (box: Box) => Item[], wired?: boolean): (PowerItem | PortItem | OffSheetItem | NetLabelItem)[];
  /** Each schematic pin ("part id/number") mapped to the first pin of its net. */
  pinGroups(items: Item[], defs: Map<string, Definition>, without?: Set<string>): Map<string, string>;
  /** True when two pinGroups results put the same pins together (a missing pin stands alone). */
  sameGroups(a: Map<string, string>, b: Map<string, string>): boolean;
  /** Number of non-zero wire arms meeting at `p` along `points`. */
  wireArms(p: Point, points: Point[]): number;
  /** Where a schematic object touches a wire electrically: pins, junction, non-bus net label, net sources. */
  terminalContacts(item: Item, defs: Map<string, Definition>): Point[];
  /** What a check examined, the same on every check result: documents (count and IDs), checks or rules (count and names), objects read. */
  examined(documents: Array<string | {id: string; items?: unknown[]}>, checks: Iterable<string>, objects?: number):
    {documents: number; checks: number; objects: number; document_ids: string[]; check_names: string[]};
  /** Points along a wire, other than its ends, where objects not in `moving` touch it. */
  wireTaps(items: Item[], defs: Map<string, Definition>, wire: {id: string; points: Point[]}, moving: Set<string>): Point[];
  /** True for a zero-length wire carrying an implicit power join (implicitNet: true). */
  isImplicitWire(item: Item | null | undefined): boolean;
  /** True when an implicit power join at `at` has no stationary non-junction contact and at most `maxArms` wire arms. */
  implicitExclusive(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, at: Point, selected: Set<string>, query?: ((box: Box) => Item[]) | null, maxArms?: number): boolean;
  /** Zero-length implicitNet wires sitting on pins of `targets` (items or IDs). */
  implicitPinWires(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, targets: Iterable<Item | string>, options?: {selected?: Set<string>; lone?: boolean; query?: ((box: Box) => Item[]) | null}): WireItem[];
  validOutline(pts: unknown): boolean;
  /**
   * Throws Error("This file is not a supported Waffle project.") or a module's own message.
   * normalize: false checks without normalising p. scoped (document to the items to check, null:
   * all of them) limits the document, item and library checks to those and the definitions they place.
   */
  validate(p: unknown, options?: {normalize?: boolean; scoped?: Map<object, object[] | null> | null}): Project;
  /** The same checks as validate(), yielding every 128 objects so big files validate in slices. */
  validationSteps(p: unknown, options?: {normalize?: boolean; scoped?: Map<object, object[] | null> | null}): Generator<undefined, Project, unknown>;
  validInfinitePdfOptions(options: unknown, lenient?: boolean): boolean;
  backdrillsOf(via: any): {side: "top" | "bottom"; toLayer: string; stubMax?: number; diameter?: number}[];
  /** The via.backdrill value for these entries, or null when there are none. */
  packBackdrill(entries: ReturnType<WaffleModelAPI["backdrillsOf"]>): object | null;
  setBackdrillSide(via: any, side: "top" | "bottom", spec: any): any;
  pruneOrphanMeanders(board: any, removedIds?: Set<string> | string[]): number;
  settleMeanders(board: any): {gone: number, dropped: number} | null;
  transformMeanders(board: any, placed: Map<string, WaffleBoardTransform>): {dropped: number} | null;
  lostMeanders(n: number, changed?: boolean): string;
  moveMeanders(board: any, moves: Iterable<[string, number, number]>): {dropped: number} | null;
  /** Takes the objects with these ids out of the document's list (the same array), and returns them in list order. */
  takeItems<T extends {id?: string}>(doc: {items: T[]}, ids: ReadonlySet<string>): T[];
  registerValidator(id: string, hooks: WaffleModelValidator | null): WaffleModelValidator | null;
  provideRegionShape(provider: WaffleRegionShapeProvider | null): WaffleRegionShapeProvider | null;
  provideSheetInstances(provider: WaffleSheetInstancesProvider | null): WaffleSheetInstancesProvider | null;
  sheetInstances(): WaffleSheetInstancesProvider | null;
  sheetSubtree(project: {documents?: Array<{id: string; kind: string; items?: Array<{kind: string; sheet?: string}>}>}, ids: Iterable<string>): Set<string>;
}
interface WaffleModelValidator {
  project?: (p: any, ctx: {invalid: () => never; lenient: boolean; normalize: boolean}) => void;
  definition?: (d: any, ctx: {invalid: () => never; lenient: boolean; normalize: boolean}) => void;
  document?: (d: any, ctx: {invalid: () => never; lenient: boolean; normalize: boolean}) => void;
  item?: (i: any, d: any, ctx: {invalid: () => never; lenient: boolean; normalize: boolean}) => void;
  afterProject?: (p: any, ctx: {invalid: () => never; lenient: boolean; normalize: boolean}) => void;
}
interface WaffleRegionShapeProvider {
  regionOf: (item: any) => any;
  translate: (shape: any, dx: number, dy: number) => any;
  mapCutoutRegions: (shape: any, target: any, map: (contour: any) => any) => any;
  signature: (points: any) => any;
}
interface WaffleSheetInstancesProvider {
  peek: (project: any) => any;
  instances: (project: any) => any;
}

/** app/lazy.js: on-demand module loader. */
interface WaffleLazyAPI {
  need<K extends string>(name: K, options?: {measure?: boolean}): Promise<any>;
  need(names: string[], options?: {measure?: boolean}): Promise<any[]>;
  appendOnLoad(name: string, parent: Element, build: (ui: any, target: DocumentFragment) => void, info?: (message: string) => void): void;
  has(names: string | string[]): boolean;
  pending(names: string | string[]): boolean;
  prefetch(names: string | string[]): void;
  forAction(action: string, kind?: string): string[] | null;
  validatorsFor(project: unknown): string[];
  register(name: string, spec: {scripts: string[]; css?: string[]; deps?: string[]}, actions?: string[]): void;
  files(): string[];
  stylesheets(): string[];
  [member: string]: any;
}

/** What WaffleAltiumIO.read returns: a project (.waffle), a .PrjPcb manifest, or imported documents. */
interface ImportResult {
  project?: Project;
  manifest?: {name: string; paths: string[]; modelPaths?: string[]};
  documents: WaffleDocument[];
  library: Definition[];
  notes: string[];
  [k: string]: any;
}
interface AltiumStreams extends Map<string, Uint8Array> {
  modelStream?(path: string, cap: number): Uint8Array | null;
}
/** app/io.js: open, save and export files. */
type ImportSourceStatus = "kept" | "approximated" | "dropped" | "notApplicable";
interface ImportSourceFidelity {
  add(kind: string, status: ImportSourceStatus, source: {file: string, object?: string}, reason?: string, count?: number): void;
  track(kind: string, status: ImportSourceStatus, source: {file: string, object?: string}, target: object, reason?: string): void;
  /** Settles a record's status once every selected file is read and linked (translator-adapters.js). */
  decide?(kind: string, source: {file: string, object?: string}, resolve: (confirmed: (key: string) => boolean) => {status: ImportSourceStatus, reason?: string}): void;
  /** Records a fact that a deferred decision in another file can check. */
  confirm?(key: string): void;
  produced(documentKind: string, source: {file: string, object?: string}, target: {kind: string, id: string}): void;
  reject(target: object): void;
  note(message: string): void;
}
interface WaffleIOAPI {
  read(name: string, bytes: Uint8Array, options?: {fidelity?: ImportSourceFidelity; allowEmptyManifest?: boolean}): ImportResult;
  /** The streams of an OLE compound file (Altium binary documents), by lower-case path. */
  streams(bytes: Uint8Array, lazyModels?: boolean): AltiumStreams;
  modelLinks<F extends {name: string}>(all: ImportResult[], designs: F[], files: F[], pathOf?: (file: F) => string):
    IterableIterator<{asset: {id: string; file: string; stepText?: string; zlib?: string}, f: F, parsed: ImportResult}>;
  modelNotes(parsed: ImportResult, count: number): void;
  serializer(): Promise<any>;
  pickFile(exts: string[], options?: {doc?: Document; multiple?: false}): Promise<File | null>;
  pickFile(exts: string[], options: {doc?: Document; multiple: boolean}): Promise<File[] | File | null>;
  exportFile(name: string, text: string | Uint8Array, options?: {diagnostics?: boolean; manufacturing?: boolean}): Promise<unknown>;
  exportBinaryCopy(name: string, bytes: Uint8Array, sourceFile: File | null | undefined): Promise<unknown>;
}

/** One board net as WaffleConnectivity.inspect reports it. */
interface BoardNet { name: string; pads: number; tracks: number; vias: number; islands: number; missing: number; shorted: boolean; }
interface BoardShort { nets: string[]; direct: boolean; from: Point; to: Point; fromId: string | null; toId: string | null; fromLabel?: string; toLabel?: string; [k: string]: unknown; }
interface BoardConnectivity {
  nets: BoardNet[];
  airwires: any[];
  shorts: BoardShort[];
  excluded: number;
  unassigned: number;
  stats: Record<string, number>;
  sourceNotes: string[];
  /** Net-tie allowed shorts (net-ties.js), when the board has net ties. */
  ties?: unknown[];
}
/** app/connectivity.js: copper connectivity of a board (nets, airwires, shorts). */
interface WaffleConnectivityAPI {
  /** Incremental per document: after a local edit only the changed objects are re-examined. */
  /** o.airwires === false: shorts only (DRC without the un-routed check), no airwires or missing counts. */
  inspect(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, journal?: WaffleGen<"WaffleJournal">, o?: {airwires?: boolean; project?: Project; rules?: unknown}): BoardConnectivity;
  /** The whole pass without the per-document cache (the reference for inspect; tests). */
  inspectFull(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, o?: {airwires?: boolean; project?: Project; rules?: unknown}): BoardConnectivity;
  /** The copper islands as the full pass joins them (pads, contacts, the stored pours' links unless pours is false; net ties not resolved). */
  islands(doc: WaffleDocument | DocumentBase, defs: Map<string, Definition>, o?: {project?: Project; rules?: unknown; pours?: boolean}): {id: string; key: string; net: string; kind: string; anchors: {at: Point}[]}[][];
  /** A fill outline split into convex pieces, or null when it is degenerate. */
  fillPieces(points: Point[]): Point[][] | null;
  /** Inclusive copper layer indices for a track, via or pad, or null when it has no copper span. */
  copperSpan(item: Pick<ViaItem, "fromLayer" | "toLayer"> & {kind: string; layer?: LayerName; drill?: number; plated?: boolean}, parent?: Pick<PartItem, "layer">): [number, number] | null;
  /** Shared internals for connectivity-live.js (the entity builder, contact test, union-find). */
  kit: Record<string, any>;
}

// ------------------------------------------------------------------ every global (first draft from gen-globals.py --draft)

declare var Waffle: WaffleModelAPI; // app/model.js (hand-typed above)
declare var WaffleAdaptive: WaffleGen<"WaffleAdaptive">; // app/shell/workbench/adaptive.js
declare var WaffleAdaptivePrefs: WaffleGen<"WaffleAdaptivePrefs">; // app/shell/prefs-theme-i18n/adaptive-prefs.js
declare var WaffleAdaptiveSensors: WaffleGen<"WaffleAdaptiveSensors">; // app/shell/workbench/adaptive-sensors.js
declare var WaffleAdaptiveStats: WaffleGen<"WaffleAdaptiveStats">; // app/shared/adaptive/adaptive-stats.js
declare var WaffleAgentToolList: WaffleGen<"WaffleAgentToolList">; // app/packages/ai-assistant/agent-tool-list.js
declare var WaffleAgentTools: WaffleGen<"WaffleAgentTools">; // app/packages/ai-assistant/agent-tools.js
declare var WaffleAIProviders: WaffleGen<"WaffleAIProviders">; // app/butter-ai.js
declare var WaffleAIProvidersDesktop: WaffleGen<"WaffleAIProvidersDesktop">; // app/ai-provider-desktop.js
declare var WaffleAIProvidersMCP: WaffleGen<"WaffleAIProvidersMCP">; // app/ai-provider-mcp.js
declare var WaffleAltiumLibraryExport: WaffleGen<"WaffleAltiumLibraryExport">; // app/packages/import-export-altium/altium-library-export.js
declare var WaffleAltiumNetCase: WaffleGen<"WaffleAltiumNetCase">; // app/packages/import-export-altium/net-case.js
declare var WaffleAltiumRecords: WaffleGen<"WaffleAltiumRecords">; // app/shared/parsers/altium-records.js
declare var WaffleCanvasGPUCore: WaffleGen<"WaffleCanvasGPUCore">; // app/shell/canvas-host/canvas-gpu-core.js
declare var WaffleCanvasGPUSchematic: WaffleGen<"WaffleCanvasGPUSchematic">; // app/packages/schematic-authoring/sch-gpu-canvas.js
declare var WaffleChangeTitles: WaffleGen<"WaffleChangeTitles">; // app/packages/ai-assistant/change-titles.js
declare var WaffleFabProfilesUI: WaffleGen<"WaffleFabProfilesUI">; // app/packages/fab-outputs/fab-profiles-ui.js
declare var WaffleFaultNotice: WaffleGen<"WaffleFaultNotice">; // app/shell/problems-diagnostics/fault-notice.js
declare var WaffleFaults: WaffleGen<"WaffleFaults">; // app/kernel/faults/faults.js
declare var WaffleFormat2Quantize: WaffleGen<"WaffleFormat2Quantize">; // app/kernel/format2/format-2-quantize.js
declare var WaffleLibraryHarvest: WaffleGen<"WaffleLibraryHarvest">; // app/packages/library/library-harvest.js
declare var WaffleLibraryHarvestUI: WaffleGen<"WaffleLibraryHarvestUI">; // app/packages/library/library-harvest-ui.js
declare var WaffleNDJSONStream: WaffleGen<"WaffleNDJSONStream">; // app/shared/parsers/ndjson-stream.js
declare var WaffleCLIAdapters: WaffleGen<"WaffleCLIAdapters">; // app/packages/ai-assistant/cli-adapters.js
declare var WaffleAgentAccessUI: WaffleGen<"WaffleAgentAccessUI">; // app/packages/ai-assistant/agent-access-ui.js
declare var WaffleAgentWidgetKit: WaffleGen<"WaffleAgentWidgetKit">; // app/packages/ai-assistant/agent-widget-kit.js
declare var WaffleAgentArtifact: WaffleGen<"WaffleAgentArtifact">; // app/packages/ai-assistant/agent-artifact.js
declare var WaffleAgentBridge: WaffleGen<"WaffleAgentBridge">; // app/packages/ai-assistant/agent-mcp-bridge.js
declare var WaffleAgentBrief: WaffleGen<"WaffleAgentBrief">; // app/packages/ai-assistant/agent-brief.js
declare var WaffleAgentChange: WaffleGen<"WaffleAgentChange">; // app/packages/ai-assistant/agent-change.js
declare var WaffleAgentDraft: WaffleGen<"WaffleAgentDraft">; // app/packages/ai-assistant/agent-draft.js
declare var WaffleAgentOverlay: WaffleGen<"WaffleAgentOverlay">; // app/packages/ai-assistant/agent-overlay.js
declare var WaffleAgentSnip: WaffleGen<"WaffleAgentSnip">; // app/packages/ai-assistant/agent-snip.js
declare var WaffleAgentProblems: WaffleGen<"WaffleAgentProblems">; // app/packages/ai-assistant/agent-problems.js
declare var WaffleAgentSteps: WaffleGen<"WaffleAgentSteps">; // app/packages/ai-assistant/agent-steps.js
declare var WaffleAgentStore: WaffleGen<"WaffleAgentStore">; // app/packages/ai-assistant/agent-store.js
declare var WaffleAgentView: WaffleGen<"WaffleAgentView">; // app/packages/ai-assistant/agent-view.js
declare var WaffleAskUI: WaffleGen<"WaffleAskUI">; // app/packages/ai-assistant/ai-ui.js
declare var WaffleAssembly: WaffleGen<"WaffleAssembly">; // app/packages/assemblies/assembly.js
declare var WaffleAssembly3D: WaffleGen<"WaffleAssembly3D">; // app/packages/assemblies/assembly-3d.js
declare var WaffleAssemblyBuild: WaffleGen<"WaffleAssemblyBuild">; // app/packages/assemblies/assembly-build.js
declare var WaffleAssemblyCable: WaffleGen<"WaffleAssemblyCable">; // app/packages/assemblies/assembly-cable.js
declare var WaffleAssemblyDialogs: WaffleGen<"WaffleAssemblyDialogs">; // app/packages/assemblies/assembly-dialogs.js
declare var WaffleAssemblyFace: WaffleGen<"WaffleAssemblyFace">; // app/packages/assemblies/assembly-face.js
declare var WaffleAssemblyFindings: WaffleGen<"WaffleAssemblyFindings">; // app/packages/assemblies/assembly-findings.js
declare var WaffleAssemblyFit: WaffleGen<"WaffleAssemblyFit">; // app/packages/assemblies/assembly-fit.js
declare var WaffleAssemblyForm: WaffleGen<"WaffleAssemblyForm">; // app/packages/assemblies/assembly-form.js
declare var WaffleAssemblyJobs: WaffleGen<"WaffleAssemblyJobs">; // app/packages/assemblies/assembly-jobs.js
declare var WaffleAssemblyLive: WaffleGen<"WaffleAssemblyLive">; // app/packages/assemblies/assembly-live.js
declare var WaffleAssemblyOverview: WaffleGen<"WaffleAssemblyOverview">; // app/packages/assemblies/assembly-overview.js
declare var WaffleAssemblyRelease: WaffleGen<"WaffleAssemblyRelease">; // app/packages/assemblies/assembly-release.js
declare var WaffleAssemblyReleaseDialog: WaffleGen<"WaffleAssemblyReleaseDialog">; // app/packages/assemblies/assembly-release-dialog.js
declare var WaffleAssemblyRows: WaffleGen<"WaffleAssemblyRows">; // app/packages/assemblies/assembly-rows.js
declare var WaffleAssemblySource: WaffleGen<"WaffleAssemblySource">; // app/packages/assemblies/assembly-source.js
declare var WaffleAssemblyStep: WaffleGen<"WaffleAssemblyStep">; // app/packages/assemblies/assembly-step.js
declare var WaffleAssemblyTree: WaffleGen<"WaffleAssemblyTree">; // app/packages/assemblies/assembly-tree.js
declare var WaffleAssemblyUI: WaffleGen<"WaffleAssemblyUI">; // app/packages/assemblies/assembly-ui.js
declare var WaffleAssemblyVariantsView: WaffleGen<"WaffleAssemblyVariantsView">; // app/packages/assemblies/assembly-variants-view.js
declare var WaffleAssemblyView: WaffleGen<"WaffleAssemblyView">; // app/packages/assemblies/assembly-view.js
declare var WaffleAutoWire: WaffleGen<"WaffleAutoWire">; // app/packages/schematic-authoring/auto-wire.js
declare var WaffleBars: WaffleGen<"WaffleBars">; // app/shell/workbench/bars.js
declare var WaffleBoardEdit: WaffleGen<"WaffleBoardEdit">; // app/kernel/model/board-edit.js
declare var WaffleBoardMarks: WaffleGen<"WaffleBoardMarks">; // app/packages/editor-tools/board-marks.js
declare var WaffleBOMUI: WaffleGen<"WaffleBOMUI">; // app/packages/bom/bom-ui.js
declare var WaffleCableRoute: WaffleGen<"WaffleCableRoute">; // app/packages/assemblies/assembly-cable-route.js
declare var WaffleCableSheet: WaffleGen<"WaffleCableSheet">; // app/packages/assemblies/assembly-cable-sheet.js
declare var WaffleCanvasHover: WaffleGen<"WaffleCanvasHover">; // app/shell/canvas-host/canvas-hover.js
declare var WaffleChannelTabs: WaffleGen<"WaffleChannelTabs">; // app/packages/schematic-authoring/channel-tabs.js
declare var WaffleCommandRows: WaffleGen<"WaffleCommandRows">; // app/shell/commands-keymap/command-rows.js
declare var WaffleCommit: WaffleGen<"WaffleCommit">; // app/kernel/transactions/commit.js
declare var WaffleHeadlessKeeper: WaffleGen<"WaffleHeadlessKeeper">; // app/kernel/transactions/headless-keeper.js
declare var WaffleCommitGraph: WaffleGen<"WaffleCommitGraph">; // app/shell/ui/commit-graph.js
declare var WaffleComponentClassesUI: WaffleGen<"WaffleComponentClassesUI">; // app/packages/pcb-editing/component-classes-ui.js
declare var WaffleConstraintsView: WaffleGen<"WaffleConstraintsView">; // app/packages/drc/constraints-view.js
declare var WaffleDRCFindings: WaffleGen<"WaffleDRCFindings">; // app/packages/drc/drc-findings.js
declare var WaffleERCFindings: WaffleGen<"WaffleERCFindings">; // app/packages/erc/erc-findings.js
declare var WaffleERCLive: WaffleGen<"WaffleERCLive">; // app/packages/erc/erc-live.js
declare var WaffleDRCLive: WaffleGen<"WaffleDRCLive">; // app/packages/drc/drc-live.js
declare var WaffleDFMFindings: WaffleGen<"WaffleDFMFindings">; // app/packages/dfm-dfa/dfm-findings.js
declare var WaffleDFMLive: WaffleGen<"WaffleDFMLive">; // app/packages/dfm-dfa/dfm-live.js
declare var WaffleInsightsFindings: WaffleGen<"WaffleInsightsFindings">; // app/packages/insights/insights-findings.js
declare var WaffleDatasheetReader: WaffleGen<"WaffleDatasheetReader">; // app/packages/datasheets/datasheet-reader.js
declare var WaffleDatasheetRecord: WaffleGen<"WaffleDatasheetRecord">; // app/datasheet-record.js
declare var WaffleDatasheets: WaffleGen<"WaffleDatasheets">; // app/datasheets.js
declare var WaffleDatasheetWorkerSource: WaffleGen<"WaffleDatasheetWorkerSource">; // app/datasheet-worker-source.js
declare var WaffleDesignQueryWorker: WaffleGen<"WaffleDesignQueryWorker">; // app/packages/query/design-query-worker.js
declare var WaffleDesignWorker: WaffleGen<"WaffleDesignWorker">; // app/shell/loader-workers/design-worker-client.js
declare var WaffleDesignWorkerModules: WaffleGen<"WaffleDesignWorkerModules">; // app/design-worker-modules.js
declare var WaffleDesignWorkerSource: WaffleGen<"WaffleDesignWorkerSource">; // app/design-worker-source.js
declare var WaffleDocsFamily: WaffleGen<"WaffleDocsFamily">; // app/shell/navigation/docs-family.js
declare var WaffleDraftTitles: WaffleGen<"WaffleDraftTitles">; // app/packages/ai-assistant/draft-titles.js
declare var WaffleDrawingFab: WaffleGen<"WaffleDrawingFab">; // app/packages/drawings/drawing-fab.js
declare var WaffleDrawingTemplates: WaffleGen<"WaffleDrawingTemplates">; // app/packages/drawings/drawing-templates.js
declare var WaffleDrawingTitleBlockUI: WaffleGen<"WaffleDrawingTitleBlockUI">; // app/packages/drawings/drawing-titleblock-ui.js
declare var WaffleDrawingUI: WaffleGen<"WaffleDrawingUI">; // app/packages/drawings/drawing-ui.js
declare var WaffleDrop: WaffleGen<"WaffleDrop">; // app/drop-receiver.js
declare var WaffleDropData: WaffleGen<"WaffleDropData">; // app/packages/automation/drop-data.js
declare var WaffleDropEditor: WaffleGen<"WaffleDropEditor">; // app/drop-editor.js
declare var WaffleDropUI: WaffleGen<"WaffleDropUI">; // app/packages/editor-tools/drop-ui.js
declare var WaffleEditSummary: WaffleGen<"WaffleEditSummary">; // app/kernel/transactions/edit-summary.js
declare var WaffleElectricalMaterial: WaffleGen<"WaffleElectricalMaterial">; // app/shared/engineering-constants/electrical-material.js
declare var WaffleERCUI: WaffleGen<"WaffleERCUI">; // app/packages/erc/erc-ui.js
declare var WaffleFindSimilarDialog: WaffleGen<"WaffleFindSimilarDialog">; // app/packages/editor-tools/find-similar-dialog.js
declare var WaffleFindWorker: WaffleGen<"WaffleFindWorker">; // app/packages/editor-tools/find-worker.js
declare var WaffleFindings: WaffleGen<"WaffleFindings">; // app/kernel/findings/findings.js
declare var WaffleFrameMonitor: WaffleGen<"WaffleFrameMonitor">; // app/shell/canvas-host/frame-monitor.js
declare var WaffleGenericDefinitions: WaffleGen<"WaffleGenericDefinitions">; // app/packages/library/generic-definitions.js
declare var WaffleGeometryCurves: WaffleGen<"WaffleGeometryCurves">; // app/kernel/geometry/resolved-geometry-curves.js
declare var WaffleGeometryMaterial: WaffleGen<"WaffleGeometryMaterial">; // app/kernel/geometry/geometry-material.js
declare var WaffleHistoryEntry: WaffleGen<"WaffleHistoryEntry">; // app/packages/history-diff-merge/history-entry.js
declare var WaffleHistoryView: WaffleGen<"WaffleHistoryView">; // app/packages/history-diff-merge/history-view.js
declare var WaffleHostDocuments: WaffleGen<"WaffleHostDocuments">; // app/shell/ui/host-documents.js
declare var WaffleInspectorHost: WaffleGen<"WaffleInspectorHost">; // app/shell/workbench/inspector-host.js
declare var WaffleIntelUI: WaffleGen<"WaffleIntelUI">; // app/shell/workbench/workspace-tools.js
declare var WaffleIPC356: WaffleGen<"WaffleIPC356">; // app/packages/fab-outputs/ipc356.js
declare var WaffleLandContours: WaffleGen<"WaffleLandContours">; // app/kernel/geometry/land-contours.js
declare var WaffleLayer: WaffleGen<"WaffleLayer">; // app/shell/ui/owner-layer.js
declare var WaffleLayoutTransplant: WaffleGen<"WaffleLayoutTransplant">; // app/packages/pcb-placement/layout-transplant.js
declare var WaffleLeaveProject: WaffleGen<"WaffleLeaveProject">; // app/shell/project-io-staging/leave-project.js
declare var WaffleLegacyCommandContract: WaffleGen<"WaffleLegacyCommandContract">; // app/shell/commands-keymap/legacy-command-contract.js
declare var WaffleLibraryDockUI: WaffleGen<"WaffleLibraryDockUI">; // app/packages/library/library-ui.js
declare var WaffleLibraryFacetsUI: WaffleGen<"WaffleLibraryFacetsUI">; // app/packages/library/library-ui.js
declare var WaffleLibraryInspector: WaffleGen<"WaffleLibraryInspector">; // app/packages/library/library-ui.js
declare var WaffleLibraryPairing: WaffleGen<"WaffleLibraryPairing">; // app/packages/library/library-pairing.js
declare var WaffleLibraryPanelUI: WaffleGen<"WaffleLibraryPanelUI">; // app/packages/library/library-panel-ui.js
declare var WaffleLibraryRows: WaffleGen<"WaffleLibraryRows">; // app/packages/library/library-ui.js
declare var WaffleLibraryView: WaffleGen<"WaffleLibraryView">; // app/packages/library/library-workspace.js
declare var WaffleLinkRecord: WaffleGen<"WaffleLinkRecord">; // app/link-record.js
declare var WaffleLinks: WaffleGen<"WaffleLinks">; // app/links.js
declare var WaffleLinksDesktop: WaffleGen<"WaffleLinksDesktop">; // app/links-desktop.js
declare var WaffleLinksUI: WaffleGen<"WaffleLinksUI">; // app/packages/slides-views/links-ui.js
declare var WaffleLivePourClient: WaffleGen<"WaffleLivePourClient">; // app/packages/pcb-pours/live-pour-client.js
declare var WaffleLiveSchematic: WaffleGen<"WaffleLiveSchematic">; // app/packages/schematic-authoring/live-schematic.js
declare var WaffleMacrosUI: WaffleGen<"WaffleMacrosUI">; // app/packages/macros/macros-ui.js
declare var WaffleMeshDistance: WaffleGen<"WaffleMeshDistance">; // app/packages/view3d/mesh-distance.js
declare var WaffleMoreRules: WaffleGen<"WaffleMoreRules">; // app/packages/drc/more-rules.js
declare var WaffleMultichannelUI: WaffleGen<"WaffleMultichannelUI">; // app/packages/schematic-authoring/multichannel-ui.js
declare var WaffleODB: WaffleGen<"WaffleODB">; // app/odb.js
declare var WaffleODBCard: WaffleGen<"WaffleODBCard">; // app/packages/fab-outputs/release-odb.js
declare var WaffleODBData: WaffleGen<"WaffleODBData">; // app/odb-eda.js
declare var WaffleOrcadCis: WaffleGen<"WaffleOrcadCis">; // app/packages/import-export-orcad/orcad-cis.js
declare var WaffleOrderKeys: WaffleGen<"WaffleOrderKeys">; // app/shared/encoding-crypto/order-keys.js
declare var WaffleOverlayScroll: WaffleGen<"WaffleOverlayScroll">; // app/shell/ui/overlay-scroll.js
declare var WafflePackedBoard: WaffleGen<"WafflePackedBoard">; // app/kernel/model/packed-board.js
declare var WafflePaneHost: WaffleGen<"WafflePaneHost">; // app/shell/workbench/pane-host.js
declare var WaffleParameterManager: WaffleGen<"WaffleParameterManager">; // app/packages/schematic-authoring/parameter-manager.js
declare var WafflePartBody: WaffleGen<"WafflePartBody">; // app/packages/mcad-dxf/part-body.js
declare var WafflePartChoices: WaffleGen<"WafflePartChoices">; // app/packages/bom/part-choices.js
declare var WafflePCBAnnotate: WaffleGen<"WafflePCBAnnotate">; // app/packages/annotate/pcb-annotate.js
declare var WafflePCBDrawUI: WaffleGen<"WafflePCBDrawUI">; // app/packages/pcb-editing/pcb-draw-ui.js
declare var WafflePickAndPlace: WaffleGen<"WafflePickAndPlace">; // app/packages/fab-outputs/pick-and-place.js
declare var WafflePointerDrag: WaffleGen<"WafflePointerDrag">; // app/shell/ui/pointer-drag.js
declare var WafflePolygonPourUI: WaffleGen<"WafflePolygonPourUI">; // app/packages/pcb-pours/polygon-pour-ui.js
declare var WafflePourManagerUI: WaffleGen<"WafflePourManagerUI">; // app/packages/pcb-pours/pour-manager-ui.js
declare var WaffleProjectSelection: WaffleGen<"WaffleProjectSelection">; // app/kernel/model/revision-store.js
declare var WaffleProjectSession: WaffleGen<"WaffleProjectSession">; // app/kernel/runtime/project-session.js
declare var WaffleProjectWindowClient: WaffleGen<"WaffleProjectWindowClient">; // app/project-window-client.js
declare var WaffleQueryBuilder: WaffleGen<"WaffleQueryBuilder">; // app/packages/query/query-builder.js
declare var WaffleQueryFilter: WaffleGen<"WaffleQueryFilter">; // app/packages/query/query-filter.js
declare var WaffleQueryLint: WaffleGen<"WaffleQueryLint">; // app/packages/query/query-lint.js
declare var WaffleQueryPresentation: WaffleGen<"WaffleQueryPresentation">; // app/packages/query/query-presentation.js
declare var WaffleQueryService: WaffleGen<"WaffleQueryService">; // app/butter-query-service.js
declare var WaffleQueryUI: WaffleGen<"WaffleQueryUI">; // app/packages/query/query-ui.js
declare var WaffleQueryView: WaffleGen<"WaffleQueryView">; // app/packages/query/query-view.js
declare var WaffleResolvedLand: WaffleGen<"WaffleResolvedLand">; // app/kernel/geometry/resolved-land.js
declare var WaffleRuleScopeDemand: WaffleGen<"WaffleRuleScopeDemand">; // app/kernel/records/rule-scope-demand.js
declare var WaffleSameNetClearance: WaffleGen<"WaffleSameNetClearance">; // app/packages/drc/same-net-clearance.js
declare var WaffleSavedViews: WaffleGen<"WaffleSavedViews">; // app/saved-views.js
declare var WaffleSchematicWire: WaffleGen<"WaffleSchematicWire">; // app/packages/schematic-authoring/schematic-wire.js
declare var WaffleSchematicWorker: WaffleGen<"WaffleSchematicWorker">; // app/packages/schematic-authoring/schematic-worker.js
declare var WaffleSchGPUEmit: WaffleGen<"WaffleSchGPUEmit">; // app/packages/schematic-authoring/sch-gpu-emit.js
declare var WaffleSchHarness: WaffleGen<"WaffleSchHarness">; // app/packages/schematic-authoring/sch-harness.js
declare var WaffleSchTemplates: WaffleGen<"WaffleSchTemplates">; // app/packages/schematic-authoring/sch-templates.js
declare var WaffleShared: WaffleGen<"WaffleShared">; // app/shell/prefs-theme-i18n/theme.js
declare var WaffleSheetSync: WaffleGen<"WaffleSheetSync">; // app/packages/schematic-authoring/sheet-sync.js
declare var WaffleSignalsPanelUI: WaffleGen<"WaffleSignalsPanelUI">; // app/packages/editor-tools/signals-panel-ui.js
declare var WaffleSlides: WaffleGen<"WaffleSlides">; // app/slides.js
declare var WaffleSpiceImportUI: WaffleGen<"WaffleSpiceImportUI">; // app/packages/spice/spice-import-ui.js
declare var WaffleStackupUI: WaffleGen<"WaffleStackupUI">; // app/packages/pcb-stackup/stackup-ui.js
declare var WaffleStatusBar: WaffleGen<"WaffleStatusBar">; // app/shell/workbench/status-bar.js
declare var WaffleTabOverflow: WaffleGen<"WaffleTabOverflow">; // app/shell/ui/tab-overflow.js
declare var WaffleTestpointManager: WaffleGen<"WaffleTestpointManager">; // app/packages/drc/testpoint-manager.js
declare var WaffleThirdParty: WaffleGen<"WaffleThirdParty">;
declare var WaffleToolbarsPage: WaffleGen<"WaffleToolbarsPage">; // app/shell/workbench/toolbars-page.js
declare var WaffleTrueType: WaffleGen<"WaffleTrueType">; // app/shared/pdf-fonts/truetype.js
declare var WaffleUIGallery: WaffleGen<"WaffleUIGallery">; // app/shell/ui/gallery.js
declare var WaffleUIKit: WaffleGen<"WaffleUIKit">; // app/shell/ui/kit.js
declare var WaffleLayers: WaffleGen<"WaffleLayers">; // app/kernel/model/layers.js
declare var WaffleUUID: WaffleGen<"WaffleUUID">; // app/uuid-v7.js
// CommonJS is available when a classic module is loaded directly by a Node or JSC fixture.
declare var require: ((path: string) => unknown) | undefined;
declare var Waffle3D: WaffleGen<"Waffle3D">; // app/view3d.js
declare var WaffleAbout: WaffleGen<"WaffleAbout">; // app/about.js
declare var WaffleInputDiagnostics: WaffleGen<"WaffleInputDiagnostics">; // app/input-diagnostics.js
declare var WaffleActiveBar: WaffleGen<"WaffleActiveBar">; // app/active-bar.js
declare var WaffleActiveBarMenu: WaffleGen<"WaffleActiveBarMenu">; // app/active-bar-menu.js
declare var WaffleAI: WaffleGen<"WaffleAI">; // app/ai.js
declare var WaffleAltiumBridge: WaffleGen<"WaffleAltiumBridge">; // app/altium-bridge.js
declare var WaffleAltiumExport: WaffleGen<"WaffleAltiumExport">; // app/altium-export.js
declare var WaffleAltiumIds: WaffleGen<"WaffleAltiumIds">; // app/altium-ids.js
declare var WaffleAltiumIO: Pick<WaffleIOAPI, "read" | "streams" | "modelLinks" | "modelNotes">; // app/io.js
declare var WaffleAltiumKeys: WaffleGen<"WaffleAltiumKeys">; // app/altium-keys.js
declare var WaffleAltiumProjectExport: WaffleGen<"WaffleAltiumProjectExport">;
declare var WaffleAltiumRuleConversion: WaffleGen<"WaffleAltiumRuleConversion">; // app/packages/drc/altium-rule-conversion.js
declare var WaffleAltiumRules: WaffleGen<"WaffleAltiumRules">; // app/packages/drc/altium-rules.js
declare var WaffleAltiumStackup: WaffleGen<"WaffleAltiumStackup">; // app/packages/import-export-altium/altium-stackup.js
declare var WaffleAltiumTools: WaffleGen<"WaffleAltiumTools">; // app/altium-tools.js
declare var WaffleAltiumTypefaces: WaffleGen<"WaffleAltiumTypefaces">; // app/altium-typefaces.js
declare var WaffleAnnotate: WaffleGen<"WaffleAnnotate">; // app/annotate.js
declare var WaffleAPI: WaffleGen<"WaffleAPI">; // app/atrium-api.js
declare var WaffleArrange: WaffleGen<"WaffleArrange">; // app/arrange.js
declare var WaffleAutoplace: WaffleGen<"WaffleAutoplace">; // app/autoplace.js
declare var WaffleAutoplaceUI: WaffleGen<"WaffleAutoplaceUI">; // app/packages/pcb-placement/autoplace-ui.js
declare var WaffleAutorouter: WaffleGen<"WaffleAutorouter">; // app/autorouter.js
declare var WaffleAutorouterJobs: WaffleGen<"WaffleAutorouterJobs">; // app/autorouter-jobs.js
declare var WaffleAutorouterV2: WaffleGen<"WaffleAutorouterV2">; // app/autorouter-v2.js
declare var WaffleAutorouterWorker: WaffleGen<"WaffleAutorouterWorker">; // app/autorouter-worker.js
declare var WaffleAutosave: WaffleGen<"WaffleAutosave">; // app/autosave.js
declare var WaffleBase64: Omit<WaffleGen<"WaffleBase64">, "encodeUrl" | "decodeUrl"> & {
  encodeUrl(input: Uint8Array | ArrayBuffer): string;
  decodeUrl(text: string, opts?: Record<string, any>): Uint8Array<ArrayBuffer>;
}; // app/shared/encoding-crypto/base64.js
declare var WaffleBlame: WaffleGen<"WaffleBlame">; // app/blame.js
declare var WaffleBlocks: WaffleGen<"WaffleBlocks">; // app/blocks.js
declare var WaffleBoardShape: WaffleGen<"WaffleBoardShape"> & Partial<WaffleGen<"WaffleBoardShapeAuthoring">>; // app/board-shape-core.js
declare var WaffleBoardShapeAuthoring: WaffleGen<"WaffleBoardShapeAuthoring">; // app/board-shape.js
declare var WaffleBoardShapeEditing: WaffleGen<"WaffleBoardShapeEditing">; // app/board-shape-editing.js
declare var WaffleBoardShapeSources: WaffleGen<"WaffleBoardShapeSources">; // app/board-shape-sources.js
declare var WaffleBoardShapeUI: WaffleGen<"WaffleBoardShapeUI">; // app/board-shape-ui.js
declare var WaffleBOM: WaffleGen<"WaffleBOM">; // app/bom.js
declare var WaffleBOMOptimiser: WaffleGen<"WaffleBOMOptimiser">; // app/bom-optimiser.js
declare var WaffleBrowserImportExport: WaffleGen<"WaffleBrowserImportExport">; // app/import-export-browser.js
declare var WaffleBrowserProject: WaffleGen<"WaffleBrowserProject">; // app/browser-project.js
declare var WaffleBusRoute: WaffleGen<"WaffleBusRoute">; // app/bus-route.js
declare var WaffleButter: WaffleGen<"WaffleButter">; // app/butter.js
declare var WaffleButterCatalog: WaffleGen<"WaffleButterCatalog">; // app/butter-catalog.js
declare var WaffleButterEditor: WaffleGen<"WaffleButterEditor">; // app/butter-editor.js
declare var WaffleCalc: WaffleGen<"WaffleCalc">; // app/calculators.js
declare var WaffleCalculationActions: WaffleGen<"WaffleCalculationActions">; // app/calculation-actions.js
declare var WaffleCalculationChecks: WaffleGen<"WaffleCalculationChecks">; // app/calculation-checks.js
declare var WaffleCalculationCore: WaffleGen<"WaffleCalculationCore">; // app/calculation-core.js
declare var WaffleCalculationDesign: WaffleGen<"WaffleCalculationDesign">; // app/calculation-design.js
declare var WaffleCalculationDisplay: WaffleGen<"WaffleCalculationDisplay">; // app/calculation-display.js
declare var WaffleCalculationGraph: WaffleGen<"WaffleCalculationGraph">; // app/calculation-graph.js
declare var WaffleCalculationHelpers: WaffleGen<"WaffleCalculationHelpers">; // app/calculation-helpers.js
declare var WaffleCalculationIntent: WaffleGen<"WaffleCalculationIntent">; // app/calculation-intent.js
declare var WaffleCalculationRecords: WaffleGen<"WaffleCalculationRecords">; // app/calculation-records.js
declare var WaffleCalculations: WaffleGen<"WaffleCalculations">; // app/calculations.js
declare var WaffleCalculationSheet: WaffleGen<"WaffleCalculationSheet">; // app/calculation-sheet.js
declare var WaffleCalculationWorkerSource: WaffleGen<"WaffleCalculationWorkerSource">; // app/calculation-worker-source.js
declare var WaffleCalculatorContext: WaffleGen<"WaffleCalculatorContext">; // app/calculator-context.js
declare var WaffleCalculatorPanel: WaffleGen<"WaffleCalculatorPanel">; // app/calculator-panel.js
declare var WaffleCamera: WaffleGen<"WaffleCamera">; // app/camera.js
declare var WaffleCanvas: WaffleGen<"WaffleCanvas">; // app/canvas.js
declare var WaffleCanvasBoardBatches: WaffleGen<"WaffleCanvasBoardBatches">; // app/canvas-board-batches.js
declare var WaffleCanvasFast: WaffleGen<"WaffleCanvasFast">; // app/canvas-fast.js
declare var WaffleCanvasGPU: WaffleGen<"WaffleCanvasGPU">; // app/canvas-gpu.js
declare var WaffleCanvasGPUPref: WaffleGen<"WaffleCanvasGPUPref">; // app/canvas-gpu-pref.js
declare var WaffleCanvasInput: WaffleGen<"WaffleCanvasInput">;
declare var WaffleCatalogue: WaffleGen<"WaffleCatalogue">; // app/catalogue.js
declare var WaffleChecks: WaffleGen<"WaffleChecks">; // app/checks.js
declare var WaffleChecksCross: WaffleGen<"WaffleChecksCross">; // app/packages/cross-checks/checks-cross.js
declare var WaffleCrossFindings: WaffleGen<"WaffleCrossFindings">; // app/packages/cross-checks/cross-findings.js
declare var WaffleClipHistory: WaffleGen<"WaffleClipHistory">; // app/clip-history.js
declare var WaffleCollabAccessPolicy: WaffleGen<"WaffleCollabAccessPolicy">; // app/packages/collab-ui/collab-access-policy.js
declare var WaffleCollabCRDT: WaffleGen<"WaffleCollabCRDT">; // app/packages/collab-ui/collab-crdt.js
declare var WaffleCollabCryptoPQ: {
  readonly SUITE_ID: string;
  readonly PROTOCOL: number;
  createSuite(opts?: {roomKey: string; salt?: string | null; persist?: boolean}): Promise<any>;
}; // app/packages/collab-ui/collab-crypto-pq.js
declare var WaffleCollabCursors: WaffleGen<"WaffleCollabCursors">; // app/collab-cursors.js
declare var WaffleCollabLock: WaffleGen<"WaffleCollabLock">; // app/collab-lock.js
declare var WaffleCollabObjectMotion: WaffleGen<"WaffleCollabObjectMotion">; // app/collab-object-motion.js
declare var WaffleCollabPair: WaffleGen<"WaffleCollabPair">; // app/collab-pair.js
declare var WaffleCollabPresence: WaffleGen<"WaffleCollabPresence">; // app/collab-presence.js
declare var WaffleCollabTransport: Omit<WaffleGen<"WaffleCollabTransport">, "resolveSuite" | "constants"> & {
  resolveSuite(opts: {suite?: string | null; protocol?: number | null} | null | undefined, fallback?: string): string;
  readonly constants: {
    readonly ITERATIONS: number;
    readonly MAX_BODY: number;
    readonly CHUNK: number;
    readonly MAX_CHUNKS: number;
    readonly RATE: {window: number; messages: number; bytes: number; penalty: number};
    readonly KEEPALIVE: number;
    readonly BEAT: number;
    readonly PROBE: number;
    readonly DIAL_WAIT: number;
    readonly BARRIER_WAIT: number;
    readonly PROTOCOL: number;
    readonly PQ_PROTOCOL: number;
    readonly PQ_SUITE: string;
    readonly LEGACY_SUITE: string;
    readonly PEER_ID: RegExp;
    readonly SALT_RE: RegExp;
    readonly UPGRADE_MESSAGE: string;
    readonly MIN_MANUAL_KEY: number;
    readonly BIN_MAGIC: number;
    readonly BIN_CHUNK: number;
    readonly MAX_BIN_CHUNKS: number;
    readonly MAX_BIN_TRANSFER_BYTES: number;
    readonly MAX_RAW_FRAME: number;
    readonly KIND_ID: Readonly<Record<string, number>>;
    readonly PAYLOAD_TYPES: Readonly<{JSON: number; BINARY: number; CHUNK: number}>;
    readonly LANES: Readonly<{CONTROL: number; INTERACTIVE: number; TRANSIENT: number; BULK: number}>;
    readonly FLAGS: Readonly<{BROADCAST: number; UNICAST_LIST: number; HAS_SENDER: number; COMPRESSED: number}>;
    [k: string]: any;
  };
}; // app/packages/collab-ui/collab-transport.js
declare var WaffleCollision3D: WaffleGen<"WaffleCollision3D">; // app/packages/view3d/collision-3d.js
declare var WaffleCommandBar: WaffleGen<"WaffleCommandBar">; // app/command-bar.js
declare var WaffleCommandsHeadless: WaffleGen<"WaffleCommandsHeadless">; // app/packages/automation/commands-headless.js
declare var WaffleComponentClasses: WaffleGen<"WaffleComponentClasses">; // app/component-classes.js
declare var WaffleComponentFamilies: WaffleGen<"WaffleComponentFamilies">; // app/component-families.js
declare var WaffleComponentMatch: WaffleGen<"WaffleComponentMatch">; // app/component-match.js
declare var WaffleConnectionPreview: WaffleGen<"WaffleConnectionPreview">; // app/connection-preview.js
declare var WaffleConnectionThumbnails: WaffleGen<"WaffleConnectionThumbnails">; // app/connection-thumbnails.js
declare var WaffleConnectivity: WaffleConnectivityAPI; // app/connectivity.js (hand-typed above)
declare var WaffleConnectivityLive: WaffleGen<"WaffleConnectivityLive">; // app/connectivity-live.js
declare var WaffleConnectorGen: WaffleGen<"WaffleConnectorGen">; // app/connector-gen.js
declare var WaffleConstraints: WaffleGen<"WaffleConstraints">; // app/constraints.js
declare var WaffleContextMenu: WaffleGen<"WaffleContextMenu">; // app/context-menu.js
declare var WaffleCopper: WaffleGen<"WaffleCopper">; // app/kernel/geometry/copper.js
declare var WaffleCopperSolver: WaffleGen<"WaffleCopperSolver">; // app/shared/geometry-graphics/copper-solver.js
declare var WaffleCounterparts: WaffleGen<"WaffleCounterparts">; // app/kernel/model/counterparts.js
declare var WaffleCreepage: WaffleGen<"WaffleCreepage">; // app/creepage.js
declare var WaffleCrossProbe: WaffleGen<"WaffleCrossProbe">; // app/shell/navigation/crossprobe.js
declare var WaffleDeflateRaw: {
  readonly native: boolean;
  compress(input: Uint8Array, opts?: {level?: number; sliceBytes?: number; forceFallback?: boolean}): Promise<Uint8Array<ArrayBuffer>>;
  decompress(input: Uint8Array, opts?: {maxOut?: number; forceFallback?: boolean}): Promise<Uint8Array<ArrayBuffer>>;
  compressFallback(input: Uint8Array, opts?: {level?: number; sliceBytes?: number}): Promise<Uint8Array<ArrayBuffer>>;
  decompressFallback(input: Uint8Array, opts?: {maxOut?: number}): Promise<Uint8Array<ArrayBuffer>>;
}; // app/shared/encoding-crypto/deflate-raw.js
declare var WaffleDesignatorPlan: WaffleGen<"WaffleDesignatorPlan">; // app/designator-plan.js
declare var WaffleDesignators: WaffleGen<"WaffleDesignators">; // app/designator-place.js
declare var WaffleDesignQuery: WaffleGen<"WaffleDesignQuery">;
declare var WaffleDesignQueryContext: WaffleGen<"WaffleDesignQueryContext">;
declare var WaffleDesignQueryGeometry: WaffleGen<"WaffleDesignQueryGeometry">; // app/design-query-geometry.js
declare var WaffleDesignQueryIndex: WaffleGen<"WaffleDesignQueryIndex">;
declare var WaffleDesignQueryParser: WaffleGen<"WaffleDesignQueryParser">;
declare var WaffleDesignQueryRecord: WaffleGen<"WaffleDesignQueryRecord">; // app/design-query-record.js
declare var WaffleDesignQueryWorkerModules: readonly (readonly [name: string, file: string])[];
declare var WaffleDesignReader: WaffleGen<"WaffleDesignReader">; // app/design-reader.js
declare var WaffleDesignReview: WaffleGen<"WaffleDesignReview">; // app/design-review.js
declare var WaffleDFA: WaffleGen<"WaffleDFA">; // app/dfa.js
declare var WaffleDFM: WaffleGen<"WaffleDFM">; // app/dfm.js
declare var WaffleDiagnostics: WaffleGen<"WaffleDiagnostics">; // app/diagnostics.js
declare var WaffleDiff: WaffleGen<"WaffleDiff">; // app/diff.js
declare var WaffleDiffExport: WaffleGen<"WaffleDiffExport">; // app/diff-export.js
declare var WaffleDiffModel: WaffleGen<"WaffleDiffModel">; // app/diff-model.js
declare var WaffleDiffPair: WaffleGen<"WaffleDiffPair">; // app/diffpair.js
declare var WaffleDiffProps: WaffleGen<"WaffleDiffProps">; // app/diff-props.js
declare var WaffleDiffView: WaffleGen<"WaffleDiffView">; // app/diff-view.js
declare var WaffleDiffWorker: WaffleGen<"WaffleDiffWorker">; // app/diff-worker.js
declare var WaffleDock: WaffleGen<"WaffleDock">; // app/dock.js
declare var WaffleDocTabs: WaffleGen<"WaffleDocTabs">; // app/doc-tabs.js
declare var WaffleDocumentInspector: WaffleGen<"WaffleDocumentInspector">; // app/document-inspector.js
declare var WaffleDocViews: WaffleGen<"WaffleDocViews">; // app/doc-views.js
declare var WaffleDragReroute: WaffleGen<"WaffleDragReroute">; // app/drag-reroute.js
declare var WaffleDrawing: WaffleGen<"WaffleDrawing">; // app/drawing.js
declare var WaffleDrawingViews: WaffleGen<"WaffleDrawingViews">; // app/drawing-views.js
declare var WaffleDRC: WaffleGen<"WaffleDRC">; // app/drc.js
declare var WaffleDRCCerts: WaffleGen<"WaffleDRCCerts">; // app/drc-certs.js
declare var WaffleDRCCerts: WaffleGen<"WaffleDRCCerts">; // app/drc-certs.js
declare var WaffleDRCFixes: WaffleGen<"WaffleDRCFixes">; // app/drc-fixes.js
declare var WaffleDRCFixesUI: WaffleGen<"WaffleDRCFixesUI">; // app/packages/drc/drc-fixes-ui.js
declare var WaffleDRCInspector: WaffleGen<"WaffleDRCInspector">; // app/drc-inspector.js
declare var WaffleDRCMarkers: WaffleGen<"WaffleDRCMarkers">; // app/drc-markers.js
declare var WaffleDRCPours: WaffleGen<"WaffleDRCPours">; // app/drc-pours.js
declare var WaffleDRCOnline: WaffleGen<"WaffleDRCOnline">; // app/packages/drc/drc-online.js
declare var WaffleDRCOnlineWide: WaffleGen<"WaffleDRCOnlineWide">; // app/packages/drc/drc-online-wide.js
declare var WaffleDRCWorker: WaffleGen<"WaffleDRCWorker">; // app/packages/drc/drc-worker.js
declare var WaffleDRCWorkerSource: string; // app/drc-worker-source.js
declare var WaffleDRCView: WaffleGen<"WaffleDRCView">; // app/drc-view.js
declare var WaffleDRCWaivers: WaffleGen<"WaffleDRCWaivers">; // app/drc-waivers.js
declare var WaffleDXF: WaffleGen<"WaffleDXF">; // app/dxf.js
declare var WaffleDynamicSymbol: WaffleGen<"WaffleDynamicSymbol">; // app/dynamic-symbol.js
declare var WaffleEagleExport: WaffleGen<"WaffleEagleExport">; // app/export-eagle.js
declare var WaffleEagleImport: WaffleGen<"WaffleEagleImport">; // app/import-eagle.js
declare var WaffleEasyEDAExport: WaffleGen<"WaffleEasyEDAExport">; // app/export-easyeda.js
declare var WaffleEasyEDALog: WaffleGen<"WaffleEasyEDALog">; // app/import-easyeda-log.js
declare var WaffleEasyEDAImport: WaffleGen<"WaffleEasyEDAImport">; // app/import-easyeda.js
declare var WaffleEasyEDAPro: WaffleGen<"WaffleEasyEDAPro">; // app/import-easyeda-pro.js
declare var WaffleOrcadRecords: WaffleGen<"WaffleOrcadRecords">; // app/orcad-records.js
declare var WaffleOrcadImport: WaffleGen<"WaffleOrcadImport">; // app/import-orcad.js
declare var WaffleEasyEDAProWriter: WaffleGen<"WaffleEasyEDAProWriter">; // app/export-easyeda-pro.js
declare var WaffleEasyEDAStandardWriter: WaffleGen<"WaffleEasyEDAStandardWriter">; // app/export-easyeda-standard.js
declare var WaffleECO: WaffleGen<"WaffleECO">; // app/eco.js
declare var WaffleECOParts: WaffleGen<"WaffleECOParts">; // app/eco-parts.js
declare var WaffleECOView: WaffleGen<"WaffleECOView">; // app/packages/eco-netlist/eco-view.js
declare var WaffleECOFindings: WaffleGen<"WaffleECOFindings">; // app/packages/eco-netlist/eco-findings.js
declare var WaffleECOWorker: WaffleGen<"WaffleECOWorker">; // app/packages/eco-netlist/eco-worker.js
declare var WaffleEditorDemand: WaffleGen<"WaffleEditorDemand">; // app/editor-demand.js
declare var WaffleEditorFiles: WaffleGen<"WaffleEditorFiles">; // app/editor-files.js
declare var WaffleEditorKeyDialogs: WaffleGen<"WaffleEditorKeyDialogs">; // app/editor-key-dialogs.js
declare var WaffleEditorKeys: WaffleGen<"WaffleEditorKeys">; // app/editor-keys.js
declare var WaffleEditorWorkflows: WaffleGen<"WaffleEditorWorkflows">; // app/editor-workflows.js
declare var WaffleEditSelection: WaffleGen<"WaffleEditSelection">; // app/edit-selection.js
declare var WaffleEngine: WaffleGen<"WaffleEngine">; // app/engine-core.js
declare var WaffleERC: WaffleGen<"WaffleERC">; // app/erc.js
declare var WaffleExtensionDev: WaffleGen<"WaffleExtensionDev">; // app/extension-dev.js
declare var WaffleExtensionHostWorker: WaffleGen<"WaffleExtensionHostWorker">; // app/shell/extension-host/extension-host-worker.js
declare var WaffleExtensionNotebookHost: WaffleGen<"WaffleExtensionNotebookHost">; // app/extension-notebook-host.js
declare var WaffleExtensionPalette: WaffleGen<"WaffleExtensionPalette">; // app/extension-palette.js
declare var WaffleExtensionPaletteDeclarations: WaffleGen<"WaffleExtensionPaletteDeclarations">; // app/extension-palette-declarations.js
declare var WaffleExtensionPaletteView: WaffleGen<"WaffleExtensionPaletteView">; // app/extension-palette-view.js
declare var WaffleExtensionRegistry: WaffleGen<"WaffleExtensionRegistry">; // app/extension-registry.js
declare var WaffleExtensions: WaffleGen<"WaffleExtensions">; // app/extensions.js
declare var WaffleExtensionTemplate: WaffleGen<"WaffleExtensionTemplate">; // app/extension-template.js
declare var WaffleExtensionWidgetDeclarations: WaffleGen<"WaffleExtensionWidgetDeclarations">; // app/extension-widget-declarations.js
declare var WaffleExtensionWidgets: WaffleGen<"WaffleExtensionWidgets">; // app/extension-widgets.js
declare var WaffleExternalTools: WaffleGen<"WaffleExternalTools">; // app/external-tools.js
declare var WaffleFabOutputs: WaffleGen<"WaffleFabOutputs">; // app/fab-outputs.js
declare var WaffleFabPresets: WaffleGen<"WaffleFabPresets">; // app/fab-presets.js (fab-presets)
declare var WaffleFabProfiles: WaffleGen<"WaffleFabProfiles">; // app/fab-profiles.js
declare var WaffleFanout: WaffleGen<"WaffleFanout">; // app/fanout.js
declare var WaffleFieldSolver: WaffleGen<"WaffleFieldSolver">; // app/field-solver.js
declare var WaffleFileHistory: WaffleGen<"WaffleFileHistory">; // app/file-history.js
declare var WaffleFindReplace: WaffleGen<"WaffleFindReplace">; // app/find-replace.js
declare var WaffleFlexDRC: WaffleGen<"WaffleFlexDRC">; // app/flex-drc.js
declare var WaffleFlexFold: WaffleGen<"WaffleFlexFold">; // app/flex-fold.js
declare var WaffleFlexTransfer: WaffleGen<"WaffleFlexTransfer">; // app/packages/pcb-stackup/flex-transfer.js
declare var WaffleFolderCopperWorkerSource: WaffleGen<"WaffleFolderCopperWorkerSource">; // app/folder-copper-worker-source.js
declare var WaffleFolderDrafts: WaffleGen<"WaffleFolderDrafts">; // app/folder-drafts.js
declare var WaffleFolderProject: WaffleGen<"WaffleFolderProject">; // app/folder-project.js
declare var WaffleFolderProjectEngine: WaffleGen<"WaffleFolderProjectEngine">; // app/kernel/format2/folder-project-engine.js
declare var WaffleFolderProjectUI: WaffleGen<"WaffleFolderProjectUI">; // app/folder-project-ui.js
declare var WaffleFolderProjectWorkerSource: WaffleGen<"WaffleFolderProjectWorkerSource">; // app/folder-project-worker-source.js
declare var WaffleFolderWorkerModules: WaffleGen<"WaffleFolderWorkerModules">; // app/folder-worker-modules.js
declare var WaffleFootprintEditor: WaffleGen<"WaffleFootprintEditor">; // app/footprint-editor.js
declare var WaffleFootprintPackages: WaffleGen<"WaffleFootprintPackages">; // app/footprint-packages.js
declare var WaffleFootprintWizard: WaffleGen<"WaffleFootprintWizard">; // app/footprint-wizard.js
declare var WaffleFootprintWizardUI: WaffleGen<"WaffleFootprintWizardUI">; // app/packages/library/footprint-wizard-ui.js
declare var WaffleForeignDrafts: WaffleGen<"WaffleForeignDrafts">; // app/foreign-drafts.js
declare var WaffleForeignDraftUI: WaffleGen<"WaffleForeignDraftUI">; // app/foreign-draft-ui.js
declare var WaffleFormat2: WaffleGen<"WaffleFormat2">; // app/format-2-codec.js
declare var WaffleFormat2Closure: WaffleGen<"WaffleFormat2Closure">; // app/format-2-closure.js
declare var WaffleFormat2Git: WaffleGen<"WaffleFormat2Git">; // app/format-2-git.js
declare var WaffleFormat2MergeDriver: WaffleGen<"WaffleFormat2MergeDriver">; // app/format-2-git.js
declare var WaffleFormat2Model: WaffleGen<"WaffleFormat2Model">; // app/format-2-model.js
declare var WaffleFormat2Models: WaffleGen<"WaffleFormat2Models">; // app/format-2-models.js
declare var WaffleFormat2Units: WaffleGen<"WaffleFormat2Units">; // app/format-2-units.js
declare var WaffleFormat2Upgrades: WaffleGen<"WaffleFormat2Upgrades">; // app/format-2-upgrades.js
declare var WaffleFormat2Values: WaffleGen<"WaffleFormat2Values">; // app/format-2-values.js
declare var WaffleFrameConversion: WaffleGen<"WaffleFrameConversion">; // app/frame-conversion.js
declare var WaffleGenericParts: WaffleGen<"WaffleGenericParts">; // app/generic-parts.js
declare var WaffleGenericPartsUI: WaffleGen<"WaffleGenericPartsUI">; // app/generic-parts-ui.js
declare var WaffleGeometry: WaffleGen<"WaffleGeometry">; // app/geometry.js
declare var WaffleGerberComponents: WaffleGen<"WaffleGerberComponents">; // app/packages/fab-outputs/gerber-components.js
declare var WaffleGerberDiff: WaffleGen<"WaffleGerberDiff">; // app/packages/fab-outputs/gerber-diff.js
declare var WaffleGerberJobs: WaffleGen<"WaffleGerberJobs">; // app/packages/fab-outputs/gerber-jobs.js
declare var WaffleGerberOverlay: WaffleGen<"WaffleGerberOverlay">; // app/packages/fab-outputs/gerber-overlay.js
declare var WaffleGerberParser: WaffleGen<"WaffleGerberParser">; // app/packages/fab-outputs/gerber-parse.js
declare var WaffleGerberViewer: WaffleGen<"WaffleGerberViewer">; // app/packages/fab-outputs/gerber-view.js
declare var WaffleGit: WaffleGen<"WaffleGit">; // app/git-picker.js
declare var WaffleGitPicker: WaffleGen<"WaffleGitPicker">; // app/git-picker.js
declare var WaffleGroupLibrary: WaffleGen<"WaffleGroupLibrary">; // app/group-library.js
declare var WaffleGroupLibraryUI: WaffleGen<"WaffleGroupLibraryUI">; // app/group-library-ui.js
declare var WaffleGroupLocal: WaffleGen<"WaffleGroupLocal">; // app/group-library-local.js
declare var WaffleGroupSync: WaffleGen<"WaffleGroupSync">; // app/group-library-sync.js
declare var WaffleGuides: WaffleGen<"WaffleGuides">; // app/smart-guides.js
declare var WaffleHDI: WaffleGen<"WaffleHDI">; // app/hdi.js
declare var WaffleHierarchy: WaffleGen<"WaffleHierarchy">; // app/hierarchy.js
declare var WaffleClipboardMedia: WaffleGen<"WaffleClipboardMedia">; // app/clipboard-media.js
declare var WaffleHistoryArtwork: WaffleGen<"WaffleHistoryArtwork">; // app/history-artwork.js
declare var WaffleHistoryEdits: WaffleGen<"WaffleHistoryEdits">; // app/history-edits.js
declare var WaffleVariantsUI: WaffleGen<"WaffleVariantsUI">; // app/packages/editor-tools/variants-ui.js
declare var WaffleView3DDraft: WaffleGen<"WaffleView3DDraft">; // app/packages/view3d/view3d-draft.js
declare var WaffleView3DEdit: WaffleGen<"WaffleView3DEdit">; // app/packages/view3d/view3d-edit.js
declare var WaffleView3DMeasureLayers: WaffleGen<"WaffleView3DMeasureLayers">; // app/packages/view3d/view3d-measure-layers.js
declare var WaffleViewsPanel: WaffleGen<"WaffleViewsPanel">; // app/packages/slides-views/views-panel.js
declare var WaffleVisualHistory: WaffleGen<"WaffleVisualHistory">; // app/visual-history.js
declare var WaffleHistoryPanel: WaffleGen<"WaffleHistoryPanel">; // app/history-panel.js
declare var WaffleHistorySession: WaffleGen<"WaffleHistorySession">; // app/history-session.js
declare var WaffleHistorySource: WaffleGen<"WaffleHistorySource">; // app/project-history-source.js
declare var WaffleHistorySummary: WaffleGen<"WaffleHistorySummary">; // app/project-history-summary.js
declare var WaffleI18n: WaffleGen<"WaffleI18n">; // app/i18n.js
declare var WaffleI18nCore: WaffleGen<"WaffleI18nCore">; // app/i18n-core.js
declare var WaffleI18nDOM: WaffleGen<"WaffleI18nDOM">; // app/i18n-dom.js
declare var WaffleIDF: WaffleGen<"WaffleIDF">; // app/mcad-idf.js
declare var WaffleIdle: WaffleGen<"WaffleIdle">; // app/shell/loader-workers/idle.js
declare var WaffleIDX: WaffleGen<"WaffleIDX">; // app/mcad-idx.js
declare var WaffleImpedance: WaffleGen<"WaffleImpedance">; // app/impedance.js
declare var WaffleImpedanceChecks: WaffleGen<"WaffleImpedanceChecks">; // app/impedance-checks.js
declare var WaffleImpedancePlan: WaffleGen<"WaffleImpedancePlan">; // app/impedance-plan.js
declare var WaffleImport: WaffleGen<"WaffleImport">; // app/import-worker-client.js
declare var WaffleImportExport: WaffleGen<"WaffleImportExport">; // app/import-export.js
declare var WaffleImportFormats: WaffleGen<"WaffleImportFormats">; // app/packages/translator-worker/import-formats.js
declare var WaffleImportLink: WaffleGen<"WaffleImportLink">; // app/import-link.js
declare var WaffleImportReports: WaffleGen<"WaffleImportReports">;
declare var WaffleImportRules: WaffleGen<"WaffleImportRules">; // app/import-rules.js
declare var WaffleImportSaveView: WaffleGen<"WaffleImportSaveView">; // app/import-save-view.js
declare var WaffleImportScrub: WaffleGen<"WaffleImportScrub">; // app/packages/translator-worker/import-scrub.js
declare var WaffleImportSidecars: WaffleGen<"WaffleImportSidecars">; // app/kernel/format2/import-sidecars.js
declare var WaffleInsights: WaffleGen<"WaffleInsights">; // app/insights.js
declare var WaffleInsightsIntent: WaffleGen<"WaffleInsightsIntent">; // app/insights-intent.js
declare var WaffleInsightsPCB: WaffleGen<"WaffleInsightsPCB">; // app/insights-pcb.js
declare var WaffleInsightsSch: WaffleGen<"WaffleInsightsSch">; // app/insights-sch.js
declare var WaffleInsightsUI: WaffleGen<"WaffleInsightsUI">; // app/insights-ui.js
declare var WaffleIO: Partial<Pick<WaffleIOAPI, "serializer" | "pickFile" | "exportFile" | "exportBinaryCopy">>; // Host and browser file controls (shell/project-io-staging/io-browser.js).
declare var WaffleIPC2152: WaffleGen<"WaffleIPC2152">; // app/ipc2152.js
declare var WaffleIPC2581: WaffleGen<"WaffleIPC2581">; // app/ipc2581.js
declare var WaffleJobHost: WaffleGen<"WaffleJobHost">; // app/shell/loader-workers/job-host.js
declare var WaffleHoldings: WaffleGen<"WaffleHoldings">; // app/kernel/holdings/holdings.js
declare var WaffleHoldingsHost: WaffleGen<"WaffleHoldingsHost">; // app/shell/loader-workers/holdings-host.js
declare var WaffleJobs: WaffleGen<"WaffleJobs">; // app/kernel/jobs/jobs.js
declare var WaffleFollow: WaffleGen<"WaffleFollow">; // app/kernel/jobs/follow.js
declare var WaffleFollowHost: WaffleGen<"WaffleFollowHost">; // app/shell/workbench/follow-host.js
declare var WaffleKeymap: WaffleGen<"WaffleKeymap">; // app/keymap.js
declare var WaffleKeymapEditor: WaffleGen<"WaffleKeymapEditor">; // app/keymap-editor.js
declare var WaffleKeymapPresets: WaffleGen<"WaffleKeymapPresets">; // app/keymap-presets.js
declare var WaffleKiCad: WaffleGen<"WaffleKiCad">; // app/kicad-export.js
declare var WaffleKiCadCopper: WaffleGen<"WaffleKiCadCopper">; // app/packages/import-export-kicad/kicad-copper.js
declare var WaffleKiCadPCBFast: WaffleGen<"WaffleKiCadPCBFast">; // app/packages/import-export-kicad/kicad-pcb-fast.js
declare var WaffleKiCadFootprint: WaffleGen<"WaffleKiCadFootprint">; // app/packages/import-export-kicad/kicad-footprint.js
declare var WaffleKiCadImport: WaffleGen<"WaffleKiCadImport">; // app/import-kicad.js
declare var WaffleKiCadLibraryExport: WaffleGen<"WaffleKiCadLibraryExport">; // app/packages/import-export-kicad/kicad-library-export.js
declare var WaffleKiCadLibraryUI: WaffleGen<"WaffleKiCadLibraryUI">; // app/packages/import-export-kicad/kicad-library-ui.js
declare var WaffleKiCadModels: WaffleGen<"WaffleKiCadModels">;
declare var WaffleKiCadRecords: WaffleGen<"WaffleKiCadRecords">; // app/shared/parsers/kicad-records.js
declare var WaffleKiCadSchematic: WaffleGen<"WaffleKiCadSchematic">; // app/kicad-schematic.js
declare var WaffleLabs: WaffleGen<"WaffleLabs">; // app/labs.js
declare var WaffleLasso: WaffleGen<"WaffleLasso">; // app/lasso.js
declare var WaffleLayerSets: WaffleGen<"WaffleLayerSets">; // app/layer-sets.js
declare var WaffleLazy: WaffleLazyAPI; // app/lazy.js (hand-typed above)
declare var WaffleLength: WaffleGen<"WaffleLength">; // app/length-tuning.js
declare var WaffleLengthUI: WaffleGen<"WaffleLengthUI">; // app/packages/pcb-routing/length-tuning-ui.js
declare var WaffleLibrary: WaffleGen<"WaffleLibrary">; // app/library-panel.js
declare var WaffleLibraryDiff: WaffleGen<"WaffleLibraryDiff">; // app/library-diff.js
declare var WaffleLibraryEditor: WaffleGen<"WaffleLibraryEditor">; // app/library-editor.js
declare var WaffleLibraryFamiliesUI: WaffleGen<"WaffleLibraryFamiliesUI">; // app/library-families-ui.js
declare var WaffleLibraryImportAltium: WaffleGen<"WaffleLibraryImportAltium">; // app/library-import-altium.js
declare var WaffleLibraryImportDbLib: WaffleGen<"WaffleLibraryImportDbLib">; // app/packages/library/library-import-dblib.js
declare var WaffleLibraryImportKiCad: WaffleGen<"WaffleLibraryImportKiCad">; // app/library-import-kicad.js
declare var WaffleLibrarySources: WaffleGen<"WaffleLibrarySources">; // app/library-sources.js
declare var WaffleLibrarySourcesUI: WaffleGen<"WaffleLibrarySourcesUI">; // app/library-sources-ui.js
declare var WaffleLibraryStore: WaffleGen<"WaffleLibraryStore">; // app/library-store.js
declare var WaffleLoadExportModules: WaffleGen<"WaffleLoadExportModules">; // app/packages/translator-worker/import-worker.js
declare var WaffleLoadTranslator: WaffleGen<"WaffleLoadTranslator">; // app/import-worker.js
declare var WaffleLogo: WaffleGen<"WaffleLogo">; // app/logo-creator.js
declare var WaffleMacros: WaffleGen<"WaffleMacros">; // app/butter-macros.js
declare var WaffleMarkup: WaffleGen<"WaffleMarkup">; // app/review-notes-model.js
declare var WaffleMaskOpenings: WaffleGen<"WaffleMaskOpenings">; // app/kernel/geometry/mask-openings.js
declare var WaffleMath: WaffleGen<"WaffleMath">; // app/math.js
declare var WaffleMathEditor: WaffleGen<"WaffleMathEditor">; // app/math-editor.js
declare var WaffleMathFont: WaffleGen<"WaffleMathFont">; // app/math-font.js
declare var WaffleMathPDF: WaffleGen<"WaffleMathPDF">; // app/math-pdf.js
declare var WaffleMathTex: WaffleGen<"WaffleMathTex">; // app/math-tex.js
declare var WaffleMCAD: WaffleGen<"WaffleMCAD">; // app/mcad.js
declare var WaffleMCADEnclosure: WaffleGen<"WaffleMCADEnclosure">; // app/packages/mcad-dxf/mcad-enclosure.js
declare var WaffleMCADPanel: WaffleGen<"WaffleMCADPanel">; // app/mcad-panel.js
declare var WaffleMCADStep: WaffleGen<"WaffleMCADStep">; // app/mcad-step.js
declare var WaffleMerge3: WaffleGen<"WaffleMerge3">; // app/merge3.js
declare var WaffleMergeDriver: WaffleGen<"WaffleMergeDriver">; // app/merge3.js
declare var WaffleMentions: WaffleGen<"WaffleMentions">; // app/packages/notebook-authoring/mentions.js
declare var WaffleMentionsParse: WaffleGen<"WaffleMentionsParse">; // app/shared/encoding-crypto/mentions-parse.js
declare var WaffleMergeUI: WaffleGen<"WaffleMergeUI">; // app/merge-ui.js
declare var WaffleMessages: WaffleGen<"WaffleMessages">; // app/messages.js
declare var WaffleMinimap: WaffleGen<"WaffleMinimap">; // app/minimap.js
declare var WaffleMotion: WaffleGen<"WaffleMotion">; // app/motion.js
declare var WaffleMotionUI: WaffleGen<"WaffleMotionUI">; // app/shell/ui/motion.js
declare var WaffleMultichannel: WaffleGen<"WaffleMultichannel">; // app/multichannel.js
declare var WaffleMultiRoute: WaffleGen<"WaffleMultiRoute">; // app/multi-route.js
declare var WaffleNaming: WaffleGen<"WaffleNaming">; // app/naming.js
declare var WaffleNavCommon: WaffleGen<"WaffleNavCommon">; // app/nav-common.js
declare var WaffleNavHost: WaffleGen<"WaffleNavHost">; // app/editor.js
type WaffleResolvedGeometryAPI = import("../app/kernel/geometry/resolved-geometry").ResolvedBoardGeometry | undefined;
// Installed when the lazy editor, worker or headless geometry dependency is loaded.
declare var WaffleResolvedGeometry: WaffleResolvedGeometryAPI;
declare var WaffleGeometryReceipts: {
  requiresRuleQuery(project: Project, root: PcbDocument | PanelDocument): boolean;
  itemOwner(view: import("../app/kernel/geometry/resolved-geometry").GeometryView, item: Item, documentId: string,
    instancePath?: readonly string[]): {owner: import("../app/kernel/geometry/resolved-geometry").Owner; ambiguous: boolean} | null;
  itemArtwork(view: import("../app/kernel/geometry/resolved-geometry").GeometryView, item: Item, documentId: string):
    {features: readonly import("../app/kernel/geometry/resolved-geometry").Feature[]; ambiguous: boolean};
  boardItemBounds(project: Project, doc: PcbDocument, defs: Map<string, Definition>):
    ((item: Item) => import("../app/kernel/geometry/resolved-geometry").Bounds | null) | null;
  ownerBounds(view: import("../app/kernel/geometry/resolved-geometry").GeometryView,
    owner: import("../app/kernel/geometry/resolved-geometry").Owner): import("../app/kernel/geometry/resolved-geometry").Bounds | null;
} | undefined;
declare var WaffleNavigator: WaffleGen<"WaffleNavigator">; // app/navigator.js
declare var WaffleNavigatorPanel: WaffleGen<"WaffleNavigatorPanel">; // app/packages/editor-tools/navigator-panel.js
declare var WaffleNativeMemberUI: WaffleGen<"WaffleNativeMemberUI">; // app/native-member-ui.js
declare var WaffleNetIntent: WaffleGen<"WaffleNetIntent">; // app/net-intent.js
declare var WaffleNetIntentIndex: WaffleGen<"WaffleNetIntentIndex">; // app/net-intent-index.js
declare var WaffleNetlist: WaffleGen<"WaffleNetlist">; // app/netlist.js
declare var WaffleNetlistText: WaffleGen<"WaffleNetlistText">;
declare var WaffleNetlistView: WaffleGen<"WaffleNetlistView">;
declare var WaffleNetsPanel: WaffleGen<"WaffleNetsPanel">; // app/packages/connectivity/nets-panel.js
declare var WaffleNetsTable: WaffleGen<"WaffleNetsTable">; // app/packages/connectivity/nets-table.js
declare var WaffleBodyModels: WaffleGen<"WaffleBodyModels">; // app/kernel/model/body-models.js
declare var WaffleDRCBodies: WaffleGen<"WaffleDRCBodies">; // app/packages/drc/drc-bodies.js
declare var WaffleDRCBodiesLive: WaffleGen<"WaffleDRCBodiesLive">; // app/packages/drc/drc-bodies-live.js
declare var WaffleFindingTable: WaffleGen<"WaffleFindingTable">; // app/packages/drc/finding-table.js
declare var WaffleNetTies: WaffleGen<"WaffleNetTies">; // app/net-ties.js
/** Vendored @noble/post-quantum, @noble/curves and @noble/hashes bundle (app/shared/encoding-crypto/vendor/noble.js). */
interface WaffleShake256Xof {
  update(data: Uint8Array): this;
  digest(): Uint8Array;
  xof(n: number): Uint8Array;
  _cloneInto?(to?: WaffleShake256Xof): WaffleShake256Xof;
  digestInto?(out: Uint8Array): Uint8Array;
  destroy?(): void;
}
declare var WaffleNoble: {
  ml_dsa65: {
    keygen(seed?: Uint8Array): {publicKey: Uint8Array; secretKey: Uint8Array};
    sign(message: Uint8Array, secretKey: Uint8Array, opts?: {context?: Uint8Array}): Uint8Array;
    verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, opts?: {context?: Uint8Array}): boolean;
  };
  ml_kem768: {
    keygen(seed?: Uint8Array): {publicKey: Uint8Array; secretKey: Uint8Array};
    encapsulate(publicKey: Uint8Array, seed?: Uint8Array): {cipherText: Uint8Array; sharedSecret: Uint8Array};
    decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array;
  };
  ml_kem768_p256: {
    keygen(seed?: Uint8Array): {publicKey: Uint8Array; secretKey: Uint8Array};
    encapsulate(publicKey: Uint8Array, seed?: Uint8Array): {cipherText: Uint8Array; sharedSecret: Uint8Array};
    decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array;
  };
  p256: any;
  shake256: ((data: Uint8Array, opts?: {dkLen?: number}) => Uint8Array) & {
    create(opts?: {dkLen?: number}): WaffleShake256Xof;
  };
};
declare var WaffleNotebook: WaffleGen<"WaffleNotebook">; // app/notebook.js
declare var WaffleNotebookCompat: WaffleGen<"WaffleNotebookCompat">; // app/notebook-compat.js
declare var WaffleNotebookFonts: WaffleGen<"WaffleNotebookFonts">; // app/notebook-fonts.js
declare var WaffleNotebookForeign: WaffleGen<"WaffleNotebookForeign">; // app/notebook-foreign.js
declare var WaffleNotebookImageDrop: WaffleGen<"WaffleNotebookImageDrop">; // app/editor.js
declare var WaffleNotebookImageFormat: WaffleGen<"WaffleNotebookImageFormat">; // app/notebook-image-format.js
declare var WaffleNotebookImages: WaffleGen<"WaffleNotebookImages">; // app/notebook-images.js
declare var WaffleNotebookImageUI: WaffleGen<"WaffleNotebookImageUI">; // app/notebook-image-ui.js
declare var WaffleNotebookMedia: WaffleGen<"WaffleNotebookMedia">; // app/notebook-media.js
declare var WaffleNotebookNativeInput: WaffleGen<"WaffleNotebookNativeInput">; // app/notebook-native-input.js
declare var WaffleNotebookOutput: WaffleGen<"WaffleNotebookOutput">; // app/notebook-output.js
declare var WaffleNumericFields: WaffleGen<"WaffleNumericFields">; // app/numeric-fields.js
declare var WaffleNoteFields: WaffleGen<"WaffleNoteFields">; // app/note-fields.js
declare var WaffleOutputJobs: WaffleGen<"WaffleOutputJobs">; // app/packages/release/output-jobs.js
declare var WafflePalette: WaffleGen<"WafflePalette">; // app/palette.js
declare var WafflePaletteActions: WaffleGen<"WafflePaletteActions">; // app/packages/editor-tools/palette-actions.js
declare var WafflePalettePersonal: WaffleGen<"WafflePalettePersonal">; // app/palette-personal.js
declare var WafflePaletteView: WaffleGen<"WafflePaletteView">; // app/palette-view.js
declare var WafflePaletteWords: WaffleGen<"WafflePaletteWords">; // app/palette-words.js
declare var WafflePanel: WaffleGen<"WafflePanel">; // app/panel.js
declare var WafflePanelGeometry: WaffleGen<"WafflePanelGeometry">; // app/packages/panelize/panel-geometry.js
declare var WafflePanelUI: WaffleGen<"WafflePanelUI">; // app/panel-ui.js
declare var WaffleParallelSegment: WaffleGen<"WaffleParallelSegment">; // app/parallel-segment.js
declare var WafflePartInspector: WaffleGen<"WafflePartInspector">; // app/part-inspector.js
declare var WaffleParts: WaffleGen<"WaffleParts">; // app/parts.js
declare var WafflePasteSpecial: WaffleGen<"WafflePasteSpecial">; // app/paste-special.js
declare var WafflePathRecord: WaffleGen<"WafflePathRecord">; // app/path-record.js
declare var WafflePastePlan: WaffleGen<"WafflePastePlan">; // app/paste-plan.js
declare var WafflePCB: WaffleGen<"WafflePCB">; // app/pcb-import.js
declare var WafflePCBAppearance: WaffleGen<"WafflePCBAppearance">; // app/pcb-appearance.js
declare var WafflePCBDraw: WaffleGen<"WafflePCBDraw">; // app/pcb-draw.js
declare var WafflePCBEdit: WaffleGen<"WafflePCBEdit">; // app/pcb-edit.js
declare var WafflePCBLayerBar: WaffleGen<"WafflePCBLayerBar">; // app/pcb-layer-bar.js
declare var WafflePCBList: WaffleGen<"WafflePCBList">; // app/pcb-list.js
declare var WafflePCBNetLabels: WaffleGen<"WafflePCBNetLabels">; // app/pcb-net-labels.js
declare var WafflePCBPatch: WaffleGen<"WafflePCBPatch">; // app/pcb-patch.js
declare var WafflePCBPours: WaffleGen<"WafflePCBPours">; // app/pcb-pours.js
declare var WafflePCBSelectionInspector: WaffleGen<"WafflePCBSelectionInspector">; // app/pcb-selection-inspector.js
declare var WafflePCBText: WaffleGen<"WafflePCBText">; // app/pcb-text.js
declare var WafflePCBTextInspector: WaffleGen<"WafflePCBTextInspector">; // app/pcb-text-inspector.js
declare var WafflePCBTextRich: WaffleGen<"WafflePCBTextRich">; // app/pcb-text-rich.js
/** app/packages/fab-outputs/print.js adds its page recorder, SVG writer and PDF export to WafflePDF. */
declare var WafflePDF: WaffleGen<"WafflePDF"> & Partial<{recorder: any; svg: any; export: any}>; // app/pdf.js
declare var WafflePDFFonts: WaffleGen<"WafflePDFFonts">; // app/pdf-fonts.js
declare var WafflePDN: WaffleGen<"WafflePDN">; // app/pdn.js
declare var WafflePDNView: WaffleGen<"WafflePDNView">; // app/pdn-view.js
declare var WafflePerformanceDiagnostics: WaffleGen<"WafflePerformanceDiagnostics">; // app/shell/problems-diagnostics/performance-diagnostics.js
declare var WafflePinSwap: WaffleGen<"WafflePinSwap">; // app/pin-swap.js
declare var WafflePlacement: WaffleGen<"WafflePlacement">; // app/placement.js
declare var WafflePlaceholders: WaffleGen<"WafflePlaceholders">; // app/placeholder-parts.js
declare var WafflePlaceholderUI: WaffleGen<"WafflePlaceholderUI">; // app/placeholder-ui.js
declare var WafflePlanePlanner: WaffleGen<"WafflePlanePlanner">; // app/plane-planner.js
declare var WafflePolygonOverlay: WaffleGen<"WafflePolygonOverlay">; // app/shared/geometry-graphics/polygon-overlay.js
declare var WafflePolygonPour: WaffleGen<"WafflePolygonPour">; // app/polygon-pour.js
declare var WafflePourAnim: WaffleGen<"WafflePourAnim">; // app/pour-anim.js
declare var WafflePourManager: WaffleGen<"WafflePourManager">; // app/pour-manager.js
declare var WafflePourPaint: WaffleGen<"WafflePourPaint">; // app/shell/canvas-host/pour-paint.js
declare var WafflePourPreview: WaffleGen<"WafflePourPreview">; // app/pour-preview.js
declare var WafflePower: WaffleGen<"WafflePower">; // app/shell/loader-workers/power.js
declare var WafflePref: WaffleGen<"WafflePref">; // app/theme.js
declare var WafflePreferredValues: WaffleGen<"WafflePreferredValues">; // app/preferred-values.js
declare var WafflePrefs: WaffleGen<"WafflePrefs">; // app/prefs.js
declare var WafflePrefsControls: WaffleGen<"WafflePrefsControls">; // app/prefs-controls.js
declare var WafflePrefsStorage: WaffleGen<"WafflePrefsStorage">; // app/prefs-storage.js
declare var WafflePrint: WaffleGen<"WafflePrint">; // app/print.js
declare var WafflePrintUI: WaffleGen<"WafflePrintUI">; // app/packages/fab-outputs/print-ui.js
declare var WafflePrintReport: WaffleGen<"WafflePrintReport">; // app/print-report.js
declare var WaffleProblemHover: WaffleGen<"WaffleProblemHover">; // app/problem-hover.js
declare var WaffleProblemMarks: WaffleGen<"WaffleProblemMarks">; // app/problem-marks.js
declare var WaffleProjectArchive: WaffleGen<"WaffleProjectArchive">; // app/project-archive.js
declare var WaffleProjectArchiveUI: WaffleGen<"WaffleProjectArchiveUI">; // app/project-archive-ui.js
declare var WaffleProjectConnections: WaffleGen<"WaffleProjectConnections">; // app/project-connections.js
declare var WaffleProjectHistoryData: WaffleGen<"WaffleProjectHistoryData">; // app/project-history-data.js
declare var WaffleProjectHistoryReport: WaffleGen<"WaffleProjectHistoryReport">; // app/project-history-summary.js
declare var WaffleProjectRules: WaffleGen<"WaffleProjectRules">; // app/project-rules.js
declare var WaffleProjectTree: WaffleGen<"WaffleProjectTree">; // app/project-tree.js
declare var WaffleProjectWindows: WaffleGen<"WaffleProjectWindows">; // app/project-windows.js
declare var WaffleProposal: WaffleGen<"WaffleProposal">; // app/proposal.js
declare var WaffleQuery: WaffleGen<"WaffleQuery">; // app/query.js
declare var WaffleQueryComplete: WaffleGen<"WaffleQueryComplete">; // app/packages/query/query-complete.js
declare var WaffleQueryExchange: WaffleGen<"WaffleQueryExchange">; // app/query-exchange.js
declare var WaffleQueryFields: WaffleGen<"WaffleQueryFields">; // app/query-fields.js
declare var WaffleQueryFieldUI: WaffleGen<"WaffleQueryFieldUI">; // app/query-field-ui.js
declare var WaffleRecover: WaffleGen<"WaffleRecover">; // app/recover.js
declare var WaffleRelated: WaffleGen<"WaffleRelated">; // app/related-parts.js
declare var WaffleRelease: WaffleGen<"WaffleRelease">; // app/packages/release/release.js
declare var WaffleReleasePreview: WaffleGen<"WaffleReleasePreview">; // app/packages/release/release-preview.js
declare var WaffleReleaseUI: WaffleGen<"WaffleReleaseUI">; // app/packages/release/release-ui.js
declare var WaffleReleaseSession: WaffleGen<"WaffleReleaseSession">; // app/packages/release/release-session.js
declare var WaffleReleaseJobs: WaffleGen<"WaffleReleaseJobs">; // app/packages/release/release-jobs.js
declare var WaffleDesignCopy: WaffleGen<"WaffleDesignCopy">; // app/shell/project-io-staging/design-copy.js
declare var WaffleDesignSession: WaffleGen<"WaffleDesignSession">; // app/shell/project-io-staging/design-session.js
declare var WaffleEngineCalls: WaffleGen<"WaffleEngineCalls">; // app/shell/extension-host/engine-calls.js
declare var WaffleExtensionJobs: WaffleGen<"WaffleExtensionJobs">; // app/shell/extension-host/extension-jobs.js
declare var WaffleExtensionTurns: WaffleGen<"WaffleExtensionTurns">; // app/shell/extension-host/turns.js
declare var WaffleAPICalls: WaffleGen<"WaffleAPICalls">; // app/kernel/runtime/api-calls.js
declare var WaffleReturnPath: WaffleGen<"WaffleReturnPath">; // app/return-path.js
declare var WaffleReviewAnnotate: WaffleGen<"WaffleReviewAnnotate">; // app/review-annotate.js
declare var WaffleReviewComments: WaffleGen<"WaffleReviewComments">; // app/review-comments.js
declare var WaffleReviewCommentsUI: WaffleGen<"WaffleReviewCommentsUI">; // app/packages/review/review-comments-ui.js
declare var WaffleReviewNotes: WaffleGen<"WaffleReviewNotes">; // app/review-notes.js
declare var WaffleRevisionGeometry: WaffleGen<"WaffleRevisionGeometry">; // app/revision-geometry.js
declare var WaffleRevisionPanel: WaffleGen<"WaffleRevisionPanel">; // app/revision-panel.js
declare var WaffleRevisionPresent: WaffleGen<"WaffleRevisionPresent">; // app/revision-present.js
declare var WaffleRevisionReview: WaffleGen<"WaffleRevisionReview">; // app/revision-review.js
declare var WaffleRevisionRecord: WaffleGen<"WaffleRevisionRecord">; // app/kernel/records/revision-record.js
declare var WaffleRevisionStore: WaffleGen<"WaffleRevisionStore">; // app/kernel/model/revision-store.js
declare var WaffleRevisions: WaffleGen<"WaffleRevisions">; // app/revisions.js
declare var WaffleRevisionsUI: WaffleGen<"WaffleRevisionsUI">; // app/revisions-ui.js
declare var WaffleRichText: WaffleGen<"WaffleRichText">; // app/rich-text.js
declare var WaffleRichTextEditor: WaffleGen<"WaffleRichTextEditor">; // app/rich-text-editor.js
declare var WaffleRichTextView: WaffleGen<"WaffleRichTextView">; // app/rich-text-view.js
declare var WaffleRegionLimits: WaffleGen<"WaffleRegionLimits">; // app/packages/pcb-routing/region-limits.js
declare var WaffleRigidFlex: WaffleGen<"WaffleRigidFlex">; // app/rigid-flex.js
declare var WaffleRooms: WaffleGen<"WaffleRooms">; // app/rooms.js
declare var WaffleRouteFeel: WaffleGen<"WaffleRouteFeel">; // app/route-feel.js
declare var WaffleRouteEnds: WaffleGen<"WaffleRouteEnds">; // app/route-ends.js
declare var WaffleRouteHabits: WaffleGen<"WaffleRouteHabits">; // app/route-habits.js
declare var WaffleRoutePlanner: WaffleGen<"WaffleRoutePlanner">; // app/route-planner.js
declare var WaffleRouter: WaffleGen<"WaffleRouter">; // app/router.js
declare var WaffleRouteSuggest: WaffleGen<"WaffleRouteSuggest">; // app/route-suggest.js
declare var WaffleRouteSuggestEngine: WaffleGen<"WaffleRouteSuggestEngine">; // app/route-suggest-engine.js
declare var WaffleRouteSuggestWorker: WaffleGen<"WaffleRouteSuggestWorker">; // app/route-suggest-worker.js
declare var WaffleRoutingPrefs: WaffleGen<"WaffleRoutingPrefs">; // app/prefs-routing.js
declare var WaffleRuleGroups: WaffleGen<"WaffleRuleGroups">; // app/rule-groups.js
declare var WaffleRuleLint: WaffleGen<"WaffleRuleLint">;
declare var WaffleRules: WaffleGen<"WaffleRules">; // app/rules.js
declare var WaffleRulesEditor: WaffleGen<"WaffleRulesEditor">; // app/packages/drc/rules-editor.js
declare var WaffleRuleSets: WaffleGen<"WaffleRuleSets">; // app/rule-sets.js
declare var WaffleSaveCache: WaffleGen<"WaffleSaveCache">; // app/save-cache.js
declare var WaffleSCH: WaffleGen<"WaffleSCH">; // app/sch-import.js
declare var WaffleSHA256: WaffleGen<"WaffleSHA256">; // app/sha256.js
declare var WaffleSchAppearance: WaffleGen<"WaffleSchAppearance">; // app/sch-appearance.js
declare var WaffleSchChannels: WaffleGen<"WaffleSchChannels">; // app/packages/schematic-authoring/channels.js
declare var WaffleSchClusters: WaffleGen<"WaffleSchClusters">; // app/packages/schematic-authoring/sch-clusters.js
declare var WaffleSchCurves: WaffleGen<"WaffleSchCurves">; // app/packages/schematic-authoring/sch-curves.js
declare var WaffleSchAuthor: WaffleGen<"WaffleSchAuthor">; // app/sch-author.js
declare var WaffleSchematicOutput: WaffleGen<"WaffleSchematicOutput">; // app/schematic-output.js
declare var WaffleSchMarkers: WaffleGen<"WaffleSchMarkers">; // app/sch-markers.js
declare var WaffleSchNoteInk: WaffleGen<"WaffleSchNoteInk">; // app/sch-note-ink.js
declare var WaffleSchNoteLayer: WaffleGen<"WaffleSchNoteLayer">; // app/sch-note-layer.js
declare var WaffleSchNoteLeader: WaffleGen<"WaffleSchNoteLeader">; // app/sch-note-leader.js
declare var WaffleSchNoteMarkup: WaffleGen<"WaffleSchNoteMarkup">; // app/sch-note-markup.js
declare var WaffleSchObjectForms: WaffleGen<"WaffleSchObjectForms">; // app/sch-object-forms.js
declare var WaffleSchFields: WaffleGen<"WaffleSchFields">; // app/sch-fields.js
declare var WaffleTabDrop: WaffleGen<"WaffleTabDrop">; // app/tab-drop.js
declare var WaffleSchObjectInspector: WaffleGen<"WaffleSchObjectInspector">; // app/sch-object-inspector.js
declare var WaffleSchSemantics: WaffleGen<"WaffleSchSemantics">; // app/kernel/model/sch-semantics.js
declare var WaffleSchObjects: WaffleGen<"WaffleSchObjects">; // app/sch-objects.js
declare var WaffleSchObjectTools: WaffleGen<"WaffleSchObjectTools">; // app/sch-object-tools.js
declare var WaffleSchPatch: WaffleGen<"WaffleSchPatch">; // app/sch-patch.js
declare var WaffleSchPlace: WaffleGen<"WaffleSchPlace">; // app/sch-place.js
declare var WaffleSchSimilar: WaffleGen<"WaffleSchSimilar">; // app/sch-similar.js
declare var WaffleScripting: WaffleGen<"WaffleScripting">; // app/scripting.js
declare var WaffleGettingStartedGuide: WaffleGen<"WaffleGettingStartedGuide">; // app/getting-started-guide.js
declare var WaffleSearchData: WaffleGen<"WaffleSearchData">; // app/search-data.js
declare var WaffleSearchIndex: WaffleGen<"WaffleSearchIndex">; // app/search-index.js
declare var WaffleSelectionClipboard: WaffleGen<"WaffleSelectionClipboard">; // app/selection-clipboard.js
declare var WaffleSelectionMemory: WaffleGen<"WaffleSelectionMemory">; // app/selection-memory.js
declare var WaffleSexpr: WaffleGen<"WaffleSexpr">; // app/sexpr.js
declare var WaffleSheetColours: WaffleGen<"WaffleSheetColours">; // app/packages/connectivity/sheet-colours.js
declare var WaffleSheetConnections: WaffleGen<"WaffleSheetConnections">; // app/sheet-connections.js
declare var WaffleSheetInspector: WaffleGen<"WaffleSheetInspector">; // app/sheet-inspector.js
declare var WaffleSheetOverview: WaffleGen<"WaffleSheetOverview">; // app/sheet-overview.js
declare var WaffleSheetOverviewModel: WaffleGen<"WaffleSheetOverviewModel">; // app/sheet-overview-model.js
declare var WaffleSheetWidgetEditor: WaffleGen<"WaffleSheetWidgetEditor">; // app/sheet-widget-editor.js
declare var WaffleSheetWidgetRuntime: WaffleGen<"WaffleSheetWidgetRuntime">; // app/sheet-widget-runtime.js
declare var WaffleSheetWidgets: WaffleGen<"WaffleSheetWidgets">; // app/sheet-widgets.js
// Shell setup has a guarded return, so describe its public members explicitly.
declare var WaffleSelectPopup: WaffleGen<"WaffleSelectPopup">; // app/shell/ui/select-popup.js
declare var WaffleShortcut: WaffleGen<"WaffleShortcut">; // app/shell/ui/shortcut.js
declare var WaffleWholePixels: WaffleGen<"WaffleWholePixels">; // app/shell/ui/whole-pixels.js
declare var WaffleShell: Pick<WaffleGen<"WaffleUI">, "dialog" | "confirm" | "adoptDialog" | "openDialog"> & {
  decorateInspector(): void;
  focusEditor(): void;
  /** Opens a link outside the app, and reports a refusal in the status line. */
  openURL(href: string, win?: any): any;
  opener<T>(control: T): T | {focus(): void};
  openTool(spec: any): Promise<any>;
  browserShortcut(event: KeyboardEvent): boolean;
};
declare var WaffleSI: WaffleGen<"WaffleSI">; // app/si.js
declare var WaffleSignals: WaffleGen<"WaffleSignals">; // app/signals.js
declare var WaffleSignalsPanel: WaffleGen<"WaffleSignalsPanel">; // app/signals-panel.js
declare var WaffleSimMenu: WaffleGen<"WaffleSimMenu">; // app/sim-menu.js
declare var WaffleSketchShapes: WaffleGen<"WaffleSketchShapes">; // app/sketch-shapes.js
declare var WaffleSourceCopy: WaffleGen<"WaffleSourceCopy">; // app/source-copy.js
declare var WaffleSourceFile: WaffleGen<"WaffleSourceFile">; // app/source-file.js
declare var WaffleSourceHistory: WaffleGen<"WaffleSourceHistory">; // app/source-history.js
declare var WaffleSpatial: WaffleGen<"WaffleSpatial">; // app/spatial.js
declare var WaffleSplitFollow: WaffleGen<"WaffleSplitFollow">; // app/split-follow.js
declare var WaffleSplitTabs: WaffleGen<"WaffleSplitTabs">; // app/split-tabs.js
declare var WaffleStackup: WaffleGen<"WaffleStackup">; // app/stackup.js
declare var WaffleStackupMaterials: WaffleGen<"WaffleStackupMaterials">; // app/packages/pcb-stackup/stackup-materials.js
declare var WaffleStarterLibrary: WaffleGen<"WaffleStarterLibrary">; // app/starter-library.js
declare var WaffleStartPage: WaffleGen<"WaffleStartPage">; // app/start-page.js
declare var WaffleSTEP: WaffleGen<"WaffleSTEP">; // app/step-export.js
declare var WaffleSTEPImport: WaffleGen<"WaffleSTEPImport">; // app/step-import.js
declare var WaffleSTEPJobs: WaffleGen<"WaffleSTEPJobs">; // app/step-jobs.js
declare var WafflePartModels: WaffleGen<"WafflePartModels">; // app/packages/mcad-dxf/part-models.js
declare var WaffleSTEPSolids: WaffleGen<"WaffleSTEPSolids">; // app/packages/mcad-dxf/step-solids.js
declare var WaffleSTEPCurves: WaffleGen<"WaffleSTEPCurves">; // app/packages/mcad-dxf/step-curves.js
declare var WaffleSTEPTriangulation: WaffleGen<"WaffleSTEPTriangulation">; // app/packages/mcad-dxf/step-triangulation.js
declare var WaffleStress: WaffleGen<"WaffleStress">; // app/stress.js
declare var WaffleStrokeFont: WaffleGen<"WaffleStrokeFont">; // app/stroke-font.js
declare var WaffleSupportPlace: WaffleGen<"WaffleSupportPlace">; // app/support-placement.js
declare var WaffleSupportPlaceUI: WaffleGen<"WaffleSupportPlaceUI">; // app/packages/pcb-placement/support-placement-ui.js
declare var WaffleSwap: WaffleGen<"WaffleSwap">; // app/component-swap.js
declare var WaffleSymbolEditor: WaffleGen<"WaffleSymbolEditor">; // app/symbol-editor.js
declare var WaffleSymbols: WaffleGen<"WaffleSymbols">; // app/symbols.js
declare var WaffleSymbolWizard: WaffleGen<"WaffleSymbolWizard">; // app/symbol-wizard.js
declare var WaffleSymbolWizardUI: WaffleGen<"WaffleSymbolWizardUI">; // app/packages/library/symbol-wizard-ui.js
declare var WaffleSyncStatus: WaffleGen<"WaffleSyncStatus">; // app/sync-status.js
declare var WaffleTableData: WaffleGen<"WaffleTableData">; // app/table-data.js
declare var WaffleTableEditor: WaffleGen<"WaffleTableEditor">; // app/table-editor.js
declare var WaffleTableExchange: WaffleGen<"WaffleTableExchange">; // app/table-exchange.js
declare var WaffleTableFormat: WaffleGen<"WaffleTableFormat">; // app/table-format.js
declare var WaffleTableFormulas: WaffleGen<"WaffleTableFormulas">; // app/table-formulas.js
declare var WaffleTableQuery: WaffleGen<"WaffleTableQuery">; // app/table-query.js
declare var WaffleTableVisual: WaffleGen<"WaffleTableVisual">; // app/table-visual.js
declare var WaffleTeardrops: WaffleGen<"WaffleTeardrops">; // app/teardrops.js
declare var WaffleTemplates: WaffleGen<"WaffleTemplates">; // app/templates.js
declare var WaffleTheme: WaffleGen<"WaffleTheme">; // app/theme.js
declare var WaffleThemeEditor: WaffleGen<"WaffleThemeEditor">; // app/theme-editor.js
declare var WaffleThemePicker: WaffleGen<"WaffleThemePicker">; // app/theme-picker.js
declare var WaffleThemes: WaffleGen<"WaffleThemes">; // app/theme-library.js
declare var WaffleEMC: WaffleGen<"WaffleEMC">; // app/packages/emc/emc.js
declare var WaffleEMCView: WaffleGen<"WaffleEMCView">; // app/packages/emc/emc-view.js
declare var WafflePEEC: WaffleGen<"WafflePEEC">; // app/packages/peec/peec.js
declare var WafflePEECView: WaffleGen<"WafflePEECView">; // app/packages/peec/peec-view.js
declare var WaffleThermal: WaffleGen<"WaffleThermal">; // app/thermal.js
declare var WaffleThermalView: WaffleGen<"WaffleThermalView">; // app/thermal-view.js
declare var WaffleTiming: WaffleGen<"WaffleTiming">; // app/timing-vision.js
declare var WaffleToolSurface: WaffleGen<"WaffleToolSurface">; // app/shell/ui/tool-surface.js
declare var WaffleToolWindow: WaffleGen<"WaffleToolWindow">; // app/shell/workbench/tool-window.js
declare var WaffleToast: WaffleGen<"WaffleToast">; // app/nav-common.js
declare var WaffleTopology: WaffleGen<"WaffleTopology">; // app/topology.js
declare var WaffleTouchPrecision: WaffleGen<"WaffleTouchPrecision">;
declare var WaffleTrace: WaffleGen<"WaffleTrace">; // app/kernel/trace/trace.js
declare var WaffleTranslatorAdapters: WaffleGen<"WaffleTranslatorAdapters">; // app/translator-adapters.js
declare var WaffleTranslatorClient: WaffleGen<"WaffleTranslatorClient">; // app/import-worker-client.js
declare var WaffleTranslatorExports: WaffleGen<"WaffleTranslatorExports">; // app/translator-exports.js
declare var WaffleTranslatorManufacturing: WaffleGen<"WaffleTranslatorManufacturing">; // app/translator-manufacturing.js
declare var WaffleTranslatorPrecision: WaffleGen<"WaffleTranslatorPrecision">; // app/translator-precision.js
declare var WaffleTranslatorProvenance: WaffleGen<"WaffleTranslatorProvenance">; // app/translator-provenance.js
declare var WaffleTranslatorRegistry: WaffleGen<"WaffleTranslatorRegistry">; // app/translator-registry.js
declare var WaffleTranslators: WaffleGen<"WaffleTranslators">; // app/translators.js
declare var WaffleTranslatorTable: WaffleGen<"WaffleTranslatorTable">; // app/translator-table.js
declare var WaffleTranslatorWorkerModules: WaffleGen<"WaffleTranslatorWorkerModules">; // app/translator-worker-modules.js
declare var WaffleTutorial: WaffleGen<"WaffleTutorial">; // app/tutorial.js
declare var WaffleFixedJournal: WaffleGen<"WaffleFixedJournal">; // app/kernel/journal/fixed-journal.js
declare var WaffleJournalDiff: WaffleGen<"WaffleJournalDiff">; // app/kernel/journal/journal-diff.js
declare var WaffleJournal: WaffleGen<"WaffleJournal">; // app/kernel/journal/journal.js
declare var WaffleKernelHost: WaffleGen<"WaffleKernelHost">; // app/kernel/trace/kernel-host.js
declare var WaffleUndoStore: WaffleGen<"WaffleUndoStore">; // app/undo-store.js
declare var WaffleTooltip: WaffleGen<"WaffleTooltip">; // app/shell/ui/tooltip.js
declare var WaffleSpatialMotion: WaffleGen<"WaffleSpatialMotion">; // app/shell/ui/spatial-motion.js
declare var WaffleSurfaceMotion: WaffleGen<"WaffleSurfaceMotion">; // app/shell/ui/surface-motion.js
declare var WaffleUI: WaffleGen<"WaffleUI">; // app/shell/ui/dialog.js
declare var WaffleUpdate: WaffleGen<"WaffleUpdate">; // app/update-check.js
declare var WaffleVariants: WaffleGen<"WaffleVariants">; // app/variants.js
declare var WaffleVectorize: WaffleGen<"WaffleVectorize">; // app/vectorize.js
declare var WaffleViaFence: WaffleGen<"WaffleViaFence">; // app/via-fence.js
declare var WaffleViaFenceUI: WaffleGen<"WaffleViaFenceUI">; // app/via-fence-ui.js
declare var WaffleViaStack: WaffleGen<"WaffleViaStack">; // app/viastack.js
declare var WaffleViaStackUI: WaffleGen<"WaffleViaStackUI">; // app/packages/pcb-stackup/viastack-ui.js
declare var WaffleViaStubs: WaffleGen<"WaffleViaStubs">; // app/via-stubs.js
declare var WaffleViewConfig: WaffleGen<"WaffleViewConfig">; // app/view-config.js
declare var WaffleVSCode: WaffleGen<"WaffleVSCode">; // app/vscode-theme.js
declare var WaffleVSKeys: WaffleGen<"WaffleVSKeys">; // app/vscode-keys.js
declare var WaffleWaivers: WaffleGen<"WaffleWaivers">; // app/waivers.js
declare var WaffleWelcome: WaffleGen<"WaffleWelcome">; // app/welcome.js
declare var WaffleWhatsNew: WaffleGen<"WaffleWhatsNew">; // app/whats-new.js
declare var WaffleWidgetCatalogue: WaffleGen<"WaffleWidgetCatalogue">; // app/widget-catalogue.js
declare var WaffleWidgetFallback: WaffleGen<"WaffleWidgetFallback">; // app/widget-fallback.js
declare var WaffleWindowedTable: <T>(
  scroller: HTMLElement,
  tbody: HTMLTableSectionElement,
  columns: () => number,
  paint: (row: HTMLTableRowElement, value: T, index: number) => void,
  options?: {rowHeight?: number; overscan?: number}
) => {refresh(rows?: T[]): void; scrollTo(index: number): void; rows(): T[]; rowHeight(): number; dispose(): void}; // app/windowed-table.js
declare var WaffleWindowsUI: WaffleGen<"WaffleWindowsUI">; // app/shell/project-io-staging/window-commands-ui.js
declare var WaffleWindowWorkspace: WaffleGen<"WaffleWindowWorkspace">; // app/window-workspace.js
declare var WaffleWireEdit: WaffleGen<"WaffleWireEdit">; // app/wire-edit.js
declare var WaffleWorkbench: WaffleGen<"WaffleWorkbench">; // app/workbench.js
declare var WaffleWorkerPool: WaffleGen<"WaffleWorkerPool">; // app/worker-pool.js
declare var WaffleWorkspace: WaffleGen<"WaffleWorkspace">; // app/shell/workbench/workspace.js
declare var WaffleWorkspaceCommands: WaffleGen<"WaffleWorkspaceCommands">; // app/butter-windows.js
declare var WaffleXML: WaffleGen<"WaffleXML">; // app/mcad-xml.js
declare var WaffleXSignals: WaffleGen<"WaffleXSignals">; // app/xsignals.js
declare var WaffleZClearance: WaffleGen<"WaffleZClearance">; // app/z-clearance.js
declare var WaffleZip: WaffleGen<"WaffleZip">; // app/zip.js
declare var WaffleZipDeflate: new (options?: {level?: number; chunkSize?: number}) => {append(data: Uint8Array, onprogress?: (bytes: number) => void): Uint8Array | undefined; flush(): Uint8Array}; // app/shared/encoding-crypto/vendor/zipjs-deflate.js

// ------------------------------------------------------------------ other globals the app uses

/** SheetJS cfb (app/shared/encoding-crypto/vendor/cfb.min.js, loaded with WaffleImport): reads OLE compound files. */
declare var CFB: {
  read(data: Uint8Array | ArrayLike<number> | string, options?: {type?: string}): {
    FullPaths: string[];
    FileIndex: {name: string; type: number; content?: ArrayLike<number> | null; [k: string]: unknown}[];
  };
  [member: string]: any;
};
/** Workers (import-worker.js, diff-worker.js, ...): the "dom" lib has no worker globals. */
declare function importScripts(...urls: string[]): void;
/** Solver workers: function declarations the worker scripts load with importScripts (field-solver.js, pdn.js). */
declare function WaffleFieldSolverServe(scope: any, api: any): void;
declare function WaffleCopperRasterCore(): any;
declare function WaffleSolverServe(scope: any, core: any): void;
declare function WafflePDNCore(cu?: any): any;
/** JavaScriptCore's shell clock (tests under scripts/test-jsc.sh), in seconds. */
declare function preciseTime(): number;

// ------------------------------------------------------------------ DOM refinements
// querySelector("dialog.x") and event targets are typed Element/EventTarget; the code knows
// they are dialogs, buttons or scripts. Optional members keep that working without casts in
// files that cannot carry JSDoc (under strictNullChecks off an optional method is callable).
interface Element {
  close?(returnValue?: string): void;
  showModal?(): void;
  title?: string;
}
interface SVGScriptElement {
  /** document.currentScript is HTMLOrSVGScriptElement; only the HTML one has src. */
  readonly src?: string;
}
