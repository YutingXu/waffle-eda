"use strict";
// A browser file picker supplies File objects, including on file:// where each page can
// have an opaque origin. A private port lets two editor windows share only that selection.
globalThis.WaffleProjectWindows = (() => {
  function receive(token) {
    const channel = new MessageChannel(), parent = window.opener;
    channel.port1.onmessage = async e => {
      channel.port1.close();
      window.opener = null;
      let opened = false;
      try {
        const {files,handles} = Array.isArray(e.data) ? {files:e.data} : e.data || {};
        if (Array.isArray(files) && files.every(file => file instanceof File)) {
          if (location.protocol !== "file:" && Array.isArray(handles) && typeof FileSystemFileHandle === "function")
            for (const [index,file] of files.entries()) if (handles[index] instanceof FileSystemFileHandle)
              Object.defineProperty(file,"fileHandle",{value:handles[index]});
          opened = await globalThis.WaffleNavHost.openFiles(files);
        }
      } finally { globalThis.WaffleNavHost.finishedOpening(opened, {selected:false}); }
    };
    parent.postMessage({openProject:token}, location.protocol === "file:" ? "*" : location.origin, [channel.port2]);
    try { history.replaceState(null, "", location.href.split("#")[0]); } catch {}
  }

  // Open here, or in a new window that receives the selected files. Resolves "here", "opened" or "cancel". While the
  // new window opens, the footer status says so and both opening answers wait.
  function choose(files, currentName) {
    const detail = document.createElement("p");
    detail.textContent = "Open in this window alongside " + (currentName || "the current project") + ", or open in a new window.";
    let stop = () => {}, opened = false, dialog;
    const say = text => dialog.update({status:text});
    const here = {label:"Open here", value:"here"};
    const open = {label:"Open in new window", role:"primary", run() {
      const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
      const url = new URL(location.href); url.hash = "open-project=" + token;
      const child = window.open(url.href, "_blank");
      if (!child) { say("Allow pop-ups to open a separate window, or choose Open here."); return false; }
      open.button.disabled = here.button.disabled = true;
      say("Opening the new window…");
      function transfer(port) {
        const handles = location.protocol !== "file:" ? files.map(file => file.fileHandle || null) : [];
        if (handles.some(Boolean)) try {port.postMessage({files,handles});return;} catch { /* Fall back to the selected bytes. */ }
        port.postMessage(files);
      }
      function received(e) {
        const sameOrigin = e.origin === location.origin || (location.protocol === "file:" && e.origin === "null");
        if (e.source !== child || !sameOrigin || e.data?.openProject !== token || !e.ports[0]) return;
        try {
          transfer(e.ports[0]); e.ports[0].close();
          stop(); stop = () => {}; opened = true; dialog.close();
        } catch { failed(); }
      }
      function failed() {
        stop(); stop = () => {};
        open.button.disabled = here.button.disabled = false;
        say("The new window could not open the project. Try again or choose Open here.");
      }
      const timer = setTimeout(failed, 20000);
      window.addEventListener("message", received);
      stop = () => { clearTimeout(timer); window.removeEventListener("message", received); };
      return false;
    }};
    dialog = WaffleShell.dialog({scope:"app", title:"Open project", body:[detail], onClose:() => stop(),
      actions:[here, {label:"Cancel", role:"dismiss", value:"cancel"}, open]});
    return dialog.done.then(choice => opened ? "opened" : choice || "cancel");
  }
  return Object.freeze({choose, receive});
})();
