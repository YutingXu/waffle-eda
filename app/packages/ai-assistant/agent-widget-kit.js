"use strict";
// What an agent builds a widget from (WaffleAgentWidgetKit): waffle.widget({params, calc, view}) inside the sandboxed
// frame of a figure. agent-artifact.js writes source() and CSS into the frame. The parts run only there, as text, one after
// the other on one object K, so they can use nothing of this file or of the app. The faces of the controls follow
// app/shell/ui/controls.css through the theme tokens. Only numbers() runs in the app too (WaffleAgentWidgetKit.numbers), so that
// a value which leaves the frame as a number is written there as it was written here.
// GUIDE is what a model is told. It is the whole interface: what it does not name, a widget may not count on.
globalThis.WaffleAgentWidgetKit = (() => {
  // Numbers as an engineer writes them, without a page.
  function numbers(K) {
    const NB = "\u00a0", {abs, floor, ceil, round, min, max, log10} = Math, known = Number.isFinite;
    const clamp = (x, lo, hi) => max(lo, min(hi, x));
    const clean = x => +x.toPrecision(12), nice = x => { const p = 10 ** floor(log10(x)), m = x / p; return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p; };
    /** The same value, whatever arithmetic it came through. */
    const same = (a, b) => a === b || abs(a - b) <= 1e-9 * max(abs(a), abs(b));
    const PRE = ["p", "n", "µ", "m", "", "k", "M", "G"], BASE = /^(V(pp|rms)?|A(pp|rms)?|Ω|F|H|Hz|s|W|m|J|S)$/, OTHER = /^(mil|oz|°|°C|K|%|dB|ppm|rpm|K\/W|°C\/W)$/;
    /** known: a unit that a value may leave the frame with. */
    function unitOf(u) {
      const s = String(u ?? "").trim().replace(/ohms?$|\u2126$/i, "Ω"), own = /^[uμ]/.test(s) ? "µ" : s[0], rest = s.slice(1);
      if (BASE.test(s)) return {base: s, own: "", mul: 1, si: true, known: true};
      if (PRE.includes(own) && BASE.test(rest)) return {base: rest, own, mul: 10 ** (3 * PRE.indexOf(own) - 12), si: true, known: true};
      return {base: s, own: "", mul: 1, si: false, known: OTHER.test(s)};
    }
    /** What a value of size a is divided by, and the unit it is then in. A length is in mm from 0.1 mm. */
    function scale(a, u) {
      if (!u.si || !a || u.own && u.base !== "m" && a >= .1 && a < 1000) return {div: 1, unit: u.own + u.base};
      const b = a * u.mul, e = u.base === "m" ? (b < 1e-4 ? -2 : b < 1 ? -1 : 0) : clamp(floor(log10(b) / 3 + 1e-9), -4, 3);
      return {div: 10 ** (3 * e) / u.mul, unit: PRE[e + 4] + u.base};
    }
    const fixed = (x, d) => { const [a, b] = abs(x).toFixed(clamp(d, 0, 20)).split("."); return (x < 0 && +(a + (b || "")) ? "−" : "") + a.replace(/\B(?=(\d{3})+$)/g, ",") + (b ? "." + b : ""); };
    const short = t => t.includes(".") ? t.replace(/\.?0+$/, "") : t;
    /** A value as [figures, unit]; trim leaves the zeros at its end out. */
    function parts(x, unit, {digits = 3, trim} = {}) {
      if (!known(x)) return [typeof x === "string" ? x : K.words.unknown, ""];
      const s = scale(+abs(x).toPrecision(digits), unitOf(unit)), y = x / s.div, t = fixed(y, y ? digits - 1 - floor(log10(+abs(y).toPrecision(digits))) : 0);
      return [trim ? short(t) : t, s.unit];
    }
    const format = (x, unit, o) => parts(x, unit, o).filter(Boolean).join(NB);
    // What was chosen or given is never rounded: full() for a parameter. A given number may still be the result of a division,
    // which exact() tells by its many figures and cuts to five.
    const whole = x => same(x, +x.toPrecision(7)), full = (x, unit) => format(x, unit, {digits: 12, trim: true});
    const exact = (x, unit) => known(x) && !whole(x) ? format(x, unit, {digits: 5, trim: true}) : full(x, unit);
    /** One prefix and one number of decimals for values that are compared, so that their figures line up. The given ones stay exact. */
    function column(values, unit, digits, given = []) {
      const xs = values.filter(known).map(abs), top = max(0, ...xs), s = scale(+top.toPrecision(3), unitOf(unit));
      if (min(...xs.filter(Boolean)) < top / 2e3) return x => (given.includes(x) ? exact : format)(x, unit);
      let d = digits ?? clamp(2 - floor(log10(top / s.div || 1)), 0, 3);
      while (d > 0 && xs.every(x => +(x / s.div).toFixed(d - 1) === +(x / s.div).toFixed(d))) d--;
      if (digits == null) for (const x of given) if (known(x) && whole(x)) d = max(d, (short(fixed(clean(x / s.div), 12)).split(".")[1] || "").length);
      return Object.assign(x => known(x) ? fixed(x / s.div, d) : K.words.unknown, {unit: s.unit});
    }
    /** What a person types: 4.7k, 270p, 2.2 uF, 1e-6. In the unit of the field, or NaN. A bare number has the unit that was shown. */
    function parse(text, unit, shown = "") {
      const typed = text.trim().replace(/,(?=\d{3}\b)/g, "").replace(",", "."), m = /^([-−+]?(?:\d+\.?\d*|\.\d+)(e[-+]?\d+)?)\s*(\S*)$/i.exec(typed);
      if (!m) return NaN;
      const u = unitOf(unit), x = +m[1].replace("−", "-"), end = m[3] || (m[2] ? "" : shown), t = unitOf(end), i = PRE.indexOf(end.replace(/^[uμ]$/, "µ"));
      return !end || t.base === u.base && !u.si ? x : t.si && t.base === u.base ? clean(x * t.mul / u.mul) : u.si && i >= 0 ? clean(x * 10 ** (3 * i - 12) / u.mul) : NaN;
    }
    Object.assign(K, {NB, known, clamp, clean, nice, same, unitOf, scale, fixed, short, parts, format, full, exact, column, parse});
  }

  // Helpers for the page, and texts whose names point at the design.
  function base(K) {
    const doc = document, {NB} = K, {ceil, round, max} = Math;
    const say = (key, a = {}) => K.words[key].replace(/\{(\w+)\}/g, (_, k) => a[k]);
    const get = (x, v) => typeof x === "function" ? x(v) : x;
    const need = (ok, text) => { if (!ok) throw Error(text); };
    const el = (tag, cls, ...kids) => { const n = doc.createElement(tag); n.className = cls || ""; n.append(...kids); return n; };
    const attrs = (n, o) => { for (const k in o) n.setAttribute(k, o[k]); return n; };
    const put = (n, text) => { if (n.textContent !== text) n.textContent = text; };
    const fill = (n, html) => { if (n.wk !== html) n.innerHTML = n.wk = html; };
    let serial = 0;
    const newId = () => "wk" + (++serial);

    // ---- text: names of parts and nets are "{ref:C1}" and "{net:VBUS}" anywhere, and a number keeps its unit
    const NAME = /\{(ref|net):([^{}]+)\}/g, plain = text => text.replace(NAME, "$2");
    const tidy = x => String(x ?? "").replace(/(\d) (?=[^\s\d]{1,3}(\s|$))/g, "$1" + NB);
    const esc = s => String(s).replace(/[&<>"]/g, c => "&#" + c.charCodeAt(0) + ";");
    /** The name of a thing with its part or net in it: where the text has that name as a word of its own, else at the end. */
    function called(o, v) {
      const text = tidy(get(o.name, v)), id = o.ref || o.net, link = `{${o.ref ? "ref" : "net"}:${id}}`;
      if (!id || text.includes(link)) return text;
      const word = RegExp("(\\{[^{}]*\\})|(?<![\\w+~\\-.])" + id.replace(/[^\w]/g, "\\$&") + "(?![\\w+\\-]|\\.\\w)", "g");
      let there = false;
      const linkedText = text.replace(word, (all, other) => other || there ? all : (there = true, link));
      return there ? linkedText : (text + " " + link).trim();
    }
    const names = tag => text => esc(text).replace(NAME, (_, k, id) => `<${tag} class="wa-probe wk-name" ${tag === "button" ? 'type="button"' : 'role="button" tabindex="0"'} data-probe-${k}="${id}">${id}</${tag}>`);
    const linked = names("button"), drawn = names("tspan");
    // Text in a drawing is measured, never guessed. A canvas cannot set figures of one width, so the page measures one of those.
    const pen = doc.createElement("canvas").getContext("2d"), figure = new Map();
    function wide(text, size = 11, weight = 400) {
      const c = getComputedStyle(doc.body), font = `${weight} ${size * (parseFloat(c.getPropertyValue("--fs-scale")) || 1)}px ${c.fontFamily}`, t = plain(text), rest = t.replace(/\d/g, "");
      if (!figure.has(font)) {
        const n = el("span", "wk-num", "0".repeat(20));
        n.style.cssText = "position:absolute;visibility:hidden"; n.style.font = font; n.style.fontVariantNumeric = "tabular-nums";
        doc.body.append(n); figure.set(font, n.getBoundingClientRect().width / 20); n.remove();
      }
      pen.font = font;
      return ceil(pen.measureText(rest).width + (t.length - rest.length) * figure.get(font));
    }
    const label = (x, y, text, anchor = "start", cls = "") => `<text x="${round(x)}" y="${round(y)}" text-anchor="${anchor}" class="${cls}">${drawn(text)}</text>`;
    const path = (cls, d, more = "") => `<path class="${cls}" ${more} d="${d.replace(/\d+\.\d\d+/g, x => (+x).toFixed(1))}"/>`;
    const box = (cls, x, y, w, h, more = "") => `<rect class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${max(0, w).toFixed(1)}" height="${max(0, h).toFixed(1)}" ${more}/>`;
    const dot = (cls, [x, y], r = 4) => `<circle class="${cls}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}"/>`;
    const svg = (w, h, inner) => `<svg width="${w}" height="${h}"${inner.includes("tabindex") ? "" : ' aria-hidden="true"'}>${inner}</svg>`;
    const MARK = {ok: "M3.5 8.5l3 3 6-7", error: "M4.5 4.5l7 7m0-7l-7 7", warning: "M8 2.8L14 13.2H2zM8 6.8v3M8 11.4v.1"};
    const mark = s => MARK[s] ? `<svg class="wk-mark" viewBox="0 0 16 16" aria-hidden="true"><path d="${MARK[s]}"/></svg>` : "";
    Object.assign(K, {doc, say, get, need, el, attrs, put, fill, newId, plain, tidy, esc, called, linked, drawn, wide, label, path, box, dot, svg, mark});
  }

  // Scales, the series of a chart as points, and where a name finds room.
  function axes(K) {
    const {NB, known, clamp, get, need, scale, fixed, parts, clean, nice, plain, called, wide, label} = K, {abs, floor, ceil, round, sign, min, max, log10} = Math;
    const N = 160, T = 6, near = (list, f) => list.reduce((b, p, i) => abs(f(p)) < abs(f(list[b])) ? i : b, 0);
    /** Clean steps over a range, wider than it unless an end is given. */
    function linear(lo, hi, n, u, fixLo, fixHi) {
      if (hi <= lo) hi = lo + (abs(lo) || 1);
      const step = nice((hi - lo) / max(1, n)), a = fixLo ? lo : clean(floor(lo / step + 1e-9) * step), b = fixHi ? hi : clean(ceil(hi / step - 1e-9) * step), ticks = [];
      const s = scale(max(abs(a), abs(b)), u), d = max(0, -floor(log10(step / s.div) + 1e-9));
      const first = ceil(a / step - 1e-9), count = min(60, floor(b / step + 1e-9) - first + 1); // counted, so it ends for every range
      for (let i = 0; i < count; i++) { const k = first + i; ticks.push([clean(k * step), k ? fixed(k * step / s.div, d) : "0"]); }
      return {lo: a, hi: b, ticks, fine: [], unit: s.unit, at: x => (x - a) / (b - a)};
    }
    /** name: of the axis, for the reason why it cannot be drawn. A range that starts at 0 has no first decade. */
    function logarithmic(name, lo, hi, u, fixLo, fixHi) {
      need(known(lo) && known(hi) && lo > 0, `${name}: a log axis needs two ends above 0, and this one goes from ${lo} to ${hi}`);
      if (hi <= lo) [lo, hi] = [lo / 2, lo * 2];
      const edge = (x, up) => { const p = 10 ** floor(log10(x) + 1e-9), m = x / p; return clean(p * (up ? [1, 2, 5, 10].find(k => k >= m - 1e-9) : [5, 2, 1].find(k => k <= m + 1e-9))); };
      const a = fixLo ? lo : edge(lo), b = fixHi ? hi : edge(max(hi, lo * 1.01), true), span = log10(b / a), ticks = [], fine = [];
      for (let d = floor(log10(a)); d <= log10(b) + 1e-9; d++) for (let k = 1; k < 10; k++) {
        const x = clean(k * 10 ** d), [t, p] = parts(x, u.own + u.base, {trim: true});
        if (x < a * (1 - 1e-9) || x > b * (1 + 1e-9)) continue;
        if (k === 1 || span < 1.6 && (k === 2 || k === 5)) ticks.push([x, t + (u.si && p !== u.base ? NB + p.slice(0, -u.base.length) : "")]); else fine.push(x);
      }
      return {lo: a, hi: b, ticks, fine, unit: u.base, at: x => log10(x / a) / span};
    }
    /** A curve as it is, not as a few samples show it: y over the range in cells of 2 px. Eight samples a cell stand at uneven
     *  steps, so a fast wave cannot pass for a slow one, and each turn is followed to its top. A cell that turns more than once
     *  is drawn from its lowest to its highest value. {pts, cells: [{a, b, turns}]} */
    function trace(y, c, x0, x1, cells) {
      const EACH = 8, total = cells * EACH, at = c.x.log ? q => x0 * (x1 / x0) ** q : q => x0 + (x1 - x0) * q;
      const p = Array.from({length: total + 1}, (_, i) => { const x = i === total ? x1 : at((i + (i % EACH && i * .618034 % 1)) / total); return [x, y(x)]; });
      const ys = p.map(q => q[1]).filter(known), lo = min(...ys), hi = max(...ys), tiny = max((hi - lo) * 1e-6, max(abs(lo), abs(hi)) * 1e-12), found = [];
      let way = 0, m = 0;
      for (let i = 1; i <= total; i++) {
        const d = p[i][1] - p[m][1];
        if (!known(d)) { way = 0; m = i; }
        else if (way ? d * way > 0 : abs(d) > tiny) { way = sign(d); m = i; }
        else if (way && abs(d) > tiny) { found.push([m, way]); way = -way; m = i; }
      }
      const steps = clamp(round(6e3 / (found.length || 1)), 6, 40), G = .618034;
      const turns = found.map(([m, way]) => {
        let a = p[m - 1][0], b = p[m + 1][0], best = p[m];
        for (let k = 0; k < steps; k++) {
          const u = b - (b - a) * G, w = a + (b - a) * G, yu = y(u), yw = y(w);
          for (const q of [[u, yu], [w, yw]]) if ((q[1] - best[1]) * way > 0) best = q;
          if ((yu - yw) * way > 0) b = w; else a = u;
        }
        // A pole has no top: the scale stays with the samples.
        const up = abs(best[1] - p[m][1]), pole = c.y?.log ? abs(log10(best[1] / p[m][1])) > max(1, log10(hi / lo)) : up > 1e3 * (hi - lo);
        return [floor(m / EACH), known(best[1]) && !pole ? best : p[m]];
      });
      const out = {pts: [], cells: Array.from({length: cells}, (_, i) => ({a: p[i * EACH][0], b: p[(i + 1) * EACH][0], turns: []}))};
      for (const [cell, q] of turns) out.cells[min(cell, cells - 1)].turns.push(q);
      out.cells.forEach((cell, i) => {
        const t = cell.turns, by = t.map(q => q[1]);
        if (t.length > 2) cell.turns = [t[by.indexOf(min(...by))], t[by.indexOf(max(...by))]].sort((a, b) => a[0] - b[0]);
        out.pts.push(p[i * EACH], ...cell.turns);
      });
      out.pts.push(p[total]);
      return out;
    }
    /** Every series as points: lines, then bars, then points. even: the points by which a curve finds room for its name. */
    function series(c, v, x0, x1, cells) {
      const xs = Array.from({length: N + 1}, (_, i) => c.x.log ? x0 * (x1 / x0) ** (i / N) : x0 + (x1 - x0) * i / N);
      const all = ["lines", "bars", "points"].flatMap(kind => (get(c[kind], v) || []).map(s => {
        need(s.points || typeof s.y === "function", `chart.${kind}: give y as a function (x, v), or points`);
        need(s.points || x1 > x0 && (!c.x.log || x0 > 0), "chart.x needs min below max" + (c.x.log ? ", both above 0" : ""));
        const y = x => s.y(x, v), name = plain(called(s, v));
        if (s.points) { const pts = get(s.points, v); return {...s, kind, name, pts, even: pts}; }
        return {...s, kind, name, ...trace(y, c, x0, x1, cells), even: xs.map(x => [x, y(x)])};
      }));
      const main = all.filter(s => !s.quiet);
      need(main.length < 5, "chart: at most 4 series that are not quiet. Use a second chart");
      for (const s of all) s.cls = s.quiet ? "wk-q" : "wk-s" + main.indexOf(s);
      return all;
    }
    /** Names stand beside what they name, where nothing else is; a name keeps its place while that is still free. */
    function placer(seats, lines, L, right, bottom) {
      const taken = [], dots = lines.flatMap(s => s.kind === "bars" ? [] : s.spots.filter(Boolean));
      return Object.assign((key, text, options) => {
        const w = wide(text), seats2 = options(w).map(([x, y, cost], i) => {
          const a = clamp(x, L + 2, right - w), b = a + w, d = y + 13;
          for (const r of taken) if (a < r[2] && b > r[0] && y < r[3] && d > r[1]) cost += 60;
          for (const p of dots) if (p[0] > a - 2 && p[0] < b + 2 && p[1] > y - 2 && p[1] < d + 2) cost += 6;
          return {i, a, y, bad: cost + (y < T || d > bottom ? 80 : 0) + abs(a - x) * .4 - (seats.get(key) === i ? 8 : 0)};
        }), s = seats2.reduce((a, b) => b.bad < a.bad ? b : a);
        seats.set(key, s.i); taken.push([s.a - 10, s.y, s.a + w + 10, s.y + 13]);
        return {bad: s.bad, html: label(s.a, s.y + 10, text, "start", "wk-tag")};
      }, {taken});
    }
    Object.assign(K, {N, T, near, linear, logarithmic, series, placer});
  }

  // Each block gives {node, draw(v, held)}; held while a slider moves.
  function tiles(K) {
    const {NB, known, say, clamp, get, need, el, put, fill, unitOf, parts, exact, column, tidy, esc, called, linked, mark, linear} = K, {min, max} = Math;
    /** Its value now, and whether that was given: a plain number or a parameter is written in full, a result with three figures. */
    const read = (value, v) => { const x = get(value, v); return {x, given: typeof value === "number" || K.given(x)}; };
    /** What is not known is neither within its limits nor over them, whatever the widget says of it. */
    const judged = (x, state, lo, hi) => x == null || typeof x === "number" && !known(x) ? "" : state ?? (x > hi || x < lo ? "error" : known(hi) || known(lo) ? "ok" : "");
    function figures(list) {
      const node = el("div", "wk-figures"), third = list.some(f => f.max != null || f.min != null || f.note != null || f.state != null);
      node.style.setProperty("--n", String(min(4, list.length)));
      const cells = list.map(f => {
        const c = {f, name: el("div", "wk-quiet"), num: el("span", "wk-num"), unit: el("span"), state: el("div", "wk-state")};
        node.append(el("div", "wk-figure", c.name, el("div", "wk-value", c.num, c.unit), third ? c.state : ""));
        return c;
      });
      return {node, draw(v) {
        for (const {f, name, num, unit, state} of cells) {
          const {x, given} = read(f.value, v), hi = get(f.max, v), lo = get(f.min, v), [t, u] = given && f.digits == null ? exact(x, f.unit).split(NB) : parts(x, f.unit, {digits: f.digits, trim: Number.isInteger(x)});
          const edge = (key, y) => known(y) ? say(key, {value: exact(y, f.unit)}) : "", way = known(x) ? x > hi ? edge("over", hi) : x < lo ? edge("under", lo) : "" : "";
          state.dataset.state = judged(x, get(f.state, v), lo, hi);
          fill(name, linked(called(f, v))); put(num, t); put(unit, u ?? ""); num.toggleAttribute("data-unknown", x == null || typeof x === "number" && !known(x));
          fill(state, `${mark(state.dataset.state)}<span>${linked(tidy(get(f.note, v) ?? (way || [edge("min", lo), edge("max", hi)].filter(Boolean).join(", "))))}</span>`);
        }
      }, told: () => cells.map(c => [c.name, c.num, c.unit, c.state].map(n => n.textContent).filter(Boolean).join(" ")).join(". ")};
    }
    const note = text => { const node = el("p", "wk-quiet"); return {node, draw(v) { fill(node, linked(tidy(get(text, v)))); }}; };

    function bars(b) {
      const node = el("div", "wk-bars"); let top = 0;
      return {node, draw(v, held) {
        const rows = get(b.rows, v).map(r => ({...r, ...read(r.value, v)})), hi = get(b.max, v), xs = rows.map(r => r.x), how = column(xs, b.unit, b.digits, rows.filter(r => r.given).map(r => r.x));
        top = max(held ? top : 0, linear(0, max(0, ...xs.filter(known), known(hi) ? hi : 0) || 1, 4, unitOf()).hi);
        const at = x => (known(x) ? clamp(x / top, 0, 1) : 0) * 100 + "%", end = hi / top > .5;
        fill(node, rows.map((r, i) => `<div class="wk-bar-row" style="grid-row:${i + 1}"><div>${linked(called(r, v))}</div><div class="wk-track"><div class="wk-fill" data-state="${judged(r.x, get(r.state, v), undefined, hi)}" style="width:${at(r.x)}"></div></div><div class="wk-num">${esc(how(r.x) + (known(r.x) && how.unit ? NB + how.unit : ""))}</div></div>`).join("")
          + (known(hi) ? `<div class="wk-bar-row wk-bars-end" style="grid-row:1/span ${rows.length + 1}"><div style="--at:${at(hi)}" ${end ? "data-end" : ""}><span>${esc((exact(hi, b.unit) + " " + tidy(b.limit)).trim())}</span></div></div>` : ""));
      }};
    }

    function table(t) {
      const node = el("div", "wk-scroll"), cols = t.columns.map(c => typeof c === "string" ? {name: c} : c);
      return {node, draw(v) {
        const rows = get(t.rows, v).map(r => ({r, cells: (get(r.cells, v) || []).map(c => { const o = c && typeof c === "object" ? c : {value: c}, q = read(o.value, v); return {...q, state: judged(q.x, get(o.state, v) ?? "")}; })}));
        need(rows.every(r => r.cells.length < cols.length), "table: columns names the first column too, so a row has one cell less");
        const how = cols.map((c, i) => { const list = rows.map(r => r.cells[i - 1] ?? {}); return list.some(q => typeof q.x === "number") && column(list.map(q => q.x), c.unit, c.digits, list.filter(q => q.given).map(q => q.x)); }), num = i => how[i] ? "data-num" : "";
        fill(node, `<table class="wk-table"><thead><tr>${cols.map((c, i) => `<th scope="col" ${num(i)}>${linked([called(c, v), how[i]?.unit].filter(Boolean).join(", "))}</th>`).join("")}</tr></thead><tbody>${rows.map(({r, cells}) => `<tr><th scope="row">${linked(called(r, v))}</th>${cells.map(({x, state}, i) =>
          `<td ${num(i + 1)} data-state="${state}">${mark(state)}${typeof x === "number" ? esc(how[i + 1](x)) : linked(tidy(x))}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      }};
    }
    Object.assign(K, {figures, note, bars, table});
  }

  // The reading of a chart, under the pointer or the arrow keys.
  function readings(K) {
    const {known, say, clamp, el, attrs, format, exact, esc, path, dot, svg, T} = K, {abs, round, min, max} = Math;
    /** Puts the reading on a plot, and returns what tells it of each new drawing, or of none. */
    function reading(c, plot) {
      const tip = el("div", "wk-tip"), cross = el("div", "wk-over");
      let at = null, now = null;
      tip.hidden = cross.hidden = true;
      plot.append(cross, tip);
      /** Where the reading can stand: on every given point, and between those on each 2 px of a curve, there at its turn. pull: how
       *  far off, in px, the pointer finds it. */
      function stops() {
        if (now.stops) return now.stops;
        const {all} = now, given = [...new Set(all.flatMap(s => s.cells ? [] : s.pts.filter((_, i) => s.xy[i]).map(p => p[0])))].sort((a, b) => a - b), curves = all.filter(s => s.cells);
        const out = given.map(x => ({x, given: true, pull: 6}));
        curves[0]?.cells.forEach(({a, b}, i) => {
          const turn = curves.map(s => s.cells[i].turns[0]).find(Boolean);
          if (!given.some(x => x >= a && x < b)) out.push({x: turn ? turn[0] : (a + b) / 2, pull: turn ? 2 : 0});
        });
        return now.stops = out.sort((a, b) => a.x - b.x);
      }
      /** What a series has at x itself, as lowest and highest: a given point there, the line drawn between two, or the curve. */
      function values(s, x) {
        const {v, px, ylog} = now, cell = s.cells?.find(q => x >= q.a && x <= q.b), found = [];
        if (cell) found.push(...(cell.turns.length > 1 ? cell.turns.map(q => q[1]) : [s.y(x, v)]));
        else s.pts.forEach(([a, ya], i) => {
          if (!s.xy[i]) return;
          if (a === x) found.push(ya);
          const [b, yb] = s.kind === "lines" && s.xy[i + 1] ? s.pts[i + 1] : [];
          if (b == null || (x - a) * (x - b) >= 0) return;
          const t = (px(x) - px(a)) / (px(b) - px(a));
          found.push(ylog ? ya * (yb / ya) ** t : ya + (yb - ya) * t);
        });
        return found.length ? [min(...found), max(...found)] : null;
      }
      /** The reading at a stop: a hairline, a dot on each line and the figures in a card. */
      function look(i) {
        at = i == null || !now ? null : clamp(i, 0, stops().length - 1); tip.hidden = cross.hidden = at == null;
        if (at == null) return;
        const {all, px, py, w, bottom, ylog} = now, shown = q => known(q) && (!ylog || q > 0) && py(q) > T - 1 && py(q) < bottom + 1, {x, given} = stops()[at], cx = px(x), size = (given ? exact : format)(x, c.x.unit), many = all.length > 1;
        const rows = all.map(s => ({s, y: values(s, x)})).filter(r => r.y).map(({s, y}) => {
          const [a, b] = y.map(q => format(q, c.y?.unit));
          return {s, y, t: a === b ? a : say("range", {from: a, to: b})};
        });
        const dots = [...rows].sort((a, b) => !!b.s.quiet - !!a.s.quiet).flatMap(({s, y}) => [...new Set(y)].filter(shown).map(q => dot("wk-dot " + s.cls, [cx, py(q)])));
        cross.innerHTML = svg(w, plot.clientHeight, path("wk-cross", `M${round(cx) + .5} ${T}V${bottom}`) + dots.join(""));
        tip.innerHTML = `<div class="wk-quiet">${esc(size)}</div>` + rows.map(({s, t}) => `<div><i class="${s.cls}"></i><b>${esc(t)}</b> <span>${many ? esc(s.name) : ""}</span></div>`).join("");
        const tw = tip.offsetWidth; tip.style.left = clamp(cx + 10 + tw > w ? cx - 10 - tw : cx + 10, 0, w - tw) + "px";
        attrs(plot, {"aria-valuemax": stops().length - 1, "aria-valuenow": at, "aria-valuetext": size + ": " + rows.map(({s, t}) => (many ? s.name + " " : "") + t).join(", ")});
      }
      const middle = () => stops().length >> 1;
      for (const type of ["pointermove", "pointerdown"]) plot.addEventListener(type, e => {
        if (!now) return;
        const x = e.clientX - plot.getBoundingClientRect().left, far = s => abs(now.px(s.x) - x) - s.pull;
        look(stops().reduce((b, s, i, list) => far(s) < far(list[b]) ? i : b, 0));
      });
      for (const type of ["pointerleave", "pointercancel", "blur"]) plot.addEventListener(type, () => look(null));
      plot.addEventListener("focus", () => { if (now && plot.matches(":focus-visible")) look(at ?? middle()); });
      plot.addEventListener("keydown", e => {
        if (!now) return;
        const by = {ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10, Home: -1e9, End: 1e9}[e.key];
        if (by) look((at ?? middle()) + by * (e.shiftKey ? 10 : 1)); else if (e.key === "Escape" && at != null) look(null); else return;
        e.preventDefault();
      });
      return drawn => { now = drawn; look(now && at); };
    }
    Object.assign(K, {reading});
  }

  // Lines, bars and points over one x, with limits, marks and a reading.
  function plots(K) {
    const {known, say, clamp, get, need, el, attrs, put, fill, newId, unitOf, scale, fixed, short, exact, plain, tidy, esc, called, wide, label, path, box, dot, svg, T, near, linear, logarithmic, series, placer, reading} = K, {abs, round, min, max} = Math;
    function chart(c) {
      need(c.x && (c.lines || c.bars || c.points), "chart needs x and one of lines, bars or points");
      const cy = c.y || {}, ylog = cy.log, xlog = c.x.log, ux = unitOf(c.x.unit), uy = unitOf(cy.unit), id = newId();
      const head = el("span"), legend = el("span", "wk-legend"), foot = el("span"), band = el("span", "wk-band"), draws = el("div");
      const plot = attrs(el("div", "wk-plot", draws), {tabindex: 0, role: "slider", "aria-roledescription": K.words.chart, "aria-valuemin": 0}), below = el("div", "wk-axis wk-axis-x", band, foot), read = reading(c, plot);
      let keep = {}, seats = new Map(), width = 0, useLegend = false;

      function draw(v, held) {
        const w = plot.clientWidth, H = get(c.height, v) || clamp(round(w * .44), 148, 240);
        if (!w) return;
        if (w !== width) { width = w; keep = {}; seats = new Map(); }
        plot.style.blockSize = H + "px";
        const x0 = get(c.x.min, v), x1 = get(c.x.max, v), ylo = get(cy.min, v), yhi = get(cy.max, v), all = series(c, v, x0, x1, max(40, round(w / 2)));
        need(!(ylo >= yhi), "chart.y needs min below max");
        const limits = (get(c.limits, v) || []).map(l => { const top = get(l.max, v), x = get(l.x, v), y = top ?? get(l.min, v), size = exact(x ?? y, x != null ? c.x.unit : cy.unit), name = tidy(get(l.name, v)); return {x, y, up: top != null, text: name.includes(size) ? name : (size + " " + name).trim()}; });
        const marks = (get(c.marks, v) || []).map(m => { const on = all.find(s => s.name === m.on), x = get(m.x, v); need(!m.on || on?.y, `chart.marks: no line with y is named "${m.on}"`); return {x, y: on ? on.y(x, v) : get(m.y, v), cls: on?.cls ?? "wk-now", name: tidy(get(m.name, v))}; });

        // The scale only grows while a slider moves and is fitted when it is let go, so the drawing does not swim.
        const shows = y => known(y) && (!ylog || y > 0), seen = all.flatMap(s => s.pts).filter(p => known(p[0]) && known(p[1])), xs = seen.map(p => p[0]);
        need(!ylog || !seen.length || seen.some(p => p[1] > 0), "chart.y: a log axis needs values above 0");
        need(!ylog || limits.every(l => l.y == null || l.y > 0), "chart.limits: a log axis has no place for a limit of 0 or less");
        if (!seen.length) { // nothing is known: no scale is made up for it
          read(null); fill(legend, ""); put(band, ""); put(foot, plain(called(c.x, v))); put(head, plain(called(cy, v)));
          draws.innerHTML = `<p class="wk-none wk-quiet">${esc(K.words.unknown)}</p>`;
          plot.setAttribute("aria-label", say("against", {y: head.textContent, x: foot.textContent}) + ": " + K.words.unknown);
          return;
        }
        const ys = [...all.flatMap(s => s.pts.map(p => p[1])), ...limits.map(l => l.y), ...marks.map(m => m.y)].filter(shows);
        const fit = (key, lo, hi, make) => { const k = held && keep[key]; return keep[key] = make(k ? min(lo, k.lo) : lo, k ? max(hi, k.hi) : hi); };
        let lo = ylo ?? min(...ys, Infinity), hi = yhi ?? max(...ys, -Infinity);
        if (!ylog) {
          if (ylo == null && lo > 0 && (lo < hi * .4 || all.some(s => s.kind === "bars" || s.fill))) lo = 0;
          const room = (hi - lo) * .12;
          for (const l of limits) if (l.up && yhi == null) hi = max(hi, l.y + room); else if (l.y > 0 && ylo == null) lo = max(0, min(lo, l.y - room));
        }
        const Y = fit("y", lo, hi, (a, b) => ylog ? logarithmic("chart.y", a, b, uy, ylo != null, yhi != null) : linear(a, b, (H - 24) / 40, uy, ylo != null, yhi != null));
        const L = keep.left = max(held && keep.left || 20, ...Y.ticks.map(t => wide(t[1]) + 8)), R = w - 4, bottom = H - 18, pw = R - L, bars = all.filter(s => s.kind === "bars"), count = bars[0]?.pts.length || 1;
        // Bars stand half a step inside the ends. On a log axis a step is a factor.
        const first = min(...xs), last = max(...xs), steps = 2 * max(1, count - 1), pad = !bars.length ? 0 : xlog ? (last / first) ** (1 / steps) : (last - first) / steps || abs(first) / 2 || 1;
        const X = fit("x", x0 ?? (!pad ? first : xlog ? first / pad : first - pad), x1 ?? (!pad ? last : xlog ? last * pad : last + pad), (a, b) => xlog ? logarithmic("chart.x", a, b, ux, true, true) : linear(a, b, pw / (w < 480 ? 58 : 90), ux, true, true));
        if (pad && !xlog && count < 25) { const s = scale(max(...xs.map(abs)), ux); X.ticks = bars[0].pts.map(([x]) => [x, short(fixed(x / s.div, 3))]); X.unit = s.unit; }
        const px = x => L + X.at(x) * pw, py = y => bottom - Y.at(y) * (bottom - T), base = py(clamp(0, Y.lo, Y.hi)), inside = (x, y) => x > L - 1 && x < R + 1 && y > T - 1 && y < bottom + 1;
        const place = ([x, y]) => known(x) && shows(y) ? [px(x), clamp(py(y), -999, 2 * H)] : null;
        for (const s of all) { s.xy = s.pts.map(place); s.spots = s.even.map(place); }

        let under = "", curves = "", over = "", free = -9;
        limits.forEach((l, i) => {
          if (l.y == null) return;
          // What is not allowed begins at the limit: a shade that fades away from it.
          const y = clamp(py(l.y), T, bottom), h = min(40, l.up ? y - T : bottom - y), k = id + "z" + i;
          under += `<linearGradient id="${k}" x2="0" y1="${+l.up}" y2="${+!l.up}"><stop class="wk-zone"/><stop class="wk-zone" offset="1"/></linearGradient>` + box("", L, l.up ? y - h : y, pw, h, `fill="url(#${k})"`);
        });
        const upright = (cls, x) => path(cls, `M${round(px(x)) + .5} ${T}V${bottom}`);
        if (X.ticks.length < 6) for (const x of X.fine) under += upright("wk-fine", x);
        for (const [y, t] of Y.ticks) { const p = round(py(y)); under += path("wk-grid", `M${L} ${p + .5}H${R}`) + label(L - 8, p + 4, t, "end"); }
        for (const [x, t] of X.ticks) {
          const h = wide(t) / 2, m = clamp(px(x), h, w - h);
          if (xlog) under += upright("wk-grid", x);
          if (m - h >= free + 8) { under += label(m, H - 4, t, "middle"); free = m + h; }
        }
        under += path("wk-base", `M${L} ${bottom + .5}H${R}`);
        const at0 = bars.length ? bars[0].xy.filter(Boolean).map(p => p[0]).sort((a, b) => a - b) : [], room = min(pw / count, ...at0.slice(1).map((x, i) => x - at0[i])), bw = clamp(room / (bars.length || 1) * .7 - 2, 1, 24);
        for (const s of [...all].sort((a, b) => !!b.quiet - !!a.quiet)) {
          const pts = s.xy.filter(Boolean);
          if (s.kind === "points") over += pts.map(p => dot("wk-dot " + s.cls, p)).join("");
          else if (s.kind === "bars") for (const [x, y] of pts) {
            const a = x + (bars.indexOf(s) - bars.length / 2) * (bw + 2) + 1, r = min(3, bw / 2, abs(base - y)), k = y < base ? -r : r;
            under += path("wk-bar " + s.cls, `M${a} ${base}V${y - k}q0 ${k} ${r} ${k}h${bw - 2 * r}q${r} 0 ${r} ${-k}V${base}z`);
          } else if (pts.length) {
            curves += path("wk-line " + s.cls, s.xy.map((p, i) => p ? (s.xy[i - 1] ? "L" : "M") + p.join(" ") : "").join(""));
            if (s.fill) under += path("wk-area " + s.cls, `M${pts[0][0]} ${base}L${pts.join("L")}V${base}z`);
          }
        }

        const seat = placer(seats, all, L, R - 2, bottom);
        for (const l of limits) if (l.y != null) seat.taken.push([L, py(l.y) - 1, R, py(l.y) + 1]);
        for (const l of limits) if (l.x != null ? inside(px(l.x), T) : inside(L, py(l.y))) {
          const x = px(l.x), y = l.y == null ? 0 : py(l.y);
          over += l.x != null ? path("wk-limit wk-plain", `M${x} ${T}V${bottom}`) : path("wk-limit", `M${L} ${y}H${R}`);
          over += seat("l" + limits.indexOf(l), l.text, t => l.x != null ? [[x + 5, T + 2, 0], [x - 5 - t, T + 2, 1], [x + 5, bottom - 16, 2], [x - 5 - t, bottom - 16, 3]]
            : [l.up ? y - 15 : y + 3, l.up ? y + 3 : y - 15].flatMap((a, k) => [[R - t - 2, a, k * 9], [L + 4, a, k * 9 + 1]])).html;
        }
        const set = marks.filter(m => shows(m.y) && known(m.x) && inside(px(m.x), py(m.y))).map(m => ({...m, p: [px(m.x), py(m.y)]}));
        for (const {cls, p: [x, y]} of set) { over += dot("wk-dot " + cls, [x, y], 4.5); seat.taken.push([x - 5, y - 5, x + 5, y + 5]); }
        for (const {name, p: [x, y]} of set) if (name) over += seat("m" + name, name, t => [x + 9, x - 9 - t, x - t / 2].flatMap((a, k) => [[a, y - (k > 1 ? 22 : 16), k], [a, y + (k > 1 ? 9 : 4), k]])).html;

        // A line is best named where the others are far; a comparison that lies on another line needs no name.
        const others = s => all.filter(o => o !== s && o.spots.length === s.spots.length), gap = (o, s, i) => o.spots[i] && s.spots[i] ? abs(o.spots[i][1] - s.spots[i][1]) : 99;
        let named = all.filter(s => s.name && all.length > 1 && !(s.quiet && others(s).some(o => s.spots.every((p, i) => !p || gap(o, s, i) < .5))));
        if (named.length < 2) named = [];
        const tags = named.filter(s => s.spots.some(Boolean)).map(s => seat("s" + s.name, s.name, t => Array.from({length: 22}, (_, k) => .92 - k * .04).flatMap((f, k) => {
          const cx = L + pw * f, a = cx - t / 2, i = near(s.spots, p => p ? p[0] - cx : 1e9), by = s.spots.filter(p => p && p[0] >= a - 4 && p[0] <= a + t + 4).map(p => p[1]);
          const top = min(...by), low = max(...by), mid = s.spots[i]?.[1], cost = k * .1 + max(0, ...others(s).map(o => bottom / 6 - gap(o, s, i)));
          return by.length ? [[a, top - 18, cost + (mid - top) * .5], [a, low + 5, cost + (low - mid) * .5]] : [[a, -99, 99], [a, -99, 99]];
        })));
        // A legend cannot tell two quiet lines apart, a name beside each can.
        if (!held) useLegend = named.filter(s => s.quiet).length < 2 && (tags.some(t => t.bad > 40) || named.length > 1 && all.some(s => s.kind !== "lines"));
        if (!useLegend) over += tags.map(t => t.html).join("");
        fill(legend, useLegend ? named.map(s => `<span><i class="${s.cls} wk-key-${s.kind}"></i>${esc(s.name)}</span>`).join("") : "");
        draws.innerHTML = svg(w, H, `<clipPath id="${id}">${box("", L, T - 1, w - L, bottom - T + 2)}</clipPath>${under}<g clip-path="url(#${id})">${curves}</g>${over}`);
        put(head, [plain(called(cy, v)), Y.unit].filter(Boolean).join(", ")); put(foot, [plain(called(c.x, v)), X.unit].filter(Boolean).join(", "));
        put(band, all.some(s => s.cells && s.cells.filter(q => q.turns.length > 1).length > s.cells.length / 8) ? K.words.band : "");
        plot.setAttribute("aria-label", say("against", {y: head.textContent, x: foot.textContent}));
        read({all, v, px, py, w, bottom, ylog});
      }
      return {node: el("div", "", el("div", "wk-axis", head, legend), plot, below), draw};
    }
    Object.assign(K, {chart});
  }

  // Drawings: a circuit in a chain and a cross-section.
  function drawings(K) {
    const {NB, clamp, get, need, el, attrs, fill, exact, plain, called, wide, label, path, box, dot, svg} = K, {ceil, round, min, max} = Math;
    /** A drawing that says in words what it shows. */
    const sketch = make => { const node = attrs(el("div"), {role: "group"}); return {node, draw(v, held) { const w = node.clientWidth; if (!w) return; const [h, inner, text] = make(v, w, held); fill(node, svg(w, h, inner)); node.setAttribute("aria-label", text); }}; };
    // Symbols along a line of 30, centred on 0.
    const ROUND = "M-15 0H-9M9 0H15M-9 0a9 9 0 0 1 18 0a9 9 0 0 1-18 0", SYMBOL = {R: ["M-15 0l2.5-5 5 10 5-10 5 10 5-10 5 10 2.5-5", "Ω"], C: ["M-15 0H-2.5M-2.5-8V8M2.5-8V8M2.5 0H15", "F"], L: ["M-15 0" + "a3.75 3.75 0 0 1 7.5 0".repeat(4), "H"],
      D: ["M-15 0H-6M-6-6V6L5 0zM5-6V6M5 0H15"], S: ["M-15 0H-9M-8 0L7-8M9 0H15"], V: [ROUND + "M-6 0h4M-4-2v4M3-2v4", "V"], I: [ROUND + "M-5 0H4M1-3L4 0 1 3", "A"], Z: ["M-15 0H-11V-5H11V5H-11V0M11 0H15"]};
    /** A chain from left to right: terminals, elements in series and elements to ground. */
    const circuit = list => sketch((v, w) => {
      const items = get(list, v).map(e => {
        const o = typeof e === "string" ? {name: e} : e, kind = o.series || o.shunt, s = SYMBOL[kind], x = get(o.value, v), name = called(o, v), text = x == null ? "" : exact(x, o.unit ?? s?.[1]);
        need(!kind || s, `circuit: "${kind}" is not one of ${Object.keys(SYMBOL).join(" ")}`);
        const t = max(wide(name, 11, 500), wide(text));
        return {o, s, name, text, w: !kind ? t : o.series ? max(46, t + 8) : t + 28};
      });
      const last = items.length - 1, sum = items.reduce((n, i) => n + i.w, 2), gap = clamp((w - sum) / max(1, last), 4, 48), f = min(1, w / (sum + gap * last)), y = 32, reach = [];
      let x = 1, g = "";
      items.forEach(({o, s, name, text, w}, k) => {
        const end = k > 0 && k === last, c = o.series ? x + w / 2 : s ? x + 9 : end ? x + w - 3 : x + 3, symbol = (at, turn) => path("wk-wire", s[0], `transform="translate(${c} ${at}) rotate(${turn})"`);
        if (!s) g += dot("wk-wire", [c, y], 2.5) + label(end ? x + w : x, y - 14, name, end ? "end" : "start", "wk-strong");
        else if (o.series) g += path("wk-cut", `M${c - 15} ${y}h30`) + symbol(y, 0) + label(c, y - 14, name, "middle", "wk-strong") + label(c, y + 21, text, "middle");
        else g += path("wk-wire", `M${c} ${y}V46M${c} 76V88m-7 0h14m-11.5 3h9m-6.5 3h4`) + dot("wk-node", [c, y], 2) + symbol(61, o.shunt === "D" ? -90 : 90) + label(c + 13, 59, name, "start", "wk-strong") + label(c + 13, 73, text);
        reach.push(c); x += w + gap;
      });
      return [round((items.some(i => i.o.shunt) ? 98 : 54) * f), `<g transform="scale(${f.toFixed(3)})">${path("wk-wire", `M${reach[0]} ${y}H${reach[last]}`)}${g}</g>`, items.map(i => plain(i.name) + " " + i.text).join(", ")];
    });
    /** Layers from the top down: copper as thin bands, dielectric by its thickness, traces to one scale of their own. */
    const stack = s => { let span = 0; return sketch((v, w, held) => {
      const sum = list => list.reduce((n, t) => n + t.width + t.gap, 0), rows = get(s.layers, v).map(l => ({...l, t: get(l.thickness, v), traces: get(l.traces, v)?.map(t => ({width: get(t.width, v), gap: get(t.gap, v) || 0})), text: called(l, v) + (l.er ? NB + " εr" + NB + exact(get(l.er, v)) : "")}));
      const thick = max(...rows.filter(l => !l.copper).map(l => l.t || 0)) || 1, a = max(...rows.map(l => wide(l.text, 11, 500))), b = max(...rows.map(l => wide(exact(l.t, s.unit)))), dw = clamp(w - a - b - 34, 90, 320);
      span = max(held ? span : 0, ...rows.map(l => sum(l.traces || []) * 2.2));
      let y = 5, free = 0, g = "";
      for (const l of rows) {
        const h = l.copper ? 6 : 26 + 18 * (l.t || 0) / thick, k = dw / span; free = max(y + h / 2 + 4, free + 14);
        let x = (dw - sum(l.traces || []) * k) / 2;
        if (!l.traces) g += box(l.copper ? "wk-copper" : "wk-core", 0, y, dw, h);
        else for (const t of l.traces) { g += box("wk-trace", x += t.gap * k, y, t.width * k, h, 'rx="1"'); x += t.width * k; }
        g += label(dw + 14, free, l.text, "start", l.copper ? "wk-strong" : "") + label(min(w, dw + a + b + 48), free, exact(l.t, s.unit), "end");
        y += h;
      }
      return [ceil(max(y, free) + 5), g, rows.map(l => plain(l.text) + " " + exact(l.t, s.unit)).join(", ")];
    }); };
    Object.assign(K, {circuit, stack});
  }

  // The control of a parameter, by what its value is.
  function controls(K) {
    const {known, say, need, el, attrs, put, fill, newId, parts, full, same, parse, clean, nice, tidy, called, linked, wide, near} = K, {floor, ceil, round, min, max, log10} = Math;
    const E24 = [10, 11, 12, 13, 15, 16, 18, 20, 22, 24, 27, 30, 33, 36, 39, 43, 47, 51, 56, 62, 68, 75, 82, 91], decade = n => Array.from({length: n}, (_, i) => round(100 * 10 ** (i / n)) / 10);
    /** Every value a slider stops at. The value it starts with is always one of them. */
    function stops(p, key) {
      const {min: lo, max: hi, steps: s, value} = p, m = /^E(3|6|12|24|48|96)$/.exec(s), out = [];
      need(known(lo) && known(hi) && hi > lo, key + ": min must be a number below max");
      if (Array.isArray(s)) out.push(...s);
      else if (s != null) {
        const set = m ? +m[1] > 24 ? decade(+m[1]) : E24.filter((_, i) => i % (24 / +m[1]) === 0) : {decades: [10], "1-2-5": [10, 20, 50], log: decade(40)}[s];
        need(set, key + ': steps is "E3" to "E96", "decades", "1-2-5", "log" or a list of values'); need(lo > 0, key + ": min must be above 0 for these steps");
        for (let d = floor(log10(lo)) - 2; d < log10(hi); d++) out.push(...set.map(x => +(x * 10 ** d).toPrecision(6)).filter(y => y >= lo * (1 - 1e-9) && y <= hi * (1 + 1e-9)));
      } else {
        // A step finer than a slider can show is a multiple of itself.
        need(p.step == null || p.step > 0 && p.step <= hi - lo, key + ": step does not fit min and max");
        const step = p.step ? p.step * ceil((hi - lo) / p.step / 1e3) : nice((hi - lo) / 100), n = floor((hi - lo) / step + 1e-9);
        for (let i = 0; i <= n; i++) out.push(clean(lo + i * step));
      }
      return [...new Set(out.filter(x => !same(x, value))), value].sort((a, b) => a - b);
    }
    /** The control for a parameter: {row, show(x)}. set(x, done): done once a slider is let go. */
    function control(key, p, v, set) {
      const id = newId(), input = attrs(el("input"), {id}), name = el("label"), row = el("div", "wk-param", name), text = x => full(x, p.unit);
      name.htmlFor = id; fill(name, linked(called(p, v)));
      if (p.options) {
        const options = p.options.map(o => o && typeof o === "object" ? o : {value: o}).map(o => ({value: o.value, name: tidy(o.name ?? (known(o.value) ? text(o.value) : o.value))})), at = x => options.findIndex(o => o.value === x);
        need(at(p.value) >= 0, key + ": value is not one of its options");
        if (options.reduce((n, o) => n + wide(o.name, 12, 500) + 18, 0) > 210) {
          const pick = attrs(el("select", "", ...options.map((o, i) => new Option(o.name, String(i)))), {id});
          pick.onchange = () => set(options[+pick.value].value, true); row.append(pick);
          return {row, show: x => { pick.value = String(at(x)); }};
        }
        const radios = options.map((o, i) => { const r = attrs(el("input"), {type: "radio", name: id, ...(i ? {} : {id})}); r.onchange = () => set(o.value, true); return r; });
        row.append(attrs(el("div", "wk-segments", ...radios.map((r, i) => el("label", "", r, options[i].name))), {role: "radiogroup", "aria-label": name.textContent}));
        return {row, show: x => { radios[at(x)].checked = true; }};
      }
      row.append(input);
      if (typeof p.value === "boolean") {
        attrs(input, {type: "checkbox", role: "switch"}).onchange = () => set(input.checked, true);
        return {row, show: x => { input.checked = x; }};
      }
      need(known(p.value), key + ": value must be a number, true or false, or one of options");
      if (p.min != null && p.max != null) {
        const all = stops(p, key), top = all.length - 1, at = x => near(all, y => y - x), out = el("output", "wk-num"), rail = el("div", "wk-slide", input);
        attrs(input, {type: "range", min: 0, max: top, step: 1});
        input.oninput = () => set(all[+input.value], false); input.onchange = () => set(all[+input.value], true);
        out.style.minWidth = max(...all.filter((_, i) => i === top || i % ceil(top / 60) === 0).map(x => wide(text(x), 12))) + 1 + "px";
        if (p.ref || p.net) { rail.style.setProperty("--at", String(at(p.value) / top)); attrs(rail, {"data-start": "", title: say("start", {value: text(p.value)})}); }
        row.append(rail, out);
        return {row, show: x => { input.value = String(at(x)); put(out, text(x)); input.setAttribute("aria-valuetext", text(x)); }};
      }
      const why = attrs(el("div", "wk-why"), {id: id + "w", role: "alert"});
      let now = p.value;
      attrs(input, {type: "text", inputmode: "decimal", autocomplete: "off", "aria-describedby": why.id}); row.append(why);
      const check = reason => { input.setAttribute("aria-invalid", String(!!reason)); put(why, reason); };
      // What is taken is written out at once with its unit, so it can be seen how a bare number was understood.
      input.onchange = () => {
        const x = parse(input.value, p.unit, parts(now, p.unit, {digits: 12})[1]), end = x < p.min ? "min" : x > p.max ? "max" : "";
        check(end ? say(end, {value: text(p[end])}) : known(x) ? "" : K.words.number);
        if (known(x) && !end) { now = x; input.value = text(x); set(x, true); }
      };
      return {row, show: x => { if (x !== now || !input.value) { now = x; input.value = text(x); check(""); } }};
    }
    Object.assign(K, {control});
  }

  // waffle.widget: the parameters, what follows from them, and the blocks that show it.
  function assembly(K) {
    const {doc, known, say, need, el, attrs, put, unitOf, same, format, figures, chart, bars, table, circuit, stack, note, control} = K, BLOCKS = {figures, chart, bars, table, circuit, stack, note};
    function widget(spec) {
      const root = el("div", "wk"), failed = attrs(el("p", "wk-failed"), {role: "alert"}), heard = attrs(el("div", "wk-heard"), {role: "status"}), at = doc.currentScript;
      if (at?.parentElement && at.parentElement !== doc.head) at.before(root); else doc.body.append(root);
      const fail = e => { put(failed, say("failed", {reason: e?.message || String(e)})); root.prepend(failed); console.error(e); };
      try {
        need(Array.isArray(spec?.view), "waffle.widget needs view, a list of blocks");
        const params = Object.entries(spec.params || {}), start = Object.fromEntries(params.map(([k, p]) => [k, p.value])), now = {...start}, controls = new Map(), blocks = [];
        const all = p => ({...p, ...spec.calc?.({...p})}), before = all(start);
        // What can be handed back: a quantity of a part or a net. The app writes the words and the button for it, under the figure.
        const bound = params.filter(([, p]) => (p.ref || p.net) && known(p.value) && unitOf(p.unit).known);
        for (const [k, p] of bound) need(!p.of || K.properties.includes(p.of), `${k}: of is one of ${K.properties.join(", ")}`);
        need(bound.length < 9, "at most 8 params with ref or net");
        const tell = () => { if (bound.length) window.waffleArtifact.values(bound.map(([k, p]) => ({ref: p.ref, net: p.net, of: p.of, unit: p.unit, start: start[k], value: now[k]}))); };
        K.given = x => Object.values(now).includes(x);
        let frame = 0, held = false;
        function draw() {
          frame = 0;
          try {
            const v = {...all(now), before};
            for (const b of blocks) b.draw(v, held);
            for (const [k, c] of controls) c.show(now[k]);
            failed.remove();
            if (root.clientWidth) root.dataset.drawn = ""; // with no width a chart has not drawn yet
          } catch (e) { fail(e); }
          if (!held) put(heard, blocks.map(b => b.told?.()).filter(Boolean).join(". "));
        }
        function set(k, x, done) { now[k] = x; held = !done; tell(); frame ||= requestAnimationFrame(draw); }
        function sliders(keys) {
          const node = el("div", "wk-params");
          for (const [k, p] of params) if (keys === true || keys.includes(k)) { controls.set(k, control(k, p, before, (x, done) => set(k, x, done))); node.append(controls.get(k).row); }
          return {node, draw() {}};
        }
        for (const b of params.length && !spec.view.some(b => b?.params) ? [...spec.view, {params: true}] : spec.view) {
          const kind = Object.keys(b || {})[0], make = kind === "params" ? sliders : BLOCKS[kind];
          need(make, `view: "${kind}" is not a block. Use ${Object.keys(BLOCKS).join(", ")} or params`);
          blocks.push(make(b[kind])); root.append(blocks.at(-1).node);
        }
        window.addEventListener("widgetreset", () => {
          const [first] = bound.filter(([k]) => !same(now[k], start[k]));
          for (const [k] of bound) set(k, start[k], true);
          if (first) controls.get(first[0])?.row.querySelector("input,select").focus({preventScroll: true});
        });
        root.append(heard);
        draw(); tell();
        let width = root.clientWidth;
        window.addEventListener("themechange", () => draw());
        new ResizeObserver(() => { if (root.clientWidth !== width) { width = root.clientWidth; draw(); } }).observe(root);
      } catch (e) { root.textContent = ""; fail(e); }
    }
    globalThis.waffle = Object.freeze({widget, format: (x, unit) => format(x, unit, {trim: true})});
  }

  const CSS = `
.wk{--small:calc(11px*var(--fs-scale));--axis:color-mix(in srgb,var(--ink) 40%,var(--paper));--rail:color-mix(in srgb,var(--ink) 32%,var(--paper));display:grid;grid-template-columns:minmax(0,1fr);gap:14px;font-size:calc(12px*var(--fs-scale));line-height:1.35;-webkit-user-select:none;user-select:none;cursor:default}
.wk [hidden]{display:none!important}
.wk svg{display:block;overflow:visible}
.wk text{font-size:var(--small);fill:var(--muted);font-variant-numeric:tabular-nums}
.wk .wk-strong{fill:var(--ink);font-weight:500}
.wk-quiet,.wk-axis,.wk-tip span{color:var(--muted)}
.wk-axis,.wk-tip,.wk-state{font-size:var(--small)}
.wk-num{font-variant-numeric:tabular-nums}
.wk button.wk-name{display:inline;padding:0;border:0;border-radius:var(--r-sm);background:none;color:var(--ink)}
.wk .wk-name:hover{color:var(--link);fill:var(--link)}
.wk-figures{display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:0 16px;margin-top:-12px}
.wk-figure{display:grid;margin-top:12px;grid-row:span 3;grid-template-rows:subgrid}
.wk-figure>.wk-quiet{align-self:end}
.wk-value{display:flex;align-items:baseline;gap:4px;margin-top:1px;color:var(--muted);font-weight:500;white-space:nowrap}
.wk-value .wk-num{color:var(--ink);font-size:calc(20px*var(--fs-scale));font-weight:600;line-height:1.25;letter-spacing:-.01em}
.wk-value [data-unknown]{color:inherit;font-size:calc(14px*var(--fs-scale));font-weight:500;line-height:1.786;letter-spacing:0}
.wk-state{display:flex;gap:3px;min-height:1.35em;margin-top:1px;color:var(--muted)}
.wk-mark{flex:none;width:12px;height:12px;margin-top:1.5px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.wk [data-state=ok] .wk-mark{color:var(--success)}
.wk [data-state=warning]{color:var(--warning)}
.wk [data-state=error]{color:var(--error)}
.wk-axis{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 12px;margin-bottom:4px}
.wk-axis-x{margin:1px 4px 0 0}.wk-band{flex:1}.wk-none{display:grid;place-items:center;height:100%}
.wk-legend{display:flex;flex-wrap:wrap;gap:2px 12px}
.wk i{display:inline-block;width:10px;height:2px;margin-right:5px;border-radius:var(--r-sm);vertical-align:.3em;background:var(--c)}
.wk i.wk-key-bars{height:8px;vertical-align:-.05em}.wk i.wk-key-points{width:8px;height:8px;border-radius:var(--r-pill);vertical-align:-.05em}
.wk-plot>div:first-child{height:100%}.wk-plot{position:relative;touch-action:pan-y;border-radius:var(--r-md)}
.wk-over{position:absolute;inset:0;pointer-events:none}
.wk-s0{--c:var(--chart-1)}.wk-s1{--c:var(--chart-2)}.wk-s2{--c:var(--chart-3)}.wk-s3{--c:var(--chart-4)}.wk-q{--c:var(--placeholder)}.wk-now{--c:var(--ink)}
.wk path{fill:none}
.wk-grid,.wk-fine{stroke:var(--line)}.wk-fine{opacity:.35}.wk-base{stroke:var(--axis)}
.wk-line{stroke:var(--c);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.wk-line.wk-q{stroke-width:1.5}.wk-line.wk-s3{stroke-dasharray:6 4}
.wk .wk-area,.wk .wk-bar{fill:var(--c)}.wk-area{opacity:.1}
.wk-dot{fill:var(--c);stroke:var(--paper);stroke-width:2}
.wk-zone{stop-color:var(--error);stop-opacity:.16}.wk-zone[offset]{stop-opacity:0}
.wk-limit{stroke:var(--error);stroke-dasharray:5 3}.wk-limit.wk-plain{stroke:var(--muted)}
.wk text.wk-tag{fill:var(--ink);paint-order:stroke;stroke:var(--paper);stroke-width:3px;stroke-linejoin:round}
.wk-cross{stroke:var(--muted);opacity:.6}
.wk-tip{position:absolute;top:4px;padding:5px 8px;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--popover);box-shadow:var(--elev-1);white-space:nowrap;pointer-events:none}
.wk-tip b{font-weight:600;font-variant-numeric:tabular-nums}
.wk-bars{display:grid;grid-template-columns:fit-content(45%) minmax(60px,1fr) auto;gap:6px 10px}
.wk-bar-row{display:grid;grid-template-columns:subgrid;grid-column:1/-1;align-items:center}
.wk-bar-row .wk-num{text-align:end}
.wk-track{display:flex;align-items:center;height:16px;border-left:1px solid var(--axis)}
.wk-fill{height:10px;border-radius:0 var(--r-md) var(--r-md) 0;background:var(--chart-1)}
.wk .wk-fill[data-state=warning]{background:var(--warning)}.wk .wk-fill[data-state=error]{background:var(--error)}
.wk-bars-end{align-items:stretch;padding-bottom:14px;margin-bottom:-6px;pointer-events:none}
.wk-bars-end>div{grid-column:2;position:relative;color:var(--muted);font-size:var(--small)}
.wk-bars-end>div::before{content:"";position:absolute;inset:0 auto -14px var(--at);border-left:1px dashed var(--error)}
.wk-bars-end span{position:absolute;bottom:-15px;left:calc(var(--at) + 6px);white-space:nowrap}
.wk-bars-end [data-end] span{left:auto;right:calc(100% - var(--at) + 6px)}
.wk-scroll{overflow-x:auto}
.wk-table{font-size:inherit}
.wk-table :is(th,td){padding:5px 0 5px 16px;color:var(--ink);font-weight:400;vertical-align:baseline}
.wk-table :is(th,td):first-child{padding-left:0}
.wk-table thead th{padding-top:0;color:var(--muted);font-size:var(--small);vertical-align:bottom}
.wk-table tbody tr:last-child>*{border:0}
.wk-table [data-num]{text-align:end;font-variant-numeric:tabular-nums;white-space:nowrap}
.wk-table .wk-mark{display:inline-block;margin:0 3px 0 0;vertical-align:-.15em}
.wk-wire{stroke:var(--ink);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.wk circle.wk-wire{fill:var(--paper)}.wk-node{fill:var(--ink)}.wk-cut{stroke:var(--paper);stroke-width:4}
.wk-core{fill:color-mix(in srgb,var(--ink) 7%,transparent)}.wk-copper{fill:color-mix(in srgb,var(--ink) 45%,var(--paper))}.wk-trace{fill:var(--chart-1)}
.wk-params{display:grid;grid-template-columns:fit-content(45%) minmax(72px,1fr) auto;column-gap:12px}
.wk-param{display:grid;grid-template-columns:subgrid;grid-column:1/-1;align-items:center;min-height:28px}
.wk-param>:nth-child(2):not(.wk-slide){grid-column:2/-1;justify-self:end}
.wk-why{grid-column:1/-1;justify-self:end;padding-top:3px;color:var(--error);font-size:var(--small)}.wk-why:empty{display:none}
.wk-param>output{text-align:end}
.wk-slide{position:relative}
.wk-slide[data-start]::before{content:"";position:absolute;top:calc(50% - 7px);left:calc(6px + (100% - 14px)*var(--at));width:2px;height:14px;border-radius:var(--r-sm);background:var(--muted)}
.wk input[type=range]{appearance:none;-webkit-appearance:none;display:block;position:relative;width:100%;height:24px;margin:0;background:none;cursor:default}
.wk input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:var(--r-pill);background:var(--rail)}
.wk input[type=range]::-webkit-slider-thumb{appearance:none;-webkit-appearance:none;box-sizing:border-box;width:14px;height:14px;margin-top:-5px;border:2px solid var(--paper);border-radius:var(--r-pill);background:var(--primary);box-shadow:var(--elev-1)}
.wk input[role=switch]{appearance:none;-webkit-appearance:none;width:34px;height:20px;margin:0;border:1px solid var(--rail);border-radius:var(--r-pill);background:radial-gradient(circle,var(--focus-edge-light) 7.5px,transparent 8px) 1px 50%/16px 16px no-repeat var(--rail);transition:background-position var(--motion-toggle),background-color var(--motion-toggle)}
.wk input[role=switch]:checked{border-color:var(--primary);background-color:var(--primary);background-position-x:15px}
.wk :is(input[type=text],select){box-sizing:border-box;height:24px;max-width:100%;padding:0 8px;border:1px solid var(--input-line);border-radius:var(--r-lg);background:var(--field) calc(100% - 5px)/14px no-repeat;text-align:end}
.wk input[type=text]{width:100px;-webkit-user-select:text;user-select:text;font-variant-numeric:tabular-nums}
.wk input[aria-invalid=true]{border-color:var(--error)}
.wk .wk-param select{appearance:none;-webkit-appearance:none;padding-right:22px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23888' stroke-width='1.6'%3E%3Cpath d='M4.5 6.5 8 10l3.5-3.5'/%3E%3C/svg%3E")}
.wk-segments{display:flex;gap:2px;padding:2px;border-radius:var(--r-lg);background:var(--button-face)}
.wk-segments label{position:relative;padding:0 8px;border-radius:var(--r-md);color:var(--muted);font-weight:500;line-height:20px;white-space:nowrap}
.wk-segments label:has(:checked){background:var(--segment-on);color:var(--ink)}
.wk-segments label:has(:focus-visible){outline:2px solid var(--focus);outline-offset:-2px}
.wk-segments input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0}
.wk-failed{color:var(--error)}.wk-failed~*{opacity:.4}.wk:not([data-drawn])>.wk-failed~:not(.wk-params){display:none}
.wk-heard{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@media (min-width:560px){.wk{gap:18px}.wk-figures{grid-template-columns:repeat(var(--n),minmax(0,200px))}
.wk-params{grid-template-columns:fit-content(24%) 1fr auto 12px fit-content(24%) 1fr auto}.wk-param{grid-column:1/4}.wk-param:nth-child(even){grid-column:5/8}}
@media (any-pointer:coarse){.wk-param,.wk input[type=range]{min-height:44px}.wk :is(input[type=text],select){height:36px}.wk-segments label{line-height:32px}}
@media (prefers-reduced-motion:reduce){.wk input[role=switch]{transition:none}}
@media (forced-colors:active){.wk{--chart-1:Highlight;--chart-2:CanvasText;--chart-3:LinkText;--chart-4:GrayText;--placeholder:CanvasText;--line:GrayText;--ink:CanvasText;--muted:CanvasText;--error:CanvasText;--warning:CanvasText;--paper:Canvas}.wk-fine,.wk-zone{display:none}.wk input:is([type=range],[role=switch]){appearance:auto;-webkit-appearance:auto}}
`.trim();

  const GUIDE = `Show a small interactive figure in the answer, or in a side pane with placement "pane". html is one script that calls waffle.widget({params, calc, view}). Waffle draws it in its own look, for light and dark, 330 px and wide, mouse, touch, keyboard and screen reader, and recomputes it while a slider moves. Write no CSS and no heading (title is the heading). It runs offline in a sandbox.

<script>
waffle.widget({
  params: {
    C: {ref: "C1", unit: "F", value: 2.2e-6, min: 1e-10, max: 2.2e-6, steps: "E12"},
    R: {name: "Source resistance", unit: "Ω", value: 909, min: 100, max: 1e4, step: 1}
  },
  calc: p => ({fc: 1 / (2 * Math.PI * p.R * p.C)}),
  view: [
    {figures: [{name: "Corner", value: v => v.fc, unit: "Hz", min: 1000}]},
    {chart: {
      x: {name: "Frequency", unit: "Hz", min: 1, max: 1e6, log: true}, y: {name: "Gain", unit: "dB", min: -60, max: 0},
      lines: [{name: "Now", y: (f, v) => -10 * Math.log10(1 + (f / v.fc) ** 2)}, {name: "Before", quiet: true, y: (f, v) => -10 * Math.log10(1 + (f / v.before.fc) ** 2)}],
      marks: [{name: "Corner", x: v => v.fc, on: "Now"}]
    }}
  ]
});
</script>

Any value in view may be a function of v: the params, what calc returns, and v.before, the same for the starting values. Give numbers in the unit you name, best the base unit (2.2e-6 with "F"): Waffle writes 2.2 µF. A value that is not finite reads "not known"; never invent one. Any text may hold {ref:C1} or {net:VBUS}: a name that shows the object in the design. Where a block takes name, it also takes ref or net.
params, by key: value with min and max is a slider (step: 0.5, or steps: "E3" to "E96", "decades", "1-2-5", "log" or a list); value alone is a number field; true or false is a switch; options: [35e-6, {value: 2, name: "Inner"}] is a choice. A param with ref or net stands for that part or net: start it at the value read from the design, which Waffle compares. If it is a number with a unit, the user can hand the value they tried back to you as a question. With net, and for what is not the main value of a part, say of what: of: "width", "gap", "clearance", "length", "diameter", "drill", "voltage", "current", "power" or "frequency". A param without ref or net is only a what-if.
view, in this order on the page:
- {figures: [{name, value, unit, digits, min, max, state, note}]}: at most 4 results. min and max are limits and set the state; else state is "ok", "warning" or "error".
- {chart: {x: {name, unit, min, max, log}, y: the same, lines: [{name, y: (x, v) => number, or points: [[x, y]], fill, quiet}], bars: [{name, points}], points: [{name, points}], limits: [{name, max, or min, or x}], marks: [{name, x, y, or on: "line name"}]}}: at most 4 series besides quiet ones, one y axis. A log axis needs min, limits and values above 0. A curve is followed to its peaks, but a pulse narrower than a thousandth of the axis needs points. A limit's value is added to its name.
- {bars: {unit, max, limit: "name of max", rows: [{name, value, state}]}}: compares parts of a whole or loads.
- {table: {columns: ["Part", {name, unit, digits}], rows: [{ref, cells: [value, {value, state}]}]}}: cells are the columns after the first.
- {circuit: ["VIN", {series: "R", ref, value}, {shunt: "C", ref, value}, "VOUT"]}: a chain from left to right; R C L D S(switch) V I Z(load).
- {stack: {unit: "mm", layers: [{name, copper: true, thickness, traces: [{width, gap}]}, {name, thickness, er}]}}: a cross-section from the top.
- {note: "text"}: one line for the formula, its source or an assumption.
- {params: true}: where the controls stand; without it they come last.
Lead with the figure that answers the question, then one chart or drawing, at most 4 controls. Raw HTML is for what no block can show: Waffle's classes and tokens, data-probe-ref and data-probe-net.`;
  // What of a part or net a value can be, for the words of the question.
  const PROPERTIES = Object.freeze(["width", "gap", "clearance", "length", "diameter", "drill", "voltage", "current", "power", "frequency"]);
  const PARTS = [numbers, base, axes, tiles, readings, plots, drawings, controls, assembly], text = {words: {}};
  numbers(text);
  /** The kit as a script of the frame. @param {Record<string, string>} words texts in the user's language */
  const source = words => "(()=>{const K=" + JSON.stringify({words, properties: PROPERTIES}).replace(/</g, "\\u003c") + ";" + PARTS.map(part => "(" + String(part).replace(/^\s+(?:\/\/.*\n\s*|\/\*[^]*?\*\/\s*)*/gm, "") + ")(K);").join("\n") + "})();";
  return Object.freeze({CSS, GUIDE, PROPERTIES, source, numbers: Object.freeze({full: text.full, same: text.same, unitOf: text.unitOf})});
})();
