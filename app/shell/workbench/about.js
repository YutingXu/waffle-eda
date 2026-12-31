"use strict";

// Help → About Waffle / Licences and notices. The texts are embedded so the dialog
// works from file:// pages and native webviews without reading files.
globalThis.WaffleAbout = (() => {
  const VERSION = "0.8.10";
  const CODENAME = "Butter";
  const MIT = `MIT License

Copyright (c) 2026 Yuting Xu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
  const THIRD_PARTY = [
    ["Mozilla PDF.js", "6.5.438", "Apache License 2.0", "app/packages/datasheets/pdfjs/LICENSE"],
    ["SheetJS js-cfb", "1.2.2", "Apache License 2.0", "app/shared/encoding-crypto/vendor/CFB-LICENSE"],
    ["OpenOrCadParser (OrCAD design layouts)", "commit be0a83a", "MIT License", "app/packages/import-export-orcad/OpenOrCadParser-LICENSE"],
    ["universal-netlist (OrCAD design layouts)", "commit a02ddfd", "Apache License 2.0", "app/packages/import-export-orcad/universal-netlist-LICENSE"],
    ["zip.js DEFLATE encoder", "2.7.73", "BSD 3-Clause", "app/shared/encoding-crypto/vendor/ZIPJS-DEFLATE-LICENSE"],
    ["Newstroke (KiCad PCB lettering subset)", "", "CC0 1.0 Universal", "app/shared/geometry-graphics/vendor/KICAD-NEWSTROKE-CC0.txt"],
    ["Karla (notebook sans)", "2.004", "SIL Open Font License 1.1", "app/packages/notebook-authoring/notebook-fonts/karla-OFL.txt"],
    ["Neuton (notebook serif)", "1.560", "SIL Open Font License 1.1", "app/packages/notebook-authoring/notebook-fonts/neuton-OFL.txt"],
    ["Cutive Mono (notebook monospace)", "1.110", "SIL Open Font License 1.1", "app/packages/notebook-authoring/notebook-fonts/cutivemono-OFL.txt"],
    ["Kalam (notebook handwriting)", "2.001", "SIL Open Font License 1.1", "app/packages/notebook-authoring/notebook-fonts/kalam-OFL.txt"],
    ["DejaVu Sans (subset, embedded in PDF output)", "2.35", "Bitstream Vera Fonts license; DejaVu changes public domain", "app/shared/pdf-fonts/vendor/DEJAVU-LICENSE"]
  ];
  const DISCLAIMER = [
    "Waffle is an independent project. It is not affiliated with, endorsed by, sponsored by or approved by Altium LLC or any of its affiliates.",
    "ALTIUM®, ALTIUM DESIGNER® and other Altium marks are trademarks or registered trademarks of Altium LLC and/or its affiliates in the United States and other countries. KiCad, Gerber, Excellon, IPC and all other names are the property of their respective owners. They are used only to describe file compatibility and familiar workflows.",
    "Waffle contains no Altium software, documentation, component libraries or logos. Libraries you import from other tools remain subject to their own licence terms.",
    "Waffle is provided “as is”, without warranty of any kind. Verify every design and manufacturing output (Gerber, drill, BOM, pick-and-place, DRC) before production."
  ];
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  async function about() {
    const K = await WaffleLazy.need("WaffleUIKit");
    const body = [el("p", VERSION + " (“" + CODENAME + "”) · Offline schematic and PCB editor", "about-version"),
      el("p", "Copyright © 2026 Yuting Xu. Released under the MIT License."),
      el("p", DISCLAIMER[0], "about-notice")];
    // Which renderer draws the board views, and why (canvas-gpu-pref.js), for bug reports.
    const renderer = globalThis.WaffleCanvasGPUPref?.describe?.();
    if (renderer) {
      const row = K.propRow("Board renderer", renderer);
      row.classList.add("about-renderer");
      body.push(row);
    }
    const d = WaffleShell.dialog({scope:"app", title:"About Waffle EDA", body, labelWidth:120, className:"about-dialog", actions:[
      {label:"Licences and notices", role:"utility", run:() => { d.close(); licenses(); }},
      {label:"Close", role:"primary"}]});
    // The title is the wordmark; its words stay for assistive technology.
    const heading = d.querySelector("h2");
    heading.classList.add("about-wordmark");
    heading.replaceChildren(el("span", heading.textContent, "visually-hidden"));
    return d;
  }
  async function licenses() {
    const K = await WaffleLazy.need("WaffleUIKit");
    const table = K.analysisTable(["Component", "Version", "Licence"], THIRD_PARTY, ([name, version, license, file]) => {
      const row = el("tr"), cell = el("td", license);
      cell.title = license + "\n" + file;
      row.append(el("td", name), el("td", version || "—"), cell);
      return row;
    }, {wrapClass:"about-third-party", tableClass:"ui-table"});
    const text = K.codeBlock(MIT);
    text.classList.add("about-licence-text");
    text.setAttribute("aria-label", "Waffle MIT License");
    text.tabIndex = 0;
    return WaffleShell.dialog({scope:"app", title:"Licences and notices", frame:"banded", body:[
      K.section("Trademarks and disclaimer", {}, ...DISCLAIMER.map(line => el("p", line))),
      K.section("Third-party software", {}, table), K.section("Waffle licence", {}, text)]});
  }
  return { about, licenses, VERSION, CODENAME };
})();
