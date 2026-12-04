"use strict";

// Draw the approved equation layout and a projected result. The PDF recorder supports the
// same glyph/rule stream as Canvas. This module only reads the supplied projection.
globalThis.WaffleCalculationDisplay = (() => {
  const layouts = new WeakMap();
  let mathLoad;
  const escaped = s => String(s).replace(/[\\{}$&%#]/g, c => "\\" + c);
  function mathSource(source) {
    const parsed = globalThis.WaffleCalculationCore?.parse(source);
    if (!parsed?.ok) return null;
    const literal = n => escaped(source.slice(n.span[0],n.span[1]));
    function render(n) {
      if (n.type === "group") return "(" + render(n.child) + ")";
      if (n.type === "unary") return n.op + render(n.arg);
      if (n.type === "binary") {
        const a = render(n.left), b = render(n.right);
        if (n.op === "/") return "\\frac{" + a + "}{" + b + "}";
        if (n.op === "^") return "{" + a + "}^{" + b + "}";
        const op = {"*":"\\cdot ", "||":"\\parallel ","<=":"\\le ",">=":"\\ge "}[n.op] || n.op;
        return a + op + b;
      }
      if (n.type === "call" && n.id === "sqrt" && n.args.length === 1) return "\\sqrt{" + render(n.args[0]) + "}";
      return literal(n);
    }
    return (parsed.name ? escaped(parsed.name)+"=" : parsed.asserted ? "\\mathrm{assert}\\;" : "") + render(parsed.ast);
  }
  function layout(item, source) {
    const math = globalThis.WaffleMath;
    if (!math) return null;
    const key = layouts.get(item);
    if (key?.source === source) return key.value;
    const tex = mathSource(source), shaped = tex && math.layout(tex,{display:true});
    // PDF selection uses the authored expression even when the same glyph layout
    // displays an operator as a fraction rule, radical or superscript.
    const value = shaped && {...shaped,plain:source};
    layouts.set(item,{source,value});
    return value;
  }
  function rrect(ctx, x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + cr, y); ctx.arcTo(x + w, y, x + w, y + h, cr); ctx.arcTo(x + w, y + h, x, y + h, cr);
    ctx.arcTo(x, y + h, x, y, cr); ctx.arcTo(x, y, x + w, y, cr); ctx.closePath();
  }
  function darkSheet(o) {
    if (o.purpose === "print" || o.print === true) return false;
    const raw = o.paper || globalThis.WaffleSchAppearance?.paper || globalThis.WaffleTheme?.canvasPalette?.("sch")?.paper || "#fffcf8";
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(raw).trim());
    if (!m) return false;
    const h = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
    const rgb = [0, 2, 4].map(n => parseInt(h.slice(n, n + 2), 16));
    return .213 * rgb[0] + .715 * rgb[1] + .072 * rgb[2] < 120;
  }
  function drawFormulaIcon(ctx, x, y, s, color) {
    ctx.save(); ctx.translate(x, y); ctx.strokeStyle = color; ctx.lineWidth = s * .11; ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(s * .34, s * .14); ctx.quadraticCurveTo(s * .2, s * .14, s * .2, s * .32); ctx.lineTo(s * .2, s * .86);
    ctx.moveTo(s * .08, s * .46); ctx.lineTo(s * .32, s * .46);
    ctx.moveTo(s * .5, s * .24); ctx.quadraticCurveTo(s * .38, s * .52, s * .5, s * .8);
    ctx.moveTo(s * .58, s * .4); ctx.lineTo(s * .76, s * .66); ctx.moveTo(s * .76, s * .4); ctx.lineTo(s * .58, s * .66);
    ctx.moveTo(s * .84, s * .24); ctx.quadraticCurveTo(s * .96, s * .52, s * .84, s * .8);
    ctx.stroke(); ctx.restore();
  }
  function draw(ctx, item, evaluated, o = {}) {
    const loader = globalThis.WaffleLazy;
    if (!globalThis.WaffleMath && !o.frozen && !o.calculationRecords && !mathLoad && loader?.modules().includes("WaffleMath")) {
      mathLoad = loader.need("WaffleMath").then(() => globalThis.WaffleNavHost?.redraw?.(),() => {});
    }
    const r = globalThis.WaffleCalculationRecords, record = r.read(item), info = r.summary(record,evaluated);
    const {x,y,w,h} = item, dark = darkSheet(o), isPrint = o.purpose === "print" || o.print === true;
    const pen = o.ink || (dark ? "#e8ecf1" : "#1d2530");
    const secondary = o.muted || (dark ? "#a8b2be" : "#5c6878");
    const accent = o.accent || (dark ? "#89c4ff" : "#1559a7");
    const okInk = dark ? "#7dd8a5" : "#156b2a", warnInk = dark ? "#f0c46a" : "#9a5b00", failInk = dark ? "#ff837c" : "#c4281c";
    const line = o.line || (dark ? "rgba(255,255,255,0.14)" : "#dce3ec");
    const paper = o.paper || (dark ? "#252629" : "#ffffff");
    const headerBg = dark ? "#2c2d31" : "#fafbfc";
    const evalOk = evaluated?.result?.ok === true, evalErr = evaluated?.result?.ok === false;
    const classify = label => {
      const s = String(label || "").trim();
      if (/^(fail|error)/i.test(s)) return "fail";
      if (/^(may violate|incomplete)/i.test(s)) return "warn";
      if (/^pass$/i.test(s)) return "pass";
      return "neutral";
    };
    const kinds = info.states.map(a => classify(a.label));
    const hasFail = evalErr || kinds.includes("fail");
    const hasWarn = info.warnings.length > 0 || kinds.includes("warn");
    const hasPass = evalOk && !hasFail && !hasWarn && kinds.includes("pass");
    const answerInk = hasFail ? failInk : hasWarn ? warnInk : evalOk ? okInk : secondary;
    const rad = Math.min(1.6, w / 6, h / 6), sc = o.scale || 1, headerH = h >= 14 ? 4.8 : 0, pad = 1.5;
    ctx.save();
    if (!isPrint && sc >= 1.2 && typeof ctx.shadowBlur === "number") {
      ctx.save();
      ctx.shadowColor = dark ? "rgba(0,0,0,0.34)" : "rgba(15,23,42,0.09)";
      ctx.shadowBlur = Math.min(11, Math.max(4, sc * 1.25));
      ctx.shadowOffsetX = 0; ctx.shadowOffsetY = Math.min(3, Math.max(1, sc * .36));
      rrect(ctx, x, y, w, h, rad); ctx.fillStyle = paper; ctx.fill();
      ctx.restore();
    }
    ctx.save(); rrect(ctx, x, y, w, h, rad); ctx.clip();
    ctx.fillStyle = paper; ctx.fillRect(x, y, w, h);
    if (headerH) {
      ctx.fillStyle = headerBg; ctx.fillRect(x, y, w, headerH);
      ctx.strokeStyle = line; ctx.lineWidth = .13; ctx.beginPath(); ctx.moveTo(x, y + headerH); ctx.lineTo(x + w, y + headerH); ctx.stroke();
      drawFormulaIcon(ctx, x + pad, y + (headerH - 1.85) / 2, 1.85, accent);
      const badgeText = evalErr ? "Error" : hasFail ? "Fail" : hasWarn ? "Warning" : hasPass ? "Pass" : "";
      let titleW = w - 2 * pad - 2.8, badge = null;
      if (badgeText && w > 20) {
        ctx.font = "500 1.2px system-ui, sans-serif";
        const bw = (ctx.measureText ? ctx.measureText(badgeText).width : badgeText.length * .7) + 1.6, bh = 2.2;
        badge = {x:x + w - pad - bw, y:y + (headerH - bh) / 2, w:bw, h:bh, text:badgeText};
        titleW -= bw + 1.0;
      }
      ctx.fillStyle = pen; ctx.font = "600 1.75px system-ui, sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText("Calculation", x + pad + 2.8, y + headerH / 2 + .05, Math.max(1, titleW));
      if (badge) {
        rrect(ctx, badge.x, badge.y, badge.w, badge.h, badge.h / 2);
        ctx.fillStyle = hasFail ? (dark ? "rgba(255,131,124,0.16)" : "rgba(196,40,28,0.11)") : hasWarn ? (dark ? "rgba(240,196,106,0.16)" : "rgba(154,91,0,0.12)") : (dark ? "rgba(125,216,165,0.15)" : "rgba(21,107,42,0.11)");
        ctx.fill();
        ctx.font = "500 1.2px system-ui, sans-serif";
        ctx.fillStyle = hasFail ? failInk : hasWarn ? warnInk : okInk;
        ctx.fillText(badge.text, badge.x + .8, badge.y + badge.h / 2 + .04);
      }
    }
    const left = x + pad + .2, bodyY = y + headerH, l = layout(item, record.source);
    let baseline = bodyY + 3.6, row;
    ctx.fillStyle = pen; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
    if (l && !l.errors.length && l.advance > 0 && (ctx.drawMath || typeof Path2D !== "undefined")) {
      const size = Math.max(.1, Math.min(2.25, (w - 2 * pad - .6) / l.advance, 5.2 / (l.ascent + l.descent || 1)));
      baseline = bodyY + 1.35 + l.ascent * size;
      globalThis.WaffleMath.draw(ctx, l, {x:left, y:baseline, size, ink:pen});
      row = baseline + l.descent * size + 3.6;
    } else {
      ctx.font = "2.15px serif"; ctx.fillText(record.source, left, baseline, Math.max(1, w - 2 * pad)); row = baseline + 3.8;
    }
    const divY = row - 2.7;
    if (divY > bodyY + 1.5 && divY < y + h - 2) {
      ctx.strokeStyle = line; ctx.lineWidth = .12; ctx.beginPath(); ctx.moveTo(left, divY); ctx.lineTo(x + w - pad, divY); ctx.stroke();
    }
    ctx.fillStyle = answerInk; ctx.font = "600 2.45px system-ui, sans-serif"; ctx.fillText(info.value, left, row, Math.max(1, w - 2 * pad));
    ctx.font = "1.65px system-ui, sans-serif"; row += 3.0;
    const dotFor = kind => kind === "fail" ? failInk : kind === "warn" ? warnInk : kind === "pass" ? okInk : secondary;
    const notes = [
      ...info.warnings.map(msg => ({msg, dot:warnInk})),
      ...info.states.map((a, idx) => ({msg:a.label + " · " + a.source, dot:dotFor(kinds[idx])}))
    ];
    for (const itemNote of notes) {
      if (row > y + h - .4) break;
      ctx.beginPath(); ctx.arc(left + .45, row - .52, .44, 0, 2 * Math.PI); ctx.fillStyle = itemNote.dot; ctx.fill();
      ctx.fillStyle = secondary; ctx.fillText(itemNote.msg, left + 1.4, row, Math.max(1, w - 2 * pad - 1.6));
      row += 2.6;
    }
    ctx.restore();
    rrect(ctx, x + .1, y + .1, Math.max(0, w - .2), Math.max(0, h - .2), rad);
    ctx.strokeStyle = o.selected ? o.select : line; ctx.lineWidth = o.selected ? .42 : .18; ctx.stroke();
    ctx.restore();
  }
  return Object.freeze({draw,mathSource});
})();
