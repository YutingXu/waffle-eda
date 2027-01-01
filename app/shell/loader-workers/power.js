"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// WafflePower: is the window on screen, and should work be spent sparingly?
//   WafflePower.visible()        false while the page is hidden (another tab, minimised, the app
//                                hidden) or the host reports the window fully occluded
//   WafflePower.efficient()      Efficiency mode is in effect: Preferences › Energy › Efficiency is
//                                Always, or Automatic while the system saves power (lowPower: macOS Low
//                                Power Mode, Windows energy saver, the Linux Power Saver power mode).
//                                Running on battery alone never turns it on.
//   WafflePower.idle()           !visible() || efficient(): background work that is not needed for
//                                what is on screen should wait (polls back off, previews pause)
//   WafflePower.state()          {visible, hidden, occluded, lowPower, mode, efficient}
//   WafflePower.saver()          the power-saving mode Automatic follows here: "mac", "windows", "linux",
//                                or "" in a browser, which reports none (Automatic then stays off)
//   WafflePower.onChange(fn)     fn(state) after any change; returns off()
//   WafflePower.delay(ms)        an idle debounce: ms, doubled in Efficiency mode
//   WafflePower.frame(cb)        requestAnimationFrame for decorative animation, at most 30 fps in
//                                Efficiency mode (never use it for input-driven redraws)
//   WafflePower.mode() / setMode("auto" | "always" | "off")   key general.efficiency (atrium.prefs)
// Only when and how often work runs changes; results never do. Hosts report what the page cannot see,
// as the "atrium-power" event and globalThis.__wafflePowerState: the macOS app sends {occluded, lowPower}
// (NSWindow occlusion, NSProcessInfo Low Power Mode), the Windows app {lowPower} (energy saver or battery
// saver: GetSystemPowerStatus and the power-saving notifications) and the Linux app {lowPower}
// (GPowerProfileMonitor, power-profiles-daemon's power-saver profile). Whether the computer runs on
// battery is not read: it does not decide anything here.
// <html data-efficient> carries Efficiency mode to CSS (decorative motion off, style.css).
globalThis.WafflePower = (() => {
  const G = globalThis, KEY = "general.efficiency", MODES = Object.freeze(["auto", "always", "off"]), doc = G.document;
  const st = {hidden: doc?.visibilityState === "hidden", occluded: false, lowPower: false};
  const fns = new Set();
  let modeNow = null, prefsVer = -1, pendingMode = null, sig = "";
  const read = () => { const v = WaffleKernelHost.pref(KEY); return MODES.includes(v) ? v : "auto"; };
  const mode = () => {
    const v = WaffleKernelHost.version("prefs");
    if (modeNow === null || prefsVer !== v) {
      prefsVer = v;
      modeNow = pendingMode ?? read();
    }
    return modeNow;
  };
  const efficient = () => { const m = mode(); return m === "always" || (m === "auto" && st.lowPower); };
  const visible = () => !st.hidden && !st.occluded;
  // The app's hosts report a power-saving mode (native/bridge.js defines WaffleHost); a browser reports none.
  const saver = () => {
    if (!G.WaffleHost) return "";
    const p = G.navigator?.platform || G.navigator?.userAgent || "";   // platform first: MacIntel, Win32, Linux x86_64
    return /Mac/i.test(p) ? "mac" : /Win/i.test(p) ? "windows" : "linux";
  };
  const state = () => ({visible: visible(), hidden: st.hidden, occluded: st.occluded, lowPower: st.lowPower, mode: mode(), efficient: efficient()});
  function update() {
    const s = state(), k = JSON.stringify(s);
    if (k === sig) return;
    sig = k;
    doc?.documentElement?.toggleAttribute?.("data-efficient", s.efficient);
    for (const f of [...fns]) { try { f(s); } catch (e) { G.console?.error?.(e); } }
  }
  function host(o) {
    if (!o || typeof o !== "object") return;
    for (const k of ["occluded", "lowPower"]) if (typeof o[k] === "boolean") st[k] = o[k];
    update();
  }
  function setMode(m) {
    modeNow = MODES.includes(m) ? m : "auto";
    prefsVer = WaffleKernelHost.version("prefs");
    const P = WaffleKernelHost.get("prefs");
    if (P && typeof P.set === "function") {
      pendingMode = null;
      WaffleKernelHost.setPref(KEY, modeNow);
    } else {
      pendingMode = modeNow;
    }
    update();
    return modeNow;
  }
  function frame(cb) {
    const raf = G.requestAnimationFrame;
    if (typeof raf !== "function") return setTimeout(() => cb(G.performance?.now?.() ?? Date.now()), 16);
    if (!efficient()) return raf(cb);
    return setTimeout(() => raf(cb), 33 - 17);   // about 30 fps: wait out every other display frame
  }
  if (doc?.addEventListener) {
    doc.addEventListener("visibilitychange", () => { st.hidden = doc.visibilityState === "hidden"; update(); });
    G.addEventListener?.("atrium-power", e => host(e.detail));
    if (G.__wafflePowerState) host(G.__wafflePowerState);
  }
  WaffleKernelHost.onPref(KEY, () => { pendingMode = null; modeNow = null; update(); }, "power-pref-on");
  WaffleKernelHost.when("prefs", P => {
    if (pendingMode !== null && typeof P?.set === "function") {
      const m = pendingMode;
      pendingMode = null;
      WaffleKernelHost.setPref(KEY, m);
    }
    modeNow = null;
    update();
  }, "power-prefs");
  update();
  const api = Object.freeze({key: KEY, modes: MODES, visible, efficient, idle: () => !visible() || efficient(), state, saver, mode, setMode, frame, host,
    delay: ms => efficient() ? ms * 2 : ms,
    onChange(fn) { fns.add(fn); return () => fns.delete(fn); }});
  WaffleKernelHost.provide("power", api);
  return api;
})();
