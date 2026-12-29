// The comparison itself, as a job (contributes.jobs in waffle-extension.json): every track end against every land, which
// takes a while on a large board. It runs in a worker of its own, with a Cancel button, and has no API: `tracks` and
// `drops` are the reads that the manifest names, `args` is what main.js passes.
exports.run = function ({tracks: all, drops: graphics, args: {lands, ratio, complete}}, {progress}) {
  const near = (a, b, r) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= r + 1e-6;
  const tracks = all.filter(t => !t.teardrop), drops = graphics.filter(g => g.teardrop === true || String(g.groupId || "").startsWith("teardrop:"));
  const have = new Set(drops.map(d => d.teardropTrack + "|" + d.teardropAnchor)), byId = new Set(tracks.map(t => t.id)), landIds = new Set(lands.map(a => a.id));
  const missing = [], stale = [];
  let ends = 0;
  for (const [n, t] of tracks.entries()) {
    progress({done: n, total: tracks.length, label: "Checking track ends"});
    for (const end of [t.points[0], t.points[t.points.length - 1]]) {
      const land = lands.find(a => a.net === (t.net || "") && near(end, a.at, a.size / 2) && a.size >= t.width * ratio);
      if (!land) continue;
      ends++;
      if (!have.has(t.id + "|" + land.id))
        missing.push({class: "Warning", text: "No teardrop where the " + (t.net || "unnamed") + " track meets " + land.what + " on " + t.layer + ".", objectId: t.id, point: end});
    }
  }
  for (const d of drops) if (!byId.has(d.teardropTrack) || !landIds.has(d.teardropAnchor) && complete)
    stale.push({class: "Warning", text: "Teardrop left behind: its " + (byId.has(d.teardropTrack) ? "pad or via" : "track") + " no longer exists.", objectId: d.id});
  return {ends, missing, stale};
};
