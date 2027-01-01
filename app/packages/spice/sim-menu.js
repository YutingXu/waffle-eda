"use strict";
// Design › Simulate (lazy). Drives the bundled SPICE simulation extension (extensions/spice)
// solely through its public commands (spice.show, spice.analysis, spice.run).
globalThis.WaffleSimMenu = (() => {
  const ID = "waffle.spice";
  const ANALYSES = {op: "Operating point", dc: "DC sweep", ac: "AC analysis", tran: "Transient analysis", noise: "Noise analysis"};
  // Per state: the title (a question when the answer turns simulation on, else the situation), the sentence, the action.
  const TEXT = {
    disabled: ["Enable SPICE simulation?", "Enable the bundled SPICE simulation extension to run a test bench on this schematic.", "Enable"],
    paused: ["Resume extensions to simulate?", "Simulation runs in the bundled SPICE simulation extension, and every extension is paused (Tools › Extensions). Resume extensions to simulate.", "Resume extensions"],
    missing: ["SPICE simulation is not installed", "This build does not include the SPICE simulation extension. Open Tools › Extensions to see what is available.", "Open extensions…"],
    blocked: ["SPICE simulation is blocked", "The SPICE simulation extension is waiting for your trust. Review it in Tools › Extensions.", "Open extensions…"]
  };
  let host = null;

  function state(X) {
    if (!X) return "missing";
    if (X.safeMode) return "paused";
    const e = X.list().find(x => x.id === ID);
    return !e ? "missing" : !e.enabled ? "disabled" : e.status === "blocked" ? "blocked" : "ok";
  }
  async function offer(X, why) {
    const [title, body, go] = TEXT[why] || TEXT.missing;
    const r = await globalThis.WaffleShell.dialog({
      title, body: [globalThis.WaffleNavCommon.el("p", body)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: go, role: "primary", run: async d => {
        try {
          if (why === "disabled") await X.setEnabled(ID, true);
          else if (why === "paused") X.setSafeMode(false);
          else X.openManager();
        } catch (e) { d.update({status: globalThis.WaffleUI.statusLine(e.message, {tone: "danger"})}); return false; }
        return true;
      }}]
    }).done;
    return r === go && (why === "disabled" || why === "paused") && state(X) === "ok";
  }
  async function ready() {
    if (!globalThis.WaffleExtensions && globalThis.WaffleLazy) await WaffleLazy.need("WaffleExtensions");
    const X = globalThis.WaffleExtensions, why = state(X);
    return why === "ok" ? X : (await offer(X, why) ? X : null);
  }
  async function simulate(kind) {
    const label = kind ? ANALYSES[kind] : null;
    if (kind && !label) { host.info("Unknown analysis " + kind + "."); return; }
    host.info(label ? "Running " + label.replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase()) + "…" : "Opening SPICE simulation…");
    // At once when it can: the panel then knows whether the keyboard has moved since the command (watchFocus).
    let X = globalThis.WaffleExtensions; try { if (state(X) !== "ok") X = await ready(); } catch (e) { host.info(e.message); return; }
    if (!X) { host.info("Simulation not started."); return; }
    try {
      await X.execute("spice.show");
      if (!label) { host.info("SPICE simulation panel open. Choose an analysis and press Run."); return; }
      await X.execute("spice.analysis", kind);
      const r = await X.execute("spice.run");
      host.info(r?.error ? label + ": " + r.error : label + " done" + (r?.points && kind !== "op" ? " · " + WaffleI18n.plural(r.points, "point") : "") + (r?.warnings ? " · " + r.warnings + " warning" + (r.warnings === 1 ? "" : "s") : "") + ". Results are in the SPICE simulation panel.");
    } catch (e) { host.info(e.message); }
  }
  globalThis.WaffleNavCommon?.ready(h => {
    host = h;
    host.registerAction("simulate", () => simulate(null));
    // One literal name per analysis: scripts/headless-inventory.py reads the actions from the source.
    host.registerAction("simulate-op", () => simulate("op"));
    host.registerAction("simulate-dc", () => simulate("dc"));
    host.registerAction("simulate-ac", () => simulate("ac"));
    host.registerAction("simulate-tran", () => simulate("tran"));
    host.registerAction("simulate-noise", () => simulate("noise"));
  });
  return Object.freeze({state, simulate, ANALYSES});
})();
