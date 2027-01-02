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
  const DISCLAIMER = [
    "Waffle is an independent project. It is not affiliated with, endorsed by, sponsored by or approved by Altium LLC, Cadence Design Systems, Inc., or any other vendor.",
    "ALTIUM®, ALTIUM DESIGNER® and other Altium marks are trademarks or registered trademarks of Altium LLC and/or its affiliates in the United States and other countries. Cadence®, OrCAD® and Allegro® are registered trademarks of Cadence Design Systems, Inc. KiCad, Gerber, Excellon, IPC and all other names are the property of their respective owners. They are used only to describe file compatibility and familiar workflows.",
    "Waffle contains no Altium or Cadence software, documentation, component libraries or logos. Libraries you import from other tools remain subject to their own licence terms.",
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
    const table = K.analysisTable(["Component", "Version", "Licence"], WaffleThirdParty, ([name, version, license, file]) => {
      const row = el("tr"), cell = el("td", license);
      cell.title = license + "\n" + file;
      row.append(el("td", name), el("td", version || "—"), cell);
      return row;
    }, {wrapClass:"about-third-party", tableClass:"ui-table"});
    const notices = WaffleThirdParty.filter(r => r[4]).map(([name, , , file, notice]) =>
      name + "\n" + notice + "\n" + file).join("\n\n");
    const noticeBlock = K.codeBlock(notices, {wrap: true});
    noticeBlock.classList.add("about-licence-text");
    noticeBlock.setAttribute("aria-label", "Third-party copyright and attribution notices");
    noticeBlock.tabIndex = 0;
    const text = K.codeBlock(MIT, {wrap: true});
    text.classList.add("about-licence-text");
    text.setAttribute("aria-label", "Waffle MIT License");
    text.tabIndex = 0;
    return WaffleShell.dialog({scope:"app", title:"Licences and notices", frame:"banded", body:[
      K.section("Trademarks and disclaimer", {}, ...DISCLAIMER.map(line => el("p", line))),
      K.section("Third-party software", {}, table),
      K.section("Copyright and attribution notices", {}, noticeBlock),
      K.section("Waffle licence", {}, text)]});
  }
  return { about, licenses, VERSION, CODENAME };
})();
