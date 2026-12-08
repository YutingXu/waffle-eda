// Command-line SPICE runner over WaffleSpice (no editor, no DOM).
//   node extensions/spice/cli.js deck.cir [--csv] [--probe out,in]
//   jsc extensions/spice/expr.js extensions/spice/spice.js extensions/spice/cli.js -- deck.cir [--csv]
(function () {
  const node = typeof process === "object" && process.versions?.node;
  const S = node ? require("./spice.js") : globalThis.WaffleSpice;
  const argv = node ? process.argv.slice(2) : Array.from(globalThis.scriptArgs || globalThis.arguments || []);
  const out = t => (node ? process.stdout.write(t + "\n") : globalThis.print(t));
  const file = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--probe");
  if (!S || !file) return out("usage: cli.js deck.cir [--csv] [--probe net,net]");
  const pi = argv.indexOf("--probe"), probes = pi >= 0 ? String(argv[pi + 1] || "").split(",").filter(Boolean) : null;
  const r = S.simulate(node ? require("node:fs").readFileSync(file, "utf8") : globalThis.readFile(file), undefined, {missing: "skip"});
  if (r.type === "op") return out(JSON.stringify({nodes: r.nodes, currents: r.currents, devices: r.devices, warnings: r.warnings}, null, 1));
  const sigs = probes ? probes.map(p => S.signal(r, p)).filter(Boolean) : r.signals, ac = r.type === "ac";
  if (argv.includes("--csv")) {
    const cols = sigs.flatMap(s => ac ? [S.db(s), S.phase(s)] : [s.re]);
    out([r.xName, ...sigs.flatMap(s => ac ? [s.name + " dB", s.name + " deg"] : [s.name])].join(","));
    r.x.forEach((x, i) => out([x, ...cols.map(c => c[i])].join(",")));
  } else out(JSON.stringify({analysis: r.analysis, x: r.x, signals: Object.fromEntries(sigs.map(s => [s.name, ac ? {db: S.db(s), phase: S.phase(s)} : s.re])), warnings: r.warnings, stats: r.stats}));
})();
