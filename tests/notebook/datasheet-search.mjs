// Datasheet text search pages losslessly: a limit hit part-way through a page resumes on that page.
// Run with: node tests/notebook/datasheet-search.mjs
import assert from "node:assert/strict";
import {search} from "../../app/packages/datasheets/datasheet-document.mjs";

// Padding keeps each excerpt (48 characters either side) to one item label.
const PAD = "x".repeat(64) + " ";

// A stand-in PDF.js document. Page n holds `perPage(n)` text items, each one occurrence of "VREF".
function mockPdf(numPages, perPage) {
  const viewport = {width: 600, height: 800, convertToViewportPoint: (x, y) => [x, 800 - y]};
  return {
    numPages,
    async getPage(n) {
      const items = Array.from({length: perPage(n)}, (_, i) => ({
        str: PAD + "p" + n + "-m" + i + " VREF", transform: [10, 0, 0, 10, 20, 760 - i * 6], width: 80, height: 10, hasEOL: true
      }));
      return {
        getViewport: () => viewport,
        streamTextContent() {
          let sent = false;
          return {getReader: () => ({
            read: async () => sent ? {done: true} : (sent = true, {value: {items}, done: false}),
            cancel: async () => {}
          })};
        },
        cleanup() {}
      };
    }
  };
}

async function collect(pdf, query, {limit, maxPages}) {
  const all = [];
  let calls = 0;
  for (let start = 1, offset = 0; start;) {
    const r = await search(pdf, {query, start, offset, maxPages, limit});
    assert.ok(r.matches.length <= limit);
    all.push(...r.matches);
    start = r.nextPage; offset = r.nextOffset;
    assert.ok(++calls < 1000, "search paging did not terminate");
  }
  return all;
}

const label = m => m.excerpt.match(/p\d+-m\d+/)[0];
const expected = (pages, perPage) => {
  const out = [];
  for (let n = 1; n <= pages; n++) for (let i = 0; i < perPage(n); i++) out.push("p" + n + "-m" + i);
  return out;
};

// Several pages each with more matches than one call returns.
{
  const perPage = n => 17 + (n % 3) * 5;
  const pdf = mockPdf(5, perPage), want = expected(5, perPage);
  for (const [limit, maxPages] of [[5, 16], [16, 1], [7, 2], [64, 3], [17, 16], [1, 64]]) {
    const got = (await collect(pdf, "vref", {limit, maxPages})).map(label);
    assert.deepEqual(got, want, "limit " + limit + ", maxPages " + maxPages);
  }
}

// A limit filled exactly at the end of a page moves on to the next page without an offset.
{
  const pdf = mockPdf(3, () => 4);
  const r = await search(pdf, {query: "VREF", start: 1, limit: 4});
  assert.equal(r.matches.length, 4);
  assert.equal(r.nextPage, 2);
  assert.equal(r.nextOffset, 0);
  const mid = await search(pdf, {query: "VREF", start: 1, limit: 3});
  assert.equal(mid.nextPage, 1);
  assert.equal(mid.nextOffset, 3);
  const rest = await search(pdf, {query: "VREF", start: 1, offset: 3, limit: 3});
  assert.deepEqual(rest.matches.map(label), ["p1-m3", "p2-m0", "p2-m1"]);
  assert.equal(rest.nextPage, 2);
  assert.equal(rest.nextOffset, 2);
  const last = await search(pdf, {query: "VREF", start: 3, offset: 2, limit: 64});
  assert.deepEqual(last.matches.map(label), ["p3-m2", "p3-m3"]);
  assert.equal(last.nextPage, null);
  await assert.rejects(search(pdf, {query: "VREF", offset: -1}), /Invalid datasheet search/);
}

console.log("datasheet search paging: ok");
