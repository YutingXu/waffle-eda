"use strict";
// WafflePower: visibility, occlusion, lowPower, Efficiency mode, fresh load, saver(), frame(), motion & collab-lock.
const {assert, load, withGlobals} = require("../support/kernel-test.cjs");
const docL = {}, winL = {}, attrs = new Set(), store = new Map(); let batteryAsked = 0;
globalThis.localStorage = {getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)};
globalThis.document = {visibilityState: "visible", addEventListener: (t, f) => (docL[t] ||= []).push(f),
  documentElement: {toggleAttribute: (k, on) => { if (on) attrs.add(k); else attrs.delete(k); }, getAttribute: () => null}};
globalThis.addEventListener = (t, f) => (winL[t] ||= []).push(f);
const fire = (list, t, e) => (list[t] || []).forEach(f => f(e));
Object.defineProperty(globalThis, "navigator", {value: {platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)",
  getBattery: () => (batteryAsked++, Promise.resolve({charging: false, addEventListener() {}}))}, configurable: true, writable: true});
load("theme", "power"); const P = WafflePower;

assert.deepEqual([P.visible(), P.efficient(), batteryAsked, "battery" in P.state(), P.saver(), P.mode(), P.idle(), P.delay(150), attrs.has("data-efficient")],
  [true, false, 0, false, "", "auto", false, 150, false]);
const seen = [], off = P.onChange(s => seen.push(s));
document.visibilityState = "hidden"; fire(docL, "visibilitychange"); assert.deepEqual([P.visible(), P.idle(), seen.at(-1).hidden], [false, true, true]);
document.visibilityState = "visible"; fire(docL, "visibilitychange");
fire(winL, "atrium-power", {detail: {occluded: true, lowPower: false}}); assert.deepEqual([P.visible(), P.efficient()], [false, false]);
fire(winL, "atrium-power", {detail: {occluded: false}}); assert.equal(P.visible(), true);
let n = seen.length;
for (const [detail, eff, dly, dSeen] of [[{battery: true}, false, 150, 0], [{lowPower: true}, true, 300, 1], [{lowPower: true}, true, 300, 1],
  [{lowPower: true, battery: true}, true, 300, 1], [{lowPower: false, battery: true}, false, 150, 2], [{lowPower: false}, false, 150, 2]]) {
  fire(winL, "atrium-power", {detail}); assert.deepEqual([P.efficient(), attrs.has("data-efficient"), P.delay(150), seen.length - n], [eff, eff, dly, dSeen]);
}
assert.deepEqual([[...P.modes], P.key, P.setMode("always"), P.efficient(), JSON.parse(store.get("atrium.prefs")).values["general.efficiency"]],
  [["auto", "always", "off"], "general.efficiency", "always", true, "always"]);
fire(winL, "atrium-power", {detail: {battery: true}}); assert.equal(P.efficient(), true);
fire(winL, "atrium-power", {detail: {lowPower: true}}); assert.deepEqual([P.setMode("off"), P.efficient(), P.setMode("nonsense"), P.efficient()], ["off", false, "auto", true]);
fire(winL, "atrium-power", {detail: {lowPower: false}}); assert.equal(P.efficient(), false);
off(); const m = seen.length; P.setMode("always"); assert.equal(seen.length, m);
const powerPath = require.resolve("../../app/shell/loader-workers/power.js"), asked = batteryAsked; P.setMode("auto");
for (const [pre, want] of [[{lowPower: true}, true], [{lowPower: true, battery: true}, true], [{lowPower: false, battery: true}, false], [{lowPower: false}, false], [undefined, false]]) {
  const eff = withGlobals({WafflePower: P, __wafflePowerState: pre}, () => { delete require.cache[powerPath]; require(powerPath); return globalThis.WafflePower.efficient(); });
  globalThis.WaffleKernelHost?.provide?.("power", P); assert.equal(eff, want);
}
assert.equal(batteryAsked, asked);
for (const [host, nav, want] of [
  [true, {platform: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15"}, "mac"],
  [true, {platform: "", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0"}, "windows"],
  [true, {platform: "", userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"}, "linux"],
  [true, {platform: "Linux x86_64", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15"}, "linux"],
  [true, {platform: "Win32", userAgent: ""}, "windows"], [false, {platform: "Win32", userAgent: "Windows"}, ""]])
  assert.equal(withGlobals({navigator: nav, WaffleHost: host ? {} : undefined}, () => P.saver()), want);
const raf = [], timers = [], st = globalThis.setTimeout;
withGlobals({requestAnimationFrame: f => (raf.push(f), raf.length), setTimeout: (f, ms) => (timers.push(ms), st(f, 0))}, () => {
  P.setMode("off"); P.frame(() => {}); assert.deepEqual([raf.length, timers.length], [1, 0]);
  P.setMode("always"); P.frame(() => {}); assert.deepEqual([raf.length, timers], [1, [16]]);
});
load("editor-motion"); P.setMode("always"); assert.equal(WaffleMotion.level(), "off"); P.setMode("off"); assert.equal(WaffleMotion.level(), "full");
require("../support/async-suite.cjs")(async () => {
  load("collab-lock"); const delays = []; let t = 1e6;
  const host = {list: async () => ({session: "me", machine: "m", now: t, locks: [], project: {size: 1, modified: 1, inode: 1}}),
    write: async () => ({written: true}), remove: async () => ({removed: true})};
  const mgr = await withGlobals({setTimeout: (f, ms) => (delays.push(ms), 1), clearTimeout: () => {}}, async () => {
    P.setMode("off"); const mr = WaffleCollabLock.create({host, now: () => t, name: () => "Me", open: () => [], docName: () => "", changed: () => false, current: () => null});
    await mr.start(); await new Promise(r => st(r, 0)); assert.ok(delays.length === 1 && delays[0] <= WaffleCollabLock.constants.HEARTBEAT); return mr;
  });
  await mgr.stop(); globalThis.__powerTestDone = true; console.log("power ok");
});
