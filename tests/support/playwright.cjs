"use strict";

// Playwright Core for browser suites, with the host state a suite does not set itself pinned, so a
// suite passes or fails the same way on every machine. Require this instead of "playwright-core";
// when Playwright is missing, the require throws the same error, so a suite's SKIP still works.
//
// Pinned for every context and page made from a pinned browser, unless the suite passes its own value:
//  - locale en-US and time zone UTC. Without them Chromium follows the host's language settings
//    (en-GB on one Mac, en-US in CI) and the TZ environment variable.
//  - mains power: navigator.getBattery reports a charging battery. On a laptop running on battery,
//    Automatic Efficiency mode (app/kernel/runtime/power.js) otherwise sets <html data-efficient> and turns
//    motion, coasting and decorative transitions off. A suite that covers battery or Efficiency mode
//    sets general.efficiency, or redefines navigator.getBattery in its own init script (it runs later).
//  - a page opened from disk may read its own files (--allow-file-access-from-files), so that its workers start. In the
//    desktop hosts they do; without it Chromium refuses their importScripts, and the page says that its services stopped.
// Playwright already pins the colour scheme (light), reduced motion (no-preference), forced colours
// (none), the viewport (1280 x 720) and the device scale factor (1), whatever the host's settings.
//  - packed rows guarded (packed-mirror.cjs): a bundled worker that holds a board packed refuses a
//    whole-row expression on a row. Workers served as files get the same from browser-app-server.cjs.
const playwright = require("playwright-core");
const {prelude} = require("./packed-mirror.cjs");

const DEFAULTS = Object.freeze({locale: "en-US", timezoneId: "UTC"});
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

const FILES = "--allow-file-access-from-files";
const launchOptions = (options = {}) => ({...options, args: [...new Set([...(options.args || []), FILES])]});

function pinContext(context) {
  if (!context || context[PINNED]) return context;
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

function pinType(type) {
  if (!type || type[PINNED]) return type;
  type[PINNED] = true;
  const launch = type.launch.bind(type), persistent = type.launchPersistentContext?.bind(type);
  type.launch = async (options, ...rest) => pin(await launch(launchOptions(options), ...rest));
  if (persistent) type.launchPersistentContext = async (dir, options, ...rest) =>
    pinnedContext(await persistent(dir, launchOptions(contextOptions(options)), ...rest));
  return type;
}

pinType(playwright.chromium);

module.exports = {...playwright, chromium: playwright.chromium, pin, contextOptions, DEFAULTS};
