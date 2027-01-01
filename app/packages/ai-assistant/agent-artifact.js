"use strict";
// Interactive Sandboxed HTML Artifacts for the Agent view (WaffleAgentArtifact).
// Renders interactive visualizations inline in the transcript
// (flush transparent layout, auto-height <= 540px narrow / 720px wide) or in a dedicated
// tearable WaffleToolSurface pane, with live Waffle theme token synchronization and
// validated spatial canvas cross-probing via window.waffleArtifact.probe(...). A figure has no network: see LOCK for what
// holds that, and for what is left. Every frame holds the widget kit
// (agent-widget-kit.js). A widget tells which quantities of the design are tried in it; the row under the frame, which is
// the app's own, compares them with the design and hands one to the composer as a question.
// Pure helpers (buildDocument, normalizeSpec, extractFencedArtifacts, validateProbeTarget, validateValues)
// run headless without DOM access.
if (!globalThis.WaffleAgentWidgetKit && typeof require === "function") require("./agent-widget-kit.js");
globalThis.WaffleAgentArtifact = (() => {
  const G = globalThis;
  const MAX_HTML_BYTES = 256 * 1024;
  const MAX_TITLE = 120;
  const MAX_ID = 120;
  const MAX_VALUES = 8;
  const MIN_HEIGHT = 56;
  const DEFAULT_INLINE_HEIGHT = 120;
  const INLINE_CAP_NARROW = 540;
  const INLINE_CAP_WIDE = 720;
  const DRAWN = 3000; // ms until a figure that no window shows is given up
  // A figure's scripts carry the nonce, so that an address "javascript:…" runs none: it would make a new document without LOCK.
  // The first policy still keeps those from elsewhere out, which the nonce alone would let in.
  const NONCE = "figure", NO_ADDRESS = "script-src 'nonce-" + NONCE + "'; script-src-attr 'unsafe-inline'";
  const CSP_POLICY = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join("; ");

  const t = G.WaffleI18n.define({
    "agent.widget_use": "Use {value} for {name}", "agent.widget_use_of": "Use {value} for the {what} of {name}", "agent.widget_use_all": "Use these values", "agent.widget_reset": "Reset",
    "agent.widget_same": "Unchanged from the design: {names}.", "agent.widget_other": "{name} is {value} in the design.", "agent.widget_unchecked": "Not compared with the design: {names}.",
    "agent.widget_refused": "This figure offers values that Waffle cannot pass on.", "agent.widget_left": "The project has changed since this figure was drawn.",
    "agent.widget_width": "width", "agent.widget_gap": "gap", "agent.widget_clearance": "clearance", "agent.widget_length": "length", "agent.widget_diameter": "diameter", "agent.widget_drill": "drill",
    "agent.widget_voltage": "voltage", "agent.widget_current": "current", "agent.widget_power": "power", "agent.widget_frequency": "frequency",
    "agent.widget_start": "{value} at the start", "agent.widget_band": "Too fine to draw, shown as its range", "agent.widget_range": "{from} to {to}",
    "agent.widget_unknown": "not known", "agent.widget_over": "over {value}", "agent.widget_under": "under {value}",
    "agent.widget_max": "max {value}", "agent.widget_min": "min {value}", "agent.widget_on": "On", "agent.widget_off": "Off", "agent.widget_chart": "chart",
    "agent.widget_against": "{y} against {x}", "agent.widget_number": "Enter a number, such as 4.7k", "agent.widget_failed": "This figure could not be drawn: {reason}", "agent.widget_partly": "A part of this figure did not run: {reason}"
  });
  // What of a part or net a value is, in words. The kit's own list says which there are.
  const PROPERTY = {width: () => t("agent.widget_width"), gap: () => t("agent.widget_gap"), clearance: () => t("agent.widget_clearance"), length: () => t("agent.widget_length"), diameter: () => t("agent.widget_diameter"),
    drill: () => t("agent.widget_drill"), voltage: () => t("agent.widget_voltage"), current: () => t("agent.widget_current"), power: () => t("agent.widget_power"), frequency: () => t("agent.widget_frequency")};
  // The words of the kit. What it fills in itself stays as {value} or {reason}.
  const kitWords = () => {
    const hole = {value: "{value}", x: "{x}", y: "{y}", reason: "{reason}", from: "{from}", to: "{to}"};
    return {start: t("agent.widget_start", hole), band: t("agent.widget_band"), range: t("agent.widget_range", hole), unknown: t("agent.widget_unknown"),
      over: t("agent.widget_over", hole), under: t("agent.widget_under", hole), max: t("agent.widget_max", hole), min: t("agent.widget_min", hole),
      on: t("agent.widget_on"), off: t("agent.widget_off"), chart: t("agent.widget_chart"), against: t("agent.widget_against", hole), number: t("agent.widget_number"), failed: t("agent.widget_failed", hole), partly: t("agent.widget_partly", hole)};
  };

  const mounted = new Map();
  const winListeners = new Map();
  let offTheme = null, offChange = null, paneHandle = null, paneArtifact = null, paneBody = null, idSeq = 0;

  function utf8Bytes(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  function nextInstanceId() {
    if (G.crypto?.getRandomValues) {
      const buf = new Uint8Array(12);
      G.crypto.getRandomValues(buf);
      return "wa-" + Array.from(buf, b => b.toString(16).padStart(2, "0")).join("");
    }
    return "wa-" + (++idSeq) + "-" + Math.random().toString(36).slice(2, 12);
  }

  function clampStr(v, max) {
    return typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : "";
  }

  function escapeAttr(str) {
    return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function safeJsonInScript(value) {
    return JSON.stringify(value)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  }

  function safeCssValue(val) {
    return String(val ?? "").replace(/[<>\\;{}]/g, "").replace(/\/\*|\*\//g, "").trim();
  }

  /** A text in turns of markup and of a whole script, read once from front to back: a hostile text costs no more than a long one. */
  function scriptsApart(text) {
    const parts = [], open = /<script\b/gi, close = /<\/script\s*>/gi;
    let from = 0;
    for (let at; (at = open.exec(text)); from = open.lastIndex = close.lastIndex) {
      close.lastIndex = at.index;
      if (!close.exec(text)) break;
      parts.push(text.slice(from, at.index), text.slice(at.index, close.lastIndex));
    }
    return [...parts, text.slice(from)];
  }
  const EXTERNAL = /^<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:|\/\/|file:|wss?:)/i, UNSEEN = /<\/?(?:link|meta|html|head|body)\b[^>]*>|<!doctype\b[^>]*>/gi;

  /** A figure's own text without a link, frame or shadow root that the browser would read as one, and with the nonce on its scripts.
   *  What shows as nothing is taken out first, of the markup only. After that nothing is taken out, so no two halves of a tag join. */
  function sanitizeHtml(raw) {
    if (typeof raw !== "string") return "";
    return scriptsApart(raw)
      .map((part, i) => {
        if (i % 2) return EXTERNAL.test(part) ? "" : part;
        const end = part.lastIndexOf(">") + 1; // behind it no tag ends, and each try would read on to the end of the text
        return part.slice(0, end).replace(UNSEEN, "") + part.slice(end);
      }).join("")
      .replace(/<(?=\/?(?:link|iframe|frame|fencedframe|portal|object|embed|base|meta))/gi, "< ") // the same comparison in a script, and no tag
      .replace(/shadowrootmode/gi, "noshadow")
      .replace(/<script(?=[\s/>])/gi, "<script nonce=" + NONCE + " ");
  }

  function normalizeSpec(raw) {
    if (!raw || typeof raw !== "object") throw Error("Artifact specification must be an object.");
    const html = typeof raw.html === "string" ? raw.html.trim() : "";
    if (!html) throw Error("Artifact html is required.");
    if (utf8Bytes(html) > MAX_HTML_BYTES) {
      throw Error("Artifact HTML exceeds the " + Math.round(MAX_HTML_BYTES / 1024) + " KiB limit.");
    }
    const placement = raw.placement === "pane" ? "pane" : "inline";
    const title = clampStr(raw.title, MAX_TITLE) || "Interactive visual";
    const summary = clampStr(raw.summary, 240);
    const kind = clampStr(raw.kind, 40) || "html";
    const height = Number.isFinite(raw.height) ? Math.max(MIN_HEIGHT, Math.min(INLINE_CAP_WIDE, Math.round(raw.height))) : null;
    return {
      id: clampStr(raw.id, 64) || ("art-" + (++idSeq) + "-" + Date.now().toString(36)),
      title, summary, kind, placement, html, height
    };
  }

  // Extract ```waffle-artifact ...``` blocks from assistant prose so API and CLI models alike
  // can emit interactive visuals without requiring custom markup tags. room: how many more the question may draw; the rest stays text.
  function extractFencedArtifacts(text, room = Infinity) {
    if (typeof text !== "string" || !text.includes("```")) return {text: String(text || ""), artifacts: []};
    const artifacts = [];
    const re = /```(?:waffle-artifact|html-artifact)([^\n]*)\n([\s\S]*?)```/gi;
    const cleaned = text.replace(re, (full, metaRaw, body) => {
      const html = String(body || "").trim();
      if (!html || utf8Bytes(html) > MAX_HTML_BYTES || artifacts.length >= room) return full;
      let title = "", placement = "inline", summary = "";
      const meta = String(metaRaw || "").trim();
      if (meta.startsWith("{") && meta.endsWith("}")) {
        try {
          const parsed = JSON.parse(meta);
          if (parsed && typeof parsed === "object") {
            title = clampStr(parsed.title, MAX_TITLE);
            if (parsed.placement === "pane") placement = "pane";
            summary = clampStr(parsed.summary, 240);
          }
        } catch { /* silent: optional-cache */ }
      } else if (meta) {
        const tm = /title="([^"]+)"/i.exec(meta) || /title=([^\s]+)/i.exec(meta);
        if (tm) title = clampStr(tm[1], MAX_TITLE);
        if (/\bplacement=pane\b/i.test(meta) || /\bpane\b/i.test(meta)) placement = "pane";
      }
      if (!title) {
        const h = /<title>([^<]{1,120})<\/title>/i.exec(html) || /<h[1-3][^>]*>([^<]{1,120})<\/h[1-3]>/i.exec(html);
        if (h) title = clampStr(h[1], MAX_TITLE);
      }
      try {
        artifacts.push(normalizeSpec({title: title || "Interactive visual", summary, placement, html}));
        return "";
      } catch {
        // silent: probe
        return full;
      }
    }).replace(/\n{3,}/g, "\n\n").trim();
    return {text: cleaned, artifacts};
  }

  // Read live Waffle CSS tokens from the host document and map to standard semantic artifact tokens.
  function readThemeTokens(targetDoc = G.document) {
    const fallbackDark = {
      "--app": "#1d1d1d", "--panel": "#303030", "--soft": "#393939", "--raised": "#464646", "--line": "#474747",
      "--ink": "#e2e2e2", "--muted": "#b9b9b9", "--faint": "#a9a9a9", "--accent": "#0a84ff",
      "--primary": "#0974e0", "--on-primary": "#ffffff", "--button": "#3c3c3c", "--button-line": "#989898",
      "--focus": "#45a2ff", "--success": "#9fe0b0", "--warning": "#f0c46a", "--error": "#ffa29e",
      "--info": "#7cc2ff", "--insight": "#b7a2ff",
      "--focus-edge-light": "#fff", "--r-sm": "2px", "--r-md": "4px", "--input-line": "#929292", "--field": "#222", "--menu-bg": "#2d2d2d", "--elev-1": "0 2px 8px #0007", "--button-face": "#3c3c3c",
      "--button-face-hover": "#4a4a4a", "--segment-on": "#5e5e5e", "--fs-scale": "1", "--motion-toggle": "160ms", "--motion-move": "1",
      "--font-ui": "system-ui, -apple-system, sans-serif", "--mono": "ui-monospace, monospace", "--r-lg": "6px", "--r-pill": "999px"
    };
    const root = targetDoc?.documentElement;
    const cs = root && G.getComputedStyle ? G.getComputedStyle(root) : null;
    // The scheme the theme declares: a frame of the other scheme gets an opaque ground of its own.
    const dark = cs?.colorScheme !== "light";
    const get = name => safeCssValue(cs?.getPropertyValue(name)?.trim() || fallbackDark[name] || "");
    const app = get("--app"), panel = get("--panel"), soft = get("--soft"), raised = get("--raised");
    const line = get("--line"), ink = get("--ink"), muted = get("--muted"), faint = get("--faint");
    const accent = get("--accent"), primary = get("--primary"), onPrimary = get("--on-primary");
    const buttonBg = get("--button"), buttonLine = get("--button-line"), focus = get("--focus") || accent;
    const success = get("--success") || get("--ok-ink"), warning = get("--warning"), error = get("--error") || get("--danger");
    const info = get("--info"), insight = get("--insight");
    const fontUi = get("--font-ui") || fallbackDark["--font-ui"];
    const mono = get("--mono") || fallbackDark["--mono"];
    return {
      dark,
      vars: {
        "--background": app,
        "--content": panel,
        "--surface": panel,
        "--card": soft || panel,
        "--sidebar": panel,
        "--border": line,
        "--card-border": line,
        "--foreground": ink,
        "--muted-foreground": muted,
        "--placeholder": faint,
        "--code-foreground": ink,
        "--primary": primary || accent,
        "--primary-foreground": onPrimary || "#ffffff",
        "--secondary": buttonBg || soft,
        "--secondary-foreground": ink,
        "--button-line": buttonLine || line,
        "--focus": focus,
        "--accent": accent,
        "--link": get("--accent-text") || accent,
        "--success": success,
        "--warning": warning,
        "--error": error,
        "--info": info,
        // The one accent, then the ink. Status colours are for states only, so no series wears one.
        "--chart-1": accent,
        "--chart-2": ink,
        "--chart-3": insight,
        "--chart-4": muted,
        "--font-ui": '"Waffle signs",' + fontUi,
        "--font-mono": '"Waffle signs",' + mono,
        "--r-lg": get("--r-lg"), "--r-pill": get("--r-pill"),
        "--app": app, "--panel": panel, "--soft": soft, "--raised": raised, "--line": line,
        "--ink": ink, "--muted": muted, "--mono": '"Waffle signs",' + mono,
        "--popover": get("--menu-bg"), "--motion-toggle": "calc(" + get("--motion-toggle") + "*" + get("--motion-move") + ")",
        ...Object.fromEntries(["--elev-1", "--focus-edge-light", "--r-sm", "--r-md", "--input-line", "--field", "--button-face", "--button-face-hover", "--segment-on", "--fs-scale"].map(name => [name, get(name)]))
      }
    };
  }

  function themeCssBlock(theme) {
    const entries = Object.entries(theme.vars || {})
      .filter(([k]) => /^--[a-zA-Z0-9_-]+$/.test(k))
      .map(([k, v]) => k + ":" + safeCssValue(v) + ";")
      .join("");
    return ":root{color-scheme:" + (theme.dark ? "dark" : "light") + ";" + entries + "}";
  }

  // Compact, offline-first Waffle-aligned styling inside the sandboxed frame.
  function baseStyleSheet(placement) {
    const bg = placement === "pane" ? "var(--surface)" : "transparent";
    // Inline, the frame stands 3 px out on each side (ai-workbench.css), so that a focus ring at its edge is whole.
    const pad = placement === "pane" ? "14px 16px" : "3px";
    return [
      '@font-face{font-family:"Waffle signs";src:local("STIXTwoMath-Regular");unicode-range:U+221D,U+2220-2222,U+2225-2226}', // as ai-workbench.css has it
      ":root{--paper:var(--surface)}",
      "*,*::before,*::after{box-sizing:border-box}",
      "html,body{margin:0;padding:0;min-width:0;background:" + bg + ";color:var(--foreground);font:12px/1.45 var(--font-ui);-webkit-font-smoothing:antialiased}",
      "body{padding:" + pad + ";overflow-x:hidden}",
      "h1,h2,h3,h4,p{margin:0}",
      "code,pre,.mono,.tabular{font-family:var(--font-mono);font-variant-numeric:tabular-nums}",
      "svg,canvas,img{max-width:100%}",
      "table{width:100%;border-collapse:collapse;font-size:12px}",
      "th,td{padding:5px 8px;text-align:left;border-bottom:1px solid var(--card-border)}",
      "th{color:var(--muted-foreground);font-weight:600;font-size:12px}",
      "button,input,select{font:inherit;color:inherit}",
      "button{background:var(--secondary);border:1px solid var(--button-line);border-radius:var(--r-lg);padding:4px 9px;cursor:default}",
      "button:hover{border-color:var(--accent)}",
      ":focus-visible{outline:2px solid var(--focus);outline-offset:1px}",
      "input[type=range]{accent-color:var(--primary);max-width:100%}",
      ".wa-card{background:var(--card);border:1px solid var(--card-border);border-radius:var(--r-lg);padding:10px 12px}",
      ".wa-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}",
      ".wa-grid{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(120px,1fr))}",
      ".wa-muted{color:var(--muted-foreground);font-size:12px}",
      ".wa-num{font-variant-numeric:tabular-nums}",
      ".wa-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:var(--r-pill);font-size:12px;border:1px solid var(--border);background:var(--surface)}",
      ".wa-probe,[data-waffle-probe],[data-probe-ref],[data-probe-net]{cursor:default;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:2px}",
      ".wa-probe:hover,[data-waffle-probe]:hover,[data-probe-ref]:hover,[data-probe-net]:hover{color:var(--accent)}",
      G.WaffleAgentWidgetKit.CSS
    ].join("\n");
  }

  // The ways out of the frame. Its policy stops every request: fetch, beacons, pings, images, fonts, styles, media, scripts
  // and workers. The sandbox stops forms, pop-ups, downloads and the page around it, and the policy that createIframe puts on
  // that page any other address in the frame. Three ways are under no policy, and LOCK takes them away before anything of
  // the figure runs:
  // - WebRTC, whose servers hear what a figure tells them. Its names go.
  // - A link: Chromium loads the page of rel=prerender, WebKit connects for rel=preconnect.
  // - A frame inside the figure, which would have both again.
  // A link or frame is made by a maker of elements or out of text, so each way to do either refuses them or goes.
  // sanitizeHtml does the same for the figure's own text, which the browser reads and not LOCK. The app's native bridge is in
  // reach of a frame of WebKit, and answers the main frame only (native/macos/main.swift).
  // A browser may also look up the name of an address that the frame tries to go to, and open an empty connection to it, before
  // it is stopped. Nothing is asked over it, but the name can hold data. WebKit does so for a click on a link to a new window,
  // also one that a script makes: links() follows none, and the macOS app turns the early connection off (native/macos/main.swift).
  // One way is left, and no page can close it: Chrome does so for every address that a script goes to, about 200 in ten seconds,
  // so there a figure can send thousands of characters without a click.
  const LOCK = `(function(){
  "use strict";
  var own=function(f){return Function.prototype.call.bind(f);},lower=own(String.prototype.toLowerCase),has=own(String.prototype.includes),run=Reflect.apply,look=Object.getOwnPropertyDescriptor,getter=function(o,name){return own(look(o,name).get);};
  var path=own(Event.prototype.composedPath),prevent=own(Event.prototype.preventDefault),typeOf=getter(Event.prototype,"type"),stops=getter(Event.prototype,"cancelable");
  var holds=own(Node.prototype.contains),nameOf=getter(Element.prototype,"localName"),spaceOf=getter(Element.prototype,"namespaceURI");
  var names=["link","iframe","frame","fencedframe","portal","object","embed"];
  function check(text,tag){
    var small=lower(tag?"<"+text:text);
    for(var i=0;i<names.length;i++)if(has(small,"<"+names[i])||tag&&has(small,":"+names[i]))throw new TypeError("A figure cannot have a link or frame element.");
  }
  function forget(o,which){Object.getOwnPropertyNames(o).forEach(function(k){if(which.test(k)&&!delete o[k])throw Error("This figure cannot be shown safely.");});}
  function guard(o,name,n,tag){
    var d=look(o,name),key=d.set?"set":"value",old=d[key];
    d[key]=function(){var text=arguments[n]===null?"":""+arguments[n];check(text,tag);arguments[n]=text;return run(old,this,arguments);};
    Object.defineProperty(o,name,d);
  }
  // No click in a figure reaches a link. This listener is the first on the way of every click that starts in the page, and only
  // such a click that can be stopped is let out. "use" shows a link of the drawing without naming it; all of MathML can be one.
  function links(e){
    var way=path(e);
    for(var i=0;i<way.length-2;i++){
      var name=nameOf(way[i]);
      if(name==="a"||name==="area"||name==="use"||spaceOf(way[i])==="http://www.w3.org/1998/Math/MathML"){prevent(e);return;}
    }
  }
  function only(o,name,may){var d=look(o,name),old=d.value;d.value=function(){return may(this,arguments[0])?run(old,this,arguments):false;};Object.defineProperty(o,name,d);}
  window.addEventListener("click",links,true);window.addEventListener("auxclick",links,true);
  only(HTMLElement.prototype,"click",function(o){return holds(document,o);});
  only(EventTarget.prototype,"dispatchEvent",function(o,e){var type=typeOf(e);return type!=="click"&&type!=="auxclick"||o===window||stops(e)&&holds(document,o);});
  forget(window,/RTC|^(DOMParser|XSLTProcessor)$/);
  forget(CustomElementRegistry.prototype,/^define$/);
  forget(DOMImplementation.prototype,/^createDocument$/);
  [Element.prototype,ShadowRoot.prototype,Document.prototype,Document].forEach(function(o){forget(o,/^(attachShadow|write|writeln|execCommand)$|^(?!inner|outer|insertAdjacent|get).*HTML/);});
  guard(Document.prototype,"createElement",0,true);guard(Document.prototype,"createElementNS",1,true);
  guard(Element.prototype,"innerHTML",0);guard(Element.prototype,"outerHTML",0);guard(Element.prototype,"insertAdjacentHTML",1);guard(Range.prototype,"createContextualFragment",0);
})();`;

  function bootstrapScript(instanceId, placement) {
    const idJson = safeJsonInScript(String(instanceId));
    const isInline = placement !== "pane";
    return [
      "(function(){",
      "var ID=" + idJson + ",lastH=0,raf=0,seen=0;",
      "function post(msg){try{parent.postMessage(msg,'*');}catch(e){}}",
      "function measure(){",
      "  raf=0;",
      "  if(!" + (isInline ? "true" : "false") + ")return;",
      "  var b=document.body,d=document.documentElement;",
      "  if(!b||!seen||b.clientWidth!==seen)return;", // what is drawn to a width is not drawn yet, the observer comes back
      "  var h=Math.ceil(Math.max(b.scrollHeight,b.offsetHeight,d?d.offsetHeight:0));",
      "  if(h>0&&Math.abs(h-lastH)>=2){lastH=h;post({type:'waffle-artifact-resize',instanceId:ID,height:h});}",
      "}",
      "function schedule(){if(!raf)raf=requestAnimationFrame(measure);}",
      "function triggerProbe(el,type,went){",
      "  var ref=el.getAttribute('data-probe-ref')||el.getAttribute('data-waffle-probe')||'';",
      "  var net=el.getAttribute('data-probe-net')||'';",
      "  var docId=el.getAttribute('data-probe-doc')||'';",
      "  if(ref||net)post({type:type,instanceId:ID,target:{ref:ref||undefined,net:net||undefined,documentId:docId||undefined},went:went===true});",
      "}",
      "var over=null,gone=false;", // as pointing() in agent-view.js
      "function pointAt(node,went){",
      "  var el=node&&node.closest?node.closest('[data-waffle-probe],[data-probe-ref],[data-probe-net]'):null;",
      "  if(el===over&&(gone||!went||!el))return;",
      "  over=el;gone=!!el&&went;",
      "  if(el)triggerProbe(el,'waffle-artifact-point',went);else post({type:'waffle-artifact-point',instanceId:ID,target:null});",
      "}",
      "window.waffleArtifact=Object.freeze({",
      "  probe:function(target){if(target&&typeof target==='object')post({type:'waffle-artifact-probe',instanceId:ID,target:target});},",
      "  values:function(values,moved){if(Array.isArray(values))post({type:'waffle-artifact-values',instanceId:ID,values:values,moved:moved===true});},",
      "  resize:schedule",
      "});",
      "window.addEventListener('message',function(ev){",
      "  var m=ev&&ev.data;if(m&&m.type==='waffle-artifact-reset')window.dispatchEvent(new Event('widgetreset'));",
      "  if(!m||m.type!=='waffle-artifact-theme'||!m.vars)return;",
      "  var r=document.documentElement;if(!r)return;",
      "  var ks=Object.keys(m.vars);",
      "  for(var i=0;i<ks.length;i++)r.style.setProperty(ks[i],m.vars[ks[i]]);",
      "  r.style.colorScheme=m.dark?'dark':'light';",
      "  r.classList.toggle('dark',!!m.dark);r.classList.toggle('light',!m.dark);",
      "  window.dispatchEvent(new CustomEvent('themechange',{detail:{dark:!!m.dark}}));",
      "});",
      "document.addEventListener('click',function(ev){",
      "  var el=ev.target&&ev.target.closest?ev.target.closest('[data-waffle-probe],[data-probe-ref],[data-probe-net]'):null;",
      "  if(el)triggerProbe(el,'waffle-artifact-probe');",
      "});",
      "document.addEventListener('pointermove',function(ev){if(ev.pointerType!=='touch')pointAt(ev.target,true);});",
      "document.addEventListener('keyup',function(ev){if(ev.key==='Tab'&&!ev.ctrlKey&&!ev.altKey&&!ev.metaKey)pointAt(ev.target,true);});",
      "document.addEventListener('focusin',function(ev){pointAt(ev.target,false);});",
      "document.addEventListener('focusout',function(){pointAt(null);});",
      "document.documentElement.addEventListener('pointerleave',function(){pointAt(null);});",
      "document.addEventListener('keydown',function(ev){",
      "  if(ev.key!=='Enter'&&ev.key!==' ')return;",
      "  var el=ev.target&&ev.target.closest?ev.target.closest('[data-waffle-probe],[data-probe-ref],[data-probe-net]'):null;",
      "  if(!el||el.tagName==='BUTTON'||el.tagName==='A'||el.tagName==='INPUT')return;",
      "  ev.preventDefault();triggerProbe(el,'waffle-artifact-probe');",
      "});",
      "if(typeof ResizeObserver==='function'){",
      "  var ro=new ResizeObserver(function(){seen=document.body.clientWidth;schedule();});",
      "  if(document.body)ro.observe(document.body);else document.addEventListener('DOMContentLoaded',function(){if(document.body)ro.observe(document.body);schedule();});",
      "}",
      "var wrong='';window.addEventListener('error',function(ev){if(!/^ResizeObserver/.test(ev.message))wrong=wrong||String(ev.error||ev.message);});",
      "window.addEventListener('load',function(){schedule();post({type:'waffle-artifact-drawn',instanceId:ID,error:wrong,height:document.body.scrollHeight});});",
      "document.addEventListener('DOMContentLoaded',schedule);",
      "})();"
    ].join("\n");
  }

  // Always wrap inside a fresh, outer HTML document whose very first <head> element is our CSP <meta>,
  // so comments or attribute values containing "<head>" can NEVER smuggle or suppress the CSP.
  function buildDocument(spec, {instanceId = "", theme = null, placement = null} = {}) {
    const norm = normalizeSpec(spec);
    const mode = placement || norm.placement || "inline";
    const t = theme || readThemeTokens();
    const cleaned = sanitizeHtml(norm.html);
    const headInject = [
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      '<meta http-equiv="Content-Security-Policy" content="' + escapeAttr(CSP_POLICY) + '">',
      '<meta http-equiv="Content-Security-Policy" content="' + escapeAttr(NO_ADDRESS) + '">',
      '<style id="waffle-artifact-theme">' + themeCssBlock(t) + "\n" + baseStyleSheet(mode) + "</style>",
      "<script nonce=" + NONCE + ">" + LOCK + "<\/script>",
      "<script nonce=" + NONCE + ">" + bootstrapScript(instanceId, mode) + "\n" + G.WaffleAgentWidgetKit.source(kitWords()) + "<\/script>"
    ].join("\n");
    const themeClass = t.dark ? "dark" : "light";
    return '<!DOCTYPE html><html class="' + themeClass + '"><head>\n' + headInject + "\n</head><body>\n" + cleaned + "\n</body></html>";
  }

  function validateProbeTarget(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = {};
    const ref = clampStr(raw.ref, MAX_ID);
    const net = clampStr(raw.net, MAX_ID);
    const itemId = clampStr(raw.itemId || raw.id, MAX_ID);
    const documentId = clampStr(raw.documentId || raw.docId, MAX_ID);
    if (ref) out.ref = ref;
    if (net) out.net = net;
    if (itemId) out.itemId = itemId;
    if (documentId) out.documentId = documentId;
    if (Array.isArray(raw.bounds) && raw.bounds.length === 4 && raw.bounds.every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e6)) {
      out.bounds = raw.bounds.slice();
    }
    if (!out.ref && !out.net && !out.itemId && !out.bounds) return null;
    return out;
  }

  // The quantities of the design that are tried in a widget: of a part or net, what of it, the number, its unit and the number
  // it started with. No text of the frame goes any further: the words are the app's, the name is looked up in the design.
  const Num = G.WaffleAgentWidgetKit.numbers;
  function validateValues(raw) {
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_VALUES) return null;
    const out = [];
    for (const c of raw) {
      const {ref, net, of, unit, start, value} = c || {}, id = ref ?? net;
      if (typeof id !== "string" || !id.trim() || id.length > MAX_ID || /\p{C}/u.test(id) || ref != null && net != null) return null;
      if (!Number.isFinite(value) || !Number.isFinite(start) || typeof unit !== "string" || !Num.unitOf(unit).known) return null;
      if (of != null && !G.WaffleAgentWidgetKit.PROPERTIES.includes(of)) return null;
      out.push({[ref != null ? "ref" : "net"]: id, unit: unit.trim(), start, value, ...(of != null && {of})});
    }
    return out;
  }
  const wordsOf = c => { const value = Num.full(c.value, c.unit), name = c.ref ?? c.net; return c.of ? t("agent.widget_use_of", {value, name, what: PROPERTY[c.of]()}) : t("agent.widget_use", {value, name}); };

  // ------------------------------------------------------------------ live DOM host, multi-window message & theme sync
  // What is known of a figure when the page is drawn again, by its id: its height, so that nothing moves as it comes into
  // view, and what it asked for, so that a new pick takes the place of the last one.
  const known = new Map();
  const kept = id => known.get(id) || known.set(id, {}).get(id);

  const capOf = ({iframe}) => (iframe.clientWidth || 360) < 520 ? INLINE_CAP_NARROW : INLINE_CAP_WIDE;
  /** What came of a figure once its frame has read it: {error, cut, missing}, or null where no window showed it in time. */
  function outcome(id) {
    return G.document ? new Promise(done => { kept(id).drawn = done; setTimeout(done, DRAWN, null); }) : Promise.resolve(null);
  }
  function drawn(rec, {error, height}) {
    kept(rec.id).drawn?.({error: clampStr(error, 300), cut: rec.placement === "inline" && height > capOf(rec) + 8,
      missing: rec.values ? facts(rec).flatMap(({found}, i) => found ? [] : [rec.values[i].ref ?? rec.values[i].net]) : []});
  }

  function applyInlineHeight(rec, rawHeight) {
    if (!rec || rec.placement !== "inline" || !rec.iframe?.isConnected) return;
    if (Number.isFinite(rawHeight) && rawHeight > 0) rec.lastHeight = rawHeight;
    const h = rec.lastHeight;
    if (!Number.isFinite(h) || h <= 0) return;
    const cap = capOf(rec);
    const clamped = Math.max(MIN_HEIGHT, Math.min(cap, Math.ceil(h)));
    rec.iframe.style.height = clamped + "px";
    kept(rec.id).height = clamped;
    if (rec.overflowNote) rec.overflowNote.hidden = h <= cap + 8;
  }

  function pruneDisconnected() {
    const activeWins = new Set();
    for (const [id, rec] of [...mounted.entries()]) {
      if (!rec.iframe?.isConnected) {
        rec.widthRo?.disconnect?.();
        mounted.delete(id);
      } else if (rec.win) {
        activeWins.add(rec.win);
      }
    }
    for (const [win, off] of [...winListeners.entries()]) {
      if (!activeWins.has(win)) {
        try { off(); } catch { /* silent: best-effort-cleanup */ }
        winListeners.delete(win);
      }
    }
    if (!mounted.size && offTheme) {
      offTheme(); offTheme = null;
      offChange?.(); offChange = null;
    }
  }

  function pushThemeToAll() {
    pruneDisconnected();
    for (const rec of mounted.values()) {
      const t = readThemeTokens(rec.iframe.ownerDocument);
      try {
        rec.iframe.contentWindow?.postMessage({type: "waffle-artifact-theme", vars: t.vars, dark: t.dark}, "*");
      } catch { /* silent: best-effort-cleanup */ }
    }
  }

  /** A frame may only move the user's view when they pressed something in it. The browser gives a sandboxed frame the focus
   *  only for a press, and tells how fresh the last one is. */
  const pressed = ({iframe}) => { const d = iframe.ownerDocument; return d.activeElement === iframe && d.defaultView.navigator.userActivation.isActive; };

  // ------------------------------------------------------------------ the values that are tried in a figure
  const FAMILY = {"Ω": "resistor", F: "capacitor", H: "inductor", Hz: "crystal", A: "fuse"};
  /** The main value of a part, in the unit asked for, or null where it cannot be told from its text. */
  function valueIn(item, doc, {of, unit}) {
    const h = G.WaffleNavHost, u = Num.unitOf(unit), family = !of && item && FAMILY[u.base];
    if (!family) return null;
    const shown = G.WaffleVariants?.displayItem(h.project(), doc, item, h.defs()) ?? item, read = G.WaffleGenericParts.parseValue(shown.value || h.defs().get(shown.def)?.value, family);
    return read ? read.value / u.mul : null;
  }
  /** What the design says of the values of a figure, looked up again only when the design or the names changed. */
  function facts(rec) {
    const h = G.WaffleNavHost, key = [h.revision(), h.project().id, h.doc()?.id, ...rec.values.map(c => [c.ref, c.net, c.of, c.unit].join())].join("\n");
    if (rec.facts?.key !== key) rec.facts = {key, list: rec.values.map(c => {
      const at = G.WaffleAgentView.locate(h, c), doc = at && h.project().documents.find(d => d.id === at.documentId);
      return {found: !!at, value: at ? valueIn(doc.items.find(i => i.id === at.id), doc, c) : null};
    })};
    return rec.facts.list;
  }
  const NAME = /^[\w+\-~./#$[\](){}]{1,40}$/; // of a part or net. Other words, of a figure or a design, are not repeated in the app's own row or in a question
  /** The row under a figure: how its values stand to the design, and what the user may take from it. */
  function paintValues(rec) {
    const {bar, values} = rec;
    if (!bar) return;
    bar.row.hidden = false;
    if (!values) { bar.note.textContent = t("agent.widget_refused"); bar.reset.hidden = bar.use.hidden = true; return; }
    const list = facts(rec), name = c => c.ref ?? c.net, tried = values.map((c, i) => ({c, ...list[i]})), moved = tried.filter(({c}) => !Num.same(c.value, c.start));
    const lost = tried.filter(q => !q.found), other = tried.filter(({c, value}) => value != null && !Num.same(c.start, value)), unread = tried.filter(q => q.found && q.value == null);
    rec.asked = moved.filter(({c, found, value}) => found && NAME.test(name(c)) && (value == null || !Num.same(c.value, value))).map(q => q.c);
    const said = lost.length ? lost.map(({c}) => G.WaffleAgentView.missing(NAME.test(name(c)) ? name(c) : undefined)) : other.map(({c, value}) => t("agent.widget_other", {name: name(c), value: Num.full(value, c.unit)}));
    const names = [...new Set((unread.length ? unread : tried).map(({c}) => name(c)))].join(", ");
    if (!said.length && !moved.length) said.push(unread.length ? t("agent.widget_unchecked", {names}) : t("agent.widget_same", {names}));
    bar.note.textContent = said.join(" ");
    bar.reset.hidden = !moved.length && !rec.moved; // it puts back every control of the figure
    bar.use.hidden = !rec.asked.length;
    if (rec.asked.length) bar.use.textContent = rec.asked.length > 1 ? t("agent.widget_use_all") : t("agent.widget_use", {value: Num.full(rec.asked[0].value, rec.asked[0].unit), name: name(rec.asked[0])});
  }
  function valuesBar(doc, rec) {
    const K = G.WaffleUIKit, row = K.el("div", "agent-artifact-values", null, doc), note = K.el("span", "ui-section-note", null, doc);
    const reset = K.button(t("agent.widget_reset"), {variant: "quiet", size: "sm", doc, run: () => { row.focus(); rec.iframe.contentWindow.postMessage({type: "waffle-artifact-reset"}, "*"); }});
    const use = K.button(t("agent.widget_use_all"), {size: "sm", doc, run: () => take(rec)});
    row.tabIndex = -1; // Reset goes away under the focus. The figure does not get it: that would count as a press in it
    row.hidden = true; row.append(note, reset, use);
    return {row, note, reset, use};
  }
  /** The values that were tried, as the words of a question in the composer. The user sends it. */
  async function take(rec) {
    if (rec.guard && !rec.guard()) { G.WaffleNavHost.info(t("agent.widget_left")); return; }
    paintValues(rec); // the design may have changed under the row
    if (!rec.asked.length) return;
    const text = rec.asked.map(c => wordsOf(c) + ".").join("\n"), instead = kept(rec.id).asked;
    kept(rec.id).asked = text;
    await G.WaffleNavCommon.askAgent(G.WaffleNavHost, {request: {text, instead}}, rec.guard ?? undefined);
  }

  function handleWindowMessage(ev) {
    const data = ev?.data;
    if (!data || typeof data !== "object" || typeof data.instanceId !== "string") return;
    const rec = mounted.get(data.instanceId);
    if (!rec || !rec.iframe?.isConnected || ev.source !== rec.iframe.contentWindow) return;
    if (data.type === "waffle-artifact-resize" && rec.placement === "inline") {
      applyInlineHeight(rec, Number(data.height));
    } else if (data.type === "waffle-artifact-point") {
      // Its look at an object lasts while the pointer rests in the figure, or the keyboard is there.
      if (!rec.guard || rec.guard()) rec.point?.(validateProbeTarget(data.target), data.went === true && (rec.iframe.matches(":hover") || rec.iframe.ownerDocument.activeElement === rec.iframe));
    } else if (data.type === "waffle-artifact-probe") {
      const target = validateProbeTarget(data.target);
      if (!target || !pressed(rec)) return;
      if (rec.guard && !rec.guard()) { G.WaffleNavHost.info(t("agent.widget_left")); return; }
      rec.go?.(target);
    } else if (data.type === "waffle-artifact-drawn") {
      drawn(rec, data);
    } else if (data.type === "waffle-artifact-values") {
      Object.assign(rec, {values: validateValues(data.values), moved: data.moved === true});
      paintValues(rec);
    }
  }

  function ensureListeners(targetWin) {
    if (!offTheme && typeof G.addEventListener === "function") {
      const onTheme = () => pushThemeToAll();
      G.addEventListener("atrium-theme", onTheme);
      offTheme = () => G.removeEventListener("atrium-theme", onTheme);
      offChange = G.WaffleNavHost.on("change", () => { for (const rec of mounted.values()) if (rec.values && rec.iframe.isConnected) paintValues(rec); }, {frame: true});
    }
    const win = targetWin || G;
    if (win && typeof win.addEventListener === "function" && !winListeners.has(win)) {
      win.addEventListener("message", handleWindowMessage);
      winListeners.set(win, () => win.removeEventListener("message", handleWindowMessage));
    }
  }

  /** A frame of this page is written by it and goes nowhere. Said with the first figure: in index.html it would hold up every start of the app. */
  function keepFrames(doc) {
    if (doc.getElementById("figure-policy")) return;
    const policy = Object.assign(doc.createElement("meta"), {id: "figure-policy", httpEquiv: "Content-Security-Policy", content: "frame-src 'none'"});
    doc.head.append(policy);
  }

  function createIframe(spec, {doc = G.document, placement = "inline", go = null, point = null, guard = null, overflowNote = null} = {}) {
    pruneDisconnected();
    keepFrames(doc);
    const instanceId = nextInstanceId();
    const iframe = doc.createElement("iframe");
    iframe.className = placement === "pane" ? "agent-artifact-frame agent-artifact-frame-pane" : "agent-artifact-frame";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("aria-label", spec.title); // a title would show as a tooltip over the figure
    iframe.setAttribute("loading", "eager");
    if (placement === "inline") {
      iframe.style.height = (kept(spec.id).height || spec.height || DEFAULT_INLINE_HEIGHT) + "px";
    }
    const win = doc.defaultView || G;
    const theme = readThemeTokens(doc);
    iframe.srcdoc = buildDocument(spec, {instanceId, theme, placement});
    const rec = {id: spec.id, iframe, win, placement, go, point, guard, overflowNote, lastHeight: spec.height || 0, widthRo: null};
    if (placement === "inline" && typeof win.ResizeObserver === "function") {
      let lastWide = (iframe.clientWidth || 360) >= 520;
      const ro = new win.ResizeObserver(() => {
        const nowWide = (iframe.clientWidth || 360) >= 520;
        if (nowWide !== lastWide) { lastWide = nowWide; applyInlineHeight(rec); }
      });
      ro.observe(iframe);
      rec.widthRo = ro;
    }
    rec.bar = valuesBar(doc, rec);
    mounted.set(instanceId, rec);
    ensureListeners(win);
    return {iframe, instanceId, values: rec.bar.row};
  }

  // As a page of its own, a figure stays in the frame that holds it in the app.
  const pageOf = spec => '<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="frame-src \'none\'"><title>' + escapeAttr(spec.title) + "</title></head>" +
    '<body style="margin:0"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" style="display:block;width:100vw;height:100vh;border:0" srcdoc="' + escapeAttr(buildDocument(spec, {placement: "pane"})) + '"></iframe></body></html>';

  function downloadHtml(spec) {
    const html = pageOf(spec);
    const safeName = (spec.title || "artifact").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "artifact";
    const h = G.WaffleNavHost;
    if (h?.exportFile) {
      Promise.resolve(h.exportFile(safeName + ".html", html)).then(ok => {
        if (ok) h.info("Exported " + safeName + ".html");
      }, err => h.info(err.message));
      return;
    }
    const blob = new Blob([html], {type: "text/html;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = G.document.createElement("a");
    a.href = url; a.download = safeName + ".html";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** A figure in the conversation. go(target) and point(target or null, went): what its names do, {ref, net, itemId, bounds, documentId}. */
  function renderInline(rawSpec, {doc = G.document, ...links} = {}) {
    const K = G.WaffleUIKit;
    const spec = normalizeSpec(rawSpec);
    const wrap = K.el("figure", "agent-artifact", null, doc);
    wrap.dataset.artifactId = spec.id;
    if (spec.placement === "pane") {
      const openBtn = K.button("Open pane", {size: "sm", doc, run: () => openPane(spec, links)});
      wrap.append(K.notice({
        title: spec.title + ".",
        text: spec.summary || "It opens in a pane of its own.",
        actions: [openBtn], doc
      }));
      return wrap;
    }

    const head = K.el("figcaption", "agent-artifact-head", null, doc);
    const title = K.el("span", "ui-section-title", spec.title, doc);
    const expandBtn = K.iconButton("popout", "Open in a pane", {size: "sm", doc, run: () => openPane(spec, links)});
    head.append(title, expandBtn);

    const overflowNote = K.el("div", "agent-artifact-overflow", null, doc);
    overflowNote.hidden = true;
    overflowNote.append(
      K.el("span", "ui-section-note", "Only the top is shown here.", doc),
      K.button("Open in a pane", {variant: "quiet", size: "sm", doc, run: () => openPane(spec, links)})
    );

    const {iframe, values} = createIframe(spec, {doc, placement: "inline", ...links, overflowNote});
    wrap.append(head, iframe, values, overflowNote);
    return wrap;
  }

  function paintPane(ctx, {spec, ...links}) {
    if (!paneBody || !spec) return;
    paneArtifact = spec;
    ctx?.setTitle?.(spec.title);
    const d = paneBody.ownerDocument;
    const {iframe, values} = createIframe(spec, {doc: d, placement: "pane", ...links});
    paneBody.replaceChildren(iframe, values);
  }

  async function openPane(rawSpec, links = {}) {
    const h = G.WaffleNavHost, K = G.WaffleUIKit;
    const spec = normalizeSpec(rawSpec);
    const cmd = G.WaffleProjectSession.command(h, {live: true});
    const next = await G.WaffleShell.openTool({
      id: "agent-artifact",
      title: spec.title,
      className: "agent-artifact-surface",
      scope: "any",
      defaultHost: "float",
      preferredDockArea: "right",
      tearable: true,
      defaultSize: {w: 720, h: 560},
      minSize: {w: 340, h: 280},
      args: {spec, ...links},
      isCurrent: cmd.isCurrent,
      build(ctx) {
        const d = ctx.doc();
        ctx.setHeaderActions?.([
          K.button("Copy HTML", {variant: "quiet", size: "sm", doc: d, run: () => paneArtifact && G.WaffleAgentAccessUI.copyText(() => G.WaffleNavHost, paneArtifact.html, "Copied the figure's HTML.")}),
          K.button("Export HTML…", {variant: "quiet", size: "sm", doc: d, run: () => paneArtifact && downloadHtml(paneArtifact)})
        ]);
        paneBody = K.el("div", "agent-artifact-pane-body", null, d);
        paintPane(ctx, {spec, ...links});
        return {content: paneBody};
      },
      onReuse(ctx, args) {
        if (args?.spec) paintPane(ctx, args);
        return true;
      },
      onClose() {
        links.point?.(null);
        paneHandle = null; paneBody = null; paneArtifact = null;
        pruneDisconnected();
      }
    });
    if (!cmd.isCurrent()) { next?.close?.(); return null; }
    paneHandle = next;
    return next;
  }

  /** Closes the pane, or only where it shows the figure of that id. */
  function closePane(id = null) { if (id == null || paneArtifact?.id === id) paneHandle?.close?.(); }

  return Object.freeze({
    CSP_POLICY, MAX_HTML_BYTES, normalizeSpec, extractFencedArtifacts, buildDocument, pageOf,
    validateProbeTarget, validateValues, outcome, renderInline, openPane, closePane
  });
})();
