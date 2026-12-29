"use strict";
// Who comes next among the work of extensions that has to wait. The extensions take turns, so none waits behind all that
// another one asked for, and one that asks for too much is refused.
//   WaffleExtensionTurns({most, each}) -> take(owner, {signal, name}) -> a promise of end(), which gives the turn on
//     most, each   how much runs at once: in all, and of one extension
//     name         work of an extension under one name runs one after another
//     signal       one that waits no more. Work that is cancelled still has its turn until it calls end()
globalThis.WaffleExtensionTurns = ({most = Infinity, each = most}) => {
  const WAITING = 32;       // of one extension
  const lines = new Map();  // owner -> {names: of what runs (null: no name), waiting: [{name, go}]}. Its order is the order of turns
  let running = 0;
  function give() {
    for (let given = true; given && running < most;) {
      given = false;
      for (const [owner, line] of lines) {
        const at = line.names.length < each ? line.waiting.findIndex(w => w.name === null || !line.names.includes(w.name)) : -1;
        if (at < 0) continue;
        const [{name, go}] = line.waiting.splice(at, 1);
        lines.delete(owner); lines.set(owner, line);   // the others first, the next time
        line.names.push(name); running++; given = true;
        go(() => {
          line.names.splice(line.names.indexOf(name), 1); running--;
          drop(owner, line); give();
        });
        break;
      }
    }
  }
  function drop(owner, line) { if (!line.names.length && !line.waiting.length) lines.delete(owner); }
  return function take(owner, {signal, name = null}) {
    signal.throwIfAborted();
    const line = lines.get(owner) || {names: [], waiting: []};
    return new Promise((resolve, refuse) => {
      const mine = {name, go: resolve};
      line.waiting.push(mine); lines.set(owner, line);
      signal.addEventListener("abort", () => {
        const at = line.waiting.indexOf(mine);
        if (at < 0) return;
        line.waiting.splice(at, 1); drop(owner, line);
        refuse(signal.reason);
      }, {once: true});
      give();
      if (line.waiting.length > WAITING) {
        line.waiting.pop();
        refuse(Error("This extension already has " + WAITING + " calls waiting for their turn. Wait for an answer before you ask for more."));
      }
    });
  };
};
