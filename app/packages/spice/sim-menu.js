"use strict";
// Design › Simulate (lazy). Drives the bundled SPICE Simulation extension (extensions/spice)
// solely through its public commands (spice.show, spice.analysis, spice.run).
globalThis.WaffleSimMenu = (() => {
  const ID = "waffle.spice";
  const ANALYSES = {op: "Operating Point", dc: "DC Sweep", ac: "AC Analysis", tran: "Transient Analysis", noise: "Noise Analysis"};
  const TEXT = {
    disabled: ["SPICE Simulation is turned off.", "Enable the bundled SPICE Simulation extension to run a test bench on this schematic.", "Enable"],
    paused: ["Extensions are paused.", "Simulation runs in the bundled SPICE Simulation extension, and every extension is paused (Tools › Extensions). Resume extensions to simulate.", "Resume Extensions"],
    missing: ["SPICE Simulation is not installed.", "This build does not include the SPICE Simulation extension. Open Tools › Extensions to see what is available.", "Open Extensions…"],
    blocked: ["SPICE Simulation is blocked.", "The SPICE Simulation extension is waiting for your trust. Review it in Tools › Extensions.", "Open Extensions…"]
  };
  let host = null;

  function state(X) {
    if (!X) return "missing";
    if (X.safeMode) return "paused";
    const e = X.list().find(x => x.id === ID);
    return !e ? "missing" : !e.enabled ? "disabled" : e.status === "blocked" ? "blocked" : "ok";
  }
  async function offer(X, why) {
    const [head, body, go] = TEXT[why] || TEXT.missing, C = globalThis.WaffleNavCommon;
    const box = C.el("div", null, "ui-empty sim-empty"), h = C.el("p", head, "sim-empty-head");
    box.append(h, C.el("p", body));
    const r = await globalThis.WaffleShell.dialog({
      title: "Simulate", body: [box], className: "sim-dialog",
      actions: [{label: "Cancel"}, {label: go, primary: true, run: async () => {
        try {
          if (why === "disabled") await X.setEnabled(ID, true);
          else if (why === "paused") X.setSafeMode(false);
          else X.openManager();
        } catch (e) { h.textContent = e.message; return false; }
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
    host.info(label ? "Running " + label.toLowerCase() + "…" : "Opening SPICE Simulation…");
    let X; try { X = await ready(); } catch (e) { host.info(e.message); return; }
    if (!X) { host.info("Simulation not started."); return; }
    try {
      await X.execute("spice.show");
      if (!label) { host.info("SPICE Simulation panel open. Choose an analysis and press Run."); return; }
      await X.execute("spice.analysis", kind);
      const r = await X.execute("spice.run");
      host.info(r?.error ? label + ": " + r.error : label + " done" + (r?.points && kind !== "op" ? " · " + r.points + " points" : "") + (r?.warnings ? " · " + r.warnings + " warning" + (r.warnings === 1 ? "" : "s") : "") + ". Results are in the SPICE Simulation panel.");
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
