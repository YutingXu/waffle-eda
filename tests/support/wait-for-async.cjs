"use strict";
// page.waitForFunction takes the promise of an async check as its answer, so it returns at once, whatever the check
// resolves to. This one asks again until the check resolves to something true, and returns that.
module.exports = async (page, check, arg, {timeout = 30000} = {}) => {
  for (const end = Date.now() + timeout;;) {
    const answer = await page.evaluate(check, arg);
    if (answer) return answer;
    if (Date.now() > end) throw Error(`Not true within ${timeout} ms: ${check}`);
    await page.waitForTimeout(50);
  }
};
