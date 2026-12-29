// Teardrop Audit: a read-only design check that reports to the Messages panel.
// Permissions: read:project (the board) and ui:command (the command and the report).
//
// Teardrops in Waffle are filled graphics tagged {teardrop: true, teardropTrack, teardropAnchor}
// (Tools › Teardrops). An anchor is a via id, a free pad id, or "<part id>:<pad number>".
exports.activate = function (api) {
  async function anchors(doc, o) {
    const out = [];
    if (o.vias) for (const v of await api.items.list({doc: doc.id, kind: "via", fields: ["id", "x", "y", "diameter", "net"]}))
      out.push({id: v.id, at: [v.x, v.y], size: v.diameter || 0, net: v.net || "", what: "via"});
    if (o.pads) {
      for (const p of await api.items.list({doc: doc.id, kind: "pad", fields: ["id", "x", "y", "w", "h", "drill", "net", "number"]}))
        if (!(p.drill >= Math.min(p.w, p.h))) out.push({id: p.id, at: [p.x, p.y], size: Math.min(p.w, p.h), net: p.net || "", what: "pad"});
      for (const part of await api.items.list({doc: doc.id, kind: "part", fields: ["id", "ref"]}))
        for (const pin of await api.parts.pins(part.id))
          out.push({id: part.id + ":" + pin.number, owner: part.id, at: [pin.x, pin.y], size: Math.min(pin.w || 0, pin.h || 0), net: pin.net || "", what: part.ref + "." + pin.number});
    }
    return out.filter(a => a.size > 0);
  }

  async function audit() {
    const doc = await api.documents.active();
    if (doc.kind !== "pcb") throw Error("Open a board layout to audit teardrops.");
    const o = await api.settings.get(), ratio = Number(o.ratio) > 0 ? Number(o.ratio) : 1.2;
    // audit.js, in the background. The host reads the tracks and the teardrops for it.
    const {ends, missing, stale} = await api.jobs.run("audit", {lands: await anchors(doc, o), ratio, complete: !!(o.pads && o.vias)});
    const rows = [...missing, ...stale];
    const summary = rows.length ? rows.length + " teardrop issue" + (rows.length === 1 ? "" : "s") + " on " + doc.name : "Teardrops complete on " + doc.name + " (" + ends + (ends === 1 ? " track end" : " track ends") + " checked)";
    // `messages` puts the rows in the Messages panel, under this extension's name.
    await api.ui.showMessage(summary, {level: rows.length ? "warn" : "info", messages: [...rows, {class: "Info", text: summary + "."}]});
    return {ends, missing: missing.length, stale: stale.length};
  }

  api.commands.register("teardropAudit.run", audit);
};

exports.deactivate = function () {};
