"use strict";
// Ordered pin-to-pad set difference for library import, health, validation and the symbol wizard.
// The comparison keeps the designators the caller already collected: case stays as written, and a
// repeated entry stays repeated. A blank pad is left out of noPin, which is what validation and the
// wizard already did; import and health pass lists that have already dropped blanks. pinsOf and
// padsOf are the shared import collectors (unique, case kept, blanks and thermal vias omitted).
//
//   pinsOf(def) / padsOf(footprint) -> designators in first-seen order
//   difference(pins, pads)          -> {noPad, noPin}
//   lands(footprint)                -> one text for footprints with the same pads (number, place, size, shape, hole, layer)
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
  // To 1 µm. The offset keeps the sizes of both units clear of the rounding edge: a turned footprint is a hair off.
  const um = v => Math.round(Number(v || 0) * 1000 + .137);
  // Half a turn leaves a land as it is, a quarter turn a square one, and any turn a round one. One drawn off its centre
  // on some layer has no such symmetry.
  function turn(p, stack) {
    const same = stack.some(([, , , x, y]) => x || y) ? 360 : um(p.w) !== um(p.h) || p.slotLength ? 180 : p.shape === "round" ? 1 : 90;
    const a = (Math.round(Number(p.angle || 0) * 100) % (same * 100) + same * 100) % (same * 100);
    return same === 1 ? 0 : a;
  }
  const lands = fp => JSON.stringify((fp?.pads || []).map(p => {
    const stack = Object.entries(p.padStack || {}).filter(([, l]) => l && typeof l === "object").map(([layer, l]) => [layer, um(l.w ?? l.diameter), um(l.h ?? l.diameter), um(l.x), um(l.y)]);
    return [String(p.number ?? ""), um(p.x), um(p.y), um(p.w), um(p.h), p.shape || "", um(p.drill), um(p.slotLength), p.holeOnly || p.plated === false && p.drill ? 1 : 0, p.layer || "", turn(p, stack), stack].join();
  }).sort());
  return Object.freeze({pinsOf, padsOf, difference, lands});
})();
