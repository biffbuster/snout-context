"use strict";
const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="snout-token"]').content;
const content = $("content"), dialog = $("dialog"), status = $("status");
const names = {claude:"Claude Code",codex:"Codex",antigravity:"Antigravity",gemini:"Gemini",cursor:"Cursor",vscode:"VS Code"};
const kinds = ["fact","decision","gotcha","convention","command","preference"];
const views = {overview:["Overview","Spend, handoffs and context for this workspace."],handoffs:["Handoffs & Route","Send a task, switch AI or set your preferred models."],memory:["Memory & Skills","Keep your repo profile current and review what this project remembers."],audit:["Context audit","See what agents load and where context can be reduced."]};
let tab = "overview", overview, ticket = 0;
const num = (n) => Number(n || 0).toLocaleString();
const money = (n) => new Intl.NumberFormat(undefined,{style:"currency",currency:"USD",minimumFractionDigits:2,maximumFractionDigits:4}).format(n);
const date = (v) => v && !Number.isNaN(Date.parse(v)) ? new Date(v).toLocaleString() : "Unknown time";
const name = (v) => names[v] || v || "Unknown";
function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    if (child instanceof Node) node.append(child);
    else { const text = document.createElement("span"); text.textContent = String(child); node.append(text); }
  }
  return node;
}
const badge = (s, tone) => el("span","badge " + (tone || ""),s);
const empty = (s) => el("p","empty",s);
const field = (label, input) => el("label","",label,input);
const card = (title, ...body) => el("section","card",el("header","",el("h2","",title)),...body);
const description = (s) => el("p","note text",s);
function say(text, error = false) { status.textContent = text; status.className = error ? "error" : ""; }
function button(label, fn, style = "") {
  const b = el("button","btn " + style,label);
  b.type = "button";
  b.addEventListener("click",() => perform(b,fn));
  return b;
}
async function perform(control, fn) {
  control.disabled = true;
  try { await fn(); } catch (e) { say(e.message,true); } finally { control.disabled = false; }
}
async function api(path, body) {
  const opts = {headers:{"X-Snout-Token":token},cache:"no-store"};
  if (body !== undefined) { opts.method = "POST"; opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const r = await fetch(path,opts), result = await r.json();
  if (!r.ok) throw new Error(result.error || "The local request failed.");
  return result;
}
function select(entries, selected) {
  const s = el("select");
  for (const [value,label] of entries) { const option = el("option","",label); option.value = value; s.append(option); }
  if (selected !== undefined) s.value = selected;
  return s;
}
function input(placeholder, max, value = "") {
  const node = el("input"); node.type = "text"; node.placeholder = placeholder; node.maxLength = max; node.value = value; return node;
}
function textarea(placeholder,max,value = "") {
  const node = el("textarea"); node.placeholder = placeholder; node.maxLength = max; node.value = value; return node;
}
function form(body,label,onSubmit) {
  const submit = el("button","btn primary",label); submit.type = "submit";
  const f = el("form","form",...body,el("div","actions",submit));
  f.addEventListener("submit",(e) => { e.preventDefault(); void perform(submit,onSubmit); });
  return f;
}
function confirm(message, task) {
  dialog.replaceChildren(el("div","stack",dialogTitle("Confirm change"),el("p","text",message),
    el("div","actions",button("Cancel",() => dialog.close()),button("Confirm",async () => { dialog.close(); await task(); },"primary"))));
  if (!dialog.open) dialog.showModal();
}
function dialogTitle(text) { const h = el("h2","",text); h.id = "dialog-title"; return h; }
function editDialog(title, body) {
  dialog.replaceChildren(el("div","stack",el("div","row",dialogTitle(title),button("Close",() => dialog.close())),body));
  if (!dialog.open) dialog.showModal();
}
const drift = (d) => {
  const n = d.driftedFiles.length;
  return badge(n ? n + (n === 1 ? " file drifted" : " files drifted") : "SHA-256 clean",n ? "warn" : "good");
};
function head() {
  const label = views[tab];
  $("heading").replaceChildren(el("div","",el("h1","",label[0]),el("p","",label[1])));
  document.querySelectorAll("[data-tab]").forEach((b) => b.dataset.tab === tab ? b.setAttribute("aria-current","page") : b.removeAttribute("aria-current"));
}
function project(data) {
  $("project").replaceChildren(el("div","project-name",data.project),el("div","mono muted",data.branch || "No git branch"),badge(data.mode,data.mode === "enforce" ? "pink" : ""));
}
function kpi(label,value,caption) { return el("div","card kpi",el("div","label",label),el("div","number",value),el("small","",caption)); }
function table(headers,rows) {
  return el("div","table",el("table","",el("thead","",el("tr","",headers.map((s) => el("th","",s)))),
    el("tbody","",rows.map((row) => el("tr","",row.map((v) => el("td","text",v)))))));
}
function showOverview(data) {
  const s = data.spend, h = data.latestHandoff, health = data.health, p = data.profileSummary;
  const findings = [
    ...data.findings.map((f) => el("div","row",el("code","text",f.path),badge(f.flags[0].code,"warn"))),
    ...data.overlaps.map((p) => el("div","row",el("code","text",p.a+" ↔ "+p.b),badge("Overlap","warn"))),
  ].slice(0,5);
  const modes = select([["observe","Observe"],["enforce","Enforce"],...(data.mode === "advise" ? [["advise","Advise"]] : [])],data.mode);
  const setMode = async () => {
    if (modes.value === data.mode || modes.value === "advise") return;
    const result = await api("/api/mode",{mode:modes.value});
    await load(); say(result.message);
  };
  content.replaceChildren(
    el("section","grid kpis",kpi("30-day API-equivalent spend",s.requests ? money(s.costUsd) : "—",s.requests ? num(s.requests)+(s.requests === 1 ? " request" : " requests")+" · list prices" : "No local spend records"),
      kpi("Tokens held back","~"+num(data.heldBack),"Estimated over 30 days"),kpi("Context health",health.healthScore+"/100","Inventory-based estimate"),
      kpi("Pending proposals",num(data.pendingProposals),"Awaiting your review")),
    el("div","grid two",
      card("Connected harnesses", el("div","stack",Object.keys(names).map((key) => {
        const d = data.harnesses.find((h) => h.agent === key);
        return el("div","row",el("strong","",names[key]),badge(d ? (d.workspace.length ? "Workspace detected" : "On PATH") : "Absent",d ? "good" : ""));
      }),el("div","row line",field("Project mode",modes),button("Apply mode",setMode,"primary")))),
      el("div","stack",
        card("Living Repo Profile",el("div","stack",el("div","row wrap",el("strong","text",[...p.toolchain,p.packageManager].filter(Boolean).join(" / ") || "Toolchain not detected"),
          badge(p.driftedCount ? num(p.driftedCount)+" entrypoints drifted" : "SHA-256 clean",p.driftedCount ? "warn" : "good")),
          description(num(p.verifiedCommandsCount)+" verified commands · "+num(p.gotchasCount)+" pinned gotchas"),
          el("div","actions",button("Edit repo profile",() => openTab("memory"))))),
        card("Latest handoff",h ? el("div","stack",el("div","row",el("strong","text",h.packet.objective),drift(h.drift)),
          description((h.packet.branch || data.branch || "No branch")+" · "+name(h.packet.sourceHarness)),el("div","actions",button("Open handoffs",() => openTab("handoffs")))) :
          empty("No checkpoint yet. Create one from Handoffs & route.")),
        card("Context findings",findings.length ? el("div","stack",findings,
          el("div","actions",button("Open context audit",() => openTab("audit")))) : empty("No instruction bloat or duplication flagged."))),
      el("div","wide",card("Spend by model",s.byModel.length ? table(["Model","Harness","Requests","Tokens","API equivalent"],s.byModel.map((m) => [
        el("code","",m.key),name(m.client),num(m.requests),num(m.tokens),money(m.costUsd)
      ])) : empty("Model totals appear when local session logs contain usage."),s.unpriced.length ? description("Some model prices are unavailable. Their tokens are included.") : null))
    ));
}
const harnessOptions = (blank) => [...(blank ? [["","Detect from project"]] : []),...Object.entries(names).filter(([key]) => blank || key !== "vscode")];
function showHandoffs(data,profiles) {
  const id = select([["","Latest or current work"],...data.handoffs.map((h) => [h.packet.id,h.packet.objective.slice(0,90)])]);
  const target = select(harnessOptions(false),"codex");
  const objective = input("Optional new objective",2000);
  const preview = el("div","stack");
  function render(result) {
    const output = el("pre","receipt",result.prompt);
    preview.replaceChildren(el("div","row",badge("~"+num(result.tokensEst)+" tokens","pink"),drift(result.drift)),output,
      el("div","actions",button("Copy resume prompt",() => copy(result.prompt),"primary")));
  }
  async function prepare() {
    const work = objective.value.trim();
    const result = await api("/api/handoffs/render",{target:target.value,id:work ? undefined : id.value || undefined,objective:work || undefined});
    render(result);
    if (work || !data.latest) {
      if (![...id.options].some((o) => o.value === result.packet.id)) {
        const option = el("option","",result.packet.objective.slice(0,90));
        option.value = result.packet.id; id.append(option);
      }
      id.value = result.packet.id; objective.value = "";
      await loadOverview(); say("Checkpoint saved and prompt prepared.");
    }
  }
  const refreshPreview = (event) => {
    if (id.options.length > 1 && !objective.value.trim()) void perform(event.currentTarget,prepare);
  };
  target.addEventListener("change",refreshPreview);
  id.addEventListener("change",refreshPreview);
  if (data.latest) render({ prompt: data.latest.preview, tokensEst: data.latest.tokensEst, drift: data.latest.drift });
  const switcher = card("Handoff switcher",form([el("div","fields",field("Checkpoint",id),field("Target harness",target)),field("New objective",objective)],"Prepare prompt",prepare),el("div","line",preview));
  const task = textarea("Describe the coding task",8000), from = select(harnessOptions(true)), route = el("div","stack");
  const router = card("Task router",form([field("Task",task),field("Current harness",from)],"Recommend profile",async () => {
    const r = await api("/api/route",{task:task.value,from:from.value || undefined});
    route.replaceChildren(el("div","row wrap",el("strong","",r.shape),badge(r.tier,"pink")),el("div","mono text",(r.profile.harness ? name(r.profile.harness)+" / " : "")+r.profile.model),
      el("p","text",r.rationale),description("Context risk "+r.contextRisk+" · Handoff "+(r.handoffRecommended?"recommended":"optional")),description(r.compactionHint));
  }),el("div","line",route));
  const use = (h) => { id.value = h.packet.id; objective.value = ""; return prepare(); };
  const recent = data.handoffs.length ? el("div","stack",data.handoffs.map((h) => {
    const p = h.packet;
    const blocks = [["Changed files",p.changedFiles.map((f) => f.path)],["Constraints",p.hardConstraints],["Tried and failed",p.triedAndFailed]];
    return el("article","result",el("div","row wrap",el("strong","text",p.objective),drift(h.drift)),
      description(name(p.sourceHarness)+" · "+(p.branch || "No branch")+" · "+date(p.createdAt)),
      h.drift.branchChanged || h.drift.commitChanged ? description("The live branch or HEAD moved since this checkpoint.") : null,
      el("details","line",el("summary","","Checkpoint details"),blocks.filter(([,items]) => items.length).map(([label,items]) => el("div","line",el("strong","",label),el("ul","file-list",items.map((s) => el("li","text",s)))))),
      el("div","actions",button("Use checkpoint",() => use(h))));
  })) : empty("No checkpoints in this project.");
  content.replaceChildren(el("div","grid two",sendCard(),el("div","stack",switcher,router),
    el("div","wide",modelTiersCard(profiles)),el("div","wide",card("Recent checkpoints",recent))));
}
const relayHarnesses = [["claude","Claude"],["codex","Codex"],["antigravity","Antigravity"],["gemini","Gemini"]];
function toggle(label,checked) {
  const box = el("input"); box.type = "checkbox"; box.checked = checked;
  return {box,node:el("label","toggle",box,label)};
}
function sendCard() {
  const task = textarea("What would you like your AI to do?",8000);
  const write = toggle("Allow workspace edits (Codex --write)",false), handoff = toggle("Include latest handoff",true);
  const picker = el("div","actions target-picker"), preview = el("div","stack"), output = el("div","stack");
  preview.setAttribute("aria-live","polite"); output.setAttribute("aria-live","polite");
  picker.setAttribute("role","group"); picker.setAttribute("aria-label","Target AI");
  let target = "auto", sending = false;
  const entries = [["auto","Auto (Smartest & Cheapest)"],...relayHarnesses];
  for (const [value,label] of entries) {
    const b = button(label,() => {
      target = value;
      for (const child of picker.children) child.setAttribute("aria-pressed",String(child === b));
      write.box.disabled = !["auto","codex"].includes(target);
      if (write.box.disabled) write.box.checked = false;
      preview.replaceChildren();
    },"pill");
    b.setAttribute("aria-pressed",String(value === target)); picker.append(b);
  }
  const request = () => ({target,task:task.value,noHandoff:!handoff.box.checked,write:write.box.checked});
  const driftStatus = (p) => p.driftedFiles.length ? p.driftedFiles.length+" files drifted: "+p.driftedFiles.map((f) => f.path+" ("+f.reason+")").join(", ") : "No live file drift detected";
  const modelName = (p) => p.model || (p.target === "antigravity" ? "Native model picker" : "CLI default model");
  function showPlan(p) {
    preview.replaceChildren(el("div","row wrap",el("strong","",name(p.target)+" · "+modelName(p)),badge(p.tier,"pink")),
      description(p.savingsNote),el("div","actions",badge("~"+num(p.handoffTokensEst)+" handoff tokens"),badge("~"+num(p.promptTokensEst)+" prompt tokens")),
      el("p","text",badge(p.driftedFiles.length ? "Live drift warning" : "SHA-256 clean",p.driftedFiles.length ? "warn" : "good")),description(driftStatus(p)),
      description(p.usedHandoffId ? "Included checkpoint: "+p.usedHandoffId : "No checkpoint included."));
  }
  return card("Send & Switch AI",description("Describe the work. Auto chooses a runnable AI and a model tier for the task."),
    el("div","form",field("Task",task),field("Target AI",picker),write.node,handoff.node,
      el("div","actions",button("Preview Plan",async () => showPlan(await api("/api/send",{...request(),dryRun:true}))),
        button("Send Task",async () => {
          if (sending) return;
          const body = request(), plan = await api("/api/send",{...body,dryRun:true});
          showPlan(plan);
          confirm("Send to "+name(plan.target)+" using "+modelName(plan)+" ("+plan.tier+")? "+driftStatus(plan)+". "+(body.write ? "Workspace edits allowed." : "Standard CLI permissions."),async () => {
            if (sending) return;
            sending = true;
            try {
              output.replaceChildren(description("Task running in "+name(plan.target)+"…"));
              const result = await api("/api/send",{...body,target:plan.target,model:plan.model || undefined,
                id:plan.usedHandoffId || undefined,noHandoff:!plan.usedHandoffId,confirmed:true});
              output.replaceChildren(...[el("div","actions",badge("Exit "+result.exitCode,result.exitCode === 0 ? "good" : "bad"),
                badge(result.postHandoffId ? "Updated handoff: "+result.postHandoffId : "No new handoff",result.postHandoffId ? "pink" : "")),
                el("pre","receipt",result.stdout || "No stdout."),el("pre","receipt",result.stderr || "No stderr."),
                result.outputTruncated ? description("Output limited to 16 KB.") : null,
                result.postHandoffError ? description(result.postHandoffError) : null,description(driftStatus(result))].filter(Boolean));
              await loadOverview(); say("Task finished with exit status "+result.exitCode+".");
            } catch (e) { output.replaceChildren(empty(e.message)); throw e; }
            finally { sending = false; }
          });
        },"primary"))),el("div","line",preview),output);
}
function modelTiersCard(data) {
  const tiers = ["fast","balanced","deep"], rows = [], controls = {};
  for (const [key,label] of relayHarnesses) {
    controls[key] = {};
    const fields = tiers.map((tier) => {
      const node = input("CLI default",80,data.routeProfiles[key]?.[tier] || "");
      node.setAttribute("aria-label",label+" "+tier+" model"); controls[key][tier] = node;
      return node;
    });
    const detected = data.harnesses.some((h) => h.agent === key);
    rows.push([el("div","stack",el("strong","",label),badge(detected ? "Detected" : "Not detected",detected ? "good" : "")),...fields,
      button("Use suggested",() => {
        for (const tier of tiers) controls[key][tier].value = data.suggested[key][tier] || "";
        say("Suggested tiers selected. Save to apply.");
      })]);
  }
  return card("Model Tiers (Fast / Balanced / Deep)",description("Pick suggested models in one click or enter your preferred model names. Blank fields use the CLI default. Availability depends on your account."),
    table(["AI","Fast","Balanced","Deep","Presets"],rows),
    description("Antigravity uses its native model picker; any saved tier names guide routing only."),
    el("div","actions line",button("Save",async () => {
      const routeProfiles = Object.fromEntries(relayHarnesses.map(([key]) => [key,Object.fromEntries(tiers.map((tier) => [tier,controls[key][tier].value]))]));
      const saved = await api("/api/profiles",{routeProfiles});
      for (const [key] of relayHarnesses) for (const tier of tiers) controls[key][tier].value = saved.routeProfiles[key]?.[tier] || "";
      say("Model tiers saved for this project.");
    },"primary")));
}
function repoProfileCard(initial) {
  const details = el("div","stack"), note = input("A short project gotcha to remember",140);
  function render(data) {
    const p = data.profile;
    details.replaceChildren(el("div","row wrap",el("strong","text",[...p.toolchain,p.packageManager].filter(Boolean).join(" / ") || "Toolchain not detected"),
      badge(data.exists ? "Saved profile" : "Detected · not saved",data.exists ? "pink" : "")),
      description("~"+num(data.tokensEst)+" tokens · "+num(p.verifiedCommands.length)+" verified commands · "+num(p.gotchas.length)+" pinned gotchas"),
      el("h3","","Verified passing commands"),p.verifiedCommands.length ? table(["Command","Verified"],p.verifiedCommands.map((c) => [el("code","text",c.command),date(c.verifiedAt)])) : empty("No passing runs recorded yet. Refresh detects manifests; it does not run commands."),
      el("h3","","SHA-256 entrypoints"),p.entrypoints.length ? el("div","stack",p.entrypoints.map((f) => {
        const changed = data.driftedEntrypoints.find((d) => d.path === f.path);
        return el("div","result",el("div","row wrap",el("code","text",f.path),badge(changed ? changed.reason : "SHA-256 clean",changed ? "warn" : "good")),
          el("code","hash text",f.sha256));
      })) : empty("No entrypoints detected."),el("h3","","Pinned gotchas"),
      p.gotchas.length ? el("ul","file-list",p.gotchas.map((g) => el("li","text",g))) : empty("No pinned gotchas."));
  }
  async function action(body) { render(await api("/api/profile",body)); await loadOverview(); say("Repo profile updated."); }
  render(initial);
  return card("Living Repo Profile",details,el("div","actions line",button("Refresh",() => action({action:"refresh"})),
    button("Clear",() => confirm("Clear the saved repo profile and its pinned gotchas? Manifest detection stays available.",() => action({action:"clear",confirmed:true})),"danger")),
    form([field("Pin a gotcha",note)],"Pin Gotcha",async () => { await action({action:"pin",note:note.value}); note.value = ""; }));
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); }
  catch {
    const area = el("textarea","clip"); area.value = value; document.body.append(area); area.select();
    try { if (!document.execCommand("copy")) throw new Error("Clipboard unavailable. Select and copy the prepared prompt."); }
    finally { area.remove(); }
  }
  say("Resume prompt copied.");
}
function showMemory(profile) {
  const q = input("Search notes and evidence",240), kind = select([["","All kinds"],...kinds.map((k) => [k,k])]);
  const results = el("div","results"), inbox = el("div");
  const note = textarea("What should this project remember?",400), noteKind = select(kinds.map((k) => [k,k]));
  let serial = 0, timer;
  const edit = (item) => {
    const value = textarea("Revised note",item.lesson ? 240 : 400,item.text);
    const applies = item.lesson ? input("Where does this apply?",200,item.lesson.applies) : null;
    editDialog("Edit memory",form([field("Note",value),applies && field("Applies when",applies)],"Save edit",async () => {
      await action(item,"edit",{text:value.value,applies:applies?.value || undefined}); dialog.close();
    }));
  };
  async function action(item, action, extra = {}) {
    await api("/api/memory/action",{id:item.id,action,...extra});
    await Promise.all([loadMemory(),loadOverview()]); say("Memory updated.");
  }
  function promote(item) {
    const slug = input("e.g. billing-checks",41);
    editDialog("Promote to skill",form([field("Skill name",slug)],"Preview skill",async () => {
      const p = await api("/api/memory/action",{id:item.id,action:"promote",name:slug.value});
      editDialog("Confirm skill files",el("div","stack",p.files.map((f) => el("div","stack",el("code","text",f.path),
        f.replaces ? badge("Replaces existing skill","warn") : null,el("pre","receipt",f.content))),
        el("div","actions",button("Write skill files",async () => { await action(item,"promote",{name:slug.value,code:p.code,confirmed:true}); dialog.close(); say("Skill files written."); },"primary"))));
    }));
  }
  function record(item, pending = false) {
    const controls = pending ? [
      item.lesson.check === "verified" ? button("Approve",() => action(item,"approve"),"primary") : null,
      button("Edit",() => edit(item)),button("Reject",() => confirm("Reject this proposal?",() => action(item,"reject")))
    ] : [
      item.status === "active" ? button("Edit / supersede",() => edit(item)) : null,
      item.lesson?.review === "approved" && item.status === "active" ? button("Promote to skill",() => promote(item)) : null,
      item.status === "active" ? button("Archive",() => confirm("Archive this memory entry?",() => action(item,"archive",{confirmed:true}))) : null,
      button("Delete",() => confirm("Permanently delete this memory entry?",() => action(item,"delete",{confirmed:true})),"danger")
    ];
    return el("article","result "+(item.status === "archived" ? "archived" : ""),el("div","row wrap",el("div","actions",badge(item.kind),
      badge(pending ? (item.lesson.check === "verified" ? "Evidence verified" : "Evidence pending") : item.status,pending ? "warn" : "")),el("small","",date(item.updated))),
      el("p","text",item.text),description(item.citation),item.lesson ? description("Applies when "+item.lesson.applies) : null,
      item.evidence ? el("details","line",el("summary","","Evidence"),description(item.evidence)) : null,el("div","actions",controls));
  }
  async function loadMemory() {
    const run = ++serial;
    try {
      const p = await api("/api/memory?"+new URLSearchParams({q:q.value,kind:kind.value}));
      if (tab !== "memory" || run !== serial) return;
      inbox.replaceChildren(...(p.proposals.length ? [card("Pending proposals",el("div","stack",p.proposals.map((item) => record(item,true))))] : []));
      results.replaceChildren(p.observations.length ? description(num(p.observations.length)+" of "+num(p.total)+" entries") : empty("No matching project memory."),
        ...p.observations.map((item) => record(item)));
    } catch (e) { if (run === serial) say(e.message,true); }
  }
  q.addEventListener("input",() => { clearTimeout(timer); timer = setTimeout(loadMemory,150); });
  kind.addEventListener("change",loadMemory);
  content.replaceChildren(el("div","stack",repoProfileCard(profile),inbox,el("div","grid two",
    card("Project memory",el("div","stack",el("div","fields",field("Search",q),field("Kind",kind)),results)),
    card("Add memory",form([field("Kind",noteKind),field("Note",note)],"Save note",async () => {
      await api("/api/memory/create",{kind:noteKind.value,text:note.value}); note.value = ""; await loadMemory(); say("Memory saved.");
    })))));
  return loadMemory();
}
function showAudit(data) {
  const rows = data.files.filter((f) => f.flags.length);
  const restore = data.archives.length ? el("div","stack",data.archives.map((a) => el("div","row wrap",el("div","",el("strong","",date(a.created)),
    description(a.files.map((f) => f.path).join(", "))),button("Restore",() => confirm("Restore "+a.files.length+" archived file(s)? Existing files are kept.",async () => {
      const r = await api("/api/audit/restore",{id:a.id,confirmed:true}); await load(); say(num(r.restored.length)+" restored · "+num(r.skipped.length)+" still archived.");
    }))))) : empty("No project archives.");
  const findings = rows.length ? table(["File","Finding","Tokens","Action"],rows.map((f) => [
    el("code","text",f.path),el("div","",f.flags.map((g) => el("p","text",badge(g.code,g.code === "oversized" ? "bad" : "warn")," "+g.reason))),
    "~"+num(f.tokens),button("Archive",() => confirm("Move "+f.path+" into the project archive?",async () => {
      await api("/api/audit/archive",{paths:[f.path],confirmed:true}); await load(); say("File archived. You can restore it below.");
    }))
  ])) : empty("No files flagged for review.");
  content.replaceChildren(el("div","grid kpis",kpi("Context Health Score",data.healthScore+"/100","Based on project inventory"),
    kpi("Always loaded","~"+num(data.alwaysLoadedTokensPerSession),"Per session"),kpi("Potential savings","~"+num(data.estimatedSaveableTokensPerSession),"Tokens per session"),
    kpi("Projected savings","~"+num(data.projectedSavings100Sessions),"Tokens across 100 sessions")),
    el("div","stack",card("Cross-harness instruction overlap",data.crossHarnessDuplicates.length ? table(["Instruction","Also found in","Overlap"],data.crossHarnessDuplicates.map((p) => [
      el("code","",p.a),el("code","",p.b),p.kind === "exact" ? "Exact" : Math.round(p.overlap*100)+"%"
    ])) : empty("No cross-harness instruction overlaps found.")),card("Flagged files",findings),
    el("details","card",el("summary","","Restore archived files ("+num(data.archives.length)+")"),el("div","line",restore))));
}
async function loadOverview() { overview = await api("/api/overview"); project(overview); return overview; }
async function load() {
  const run = ++ticket, selected = tab;
  say("Loading…"); head();
  try {
    if (selected === "overview") {
      const data = await loadOverview();
      if (run === ticket) showOverview(data);
    } else if (selected === "memory") {
      const profile = await api("/api/profile");
      if (run === ticket) await showMemory(profile);
    }
    else {
      const [data,profiles] = await Promise.all([api(selected === "handoffs" ? "/api/handoffs" : "/api/audit"),selected === "handoffs" ? api("/api/profiles") : null]);
      if (run === ticket) selected === "handoffs" ? showHandoffs(data,profiles) : showAudit(data);
    }
    if (run === ticket && status.textContent === "Loading…") say("");
  } catch (e) { if (run === ticket) { content.replaceChildren(empty("This view could not be loaded.")); say(e.message,true); } }
}
function openTab(next) { if (tab !== next) content.replaceChildren(); tab = next; return load(); }
document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click",() => openTab(b.dataset.tab)));
$("refresh").addEventListener("click",() => {
  if (tab !== "overview") void loadOverview().catch((e) => say(e.message,true));
  void load();
});
void load();
