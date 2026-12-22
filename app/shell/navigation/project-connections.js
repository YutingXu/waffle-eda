"use strict";
// Projects panel options, and the non-modal choice shared by schematic edits and frame conversion.
globalThis.WaffleProjectConnections = (() => {
  const name = value => value.charAt(0).toUpperCase() + value.slice(1);
  const descriptions = {
    automatic:"Sheet entries select Hierarchical. Without entries, a port selects Flat. Otherwise connections are Global.",
    global:"Net labels, ports and off-sheet connectors connect by name across sheets. Sheet entries also connect to their child ports.",
    flat:"Ports and off-sheet connectors connect by name across sheets. Net labels stay on their sheet and sheet entries are ignored.",
    hierarchical:"Ports connect to matching entries on their parent sheet symbol. Off-sheet connectors join siblings. Net labels stay on their sheet.",
    "strict-hierarchical":"As Hierarchical, and power ports connect only on their own sheet."
  };
  const H = () => globalThis.WaffleHierarchy, P = () => globalThis.WaffleProjectRules;
  let finishNotice, deciding = false;
  function node(tag, text) { return WaffleNavCommon.el(tag, text); }
  async function open(host) {
    // The setting belongs to the project and draft the dialog was asked for.
    const cmd = WaffleProjectSession.command(host, {document:false}), project = cmd.project;
    try { await host.folderProject?.()?.ensureImportReports?.(); } catch (error) { host.info(error.message); }
    if (!cmd.isCurrent()) return;
    const setting = H().scopeSetting(project);
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (!cmd.isCurrent()) return;
    // One option row per mode: its name, and the sentence that says how it connects.
    const scope = K.radioGroup(H().SCOPES.map(mode => ({value:mode, label:name(mode), detail:descriptions[mode]})),
      {value:setting, label:"Net identifier scope", name:"project-net-scope"});
    const source = H().sourceAutomatic(project) ? node("p", "Altium selected Automatic. This working copy keeps " + name(setting) + " as you edit. Select Automatic to follow future changes.") : null;
    const dialog = globalThis.WaffleShell.dialog({
      title:"Cross-sheet connections", scope:"project",
      body:[source, K.section("Net identifier scope", {quiet:true}, scope), node("p", "Power ports connect globally in every mode except Strict-hierarchical.")],
      actions:[{label:"Cancel", role:"dismiss"}, {label:"Apply", role:"primary", run() {
        const chosen = scope.querySelector("input:checked")?.value;
        if (chosen && chosen !== H().scopeSetting(project) &&
          cmd.edit(() => P().setNetScope(project, chosen), "Change net identifier scope", [{fields:["rules"]}]) === false) return false;
      }}]
    });
    dialog.id = "project-connections-dialog";
  }
  // The strip participates in layout even when the Projects panel is closed. It never takes
  // focus from a placement or consumes a canvas click. A later edit retires its old actions.
  function notice(host, message, actions, ticket, cancelled) {
    finishNotice?.();
    const strip = node("section"), text = node("p", message), buttons = node("div");
    strip.id = "project-scope-notice"; strip.setAttribute("aria-label", "Net identifier scope");
    text.setAttribute("role", "status"); strip.append(text, buttons);
    let closed = false;
    const current = () => host.project() === ticket.project && host.revision() === ticket.revision &&
      (!ticket.step || host.undoSteps().history.at(-1) === ticket.step);
    function close(abandoned = true) {
      if (closed) return;
      closed = true; offChange?.(); offReplace?.(); strip.remove(); finishNotice = null;
      if (abandoned) cancelled?.();
    }
    const offChange = host.on("change", () => {if (!current()) close();});
    const offReplace = host.on("replace", () => close());
    finishNotice = close;
    for (const [title, fn] of actions) {
      const button = node("button", title); button.className = "ui-button"; button.type = "button"; buttons.append(button);
      button.onclick = () => {
        if (!current()) {close(); return;}
        close(false);
        try {fn?.();} catch (e) {host.info(e.message);}
      };
    }
    strip.onkeydown = e => {if (e.key === "Escape") {e.preventDefault(); close(); host.canvas()?.focus();}};
    document.getElementById("workbench").after(strip);
  }
  function review(host, ticket) {
    const {project, revision, step, from, to} = ticket;
    if (!host || host.project() !== project || host.revision() !== revision || host.undoSteps().history.at(-1) !== step) return;
    const action = to === "hierarchical" ? "Adding a sheet entry" : from === "hierarchical" ? "Removing the last sheet entry" :
      to === "flat" ? "Adding a port" : "Removing the last port";
    const message = action + " changes cross-sheet connections: " + name(from) + " → " + name(to) +
      ". Connections stay " + name(from) + " unless you switch before the next edit.";
    notice(host, message, [
      ["Switch", () => {
        // The original rule still exists, with all its metadata. Restoring Automatic
        // amends the originating checkpoint; unrelated settings in the book are retained.
        host.amend(() => {
          project.rules = H().withScope(project.rules, "automatic");
        }, "Switch connection scope", [{fields:["rules"]}]);
      }],
      ["Keep " + name(from), () => host.info("Connections kept " + name(from) + ".")],
      ["Undo edit", () => host.historyGo(-1)]
    ], ticket);
  }
  // touched: what apply changes, for the undo journal; the connection scope it may also set is in the rule book.
  async function convert(host, {from, to, apply, touched, keep = true, switch:canSwitch = true, reason = "", label = "Convert Frame to Sheet"}) {
    const project = host.project(), revision = host.revision(), setting = H().scopeSetting(project);
    if (!P()) await globalThis.WaffleLazy.need("WaffleRules");
    if (host.project() !== project || host.revision() !== revision) return false;
    const changed = from !== to;
    function commit(mode) {
      if (host.project() !== project || host.revision() !== revision) return false;
      let applied = false;
      deciding = true;
      try {
        host.edit(() => {
          if (changed && (mode === from || setting !== "automatic")) P().setNetScope(project, mode);
          apply(mode);
          applied = true;
        }, label, touched && (() => [].concat(typeof touched === "function" ? touched() : touched, {fields:["rules"]})));
      } finally {deciding = false;}
      return applied;
    }
    if (!changed) {
      const applied = commit(to);
      if (applied && (setting === "automatic" || setting === "flat")) {
        const scope = setting === "automatic" ? "Automatic → " + name(to) : name(to);
        notice(host, "Frame converted to a sheet. Connections: " + scope + ". " + descriptions[to],
          [["Dismiss"]], {project, revision:host.revision()});
      }
      return applied;
    }
    const message = "Converting this frame changes cross-sheet connections: " + name(from) + " → " + name(to) + ". " +
      (reason ? reason + " " : "") + "Choose how to connect the new sheet. Another edit cancels this conversion.";
    return new Promise((resolve, reject) => {
      const choose = scope => {try {resolve(commit(scope));} catch (e) {reject(e);}};
      const actions = [];
      if (canSwitch) actions.push(["Switch", () => choose(to)]);
      if (keep) actions.push(["Keep " + name(from), () => choose(from)]);
      actions.push(["Cancel", () => resolve(false)]);
      notice(host, message, actions, {project, revision}, () => resolve(false));
    });
  }
  return {open, review, convert, deciding:() => deciding};
})();
