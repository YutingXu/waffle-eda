// Datasheet text search pages losslessly: a limit hit part-way through a page resumes on that page.
import assert from "node:assert/strict";
import {search} from "../../app/packages/datasheets/datasheet-document.mjs";
const PAD = "x".repeat(64) + " ", vp = {width: 600, height: 800, convertToViewportPoint: (x, y) => [x, 800 - y]};
const mockPdf = (numPages, perPage) => ({numPages, async getPage(n) {
  const items = Array.from({length: perPage(n)}, (_, i) => ({str: PAD + "p" + n + "-m" + i + " VREF", transform: [10, 0, 0, 10, 20, 760 - i * 6], width: 80, height: 10, hasEOL: true}));
  return {getViewport: () => vp, cleanup() {}, streamTextContent() { let sent = false;
    return {getReader: () => ({read: async () => sent ? {done: true} : (sent = true, {value: {items}, done: false}), cancel: async () => {}})}; }};
}});
const collect = async (pdf, query, {limit, maxPages}) => {
  const all = []; for (let start = 1, offset = 0, calls = 0; start;) { const r = await search(pdf, {query, start, offset, maxPages, limit});
    assert.ok(r.matches.length <= limit && ++calls < 1000); all.push(...r.matches); start = r.nextPage; offset = r.nextOffset; } return all;
};
const label = m => m.excerpt.match(/p\d+-m\d+/)[0], perPage = n => 17 + (n % 3) * 5, want = [];
for (let n = 1; n <= 5; n++) for (let i = 0; i < perPage(n); i++) want.push("p" + n + "-m" + i);
const pdf5 = mockPdf(5, perPage), pdf3 = mockPdf(3, () => 4);
for (const [limit, maxPages] of [[5, 16], [16, 1], [7, 2], [64, 3], [17, 16], [1, 64]])
  assert.deepEqual((await collect(pdf5, "vref", {limit, maxPages})).map(label), want, `${limit}/${maxPages}`);
const [r, mid, rest, last] = await Promise.all([[1, 0, 4], [1, 0, 3], [1, 3, 3], [3, 2, 64]].map(([start, offset, limit]) => search(pdf3, {query: "VREF", start, offset, limit})));
assert.deepEqual([r.matches.length, r.nextPage, r.nextOffset, mid.nextPage, mid.nextOffset, rest.matches.map(label), rest.nextPage, rest.nextOffset, last.matches.map(label), last.nextPage],
  [4, 2, 0, 1, 3, ["p1-m3", "p2-m0", "p2-m1"], 2, 2, ["p3-m2", "p3-m3"], null]);
await assert.rejects(search(pdf3, {query: "VREF", offset: -1}), /Invalid datasheet search/);
console.log("datasheet search paging: ok");
