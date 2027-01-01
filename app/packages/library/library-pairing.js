"use strict";
// Ordered pin-to-pad set difference for library import, health, validation and the symbol wizard.
// The comparison keeps the designators the caller already collected: case stays as written, and a
// repeated entry stays repeated. A blank pad is left out of noPin, which is what validation and the
// wizard already did; import and health pass lists that have already dropped blanks. pinsOf and
// padsOf are the shared import collectors (unique, case kept, blanks and thermal vias omitted).
//
//   pinsOf(def) / padsOf(footprint) -> designators in first-seen order
//   difference(pins, pads)          -> {noPad, noPin}
//   mismatches({noPad, noPin})      -> the difference in words: ["Pin 3 has no pad", "Pads 7, 9 and 11 have no pin"]
//   lands(footprint, {openings})    -> one text for footprints with the same pads: number, place, land on each layer,
//                                      hole, and unless openings is false their own solder mask and paste
globalThis.WaffleLibraryPairing = (() => {
  const pinsOf = def => [...new Set((def.symbol?.pins || []).map(p => String(p.number)).filter(Boolean))];
  const padsOf = fp => [...new Set((fp?.pads || []).filter(p => !p.thermalVia).map(p => String(p.number ?? "")).filter(Boolean))];
  function difference(pins, pads, pinMap) {
    const pinList = [...pins], padList = [...pads], padSet = new Set(padList);
    if (!pinMap || typeof pinMap !== "object") {
      const pinSet = new Set(pinList);
      return {noPad: pinList.filter(n => !padSet.has(n)), noPin: padList.filter(n => n && !pinSet.has(n))};
    }
    const padsFor = pin => {
      const k = String(pin ?? "");
      if (!k || !Object.hasOwn(pinMap, k)) return [k];
      const m = pinMap[k];
      return Array.isArray(m) ? m.map(x => String(x ?? "")).filter(Boolean) : m != null && m !== "" ? [String(m)] : [];
    };
    const covered = new Set(pinList.flatMap(padsFor));
    return {
      noPad: pinList.filter(n => { const t = padsFor(n); return t.length > 0 && !t.every(p => padSet.has(p)); }),
      noPin: padList.filter(n => n && !covered.has(n))
    };
  }
  const lacking = (what, numbers, lacks) => {
    const all = [...numbers].sort((a, b) => a.localeCompare(b, undefined, {numeric: true})), named = all.length > 4 ? [...all.slice(0, 3), (all.length - 3).toLocaleString("en") + " more"] : all;
    return all.length ? [what + (all.length > 1 ? "s " + named.slice(0, -1).join(", ") + " and " + named.at(-1) + " have no " : " " + all[0] + " has no ") + lacks] : [];
  };
  const mismatches = ({noPad, noPin}) => [...lacking("Pin", noPad, "pad"), ...lacking("Pad", noPin, "pin")];
  // To 1 µm. The offset keeps the sizes of both units clear of the rounding edge: a turned footprint is a hair off.
  const um = v => Math.round(Number(v || 0) * 1000 + .137);
  // How far a land turns before it lies as it did: half a turn, a quarter for a square one, any turn for a round one, and
  // a whole turn for one off its centre.
  const period = l => l.poly || l.x || l.y ? 360 : um(l.w) !== um(l.h) ? 180 : l.shape === "round" ? 1 : 90;
  const corner = l => l.shape === "roundrect" && Number.isFinite(l.roundrectRadiusRatio) ? um(l.roundrectRadiusRatio) : "";
  const outline = l => [um(l.w), um(l.h), l.shape || "", corner(l), l.poly ? l.poly.map(p => p.map(um)).join(" ") : ""];
  const own = v => Number.isFinite(v) ? um(v) : "";
  const lands = (fp, {openings = true} = {}) => JSON.stringify((fp?.pads || []).map(p => {
    const stack = Object.entries(p.padStack || {}).filter(([, l]) => l && typeof l === "object")
      .map(([layer, l]) => [layer, {w: l.diameter, h: l.diameter, shape: p.shape, roundrectRadiusRatio: p.roundrectRadiusRatio, ...l}]);
    const nominal = {...p, x: 0, y: 0}, turns = Math.max(p.slotLength ? 180 : 1, ...[nominal, ...stack.map(([, l]) => l)].filter(l => l.w > 0).map(period));
    const angle = turns === 1 ? 0 : (Math.round(Number(p.angle || 0) * 100) % (turns * 100) + turns * 100) % (turns * 100);
    return [String(p.number ?? ""), um(p.x), um(p.y), ...outline(p), um(p.drill), um(p.slotLength), p.slotLength ? Math.round(Number(p.slotAngle || 0) % 180 * 100 + 18000) % 18000 : 0,
      p.holeOnly || p.plated === false && p.drill ? 1 : 0, p.layer || "", angle, ...(openings ? [own(p.maskExpansion), own(p.pasteExpansion), p.tent?.top ? 1 : 0, p.tent?.bottom ? 1 : 0] : []),
      stack.map(([layer, l]) => [layer, ...outline(l), um(l.x), um(l.y), own(l.angle)])].join();
  }).sort());
  return Object.freeze({pinsOf, padsOf, difference, mismatches, lands});
})();
