"use strict";
// The Query worker and the editor use the same canvas names for result rows.
globalThis.WaffleQueryPresentation = (() => {
  const title = text => globalThis.WaffleSchObjects.LABELS[text] ?? (text ? text[0].toUpperCase() + text.slice(1).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() : "");
  function describe(row, doc, item) {
    const document = doc?.name ?? "Missing document";
    if (row.kind === "net") {
      const label = row.fields?.name ?? row.fields?.["net.name"] ?? row.id?.slice(4) ?? "Net";
      return {label,kind:"Net",document,missing:!doc};
    }
    const kind = title(item?.kind === "part" ? "component" : item?.kind ?? row.kind);
    const name = item?.ref ?? item?.name ?? item?.text ?? item?.net;
    const label = row.pin != null ? (item?.ref ?? kind) + "." + row.pin :
      name ? (item?.ref || item?.name ? name : kind + " · " + name) : kind;
    return {label,kind,layer:item?.layer,document,missing:!item};
  }
  return Object.freeze({describe});
})();
