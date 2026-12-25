"use strict";
// Waits and measurements a browser suite cannot take from Playwright.

// Waits until `check`, run in the page with `arg`, gives a true value, and returns it. `check` may be async:
// page.waitForFunction takes the promise of an async predicate for a true value and ends at once.
async function waitUntil(page, check, arg, {timeout = 30000} = {}) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error(`Waited ${timeout} ms in vain for ${check}`)), timeout);
  });
  const look = async () => {
    for (;;) {
      const value = await page.evaluate(check, arg);
      if (value) return value;
      await Promise.race([late, new Promise(resolve => setTimeout(resolve, 50))]);
    }
  };
  try { return await Promise.race([late, look()]); } finally { clearTimeout(timer); }
}

// Whether the control takes a touch over 44 px about its centre. A button in a library dialog shows a 28 px face
// inside a taller hit area, so its box is not its touch target.
async function takesTouch(locator) {
  await locator.scrollIntoViewIfNeeded();
  return locator.evaluate(node => {
    const box = node.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2;
    return [-21.9, 21.9].every(edge => node.contains(document.elementFromPoint(x, y + edge)));
  });
}

// Watches a select's platform picker from before the tap that opens it: headless Chrome closes its own picker again
// within 25 ms, sooner than a wait started after the tap can look. The function returned waits until it was open.
async function watchPicker(select) {
  const field = await select.elementHandle();
  await field.evaluate(node => {
    const turns = new MessageChannel();
    turns.port1.onmessage = () => {
      node.pickerSeen ||= node.matches(":open");
      if (node.pickerSeen || !node.isConnected) turns.port1.close(); else turns.port2.postMessage(null);
    };
    node.pickerSeen = false;
    turns.port2.postMessage(null);
  });
  return () => select.page().waitForFunction(node => node.pickerSeen, field, {timeout:2000});
}

module.exports = {waitUntil, takesTouch, watchPicker};
