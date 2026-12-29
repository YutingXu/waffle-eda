"use strict";
const {ok, eq, deq, match, json, load, revRow, revFields} = require("../support/history-test.cjs");
load("model", "parts", "design-query-record", "rules", "altium-rules", "revision-review", "revision-present");
const R = WaffleRevisionReview, P = WaffleRevisionPresent, base = WaffleParts.example(), current = Waffle.clone(base);
const [sheet, board] = current.documents, [oldSheet, oldBoard] = base.documents, find = (d, k) => d.items.find(i => i.kind === k);
const resistor = sheet.items.find(i => i.ref === "R1"); resistor.ref = "R17"; resistor.value = "47 kΩ";
const cap = board.items.find(i => i.ref === "C1"); cap.x -= 1.27; cap.y += .127;
const track = find(board, "track"); find(oldBoard, "track").width = .2; track.width = .25;
const routed = board.items.filter(i => i.kind === "track")[1]; routed.points[0][0] += 1;
const wire = find(sheet, "wire"); wire.points = wire.points.map(([x, y]) => [x + 1, y - 2]);
const changedVia = find(board, "via"); changedVia.net = "";
delete oldBoard.items.find(i => i.id === changedVia.id).fromLayer; changedVia.fromLayer = "Top"; changedVia.toLayer = "Bottom";
const drillVia = board.items.filter(i => i.kind === "via")[1]; delete oldBoard.items.find(i => i.id === drillVia.id).drill; drillVia.drill = .381;
const removed = oldSheet.items.find(i => i.ref === "J1"); sheet.items = sheet.items.filter(i => i.id !== removed.id);
const newVia = {kind: "via", id: "new-via", x: 2, y: -1.6, net: "CLK", diameter: .62, drill: .3, layer: "Multi"}; board.items.push(newVia);
base.rules = Waffle.clone(WaffleProjectRules.book(base)); current.rules = Waffle.clone(base.rules); current.rules.list.find(r => r.type === "clearance").gap = .3;
current.rules.list.push({...Waffle.clone(current.rules.list.find(r => r.type === "width")), id: "width-clk", name: "Width_CLK",
  scope: WaffleDesignQueryRecord.selector("net", "CLK"), min: .36, preferred: .36, max: .36});
const raw = "RULEKIND=Width|NAME=Power width|UNIQUEID=R100|MINLIMIT=10mil"; oldBoard.sourceRules = [raw]; board.sourceRules = [raw.replace("10mil", "12mil")];
const foot = current.library.find(d => d.id === "std-r"); foot.footprint.pads[0].w += .1;
const ann = sheet.items.find(i => i.kind === "netlabel"); sheet.items = sheet.items.filter(i => i !== ann); board.items.push(ann);
const snapshots = [base, current].map(json), res = R.compare(base, current), show = r => P.row(res, r), item = id => show(revRow(res, id));
deq([item(resistor.id), item(track.id), item(removed.id), item(newVia.id)], [
  {title: "R17", detail: "Designator R1 → R17 · Value 10 kΩ → 47 kΩ", context: sheet.name},
  {title: "VIN track · Top", detail: "Width 0.20 → 0.25 mm", context: board.name},
  {title: "J1", detail: "3-pin header · Input", context: sheet.name},
  {title: "CLK via", detail: "Ø 0.62 mm · Drill 0.30 mm · (2, −1.6) mm", context: board.name}]);
deq([item(cap.id).detail, item(wire.id).detail, item(drillVia.id).detail, item(ann.id).detail, item(foot.id).detail],
  ["Δx −1.27, Δy +0.127 mm", "Δx +1, Δy −2 mm", "Drill Unset → 0.381 mm", "Document " + sheet.name + " → " + board.name, "Footprint · Pad 1 · Width 0.90 → 1.00 mm"]);
match(item(routed.id).detail, /^Start \(.+ → \(.+ mm$/); match(item(changedVia.id).detail, /^Net VDD → No net · Start layer Unset → Top · …$/);
const rule = n => show(res.rows.find(r => r.name === n)); match(rule("Design rules").detail, /Gap 0\.20? → 0\.30?\b/);
ok(revFields(res, res.rows.find(r => r.name === "Design rules")).some(f => f.label.endsWith("Scope · Source") && f.before === "Absent" && f.after === 'object where net.name = "CLK"'));
deq([rule("Power width").detail, [base, current].map(json)], ["Minimum width 10 → 12 mil", snapshots]);
const other = Waffle.clone(base), tiny = find(other.documents[1], "track"), tinyVia = find(other.documents[1], "via");
tiny.width += 1e-9; tinyVia.x -= 1e-7; find(other.documents[0], "wire").points.push([2, 2]); other.documents[1].items.reverse();
const fine = R.compare(base, other), sum = id => P.row(fine, revRow(fine, id)).detail;
eq(sum(tiny.id), "Width 0.20 → 0.200000001 mm"); match(sum(tinyVia.id), /Δx −1(?:\.0+)?e-7, Δy 0 mm/);
match(sum(find(other.documents[0], "wire").id), /^Vertices \d+ → \d+$/); match(P.row(fine, fine.rows.find(r => r.name === "Drawing order")).detail, /^\d+ positions reordered$/);
const long = Waffle.clone(base), prevT = long.documents[0].items.find(i => i.kind === "netlabel"), next = Waffle.clone(long);
prevT.text = "power".repeat(12) + "_A_" + "sense".repeat(12); next.documents[0].items.find(i => i.id === prevT.id).text = prevT.text.replace("_A_", "_B_");
const lr = R.compare(long, next); match(P.row(lr, lr.rows[0]).detail, /_A_.* → .*_B_/); console.log("PASS revision present");
