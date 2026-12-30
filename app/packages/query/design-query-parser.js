"use strict";
// This parser only owns selection syntax. Original spans and engineering scalars come from task 36.
globalThis.WaffleDesignQueryParser = (() => {
  const kinds = new Set(("object part component resistor capacitor inductor led track arc via pad pin hole net layer wire bus busentry " +
    "netlabel port offsheet power powerport sheetsymbol junction polygon region fill text label textframe noerc image imagemarkup graphic keepout room " +
    "signal tag rule document sheet library footprint drawing panel cell drawingview panelcell note calculation widget").split(" "));
  const families = {class:"netclass", net:"net", component:"component", componentclass:"componentclass", pair:"diffpair",
    pairclass:"diffpairclass", differentialpair:"diffpair", differentialpairclass:"diffpairclass", signal:"signal", tag:"tag",
    xsignal:"xsignal", xsignalclass:"xsignalclass", room:"room", polygon:"polygon", pad:"pad", sheet:"sheet"};
  const operators = new Set(["=", "!=", "<", "<=", ">", ">="]);
  const fail = (code, message, span) => { throw Object.assign(new Error(message), {diagnostic:{code, message, span}}); };
  /** What stands at a token and after it, without taking anything. */
  function ahead(source,tokens) {
    const word = i => tokens[i]?.kind === "word" ? tokens[i].value.toLowerCase() : "", at = (i,...words) => words.includes(word(i));
    const comparison = i => operators.has(tokens[i]?.value) || word(i) === "like";
    // A kind of object begins an arm of its own where its condition, another kind or the end follows it.
    function kind(i) {
      if (!kinds.has(word(i))) return false;
      const next = tokens[i+1];
      return next.kind === "end" || [")",","].includes(next.value) || at(i+1,"where","or","in","on","near") && !comparison(i+1);
    }
    // Kinds in brackets with one condition after them: (track or via) in net GND.
    function kindGroup(i) {
      if (tokens[i].value !== "(") return false;
      for (i++; kinds.has(word(i)) && (tokens[i+1].value === "," || at(i+1,"or")); ) i += 2;
      return kinds.has(word(i)) && tokens[i+1].value === ")" && at(i+2,"where","in","on","near");
    }
    function scalarEnd(from,stopAtCompare,afterRelation=false) {
      let depth = 0;
      for (let i = from; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.kind === "end") return i;
        if (afterRelation && !depth && i>from && (word(i)==="near" || word(i)==="on" && word(i+1)==="layer" ||
            word(i)==="in" && (Object.hasOwn(families,word(i+1)) || word(i+1)==="differential" && word(i+2)==="pair"))) return i;
        if (!depth && (t.value === ")" || at(i,"and","or") || stopAtCompare && comparison(i))) return i;
        if (t.value === "(") { if (++depth > 40) fail("syntax","Query nesting exceeds 40 levels.",[t.start,t.end]); }
        else if (t.value === ")") depth--;
      }
      return tokens.length - 1;
    }
    function operand(start, end) {
      if (start >= end) fail("syntax","Enter a comparison value.",[tokens[start].start,tokens[start].end]);
      const first = tokens[start], last = tokens[end - 1];
      const single = end === start + 1;
      const type = single && first.kind === "string" ? "text" : single && first.kind === "word" ? "word" : "scalar";
      return {type, source:source.slice(first.start,last.end), value:single ? first.value : source.slice(first.start,last.end), span:[first.start,last.end]};
    }
    return {word,comparison,kind,kindGroup,scalarEnd,operand};
  }
  function parse(source) {
    try {
      const R = globalThis.WaffleDesignQueryRecord;
      if (typeof source !== "string" || source.length > R.sourceLimit) fail("limit", "Query text exceeds its limit.", [0,source?.length || 0]);
      const tokens = globalThis.WaffleCalculationIntent.lex(source);
      if (tokens.length > 601) fail("limit", "Query exceeds 600 tokens.", [tokens[600].start,source.length]);
      let at = 0;
      const peek = (offset = 0) => tokens[Math.min(at + offset, tokens.length - 1)];
      const {word:wordAt,comparison,kind:kindAt,kindGroup,scalarEnd,operand} = ahead(source,tokens), word = (index = at) => wordAt(index), kindAhead = (index = at) => kindAt(index);
      const is = value => word() === value;
      function expected(message, token = peek()) { fail("syntax", message, [token.start,token.end]); }
      function takeWord(value) { if (!is(value)) expected("Expected “" + value + "”."); return tokens[at++]; }
      const relationAhead = () => is("in") || is("on") || is("near");
      function name() {
        const start = at, t = peek();
        if (!["word","string","number"].includes(t.kind) || is("and") || is("or")) expected("Choose a name or quote it.");
        at++;
        if (t.kind === "number" && peek().kind === "word" && t.end === peek().start) at++;
        const item = operand(start, at);
        return {name:item.value, span:item.span};
      }
      function relation() {
        const first = peek();
        if (is("near")) {
          at++;
          let mode = "body";
          if (is("origin")) { at++; takeWord("of"); mode = "origin"; }
          const n = name();
          takeWord("within");
          const start = at;
          at = scalarEnd(at,false,true);
          const radius = operand(start, at);
          return {type:"near",name:n.name,nameSpan:n.span,mode,radius,span:[first.start,radius.span[1]]};
        }
        let family;
        if (is("on")) { at++; takeWord("layer"); family = "layer"; }
        else {
          takeWord("in");
          const t = peek();
          let key = word();
          if (key === "differential" && word(at+1) === "pair") { key = "differentialpair"; at++; }
          if (t.kind !== "word") expected("Choose a membership family.",t);
          at++;
          if (is("class") && ["component","pair","differentialpair","xsignal"].includes(key)) { key += "class"; at++; }
          family = Object.prototype.hasOwnProperty.call(families,key) && families[key];
          if (!family) expected("Unknown membership family “" + key + "”.",t);
        }
        const n = name();
        return {type:"relation",family,name:n.name,nameSpan:n.span,span:[first.start,n.span[1]]};
      }
      function groupedCondition() {
        if (peek().value !== "(") return false;
        let depth = 0;
        for (let i = at; i < tokens.length; i++) {
          if (tokens[i].value === "(") depth++;
          else if (tokens[i].value === ")" && --depth === 0) {
            const next = tokens[i+1];
            return !next || next.kind === "end" || next.value === ")" || ["and","or"].includes(word(i+1));
          }
        }
        return true;
      }
      function unary(depth) {
        if (depth > 40) expected("Query nesting exceeds 40 levels.");
        const first = peek();
        if (is("not")) { at++; const arg = unary(depth+1); return {type:"not",arg,span:[first.start,arg.span[1]]}; }
        if (kindGroup(at)) return armed(arm(depth+1));
        if (groupedCondition()) {
          at++; const arg = disjunction(depth+1);
          if (peek().value !== ")") expected("Close the grouped condition.");
          at++; return arg;
        }
        if (relationAhead()) return relation();
        if (kindAhead()) return armed(arm(depth+1));
        const start = at;
        at = scalarEnd(at,true);
        const left = operand(start, at);
        if (!comparison(at)) {
          if (left.type !== "word") expected("Compare the field with a value.",tokens[start]);
          return {type:"boolean",field:left.value,span:left.span};
        }
        let op = is("like") ? "like" : peek().value;
        at++;
        if (op === "like" && is("case")) { op = "like case"; at++; }
        const rightAt = at;
        at = scalarEnd(at,false,true);
        const right = operand(rightAt,at);
        // A parameter whose name has spaces is quoted: "Voltage - Rated" = "25V".
        const named = left.type === "word" || left.type === "text" && (right.type !== "word" || /^(true|false)$/i.test(right.value));
        return {type:"compare",field:named ? left.value : null,left,op,value:right.value,right,span:[left.span[0],right.span[1]]};
      }
      function conjunction(depth) {
        const args = [unary(depth)];
        // A relation needs no "and" before it; a "not" covers only the condition it precedes.
        while (is("and") || relationAhead()) {
          if (is("and")) at++;
          args.push(unary(depth));
        }
        return args.length === 1 ? args[0] : {type:"and",args,span:[args[0].span[0],args.at(-1).span[1]]};
      }
      const either = args => args.length === 1 ? args[0] : {type:"or",args,span:[args[0].span[0],args.at(-1).span[1]]};
      function disjunction(depth,ofKind=false) {
        const args = [conjunction(depth)];
        while (is("or") && !(ofKind && kindAhead(at+1))) { at++; args.push(conjunction(depth)); }
        return either(args);
      }
      // One or more kinds with their condition: track or via in net GND.
      function arm(depth) {
        const of = [], group = kindGroup(at);
        if (group) at++;
        for (;;) {
          // Schematic and board text are stored as label (Altium's IsText).
          const t = peek(), name = word(), kind = name === "component" ? "part" : name === "text" ? "label" : name;
          if (!kinds.has(name)) expected("Choose an object kind, such as part, net or track.");
          at++;
          of.push({type:"compare",field:"kind",ofKind:true,op:"=",value:kind,left:{type:"word",source:"kind",value:"kind",span:[t.start,t.end]},
            right:{type:"text",source:t.value,value:kind,span:[t.start,t.end]},span:[t.start,t.end]});
          // "track where … or via where …": the next kind has its own condition unless this one has none yet.
          if (!(peek().value === "," || is("or")) || !group && !kindAhead(at+1)) break;
          at++;
        }
        if (group) at++;
        if (peek().kind === "end" || peek().value === ")" || is("or") || is("and")) return {of,ast:null};
        if (is("where")) at++;
        else if (!relationAhead()) expected("Expected “where”, “in”, “on” or “near”.");
        return {of,ast:disjunction(depth,true)};
      }
      function armed({of,ast}) {
        const net = of.find(k => k.value === "net");
        if (net) fail("kind","Ask for nets in a query of their own.",net.span);
        const which = either(of);
        return ast ? {type:"and",args:[which,ast],span:[which.span[0],ast.span[1]]} : which;
      }
      if (peek().value === "(" && !kindGroup(at)) {
        const ast = disjunction(0);
        if (peek().kind !== "end") expected("Unexpected token “" + peek().value + "”.");
        return {ok:true,source,kind:"object",ast};
      }
      const arms = [arm(0)];
      while (is("or") && kindAhead(at+1)) { at++; arms.push(arm(0)); }
      const named = new Set(arms.flatMap(a => a.of.map(k => k.value))), one = named.size === 1;
      const kind = one ? [...named][0] : "object";
      const ast = one ? arms.some(a => !a.ast) ? null : either(arms.map(a => a.ast)) : either(arms.map(armed));
      if (peek().kind !== "end") expected("Unexpected token “" + peek().value + "”.");
      return {ok:true,source,kind,ast};
    } catch (e) {
      if (!e.diagnostic) throw e;
      return {ok:false,diagnostics:[e.diagnostic]};
    }
  }
  return Object.freeze({parse,fail,kinds});
})();
