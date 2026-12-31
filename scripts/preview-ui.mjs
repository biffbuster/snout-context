/** Local design preview. Only the UI sources are watched. Rebuild and restart for backend changes. */
import { build, transform } from "esbuild";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { fileURLToPath } from "node:url";
import { startUiServer } from "../dist/lib.mjs";

const root = fileURLToPath(new URL("../",import.meta.url));
const digest = text => createHash("sha256").update(text).digest("hex").slice(0,16);

// Included only in this development server's client. Leave live work and unsent text alone.
function watchPreview(version) {
  const refresh = async () => {
    if (document.visibilityState !== "visible") return;
    const next = await api("/api/preview");
    if (next.style !== version.style) {
      const previous = document.querySelector('link[rel="stylesheet"]');
      const link = previous.cloneNode();
      link.href = "/ui.css?v=" + next.style;
      link.addEventListener("load",() => previous.remove());
      document.head.append(link);
      version.style = next.style;
    }
    if (next.app === version.app) return;
    if (allSessions().some(s => s.controller || s.draft || s.attach || s.incoming || s.live.length) ||
        dialog.open || tab !== "chat" || document.querySelector("textarea:focus,input:focus")) {
      if (!document.getElementById("apply-preview")) {
        const apply = button("Update ready",() => {
          if (allSessions().some(s => s.controller)) return say("Wait for the running agents to finish.");
          confirm("Reload the preview? Saved threads stay available. Unsaved drafts and streamed replies will close.",() => location.reload());
        },"usage");
        apply.id = "apply-preview";
        document.querySelector(".statusbar").append(apply);
      }
      return;
    }
    location.reload();
  };
  const tick = async () => {
    try { await refresh(); } catch { /* Keep the last good render while the server restarts. */ }
    setTimeout(tick,1500);
  };
  setTimeout(tick,1500);
}

let current, generation = 0;
async function compile() {
  const run = ++generation;
  const result = await build({
    absWorkingDir:root, entryPoints:["src/ui/page.ts"], bundle:true, write:false, format:"esm",
    loader:{".js":"text",".css":"text",".woff2":"empty",".png":"empty"},
  });
  const mod = await import("data:text/javascript;base64,"+Buffer.from(result.outputFiles[0].contents).toString("base64"));
  const ui = await mod.uiAssets();
  const version = {app:digest(mod.page("")+ui.script),style:digest(ui.style)};
  const style = await transform(ui.style,{loader:"css"});
  if (style.warnings.length) throw new Error(style.warnings[0].text);
  const script = await transform(ui.script+"\n("+watchPreview.toString()+")("+JSON.stringify(version)+");",{format:"iife",target:"es2020"});
  if (generation === run) current = {page:mod.page,style:style.code,script:script.code,version};
}
await compile();
const ui = await startUiServer(root,{port:4849,bin:fileURLToPath(new URL("../dist/snout.mjs",import.meta.url)),preview:() => current});
let timer;
const watcher = watch(new URL("../src/ui/",import.meta.url),(_,name) => {
  if (name && !["style.css","page.ts","client.browser.js","desktop.browser.js","presentation.browser.js"].includes(name)) return;
  clearTimeout(timer);
  timer = setTimeout(() => compile().catch(e => console.error(e.message)),140);
});
ui.server.once("close",() => watcher.close());
console.log(ui.url);

