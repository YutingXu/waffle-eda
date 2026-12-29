"use strict";
// Help › What's new: recent features, each with where to find it; a row with a command runs it.
// Lazy (index.html registers it for the "whats-new" action); the start page's Learn list links here.
globalThis.WaffleWhatsNew = (() => {
  // [title, what it does, where, action]
  const ITEMS = [
    ["Links to Waffle", "Copy a waffle:// link to any saved object and paste it into a note, a commit message or a chat. Opening the link brings you back to that object.", "Properties › Links", null],
    ["Design query", "Search across schematics and boards with typed physical units, save smart groups, and preview rule scopes.", "Window › Panels › Query", "design-query-panel"],
    ["Context menus for every object", "Right-click a component, track, via, pour, room or DRC marker for its own commands; right-click empty canvas to place or change the view.", "Right-click", null, "context-menu"],
    ["Signal integrity", "Impedance, reflections and crosstalk estimates for the selected nets, from the layer stack.", "Tools › Signal integrity", "si-analysis"],
    ["Component stress", "Voltage, current and power derating of each part against its ratings.", "Tools › Component stress…", "component-stress"],
    ["Timing vision", "Colours constrained tracks short, OK or long while you route and tune.", "View › Overlays", "timing-vision"],
    ["Constraint manager", "One grid for net, pair and class constraints, with templates.", "Design › Constraint manager…", "constraints"],
    ["Rooms and component classes", "Group parts into classes and rooms; move, fit and copy room formats.", "Design › Rooms, Design › Component classes…", "component-classes"],
    ["Dynamic connector", "A connector symbol whose pin count you set when you place it.", "Place › Dynamic connector", "dynamic-connector"],
    ["Live pours", "Pours repour in the background as you edit.", "Tools › Polygon pours", "pour-live"],
    ["Via stitching and fencing", "Fence tracks, stitch board edges and areas, add return-path vias.", "Tools › Via stitching", "fence-selected"],
    ["3D layout", "Orbit the board in 3D. Switch between planning, 2D and 3D from the View menu.", "View › 3D layout mode", "view-3d"],
    ["Quick search", "Every command, document, setting and object in one search box.", "View › Quick search…", "search"]
  ];
  async function open(host) {
    const NC = globalThis.WaffleNavCommon, S = globalThis.WaffleShell, el = NC.el, KM = globalThis.WaffleKeymap, kind = host?.doc?.()?.kind || "pcb";
    if (!S?.dialog) {host?.info?.("What's new: " + ITEMS.map(i => i[0]).join(", ")); return null;}
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    const rows = ITEMS.map(([title, text, where, action, shortcut = action]) => {
      // A row that runs its command closes this dialog first; the others only say where to find the feature.
      const row = K.row({title, detail:text, role:"listitem", run:action && host ? () => {
        const current = WaffleProjectSession.capture(host, {document:true});
        row.closest("dialog")?.close();
        setTimeout(() => { if (current()) host.act(action); }, 0);
      } : null});
      const hint = shortcut && KM?.hintKey?.(shortcut, kind), path = el("span", where, "ui-row-detail whats-new-where");
      if (hint) path.append(" ", WaffleShortcut.render(hint, {variant:"inline-keycap"}));
      row.querySelector(".ui-row-text").append(path);
      if (action) { row.classList.add("whats-new-go"); row.title = "Open " + title; }
      return row;
    });
    const list = K.list(rows, {role:"list", label:"Recent features"});
    list.classList.add("whats-new-list");
    return S.dialog({scope:"app", title:"What’s new", frame:"banded", className:"whats-new", body:[
      el("p", "Recent features and where to find them. Every command is also in Quick search."), list], actions:[
      {label:"Shortcut reference", role:"utility", run:() => {host?.act?.("shortcuts");}},
      {label:"Close", role:"primary"}]});
  }
  globalThis.WaffleNavCommon?.ready?.(host => host.registerAction("whats-new", () => open(host)));
  return Object.freeze({ITEMS, open});
})();
