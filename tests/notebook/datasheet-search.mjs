// Datasheet text search pages losslessly: a limit hit part-way through a page resumes on that page.
import assert from "node:assert/strict";
import {pageText, search} from "../../app/packages/datasheets/datasheet-document.mjs";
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
const base = mockPdf(1, () => 0), setAs = items => ({...base, async getPage(n) { const p = await base.getPage(n); return {...p, streamTextContent() { let sent = false; return {getReader: () => ({read: async () => sent ? {done: true} : (sent = true, {value: {items}, done: false}), cancel: async () => {}})}; }}; }});
// A word that the PDF sets in pieces is one word, in the text and in what is found; a hyphen, a space and a broken line are alike.
{
  const run = (str, x, y, more) => ({str, transform: [10, 0, 0, 10, x, y], width: str.length * 5, height: 10, ...more});
  const items = [run("Ampli", 20, 760), run("fi", 45, 760), run("er", 55, 760), run(" ", 65, 760), run("in", 70, 760, {hasEOL: true}), run("common-", 20, 740, {hasEOL: true}), run("mode", 20, 720), run("I", 60, 720), run("Q", 66, 718)];
  const pdf = setAs(items);
  assert.deepEqual((await pageText(pdf, 1)).fields.map(f => f.text), ["Amplifier", "in", "common-", "mode", "I", "Q"]);
  for (const [query, count] of [["amplifier", 1], ["AMPLIFIER IN", 1], ["common mode", 1], ["common\u2011mode", 1], ["commonmode", 1], ["modest", 0], ["(", 0], ["-", 1]])
    assert.equal((await search(pdf, {query})).matches.length, count, query);
}
// A sign and what it stands for are alike in the page and in the question, and what is marked is the sign as it stands there.
{
  const line = "HotRod™ at 20 A/mm² of 10 µF ﬁlm", pdf = setAs([{str: line, transform: [10, 0, 0, 10, 0, 760], width: 600, height: 10, hasEOL: true}]);
  for (const [query, at] of [["A/mm²", 14], ["a/mm2", 14], ["HotRod™", 0], ["HotRodTM", 0], ["10 μF", 23], ["film", 29], ["ﬁlm", 29], ["of", 20]]) {
    const {matches} = await search(pdf, {query}), length = at === 0 ? 7 : at === 29 ? 3 : query.length;
    assert.deepEqual(matches.map(m => [m.rects[0][0], m.rects[0][2]]), [[at, at + length].map(n => Math.round(n / line.length * 1e6))], query);
    assert.ok(matches[0].excerpt.includes(line.slice(at, at + length)), query);
  }
}
console.log("datasheet search: ok");
