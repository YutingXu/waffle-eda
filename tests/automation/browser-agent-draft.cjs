"use strict";
// The agent's draft of the demo project in the page and its worker, with every tool: the work that agent-draft.cjs does in Node.
// Run: node tests/automation/browser-agent-draft.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs"), scenario = require("../support/agent-draft-scenario.cjs");

module.exports = async function agentDraft(browser) {
  const page = await S.editor(browser);
  try {
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleParts", "WaffleAgentDraft"]);
      await WaffleNavHost.replaceProject(WaffleParts.example(), {force: true, dirty: false});
    });
    const {picture} = await page.evaluate(scenario);
    const [width, height] = await page.evaluate(async data => { const b = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob()); return [b.width, b.height]; }, picture);
    assert.ok(width >= 64 && height >= 64, "the browser opens the picture");
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless: true, channel: "chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
