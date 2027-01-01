"use strict";

// Playwright Core for browser suites, with the host state a suite does not set itself pinned, so a
// suite passes or fails the same way on every machine. Require this instead of "playwright-core";
// when Playwright is missing, the require throws the same error, so a suite's SKIP still works.
//
// Pinned for every context and page made from a pinned browser, unless the suite passes its own value:
//  - locale en-US and time zone UTC. Without them Chromium follows the host's language settings
//    (en-GB on one Mac, en-US in CI) and the TZ environment variable.
//  - mains power: navigator.getBattery reports a charging battery. On a laptop running on battery,
//    Automatic Efficiency mode (app/shell/loader-workers/power.js) otherwise sets <html data-efficient> and turns
//    motion, coasting and decorative transitions off. A suite that covers battery or Efficiency mode
//    sets general.efficiency, or redefines navigator.getBattery in its own init script (it runs later).
// Playwright already pins the colour scheme (light), reduced motion (no-preference), forced colours
// (none), the viewport (1280 x 720) and the device scale factor (1), whatever the host's settings.
//  - packed rows guarded (packed-mirror.cjs): a bundled worker that holds a board packed refuses a
//    whole-row expression on a row. Workers served as files get the same from browser-app-server.cjs.
//  - a script run in a page ends within EVALUATE_LIMIT seconds. Playwright limits every other wait, but not this one: a
//    promise of the page that never settles left a suite with no word until its runner's own limit.
//  - a reload stays in its process. Chrome otherwise loads the page again in a new one, at times before what the old one
//    stored has arrived there: the page then found localStorage empty or as it was (one reload of the app in twenty).
const playwright = require("playwright-core");
const fs = require("node:fs"), path = require("node:path");
const {prelude} = require("./packed-mirror.cjs");

const DEFAULTS = Object.freeze({locale: "en-US", timezoneId: "UTC"});
const EVALUATE_LIMIT = 180;
const PINNED = Symbol.for("waffle.tests.pinnedHost");

function mainsPower() {
  try {
    const battery = {charging: true, level: 1, chargingTime: 0, dischargingTime: Infinity,
      onchargingchange: null, onlevelchange: null, onchargingtimechange: null, ondischargingtimechange: null,
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
    Object.defineProperty(Navigator.prototype, "getBattery", {configurable: true, writable: true, value: function getBattery() { return Promise.resolve(battery); }});
  } catch { /* not a window */ }
}

function guardWorkers(prelude) {
  const holds = parts => typeof parts?.[0] === "string" && parts[0].includes("globalThis.WafflePackedBoard = (");
  globalThis.Blob = new Proxy(Blob, {construct: (target, [parts, ...rest], self) => Reflect.construct(target, [holds(parts) ? [prelude, ...parts] : parts, ...rest], self)});
}

function contextOptions(options) {
  const result = {...(options || {})};
  for (const [key, value] of Object.entries(DEFAULTS)) if (result[key] === undefined) result[key] = value;
  return result;
}

// Page.evaluate runs through its main frame's.
function limitEvaluate(page) {
  const frame = Object.getPrototypeOf(page.mainFrame());
  if (Object.hasOwn(frame, PINNED)) return;
  frame[PINNED] = true;
  for (const name of ["evaluate", "evaluateHandle"]) {
    const run = frame[name];
    frame[name] = function (script, ...rest) {
      const late = Error("The script given to " + name + "() did not end within " + EVALUATE_LIMIT + " s: " + String(script).replace(/\s+/g, " ").slice(0, 200));
      let timer;
      return Promise.race([run.call(this, script, ...rest), new Promise((_, reject) => { timer = setTimeout(reject, EVALUATE_LIMIT * 1000, late); })])
        .finally(() => clearTimeout(timer));
    };
  }
}

function pinContext(context) {
  if (!context || context[PINNED]) return context;
  context.pages().forEach(limitEvaluate); context.on("page", limitEvaluate);   // (a persistent context has its first page)
  context[PINNED] = Promise.all([context.addInitScript(mainsPower), context.addInitScript(guardWorkers, prelude)]);
  return context;
}

async function pinnedContext(context) {
  pinContext(context);
  await context[PINNED];
  return context;
}

// Make every later browser.newContext and browser.newPage pinned. Returns the browser.
function pin(browser) {
  if (!browser || browser[PINNED]) return browser;
  browser[PINNED] = true;
  const newContext = browser.newContext.bind(browser);
  // Browser.newPage calls this.newContext, so pages made directly are pinned as well.
  browser.newContext = async (options, ...rest) => pinnedContext(await newContext(contextOptions(options), ...rest));
  return browser;
}

// Chrome reads only the last --disable-features, so this one repeats Playwright's own.
const RELOAD_FEATURES = ["ProactivelySwapBrowsingInstance", "RenderDocument"];
let playwrightFeatures = null;
function sameProcess(options = {}) {
  if (!playwrightFeatures) {
    const bundle = fs.readFileSync(path.join(path.dirname(require.resolve("playwright-core/package.json")), "lib/coreBundle.js"), "utf8");
    playwrightFeatures = [...(/\bdisabledFeatures = \[([^\]]*)\]/.exec(bundle)?.[1] || "").matchAll(/^\s*"(\w+)"/gm)].map(m => m[1]);
    if (!playwrightFeatures.includes("ThirdPartyStoragePartitioning")) throw Error("tests/support/playwright.cjs no longer finds the features that Playwright switches off.");
  }
  const flag = "--disable-features=", args = options.args || [], own = args.filter(a => a.startsWith(flag)).flatMap(a => a.slice(flag.length).split(","));
  return {...options, args: [...args.filter(a => !a.startsWith(flag)), flag + [...new Set([...playwrightFeatures, ...own, ...RELOAD_FEATURES])]]};
}

function pinType(type) {
  if (!type || type[PINNED]) return type;
  type[PINNED] = true;
  const launch = type.launch.bind(type), persistent = type.launchPersistentContext?.bind(type);
  type.launch = async (options, ...rest) => pin(await launch(sameProcess(options), ...rest));
  if (persistent) type.launchPersistentContext = async (dir, options, ...rest) =>
    pinnedContext(await persistent(dir, contextOptions(sameProcess(options)), ...rest));
  return type;
}

pinType(playwright.chromium);

module.exports = {...playwright, chromium: playwright.chromium, pin, contextOptions, DEFAULTS};
