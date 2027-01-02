"use strict";

const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const fixtures = path.resolve(__dirname, "../fixtures");
const altium = "altium/pidp11-io-expander/";
const pidp = altium + "PiDP11IOExpander.";
const formats = [
  "altium-schdoc", "altium-pcbdoc", "altium-schlib", "altium-pcblib", "altium-project",
  "kicad-board", "kicad-sheet", "kicad-project", "kicad-symbol", "kicad-footprint",
  "eagle-board", "eagle-sheet", "easyeda-board", "easyeda-sheet", "easyeda-pro", "easyeda-epcb", "easyeda-esch", "easyeda-log-board", "easyeda-log-sheet", "orcad-design", "orcad-olb",
  "ipc2581", "gerber", "excellon", "step", "step-reference", "odb"
];
const modes = ["original", "variation", "truncated", "missing"];
const bytes = name => fs.readFileSync(path.join(fixtures, name));
const file = (name, data) => ({name: path.basename(name), bytes: Buffer.from(data)});

function random(seed, format, round) {
  let state = (seed + Math.imul(round, 2654435761)) >>> 0;
  for (const c of format) state = Math.imul(state ^ c.charCodeAt(0), 16777619) >>> 0;
  return n => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * n);
  };
}
function prefix(data, rand) {
  return data.subarray(0, 1 + rand(data.length - 1));
}
function framed(value) {
  const data = Buffer.from(value), header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header, data]);
}
function propertyRecord(s) { return framed(Buffer.from(s + "\0", "latin1")); }
function compound(entries) {
  const c = CFB.utils.cfb_new();
  for (const [name, data] of entries) CFB.utils.cfb_add(c, name, data);
  return Buffer.from(CFB.write(c, {type: "buffer"}));
}
function replaceStream(c, stream, transform) {
  const index = c.FullPaths.findIndex(name => name.toLowerCase().endsWith("/" + stream.toLowerCase()));
  assert.ok(index >= 0, stream);
  const e = c.FileIndex[index];
  e.content = transform(Buffer.from(e.content));
  e.size = e.content.length;
}
function altiumInput(format, mode, rand) {
  const suffix = { "altium-schdoc": "SchDoc", "altium-pcbdoc": "PcbDoc", "altium-schlib": "SchLib", "altium-pcblib": "PcbLib" }[format];
  let data, name;
  const short = b => b.subarray(0, b.length - 1 - rand(Math.min(7, b.length - 1)));
  const variant = mode === "variation", missing = mode === "missing";
  if (suffix === "SchDoc" || suffix === "PcbDoc") {
    name = pidp + suffix;
    data = bytes(name);
    if (variant || missing) {
      const c = CFB.read(data, {type: "buffer"});
      if (suffix === "SchDoc") {
        replaceStream(c, "FileHeader", b => missing ? short(b) : Buffer.concat([b,
          propertyRecord("|RECORD=4|OWNERINDEX=-1|TEXT=Sheet " + rand(10000) + "|LOCATION.X=100|LOCATION.Y=200")]));
      } else {
        replaceStream(c, "Tracks6/Data", b => {
          if (missing) return short(b);
          assert.equal(b[0], 4);
          // Move the first track's start by a small number of native units.
          b.writeInt32LE(b.readInt32LE(18) + 100 + rand(10000), 18);
          return b;
        });
      }
      data = CFB.write(c, {type: "buffer"});
    }
  } else if (suffix === "SchLib") {
    name = "Lab.SchLib";
    const lines = bytes("library/" + name).toString("latin1").trim().split(/\r?\n/);
    const end = lines.findIndex((s, i) => i > 1 && s.startsWith("|RECORD=1|"));
    const label = variant ? "SampleAmp" + rand(10000) : "LMV321";
    const records = Buffer.concat(lines.slice(1, end).map(s => propertyRecord(s.replaceAll("LMV321", label))));
    data = compound([["FileHeader", propertyRecord(lines[0])], [label + "/Data", missing ? short(records) : records]]);
  } else {
    name = "Pad.PcbLib";
    // Build an OLE footprint library from one complete pad in the BSD-2 board.
    const c = CFB.read(bytes(pidp + "PcbDoc"), {type: "buffer"});
    const pads = Buffer.from(CFB.find(c, "/Pads6/Data").content);
    const chosen = variant ? 1 + rand(4) : 0;
    let start = 0, end = 0;
    for (let i = 0; i <= chosen; i++) {
      start = end;
      assert.equal(pads[end++], 2);
      for (let block = 0; block < 6; block++) end += 4 + pads.readUInt32LE(end);
    }
    const label = Buffer.from("SamplePad");
    const stream = Buffer.concat([framed(Buffer.concat([Buffer.from([label.length]), label])), pads.subarray(start, end)]);
    data = compound([["SamplePad/Parameters", propertyRecord("|PATTERN=SamplePad")], ["SamplePad/Data", missing ? short(stream) : stream]]);
  }
  if (mode === "truncated") data = prefix(data, rand);
  assert.ok(mode === "truncated" || Buffer.from(data).subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex")));
  return [file(name, data)];
}

const singles = {
  "kicad-board": ["import/demo.kicad_pcb", '"SIG"', '"Signal @@"'],
  "kicad-sheet": ["import/root.kicad_sch", '"10k"', '"@@k"'],
  "kicad-symbol": ["kicad/Lab_Amp.kicad_sym", "Hand-made dual op-amp for tests", "Bench amplifier @@"],
  "kicad-footprint": ["kicad/Lab_Package.pretty/R_0603_Test.kicad_mod", "(offset (xyz 0 0 0))", "(offset (xyz @@ 0 0))"],
  "easyeda-log-board": ["import/eprj3/pcb/Main board.epcb2", '"SIG"', '"SIG@@"'],
  "easyeda-log-sheet": ["import/eprj3/sch/Main/Input.esch2", '"4k7"', '"@@k"'],
  "eagle-board": ["import/demo-eagle.brd", 'name="SIG"', 'name="Signal @@"'],
  "eagle-sheet": ["import/demo-eagle.sch", 'value="10k"', 'value="@@k"']
};
function textMutation(data, mode, rand, change) {
  if (mode === "truncated") return prefix(data, rand);
  if (mode === "original") return data;
  const text = data.toString("utf8");
  if (mode === "variation") {
    const changed = change(text);
    assert.notEqual(changed, text, "structure-aware edit changed a field");
    return Buffer.from(changed);
  }
  // A lost source line, as in an interrupted editor save.
  const lines = text.split(/\r?\n/);
  lines.splice(rand(lines.length - 1), 1);
  return Buffer.from(lines.join("\n"));
}
function build(format, mode, seed, round) {
  const rand = random(seed, format, round), n = 1 + rand(99);
  if (format === "altium-project") {
    const name = altium + "PCB-PiDP11IOExpander.PrjPcb";
    const data = textMutation(bytes(name), mode, rand, s => s + "\r\n[Parameter89]\r\nName=Sample\r\nValue=" + n + "\r\n");
    return [file(name, data), file(pidp + "SchDoc", bytes(pidp + "SchDoc"))];
  }
  if (format.startsWith("altium-")) return altiumInput(format, mode, rand);
  if (singles[format]) {
    const [name, old, replacement] = singles[format];
    return [file(name, textMutation(bytes(name), mode, rand, s => s.replaceAll(old, replacement.replace("@@", n))))];
  }
  if (format === "kicad-project") {
    const name = "import/demo.kicad_pro";
    const data = textMutation(bytes(name), mode, rand, s => {
      const p = JSON.parse(s);
      p.net_settings.classes[0].clearance = n / 100;
      return JSON.stringify(p);
    });
    return [file(name, data), ...["demo.kicad_pcb", "root.kicad_sch", "child.kicad_sch"].map(name => file(name, bytes("import/" + name)))];
  }
  if (format === "easyeda-board" || format === "easyeda-sheet") {
    const name = "import/demo-easyeda-" + (format === "easyeda-board" ? "pcb" : "sch") + ".json";
    const data = textMutation(bytes(name), mode, rand, s => {
      const p = JSON.parse(s);
      p.shape = p.shape.map(row => row.replaceAll("~SIG~", "~SIG" + n + "~"));
      return JSON.stringify(p);
    });
    return [file(name, data)];
  }
  if (format.startsWith("easyeda-")) {
    const archive = bytes("import/demo-easyeda.epro");
    if (format === "easyeda-pro" && mode !== "variation" && mode !== "missing") {
      return [file("Demo.epro", mode === "truncated" ? prefix(archive, rand) : archive)];
    }
    const entries = WaffleImportFormats.unzip(archive);
    const isBoard = format !== "easyeda-esch", inner = isBoard ? "PCB/board1.epcb" : "SHEET/s1/1.esch";
    const data = textMutation(Buffer.from(entries.get(inner)), mode, rand, s => s.replaceAll('"SIG"', '"SIG' + n + '"'));
    if (format !== "easyeda-pro") return [file(inner, data)];
    entries.set(inner, data);
    return [file("Demo.epro", WaffleZip.create(Array.from(entries, ([name, data]) => ({name, data})), {date: new Date(2000, 0, 1)}))];
  }
  if (format === "orcad-design") {
    // Fixtures: CutiePi (github.com/cutiepi-io/cutiepi-board, BSD-3-Clause), BeeSafe
    // (github.com/itsBelinda/ENG5220-2020-Team13, MIT), and Clay R6 (github.com/ah-cog/Clay, MIT);
    // see tests/fixtures/orcad/*/LICENSE.txt and NOTICE.
    const sets = [
      {files: [["Demo.dsn", "orcad/cutiepi/CutiePi_V2.3-20210409.DSN"]], token: "10K", next: () => 11 + rand(89) + "K"},
      {files: [["BEESAFE.DSN", "orcad/beesafe/BEESAFE.DSN"]], token: "100k", next: () => 101 + rand(899) + "k"},
      {files: ["CLAYR6.DSN", "ESP8266EX.DSN", "PIEZO.DSN"].map(n => [n, "orcad/clay/" + n]), token: "10k", next: () => 11 + rand(89) + "k"}
    ];
    const chosen = sets[round % sets.length], loaded = chosen.files.map(([name, rel]) => [name, bytes(rel)]);
    const withVariantsLst = round % sets.length === 1;
    // End directly at ')' so every strict prefix in truncated mode is guaranteed malformed or unrecognised.
    const makeLst = val => Buffer.from(
      '(\r\n\t("Base_Build"\r\n\t\t(base R14 U3 C4 R2 R5)\r\n\t)\r\n\t("Alt_Build"\r\n\t\t(base R14 U3 C4)\r\n\t\t(R2 VALUE="' + val + '")\r\n\t)\r\n)',
      "utf8"
    );
    const malformedLst = () => {
      const bad = [
        '(\r\n\t("Alt_Build"\r\n\t\t(base R14 U3 C4)\r\n\t\t(R2 VALUE="4.7k)\r\n\t)\r\n)',
        '(\r\n\t("Alt_Build"\r\n\t\t(base R14 U3 C4)\r\n\t\t(R2 VALUE "4.7k")\r\n\t)\r\n)',
        '(\r\n\t("Alt_Build"\r\n\t\t(base R14 U3 C4)\r\n\t\t(R2 VALUE="4.7k")\r\n\t)',
        '(\r\n\t("Alt_Build"\r\n\t\t(base R14 U3 C4)\r\n\t)\r\n) trailing'
      ];
      return Buffer.from(bad[rand(bad.length)], "utf8");
    };
    if (mode === "original") {
      const out = loaded.map(([name, data]) => file(name, data));
      if (withVariantsLst) out.push(file("Variants.lst", makeLst("4.7k")));
      return out;
    }
    const pick = mode === "variation" ? 0 : rand(loaded.length);
    if (mode === "truncated") {
      if (withVariantsLst) return [...loaded.map(([name, data]) => file(name, data)), file("Variants.lst", prefix(makeLst("4.7k"), rand))];
      return loaded.map(([name, data], i) => file(name, i === pick ? prefix(data, rand) : data));
    }
    if (mode === "missing" && withVariantsLst && Math.floor(round / sets.length) % 2 === 0) {
      return [...loaded.map(([name, data]) => file(name, data)), file("Variants.lst", malformedLst())];
    }
    const c = CFB.read(loaded[pick][1], {type: "buffer"});
    if (mode === "variation") {
      replaceStream(c, "Library", b => {
        const text = b.toString("latin1"), out = text.replaceAll(chosen.token, chosen.next());
        assert.notEqual(out, text, "structure-aware edit changed a field");
        return Buffer.from(out, "latin1");
      });
    } else {
      // Rotate stream corruption across Library, Cache, Schematic, Pages/*, and Hierarchy/Hierarchy.
      const streams = c.FullPaths.filter((p, i) => c.FileIndex[i].type === 2).map(p => p.split("/").slice(1).join("/"));
      const targets = [/^Library$/, /^Cache$/, /^Views\/[^/]+\/Schematic$/, /^Views\/[^/]+\/Pages\/[^/]+$/, /^Views\/[^/]+\/Hierarchy\/Hierarchy$/];
      const matches = streams.filter(s => targets[round % targets.length].test(s));
      assert.ok(matches.length, "missing target stream for round " + round);
      const target = matches[rand(matches.length)];
      replaceStream(c, target, b => { if (rand(2)) return prefix(b, rand); b[rand(b.length)] ^= 1 + rand(255); return b; });
    }
    const mutated = Buffer.from(CFB.write(c, {type: "buffer"}));
    const out = loaded.map(([name, data], i) => file(name, i === pick ? mutated : data));
    if (withVariantsLst) out.push(file("Variants.lst", makeLst(mode === "variation" ? n + "k" : "4.7k")));
    return out;
  }
  if (format === "orcad-olb") {
    // Fixtures: Clay R6 SYMLIB.OLB (github.com/ah-cog/Clay, commit 31a84237, MIT), BeeSafe
    // GU-MICROPROCESSOR.OLB (github.com/itsBelinda/ENG5220-2020-Team13, commit 91da5e6f, MIT), and Power
    // POWER.OLB (https://github.com/17doee/Orcad-Allegro-Library, commit 3a4f336b, MIT);
    // see tests/fixtures/orcad/{clay,beesafe,power}/LICENSE.txt and NOTICE.
    const sets = [
      {name: "SYMLIB.OLB", rel: "orcad/clay/SYMLIB.OLB", stream: "Library", token: "1/4W", next: () => (2 + rand(8)) + "/4W"},
      {name: "GU-MICROPROCESSOR.OLB", rel: "orcad/beesafe/GU-MICROPROCESSOR.OLB", stream: "Packages/MBED", token: "GU-DIP40-900", next: () => "GU-DIP40-" + (100 + rand(800))},
      {name: "POWER.OLB", rel: "orcad/power/POWER.OLB", stream: "Symbols/GND_POWER", token: "GND_POWER", next: () => "GND_PWR" + (10 + rand(89))}
    ];
    const chosen = sets[round % sets.length], data = bytes(chosen.rel);
    if (mode === "original") return [file(chosen.name, data)];
    if (mode === "truncated") return [file(chosen.name, prefix(data, rand))];
    const c = CFB.read(data, {type: "buffer"});
    if (mode === "variation") {
      replaceStream(c, chosen.stream, b => {
        const text = b.toString("latin1"), out = text.replaceAll(chosen.token, chosen.next());
        assert.notEqual(out, text, "structure-aware edit changed a field");
        return Buffer.from(out, "latin1");
      });
    } else {
      // Rotate stream corruption across Library and Packages/* or Symbols/* streams.
      const streams = c.FullPaths.filter((p, i) => c.FileIndex[i].type === 2).map(p => p.split("/").slice(1).join("/"));
      const targets = [/^Library$/, /^(?:Packages\/[^/]+|Symbols\/(?!\$Types\$)[^/]+)$/];
      const matches = streams.filter(s => targets[round % targets.length].test(s));
      assert.ok(matches.length, "missing target stream for round " + round);
      const target = matches[rand(matches.length)];
      replaceStream(c, target, b => { if (rand(2)) return prefix(b, rand); b[rand(b.length)] ^= 1 + rand(255); return b; });
    }
    return [file(chosen.name, Buffer.from(CFB.write(c, {type: "buffer"})))];
  }
  if (format === "step-reference") {
    const name = "kicad/Lab_Package.pretty/R_0603_Test.kicad_mod", source = bytes(name).toString();
    const ref = {original: "R_0603_Test.wrl", variation: "Part" + n + ".stp", truncated: "", missing: "Missing" + n + ".step"}[mode];
    return [file(name, source.replace("R_0603_Test.wrl", ref))];
  }
  if (format === "step") {
    const name = "mcad/tray.step";
    const data = textMutation(bytes(name), mode, rand, s => s.replace(/CARTESIAN_POINT\('',\(([^,]+),/, (_, x) => "CARTESIAN_POINT('',(" + (+x + n / 100).toFixed(4) + ","));
    return [file(name, data)];
  }
  if (format === "ipc2581") {
    const project = WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb");
    const source = WaffleIPC2581.build(project, doc, {date: new Date(2000, 0, 1)}).content;
    const data = mode === "missing" ? Buffer.from(source.replace(/<LayerRef name="[^"]+"/, "<LayerRef")) :
      textMutation(Buffer.from(source), mode, rand, s => s.replaceAll('"TOP"', '"TOP_' + n + '"').replaceAll('side="TOP_' + n + '"', 'side="TOP"'));
    return [file("Sample.ipc2581.xml", data)];
  }
  if (format === "gerber" || format === "excellon") {
    const isGerber = format === "gerber", ext = isGerber ? "GTL" : "TXT";
    const name = altium + "altium-outputs-reva/PiDP11IOExpander." + ext;
    const data = textMutation(bytes(name), mode, rand, s => s.replace(/^X(\d+)/m, (_, x) => "X" + String(+x + n).padStart(x.length, "0")));
    return [file(name, data)];
  }
  assert.equal(format, "odb");
  // An ordinary ODB++ job selection. The application currently has no ODB++ reader.
  const entries = [{name: "sample/matrix/matrix", data: "STEP {\nCOL=1\nNAME=board\n}\n"},
    {name: "sample/steps/board/profile", data: "UNITS=MM\nOB 0 0 I\nOS 10 0\nOS 10 10\nOS 0 0\nOE\n"}];
  if (mode === "variation") entries[1].data = entries[1].data.replaceAll("10", String(n));
  if (mode === "missing") entries.pop();
  const archive = Buffer.from(WaffleZip.create(entries, {date: new Date(2000, 0, 1)}));
  return [file("sample-odb.zip", mode === "truncated" ? prefix(archive, rand) : archive)];
}
module.exports = {formats, modes, build, bytes};
