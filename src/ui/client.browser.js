"use strict";
const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="snout-token"]').content;
const content = $("content"), dialog = $("dialog"), status = $("status");
const names = {claude:"Claude Code",codex:"Codex",antigravity:"Antigravity",gemini:"Gemini",cursor:"Cursor",vscode:"VS Code"};
const kinds = ["fact","decision","gotcha","convention","command","preference"];
const views = {chat:["New task","Chat with Claude Code, Codex or Antigravity. Snout carries the work when you switch."],overview:["Shared Session Hub","Pick up where any AI left off. Your context stays local."],handoffs:["Handoffs & Route","Send a task, switch AI or set your preferred models."],memory:["Memory & Skills","Keep your repo profile current and review what this project remembers."],audit:["Context audit","See what agents load and where context can be reduced."]};
// Pages without the workbench thread rail start on the shared session hub.
let tab = $("thread-rail") ? "chat" : "overview", overview, ticket = 0, hub, onboarding, hubProfile, selectedSession, sessionDetail, sessionCounter, offeredSetup = false;
let chainStrip, overviewMetrics, sessionStream, sessionSignature;
const relayTurns = [];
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
function aiIcon(agent) {
  const marks = {
    claude: [["circle",{cx:12,cy:12,r:3}], ["path",{d:"M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M5 19l3-3m8-8 3-3",fill:"none",stroke:"currentColor","stroke-width":2,"stroke-linecap":"round"}]],
    codex: [["path",{d:"m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 0v6l6 3v6l-6 3m9-13-5 3v7l-4 3-5-3V7m-4 10 5-3 6 3 4-2M7 7l5 3v7",fill:"none",stroke:"currentColor","stroke-width":1.5,"stroke-linejoin":"round"}]],
    gemini: [["path",{d:"M12 1c1.4 7 4 9.6 11 11-7 1.4-9.6 4-11 11C10.6 16 8 13.4 1 12 8 10.6 10.6 8 12 1Z"}]],
    antigravity: [["polygon",{points:"12,2 23,21 1,21 12,2 12,15 23,21 12,15 1,21",fill:"none",stroke:"currentColor","stroke-width":1.8,"stroke-linejoin":"round"}]],
    cursor: [["path",{d:"m4 2 16 9-7 2-3 8L4 2Zm9 11 7 7M4 2v14l6 5m10-10v9l-10 1",fill:"none",stroke:"currentColor","stroke-width":1.8,"stroke-linejoin":"round"}]],
    vscode: [["path",{d:"m15 3 6 2v14l-6 2L3 12l5-5 7 5V3Zm0 0L3 12l5 5 7-5m0-9v18",fill:"none",stroke:"currentColor","stroke-width":1.8,"stroke-linejoin":"round"}]],
    auto: [["path",{d:"m12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5L12 2Z",fill:"none",stroke:"currentColor","stroke-width":1.7}], ["circle",{cx:12,cy:12,r:2}]],
  };
  const key = Object.hasOwn(marks,agent) ? agent : "auto", cls = "ai-logo ai-logo-"+key;
  // Providers with a published mark use it, served from loopback with the UI.
  const brand = {claude:"claude",codex:"openai",antigravity:"antigravity"}[key];
  if (brand) {
    const img = el("img",cls); img.src = "/brand/"+brand+".png"; img.alt = ""; img.width = 20; img.height = 20; img.setAttribute("aria-hidden","true");
    return img;
  }
  if (typeof document.createElementNS !== "function") {
    const fallback = el("span",cls,{claude:"C",codex:"CX",gemini:"G",antigravity:"A",cursor:"CU",vscode:"VS",auto:"S"}[key]);
    fallback.setAttribute("aria-hidden","true");
    return fallback;
  }
  // This XML namespace identifies SVG elements; it is never fetched.
  const namespace = ["http:","","www.w3.org","2000","svg"].join("/");
  const svg = document.createElementNS(namespace,"svg");
  for (const [attr,value] of Object.entries({class:cls,viewBox:"0 0 24 24",width:20,height:20,fill:"currentColor","aria-hidden":"true",focusable:"false"})) svg.setAttribute(attr,String(value));
  for (const [tag,attrs] of marks[key]) {
    const shape = document.createElementNS(namespace,tag);
    for (const [attr,value] of Object.entries(attrs)) shape.setAttribute(attr,String(value));
    svg.append(shape);
  }
  return svg;
}
const aiBadge = (agent,label = agent === "auto" ? "Auto" : name(agent)) => el("span","ai-badge",aiIcon(agent),el("span","ai-label",label));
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
function confirm(message, task, onCancel) {
  dialog.replaceChildren(el("div","stack",dialogTitle("Confirm change"),el("p","text",message),
    el("div","actions",button("Cancel",() => { dialog.close(); if (onCancel) onCancel(); }),button("Confirm",async () => { dialog.close(); await task(); },"primary"))));
  if (!dialog.open) dialog.showModal();
}
function dialogTitle(text) { const h = el("h2","",text); h.id = "dialog-title"; return h; }
function editDialog(title, body) {
  dialog.replaceChildren(el("div","stack",el("div","row",dialogTitle(title),button("Close",() => dialog.close())),body));
  if (!dialog.open) dialog.showModal();
}
const drift = (d) => {
  const n = d.driftedFiles.length;
  const changed = n || d.branchChanged || d.commitChanged;
  return badge(n ? n + (n === 1 ? " file drifted" : " files drifted") : changed ? "Branch / HEAD changed" : "SHA-256 clean",changed ? "warn" : "good");
};
function head() {
  const label = tab === "chat" && chat.view ? [chat.view.thread.title,chatSubtitle()] : views[tab];
  $("heading").replaceChildren(el("div","",el("h1","",label[0]),tab === "chat" && chat.view ? chainLine() : el("p","",label[1])));
  const panel = $("panel");
  if (panel) panel.hidden = tab !== "chat" || !chat.panelOpen;
  $("main")?.classList?.toggle("chat-mode",tab === "chat");
  $("meter")?.replaceChildren(...(tab === "chat" ? meter() : []));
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
function overviewKpis(data) {
  const savings = data.flaggedReadSavings, sessions = hub?.sessions || [], drifted = sessions.filter((s) => s.status === "attention").length;
  const share = savings?.flagged ? Math.round(savings.heldBack / savings.flagged * 100)+"% of flagged reads gated" : "No flagged reads";
  return [kpi("Context Saved",el("span","token-value","~"+num(data.heldBack),el("small","kpi-unit","tokens held back")),share+" · 30d estimate"),
    kpi("30-Day Spend",money(Math.round(data.spend.costUsd*100)/100),num(data.spend.requests)+" requests · API-equivalent list prices"),
    kpi("Shared Handoffs",num(sessions.length)+" sessions",num(sessions.length-drifted)+" SHA-256 clean / "+num(drifted)+" drifted"),
    kpi("Context Health",data.health.healthScore+"/100",num(data.pendingProposals)+" pending proposals")];
}
function showOverview(data) {
  const s = data.spend, h = data.latestHandoff, p = data.profileSummary;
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
  overviewMetrics = el("section","grid kpis",overviewKpis(data));
  content.replaceChildren(
    overviewMetrics,
    sharedCanvas(),
    ...(onboarding?.needsSetup ? [el("div","setup-banner",el("div","",el("strong","","Your workspace, connected in 60 seconds"),el("p","","Bring your own AIs. No account or API key needed.")),button("Start setup",openSetup,"primary"))] : []),
    el("div","grid two",
        card("Living Repo Profile",el("div","stack",el("div","row wrap",el("strong","text",[...p.toolchain,p.packageManager].filter(Boolean).join(" / ") || "Toolchain not detected"),
          badge(p.driftedCount ? num(p.driftedCount)+" entrypoints drifted" : "SHA-256 clean",p.driftedCount ? "warn" : "good")),
          description(num(p.verifiedCommandsCount)+" verified commands · "+num(p.gotchasCount)+" pinned gotchas"),
          el("div","actions",button("Edit repo profile",() => openTab("memory"))))),
        card("Context Findings",findings.length ? el("div","stack",findings,
          el("div","actions",button("Open context audit",() => openTab("audit")))) : empty("No instruction bloat or duplication flagged."))),
    el("details","card workspace-details",el("summary","","Workspace details, connected AIs & model spend"),el("div","grid two workspace-tables",
        card("Connected harnesses & mode",el("div","stack",Object.keys(names).map((key) => {
          const d = data.harnesses.find((h) => h.agent === key), connected = onboarding?.harnesses.find((h) => h.agent === key)?.configured;
          return el("div","row",aiBadge(key),badge(connected ? "Connected" : d ? (d.workspace.length ? "Workspace detected" : "On PATH") : "Absent",connected || d ? "good" : ""));
        }),el("div","row line",field("Project mode",modes),button("Apply mode",setMode,"primary")))),activityCard(),
        card("Spend by model",s.byModel.length ? table(["Model","Harness","Requests","Tokens","API equivalent"],s.byModel.map((m) => [
          el("code","",m.key),aiBadge(m.client),num(m.requests),num(m.tokens),money(m.costUsd)
        ])) : empty("Model totals appear when local session logs contain usage."),s.unpriced.length ? description("Some model prices are unavailable. Their tokens are included.") : null),
        card("Latest handoff",h ? el("div","stack",el("div","row",el("strong","text",h.packet.objective),drift(h.drift)),
          el("div","actions",aiBadge(h.packet.sourceHarness),description(h.packet.branch || data.branch || "No branch")),el("div","actions",button("Open handoffs",() => openTab("handoffs")))) :
          empty("No checkpoint yet. Create one from Handoffs & route.")))));
}
function currentSession() { return hub?.sessions.find((s) => s.id === selectedSession) || hub?.sessions[0]; }
function renderRail() {
  const rail = $("session-rail");
  if (!rail || !hub) return;
  const active = currentSession();
  selectedSession = active?.id;
  const groups = [["Needs Attention / Active",hub.sessions.filter((s) => s.status !== "settled")],["Settled",hub.sessions.filter((s) => s.status === "settled")]];
  rail.replaceChildren(...groups.map(([title,sessions]) => el("div","rail-group",el("h3","",title),
    sessions.length ? sessions.map((s) => {
      const dot = el("span","drift-dot "+s.status); dot.setAttribute("aria-label",s.status === "attention" ? "SHA-256 / branch drift" : "SHA-256 clean");
      const node = button("",async () => { selectedSession = s.id; await openTab("overview"); },"session-item");
      node.className = "session-item";
      node.setAttribute("aria-pressed",String(s.id === selectedSession));
      node.replaceChildren(el("span","session-objective",s.objective),el("span","session-meta",aiBadge(s.sourceHarness),el("span","actions",dot,badge(s.status,s.status === "attention" ? "warn" : s.status === "settled" ? "good" : ""))));
      return node;
    }) : el("p","rail-empty",title === "Settled" ? "Finished work lands here." : "Ready for your next session."))));
}
function sessionSequence() {
  const active = currentSession();
  if (!active) return [];
  return hub.sessions.filter((s) => s.id === active.id || (active.branch ? s.branch === active.branch :
    !s.branch && Math.abs(Date.parse(s.updatedAt)-Date.parse(active.updatedAt)) <= 86400000))
    .sort((a,b) => Date.parse(a.updatedAt)-Date.parse(b.updatedAt));
}
function sessionFiles(session) {
  return session?.changedFiles.length ? el("div","file-chips",session.changedFiles.map((f) => {
    const changed = session.drift.driftedFiles.find((d) => d.path === f.path);
    const hash = badge(changed ? "SHA-256 · "+changed.reason : f.sha256 ? "SHA-256 verified" : "No saved hash",changed ? "warn" : f.sha256 ? "good" : "");
    if (f.sha256) hash.setAttribute("title","Saved SHA-256: "+f.sha256);
    return el("div","file-chip",el("code","text",f.path),hash);
  })) : empty("No file changes recorded.");
}
function checkpointTurn(session) {
  const decisions = (session.decisions || []).map((d) => typeof d === "string" ? d : d?.text).filter(Boolean);
  const notes = [["Hard constraints",session.hardConstraints],["Unresolved errors",session.unresolvedErrors || []],["Tried & failed",session.triedAndFailed]].filter(([,items]) => items.length);
  return el("article","thread-turn checkpoint-turn",
    el("div","turn-heading",aiBadge(session.sourceHarness),session.sourceModel ? badge(session.sourceModel) : null,badge("Checkpoint · ~"+num(session.tokensEst)+" tok (est.)"),drift(session.drift)),
    description((session.branch || "No git branch")+" · "+date(session.updatedAt)),el("p","turn-objective text",session.objective),
    decisions.length ? el("div","stack",el("h3","","Decisions carried forward"),el("ul","file-list",decisions.map((s) => el("li","text",s)))) : null,
    session.changedFiles.length ? sessionFiles(session) : null,
    session.testStatus ? el("div","actions",badge(session.testStatus.command,session.testStatus.passed ? "good" : "bad"),description(session.testStatus.passed ? "Last test passed" : "Last test failed"),description(session.testStatus.result)) : null,
    button("Continue in Chat",() => {
      if (chat.controller) { say("Stop the running turn first.",true); return; }
      resetChat(null); chat.seedHandoff = session; return openTab("chat");
    },"primary"),
    notes.length ? el("details","turn-notes",el("summary","","Constraints & attempts"),notes.map(([title,items]) =>
      el("div","stack",el("h3","",title),el("ul","file-list",items.map((s) => el("li","text",s)))))) : null);
}
function driftNotice(session) {
  const files = session.drift.driftedFiles;
  if (!files.length && !session.drift.branchChanged && !session.drift.commitChanged) return null;
  const notice = el("div","thread-drift",el("strong","",files.length ? "SHA-256 Drift · "+num(files.length)+(files.length === 1 ? " file" : " files")+" changed since handoff" : "Branch / HEAD changed since handoff"),
    files.length ? el("div","file-chips",files.map((f) => el("code","text",f.path))) : null,
    files.length && (session.drift.branchChanged || session.drift.commitChanged) ? description("Branch / HEAD also changed since handoff.") : null);
  notice.setAttribute("role","note");
  return notice;
}
function relayReply(turn) {
  const result = turn.result;
  return el("article","thread-turn ai-turn",el("div","turn-heading",aiBadge(turn.target),badge(turn.model),badge(turn.tier,"pink"),
    badge(turn.error ? "Failed" : result ? "Exit "+result.exitCode : "Running",turn.error || result?.exitCode ? "bad" : result ? "good" : "")),
    description((turn.branch || "No git branch")+" · "+date(turn.completedAt || turn.createdAt)),
    result ? el("div","actions",badge(result.postHandoffId ? "Updated handoff: "+result.postHandoffId : "No new handoff",result.postHandoffId ? "good" : "")) : null,
    description(turn.error || (result ? result.exitCode === 0 ? "Task completed. Execution receipt below." : "Task finished with an error. Review the execution receipt." : "Working on your task…")),
    result?.stdout ? el("pre","reply-text text",result.stdout.slice(0,1200)+(result.stdout.length > 1200 ? "…" : "")) : null,
    result ? el("details","turn-receipt",el("summary","","stdout / stderr receipt"),el("div","stack",el("h3","","stdout"),el("pre","receipt",result.stdout || "No stdout."),
      el("h3","","stderr"),el("pre","receipt",result.stderr || "No stderr."),result.outputTruncated ? description("Output limited to 16 KB.") : null,result.postHandoffError ? description(result.postHandoffError) : null)) : null);
}
function sessionThread(sequence) {
  const live = relayTurns.filter((turn) => sequence.some((s) => turn.sessionIds.includes(s.id)) || (!sequence.length && !turn.originId));
  const entries = sequence.map((s) => ({time:s.updatedAt,nodes:[
    live.some((turn) => turn.result?.postHandoffId === s.id) ? null : checkpointTurn(s),driftNotice(s)].filter(Boolean)}));
  for (const turn of live) {
    entries.push({time:turn.createdAt,nodes:[el("article","thread-turn user-turn",el("div","turn-heading",el("strong","","You · "+(turn.requestedTarget === "auto" ? "Auto / " : "")+name(turn.target))),
      description((turn.branch || "No git branch")+" · "+date(turn.createdAt)),el("p","text",turn.task))]});
    entries.push({time:turn.completedAt || turn.createdAt,nodes:[relayReply(turn)]});
  }
  entries.sort((a,b) => Date.parse(a.time)-Date.parse(b.time));
  const thread = el("section","session-thread",el("h3","thread-label","Session Thread"),entries.length ? entries.flatMap((e) => e.nodes) :
    description("Send your first task below. Snout carries the context, checks file changes and saves a checkpoint for the next AI."));
  thread.setAttribute("aria-label","Session Thread"); thread.setAttribute("tabindex","0");
  return thread;
}
function renderSession(follow = false) {
  if (!sessionDetail) return;
  const session = currentSession(), p = hubProfile?.profile, sequence = sessionSequence();
  if (overviewMetrics && overview) overviewMetrics.replaceChildren(...overviewKpis(overview));
  const signature = JSON.stringify([session?.id,sequence,p,relayTurns]);
  if (signature === sessionSignature) return;
  sessionSignature = signature;
  const scroll = sessionStream?.scrollTop || 0, atBottom = !sessionStream || sessionStream.scrollHeight-sessionStream.clientHeight-scroll < 40;
  const list = (items,message) => items?.length ? el("ul","file-list",items.map((s) => el("li","text",s))) : empty(message);
  const block = (title,node) => el("div","fact-block",el("h3","",title),node);
  const chain = sequence.map((s) => s.sourceHarness).filter((agent,index,all) => !index || agent !== all[index-1]);
  if (chainStrip) {
    chainStrip.replaceChildren(...(chain.length > 1 ? [el("span","chain-label","Cross-AI Chain"),...chain.flatMap((agent,i) => i ? [el("span","chain-arrow","→"),aiBadge(agent)] : [aiBadge(agent)])] : []));
    chainStrip.hidden = chain.length < 2;
  }
  sessionStream = sessionThread(sequence);
  sessionDetail.replaceChildren(...[
    el("p","session-title text",session?.objective || "One place to keep every AI on the same page."),
    sessionStream,
    el("div","session-facts",block("Open tasks",list(session?.openTasks,"No open tasks recorded.")),
      block("Changed files",sessionFiles(session)),
      block("Verified commands",p?.verifiedCommands.length ? el("div","actions",p.verifiedCommands.map((c) => badge(c.command,"good"))) : empty("No passing runs recorded yet.")),
      block("Pinned gotchas",list(p?.gotchas,"No pinned gotchas.")))].filter(Boolean));
  sessionStream.scrollTop = follow || atBottom ? sessionStream.scrollHeight || 0 : scroll;
}
function sharedCanvas() {
  sessionStream = undefined; sessionSignature = undefined;
  sessionDetail = el("div","session-detail");
  chainStrip = el("div","cross-ai-chain");
  renderSession();
  const canvas = card("Shared Session Canvas",sessionDetail,quickRelay());
  canvas.className = "card session-canvas hub";
  sessionCounter = badge(num(hub?.activeCount)+" active · "+num(hub?.settledCount)+" settled");
  canvas.children[0].append(sessionCounter,chainStrip);
  return canvas;
}
function activityCard() {
  const activity = hub?.recentActivity || [], outcomes = Object.entries(hub?.routeOutcomes || {});
  return card("Recent ledger activity",activity.length ? el("div","activity-list",activity.map((s) => el("div","row line wrap",
    el("div","",aiBadge(s.client),description((s.model || "Model not recorded")+" · "+date(s.lastSeen))),
    badge(num(s.reads)+" reads · ~"+num(s.withheldTokens)+" tokens held back")))) : empty("Local AI activity appears here as your AIs read this project."),
    outcomes.length ? el("details","line",el("summary","","Route outcomes"),table(["Task","Passed","Attempts"],outcomes.map(([shape,s]) => [shape,num(s.passes),num(s.attempts)]))) : null);
}
function quickRelay() {
  const task = textarea("What should your AI do next?",8000), picker = el("div","actions target-picker quick-targets");
  task.setAttribute("aria-label","Quick relay task");
  picker.setAttribute("role","group"); picker.setAttribute("aria-label","Quick relay target AI");
  const preview = el("div","quick-preview",description("Preview a task to see its model, cost tier and live drift.")), output = el("div","stack");
  preview.setAttribute("aria-live","polite"); output.setAttribute("aria-live","polite");
  let revision = 0, timer, sending = false, target = "auto";
  const request = () => ({ target,task:task.value,id:currentSession()?.id,noHandoff:!currentSession() });
  const model = (plan) => plan.model || (plan.target === "antigravity" ? "Native model picker" : "CLI default model");
  const driftText = (plan) => plan.driftedFiles.length ? "Live drift warning: "+plan.driftedFiles.map((f) => f.path+" ("+f.reason+")").join(", ")
    : currentSession()?.drift.branchChanged || currentSession()?.drift.commitChanged ? "Branch / HEAD changed" : "SHA-256 clean";
  function show(plan) {
    preview.replaceChildren(aiBadge(plan.target),badge(plan.tier,"pink"),badge(model(plan)),badge("~"+num(plan.promptTokensEst)+" tokens"),
      badge(driftText(plan),plan.driftedFiles.length || currentSession()?.status === "attention" ? "warn" : "good"));
  }
  async function prepare() { const run = ++revision, plan = await api("/api/send",{...request(),dryRun:true}); if (run === revision) show(plan); return plan; }
  const changed = () => {
    revision++; clearTimeout(timer); preview.replaceChildren(description("Preview updates as you type."));
    if (task.value.trim()) timer = setTimeout(() => { void prepare().catch((e) => { preview.replaceChildren(description(e.message)); }); },400);
  };
  task.addEventListener("input",changed);
  for (const [agent] of [["auto"],...relayHarnesses]) {
    const choice = button(aiBadge(agent),() => {
      target = agent;
      for (const child of picker.children) child.setAttribute("aria-pressed",String(child === choice));
      changed();
    },"pill");
    choice.setAttribute("aria-pressed",String(agent === target));
    if (agent === "auto") choice.setAttribute("aria-label","Auto (Smartest & Cheapest)");
    picker.append(choice);
  }
  return el("div","quick-relay",field("Quick relay",task),picker,preview,el("div","quick-controls",
    button("Preview Plan",prepare),button("Send",async () => {
      if (sending) return;
      clearTimeout(timer);
      const body = request(), source = currentSession(), plan = await api("/api/send",{...body,dryRun:true}); show(plan);
      confirm("Send to "+name(plan.target)+" using "+model(plan)+" ("+plan.tier+")? "+driftText(plan)+". Standard CLI permissions.",async () => {
        if (sending) return;
        sending = true;
        const turn = {task:body.task,requestedTarget:body.target,target:plan.target,model:model(plan),tier:plan.tier,
          branch:source?.branch || overview?.branch,originId:body.id,sessionIds:[body.id].filter(Boolean),createdAt:new Date().toISOString()};
        relayTurns.push(turn); renderSession(true);
        try {
          output.replaceChildren(description("Task running in "+name(plan.target)+"…"));
          const result = await api("/api/send",{...body,target:plan.target,model:plan.model || undefined,id:plan.usedHandoffId || undefined,noHandoff:!plan.usedHandoffId,confirmed:true});
          turn.result = result; turn.completedAt = new Date().toISOString();
          if (result.postHandoffId) turn.sessionIds.push(result.postHandoffId);
          renderSession(true);
          output.replaceChildren(description("Receipt added to Session Thread · Exit "+result.exitCode));
          selectedSession = result.postHandoffId || selectedSession;
          await Promise.all([loadOverview(),loadHub()]); renderSession(true); say("Task finished with exit status "+result.exitCode+".");
        } catch (e) { if (!turn.result) { turn.error = e.message; turn.completedAt = new Date().toISOString(); } renderSession(true); output.replaceChildren(empty(e.message)); throw e; } finally { sending = false; }
      });
    },"primary")),output,el("div","hub-footer",el("span","drift-dot"),"Local execution · Your AI account · Drift-checked context"));
}
async function openSetup() {
  const data = await api("/api/onboarding"); onboarding = data;
  const chosen = new Set(data.harnesses.filter((h) => h.detected || h.configured).map((h) => h.agent));
  let preset = "smart-auto", step = 1, inviteRecorded = data.beta.status === "invite-recorded", failure = "";
  function render() {
    const message = el("p","wizard-message",failure); message.setAttribute("role","alert");
    const progress = el("div","setup-progress",[1,2,3].map((n) => el("span",n <= step ? "done" : "")));
    progress.setAttribute("aria-label","Step "+step+" of 3");
    const body = el("div","wizard-step",progress,el("div","wizard-kicker","60-second setup · Step "+step+" of 3"));
    const move = (next) => { failure = ""; step = next; render(); };
    if (step === 1) {
      const code = input("ABCD-1234",17); code.setAttribute("autocomplete","off"); code.setAttribute("spellcheck","false");
      const invite = form([field("Enter Private Beta Invite Code",code),description("Optional. Recorded only on this computer; team sync arrives in the beta rollout.")],"Record invite & continue",async () => {
        try { await api("/api/beta/invite",{code:code.value}); inviteRecorded = true; move(2); }
        catch (e) { failure = e.message; message.textContent = failure; }
      });
      body.append(el("h3","","Your workspace. Your choice."),el("p","","Everything works on your computer. No login, no waiting list, no API keys to paste."),
        button("Continue 100% Local",() => move(2),"primary"),el("details","line",el("summary","","Have a private beta invite?"),el("div","line",invite)));
    } else if (step === 2) {
      body.append(el("h3","","Connect your AIs"),el("p","","Bring the tools you already use. Snout connects them to this workspace."),
        el("div","wizard-harnesses",data.harnesses.map((h) => {
          const choice = toggle(aiBadge(h.agent),chosen.has(h.agent));
          choice.box.addEventListener("change",() => choice.box.checked ? chosen.add(h.agent) : chosen.delete(h.agent));
          return el("div","harness-choice",choice.node,badge(h.configured ? "Connected" : h.detected ? "Detected" : "Not detected",h.configured ? "good" : h.detected ? "pink" : ""));
        })),description("Connections stay in this project. Your AI may ask you to trust the folder and approve its tools."),
        el("div","wizard-footer",button("Back",() => move(1)),button("Continue",() => move(3),"primary")));
    } else {
      const choices = el("div","preset-list");
      for (const p of data.presets) {
        const b = button("",() => { preset = p.id; render(); },"preset-choice");
        b.setAttribute("aria-pressed",String(p.id === preset));
        b.replaceChildren(el("strong","",p.name),description(p.description)); choices.append(b);
      }
      body.append(el("h3","","Choose speed & cost"),el("p","","Start with a sensible default. Change individual models in Handoffs & Route anytime."),choices,
        el("div","mode-note",chosen.size+" AI connection"+(chosen.size === 1 ? "" : "s")+" · "+(preset === "smart-auto" ? "Current context mode" : "Enforce context gating")+" · Living Repo Profile included"),
        el("div","wizard-footer",button("Back",() => move(2)),button("Apply Setup",() => {
          const body = {agents:[...chosen],preset,refreshProfile:true,confirmed:true};
          confirm("Connect "+chosen.size+" workspace AIs, save "+data.presets.find((p) => p.id === preset).name+" model tiers and build the Living Repo Profile?",async () => {
            try {
              const result = await api("/api/onboarding/connect",body);
              dialog.close(); offeredSetup = true; tab = "overview"; await load();
              say(result.connected.every((c) => c.connected) ? "Workspace ready. Your AIs can share context locally." : "Setup saved. "+result.connected.filter((c) => !c.connected).map((c) => name(c.agent)+": "+c.summary).join(" "));
            } catch (e) { failure = e.message; render(); }
          },render);
        },"primary")));
    }
    body.append(message,el("p","wizard-status",inviteRecorded ? "Private beta invite recorded locally. Local usage is ready now." : "100% local · No account required"));
    editDialog("Set up your workspace",body);
  }
  render();
}
const harnessOptions = (blank) => [...(blank ? [["","Detect from project"]] : []),...Object.entries(names).filter(([key]) => blank || key !== "vscode")];
function showHandoffs(data,profiles) {
  const id = select([["","Latest or current work"],...data.handoffs.map((h) => [h.packet.id,h.packet.objective.slice(0,90)])]);
  const target = select(harnessOptions(false),"codex");
  const objective = input("Optional new objective",2000);
  const preview = el("div","stack");
  function render(result) {
    const output = el("pre","receipt",result.prompt);
    preview.replaceChildren(el("div","row",badge("~"+num(result.tokensEst)+" tokens (est.)","pink"),drift(result.drift)),output,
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
// Chat: one thread per task, any mix of agents. Turns stream as JSON lines from the local harness.
const chat = {seedHandoff:null,id:null,view:null,threads:[],agents:[],profiles:null,live:[],history:new Map(),controller:null,panelOpen:true,panelTab:"context",agent:"auto",model:"",write:false,draft:"",input:null,log:null};
try { if (localStorage.getItem("snout-panel") === "closed") chat.panelOpen = false; } catch { /* The panel stays open without local storage. */ }
// #thread=<id> opens a thread directly: a link the desktop shell can deep-link to.
if (typeof location === "object" && /^#thread=th_[A-Za-z0-9_-]{8,40}$/.test(location.hash)) chat.id = location.hash.slice(8);
const agentNames = {claude:"Claude",codex:"Codex",antigravity:"Antigravity",auto:"Auto"};
const agentName = (a) => agentNames[a] || name(a);
const short = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + "k" : String(n || 0);
const seconds = (ms) => ms >= 60000 ? Math.floor(ms / 60000) + "m " + Math.round(ms % 60000 / 1000) + "s" : Math.max(1,Math.round(ms / 1000)) + "s";
const clock = (v) => v && !Number.isNaN(Date.parse(v)) ? new Date(v).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}) : "";
function chatSubtitle() {
  const t = chat.view?.totals;
  if (!t) return views.chat[1];
  return t.turns + (t.turns === 1 ? " turn" : " turns") + " · " + t.agents.map(agentName).join(" → ") + (t.handoffs ? " · " + t.handoffs + (t.handoffs === 1 ? " handoff" : " handoffs") : "");
}
/** The models a task moved through, in order, with what switching kept out of the next prompt. */
function chainLine() {
  const turns = chat.view.thread.turns, steps = [];
  for (const t of turns) if (steps.at(-1) !== t.agent) steps.push(t.agent);
  const saved = notResent();
  return el("p","chain",...steps.flatMap((a,i) => [i ? el("span","chain-sep","→") : null,aiIcon(a),el("span","",agentName(a))]),
    el("span","chain-sep","·"),el("span","",turns.length + (turns.length === 1 ? " turn" : " turns")),
    saved ? el("span","chain-sep","·") : null,saved ? el("span","saving",short(saved) + " tokens not resent") : null);
}
/** Context the previous model was carrying at each switch, minus the checkpoint sent instead. Only where the agent reported it. */
function notResent() {
  const turns = chat.view?.thread.turns || [];
  return turns.reduce((sum,t,i) => sum + (t.handoffId && turns[i - 1]?.contextTokens ? Math.max(0,turns[i - 1].contextTokens - (t.handoffTokensEst || 0)) : 0),0);
}
function lastContext() {
  for (let i = chat.live.length - 1; i >= 0; i--) if (chat.live[i].contextTokens) return chat.live[i].contextTokens;
  const turns = chat.view?.thread.turns || [];
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].contextTokens) return turns[i].contextTokens;
  return 0;
}
function meter() {
  const ctx = lastContext(), fill = el("span","meter-fill");
  // A 200k-token window is the common ceiling; the bar is a guide, the number is what the agent reported.
  if (fill.style) fill.style.width = Math.min(100,Math.round(ctx / 2000)) + "%";
  const b = el("button","meter-btn",el("span","meter-bar",fill),el("span","mono",ctx ? short(ctx) + " context" : "No context yet"),el("span","sep","·"),el("span","mono",money(chat.view?.totals.costUsd || 0)));
  b.type = "button"; b.setAttribute("aria-pressed",String(chat.panelOpen)); b.setAttribute("aria-label","Show what the model sees");
  b.addEventListener("click",togglePanel);
  return [b];
}
function togglePanel() {
  chat.panelOpen = !chat.panelOpen;
  try { localStorage.setItem("snout-panel",chat.panelOpen ? "open" : "closed"); } catch { /* This session keeps the choice. */ }
  head(); renderPanel();
}
function resetChat(id) {
  if (chat.id && chat.live.length) chat.history.set(chat.id,chat.live);
  chat.seedHandoff = null;
  chat.id = id; chat.view = null; chat.live = id ? chat.history.get(id) || [] : [];
}
async function loadChat(run) {
  const [list,profiles] = await Promise.all([api("/api/threads"),chat.profiles ? null : api("/api/profiles").catch(() => null),
    overview ? null : loadOverview().catch(() => null),hub ? null : loadHub().catch(() => null)]);
  if (run !== ticket) return;
  chat.threads = list.threads; chat.agents = list.agents;
  if (profiles) chat.profiles = profiles;
  if (chat.id && !chat.controller) chat.view = await api("/api/thread?id=" + encodeURIComponent(chat.id));
  if (run !== ticket) return;
  head(); renderThreadRail(); renderChat(); renderPanel();
}
function renderThreadRail() {
  const rail = $("thread-rail");
  if (!rail) return;
  if (!chat.threads.length) { rail.replaceChildren(el("p","rail-empty","Threads you start show up here, across every model.")); return; }
  rail.replaceChildren(...chat.threads.map((t) => {
    const item = el("button","thread-item",el("span","thread-title",t.title),
      el("span","thread-meta",el("span","thread-logos",...t.agents.map((a) => aiIcon(a))),
        el("span","grow",t.turns + (t.turns === 1 ? " turn" : " turns") + (t.ok ? "" : " · last turn failed")),
        el("span","mono",t.unpriced === t.turns ? "–" : money(t.costUsd))));
    item.type = "button"; item.setAttribute("aria-pressed",String(t.id === chat.id));
    item.addEventListener("click",() => openThread(t.id));
    return item;
  }));
}
function openThread(id) {
  if (chat.controller) { say("Stop the running turn first.",true); return; }
  resetChat(id);
  return tab === "chat" ? load() : openTab("chat");
}
function userBubble(live) {
  return el("div","msg-user",el("div","bubble text",live.prompt),el("span","msg-meta","You · " + clock(live.at) + " · to " + agentName(live.requested)));
}
function statusBadge(state) {
  return el("span","turn-status " + state,{working:"Working",done:"Done",failed:"Failed",stopped:"Stopped"}[state]);
}
function agentHead(agent, model, tier, state, at) {
  return el("div","msg-head",el("strong","",agentName(agent)),model || tier ? el("span","chip mono",[model,tier].filter(Boolean).join(" · ")) : null,statusBadge(state),at ? el("span","msg-time",clock(at)) : null);
}
function turnMeta(t) {
  const parts = [];
  if (t.contextTokens) parts.push(short(t.contextTokens) + " context");
  if (t.tokens) parts.push(short(t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite) + " in · " + short(t.tokens.output) + " out (model-reported)");
  if (t.costUsd !== undefined) parts.push(money(t.costUsd));
  if (t.durationMs) parts.push(seconds(t.durationMs));
  return el("div","msg-foot",...parts.map((p) => el("span","mono",p)));
}
function handoffCard(turn, prev) {
  const sent = turn.handoffTokensEst ? "~" + num(turn.handoffTokensEst) + "-token (est.) checkpoint" : "A checkpoint";
  return el("div","snout-event",el("span","snout-event-icon",prev ? aiIcon(prev.agent) : null,el("span","chain-sep","→"),aiIcon(turn.agent)),
    el("div","snout-event-text",el("strong","","Snout handed this task from " + (prev ? agentName(prev.agent) : "the last model") + " to " + agentName(turn.agent)),
      el("span","",sent + (prev?.contextTokens ? " instead of the " + short(prev.contextTokens) + " tokens " + agentName(prev.agent) + " was carrying" : " instead of the whole conversation"))),
    button("View handoff",() => { chat.panelOpen = true; chat.panelTab = "handoff"; head(); renderPanel(); },"ghost"));
}
const toolPill = (t) => el("span","tool-pill",el("span","tool-name",t.name),t.detail ? el("span","mono tool-detail",t.detail) : null);
function receiptBlocks(turn, prev) {
  return [...(turn.handoffId ? [handoffCard(turn,prev)] : []),
    el("div","msg-agent",el("div","msg-avatar",aiIcon(turn.agent)),el("div","msg-body",agentHead(turn.agent,turn.model,turn.tier,turn.ok ? "done" : "failed",turn.ts),
      turn.error ? el("p","turn-error",turn.error) : null,turnMeta(turn)))];
}
function liveBlocks(live) {
  const agent = live.turn?.agent || live.agent || "auto";
  const blocks = [userBubble(live)];
  if (live.route) blocks.push(el("div","route-note",aiIcon("auto"),el("span","","Snout picked " + agentName(live.route.agent) + (live.route.model ? " · " + live.route.model : "") + " (" + live.route.tier + ") for this " + live.route.shape.replace("-"," ") + " task." + (live.route.calibrationReason ? " " + live.route.calibrationReason : ""))));
  if (live.turn?.handoffId) blocks.push(handoffCard(live.turn,chat.view?.thread.turns[live.index - 1]));
  const tools = el("div","tool-pills",...live.tools.map(toolPill)), text = el("div","msg-text",...live.texts.map((t) => el("p","",t)));
  live.nodes = {tools,text};
  blocks.push(el("div","msg-agent",el("div","msg-avatar",aiIcon(agent)),el("div","msg-body",
    agentHead(agent,live.turn?.model || live.model,live.turn?.tier || live.route?.tier,live.state,live.turn?.ts),tools,text,
    live.error ? el("p","turn-error",live.error) : null,live.turn ? turnMeta(live.turn) : null)));
  return blocks;
}
function welcome() {
  return el("div","chat-welcome",el("h2","","What should we work on?"),
    el("p","","Pick Claude Code, Codex or Antigravity, or let Snout route each message to the cheapest tier that has worked here."),
    el("p","","Switch models mid-task. The next one opens with a checkpoint of the work, not the whole chat."));
}
function scrollLog() { if (chat.log) chat.log.scrollTop = chat.log.scrollHeight; }
function renderChat() {
  if (tab !== "chat") return;
  const turns = chat.view?.thread.turns || [], log = el("div","chat-log");
  const live = new Map(chat.live.filter((t) => t.index !== undefined).map((t) => [t.index,t]));
  if (!turns.length && !chat.live.length) log.append(welcome());
  if (turns.some((_,i) => !live.has(i))) log.append(el("p","receipt-note","Earlier turns show what ran and what it cost. Their prompts and replies stay in each agent's own transcript."));
  turns.forEach((turn,i) => log.append(...(live.has(i) ? liveBlocks(live.get(i)) : receiptBlocks(turn,turns[i - 1]))));
  for (const t of chat.live) if (t.index === undefined) log.append(...liveBlocks(t));
  chat.log = log;
  content.replaceChildren(el("div","chat",log,composer()));
  scrollLog();
}
function modelOptions(agent) {
  if (agent === "auto") return [["","Cheapest tier that works"]];
  const saved = chat.profiles?.routeProfiles?.[agent] || {}, preset = chat.profiles?.suggested?.[agent] || {}, seen = new Set(), out = [["","Default model"]];
  for (const tier of ["fast","balanced","deep"]) {
    const model = saved[tier] || preset[tier];
    if (model && !seen.has(model)) { seen.add(model); out.push([model,model + " · " + tier]); }
  }
  return out;
}
function composer() {
  const box = textarea("Ask Claude Code, Codex or Antigravity. Enter sends, Shift+Enter adds a line.",16000,chat.draft);
  box.className = "composer-input"; box.rows = 2;
  box.addEventListener("input",() => { chat.draft = box.value; });
  box.addEventListener("keydown",(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendTurn(); } });
  chat.input = box;
  const agentPick = select([["auto","Auto · Snout picks"],...chat.agents.map((a) => [a,name(a)])],chat.agent);
  const modelPick = select(modelOptions(chat.agent),chat.model), logo = el("span","pick-logo",aiIcon(chat.agent));
  agentPick.setAttribute("aria-label","Model provider"); modelPick.setAttribute("aria-label","Model");
  modelPick.disabled = chat.agent === "auto";
  agentPick.addEventListener("change",() => {
    chat.agent = agentPick.value; chat.model = ""; logo.replaceChildren(aiIcon(chat.agent));
    modelPick.replaceChildren(...select(modelOptions(chat.agent)).children); modelPick.value = ""; modelPick.disabled = chat.agent === "auto";
  });
  modelPick.addEventListener("change",() => { chat.model = modelPick.value; });
  const write = el("input"); write.type = "checkbox"; write.checked = chat.write;
  write.addEventListener("change",() => {
    if (!write.checked) { chat.write = false; return; }
    write.checked = false;
    confirm("Let agents edit files in this project? Claude and Antigravity accept edits and Codex runs in its workspace-write sandbox. Anything else that needs approval stays blocked.",
      async () => { chat.write = true; write.checked = true; });
  });
  const action = chat.controller ? button("Stop",() => chat.controller?.abort(),"danger") : button("Send",sendTurn,"primary send");
  const hint = !chat.agents.length ? "Install the claude, codex or agy CLI to chat from here."
    : chat.agent === "auto" ? "Auto sends each message to the cheapest tier that has passed this kind of task here."
    : "Switching models keeps the task: the next model gets Snout's checkpoint.";
  const seed = chat.seedHandoff;
  const banner = seed ? el("div","seed-handoff row",aiBadge(seed.sourceHarness),seed.sourceModel ? badge(seed.sourceModel) : null,
    badge("~"+num(seed.tokensEst)+" tok (est.)"),drift(seed.drift),button("Dismiss checkpoint",() => { chat.seedHandoff = null; renderChat(); })) : null;
  return el("div","composer",banner,el("p","composer-hint",hint),el("div","composer-box",box,
    el("div","composer-row",el("label","toggle",write,"Can edit files"),el("div","composer-pick",logo,agentPick,modelPick),action)));
}
async function sendTurn() {
  const prompt = (chat.input?.value || "").trim();
  if (!prompt || chat.controller) return;
  if (prompt.startsWith("-")) { say("A message cannot start with a dash.",true); return; }
  const live = {prompt,requested:chat.agent,agent:chat.agent === "auto" ? null : chat.agent,model:chat.model || null,at:new Date().toISOString(),tools:[],texts:[],state:"working",contextTokens:0};
  const controller = new AbortController();
  chat.live.push(live); chat.draft = ""; chat.controller = controller;
  say(""); head(); renderChat(); renderPanel();
  const body = {prompt,agent:chat.agent,...(chat.model ? {model:chat.model} : {}),...(chat.id ? {threadId:chat.id} : chat.seedHandoff ? {handoffId:chat.seedHandoff.id} : {}),...(chat.write ? {write:true,confirmed:true} : {})};
  let started = false;
  try {
    const r = await fetch("/api/threads/turn",{method:"POST",headers:{"X-Snout-Token":token,"Content-Type":"application/json"},body:JSON.stringify(body),cache:"no-store",signal:controller.signal});
    if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || "The turn could not start."); }
    started = true; chat.seedHandoff = null;
    const reader = r.body.getReader(), decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value,{stream:true});
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0,at); buffer = buffer.slice(at + 1);
        if (line.trim()) onTurnLine(live,JSON.parse(line));
      }
    }
  } catch (e) {
    const stopped = controller.signal.aborted;
    if (live.state === "working") { live.state = stopped ? "stopped" : "failed"; live.error = stopped ? "Stopped. Snout records this turn as not finished." : e.message; }
    if (!started && !stopped) { chat.live.pop(); chat.draft = prompt; say(e.message,true); }
  } finally {
    if (live.state === "working") { live.state = "failed"; live.error ||= "The connection closed before the turn finished."; }
    chat.controller = null;
    await syncAfterTurn(live);
    if (tab === "chat") { head(); renderThreadRail(); renderChat(); renderPanel(); }
  }
}
/** A stopped turn sends no final line; find the receipt the server saved for it. */
async function syncAfterTurn(live) {
  try {
    if (live.state === "stopped") await new Promise((done) => setTimeout(done,400));
    const list = await api("/api/threads");
    chat.threads = list.threads; chat.agents = list.agents;
    if (live.index !== undefined || !chat.live.includes(live)) return;
    const id = chat.id || chat.threads.find((t) => Date.parse(t.updatedAt) >= Date.parse(live.at))?.id;
    if (!id) return;
    chat.id = id; chat.view = await api("/api/thread?id=" + encodeURIComponent(id));
    const turns = chat.view.thread.turns;
    if (turns.length && Date.parse(turns.at(-1).ts) >= Date.parse(live.at)) live.index = turns.length - 1;
  } catch { /* The rail catches up on the next load. */ }
}
function onTurnLine(live, msg) {
  if (msg.type === "route") { live.route = msg; live.agent = msg.agent; live.model = msg.model; renderChat(); return; }
  if (msg.type === "error") { live.state = "failed"; live.error = msg.error; return; }
  if (msg.type === "done") {
    live.turn = msg.turn; live.agent = msg.turn.agent; live.state = msg.turn.ok ? "done" : "failed"; live.error = msg.turn.error;
    live.index = msg.thread.turns.length - 1; chat.id = msg.thread.id;
    chat.view = {thread:msg.thread,totals:msg.totals,checkpoint:msg.checkpoint,routeOutcomes:msg.routeOutcomes};
    return;
  }
  const e = msg.event;
  if (!e || !live.nodes) return;
  if (e.type === "tool") { live.tools.push(e); live.nodes.tools.append(toolPill(e)); }
  else if (e.type === "text") { live.texts.push(e.text); live.nodes.text.append(el("p","",e.text)); }
  else if (e.type === "usage" && e.contextTokens) { live.contextTokens = e.contextTokens; $("meter")?.replaceChildren(...meter()); }
  else if (e.type === "error") live.error = e.message;
  scrollLog();
}
function renderPanel() {
  const panel = $("panel");
  if (!panel) return;
  panel.hidden = tab !== "chat" || !chat.panelOpen;
  if (panel.hidden) return;
  const top = el("div","panel-head",el("div","panel-title",el("strong","","What the model sees"),
    el("small","",chat.controller ? "Updating live" : chat.view ? "This thread" : "Start a thread to fill this in")),button("Close",togglePanel,"ghost"));
  const tabs = el("div","panel-tabs",...[["context","Context"],["handoff","Handoff"],["cost","Cost"]].map(([id,label]) => {
    const b = el("button","panel-tab",label); b.type = "button"; b.setAttribute("aria-pressed",String(chat.panelTab === id));
    b.addEventListener("click",() => { chat.panelTab = id; renderPanel(); });
    return b;
  }));
  const body = chat.panelTab === "handoff" ? handoffPanel() : chat.panelTab === "cost" ? costPanel() : contextPanel();
  panel.replaceChildren(top,tabs,el("div","panel-body",...body));
}
const stat = (label, value, caption) => el("div","panel-stat",el("span","label",label),el("strong","mono big",value),el("small","",caption));
const section = (title, ...body) => el("div","panel-section",el("h3","",title),...body);
const panelRow = (...cells) => el("div","panel-row",...cells);
function contextPanel() {
  const view = chat.view, ctx = lastContext(), last = view?.thread.turns.at(-1), totals = view?.totals;
  return [
    stat("Sent on the last model call",ctx ? num(ctx) : "–",ctx ? "tokens (model-reported)" : last?.agent === "codex" ? "Codex reports tokens per turn, not per call" : "Appears with the first reply"),
    view?.checkpoint ? stat("Checkpoint the next model opens with","~" + num(view.checkpoint.tokensEst),"tokens (estimate), instead of the whole conversation") : null,
    notResent() ? stat("Not resent on switches",num(notResent()),"tokens the previous model was carrying, minus the checkpoint sent instead") : null,
    totals ? section("THIS THREAD: MODEL-REPORTED TOKENS",...[["Fresh input",totals.tokens.input],["Read from cache",totals.tokens.cacheRead],["Written to cache",totals.tokens.cacheWrite],["Output",totals.tokens.output]].map(([k,v]) => panelRow(el("span","grow",k),el("span","mono",num(v))))) : null,
    section("WHAT SNOUT DOES",el("p","note","Same model: resumes its own session. New model: opens with a checkpoint of the goal, recent steps, changed files and test command. Every turn's outcome feeds the routing ledger.")),
  ].filter(Boolean);
}
function handoffPanel() {
  const cp = chat.view?.checkpoint;
  if (!cp) return [empty("A checkpoint appears after the first finished turn. It is what the next model opens with.")];
  return [
    panelRow(el("span","mono grow",cp.id),drift(cp.drift)),
    section("GOAL",el("p","text",cp.objective)),
    section("STEPS CARRIED",cp.steps.length ? el("ol","timeline",...cp.steps.map((s) => el("li","text",s))) : empty("No steps yet.")),
    section("CHANGED FILES",cp.changedFiles.length ? el("ul","file-list",...cp.changedFiles.map((f) => el("li","mono",f))) : empty("No files changed.")),
    cp.testStatus ? section("TEST",panelRow(el("span","mono grow",cp.testStatus.command),badge(cp.testStatus.passed ? "Passed" : "Not passing",cp.testStatus.passed ? "good" : "warn"))) : null,
    el("p","note","~" + num(cp.tokensEst) + " tokens (estimate). Files are checked for drift before every switch."),
  ].filter(Boolean);
}
function costPanel() {
  const view = chat.view;
  if (!view) return [empty("Costs appear with the first reply.")];
  const t = view.totals, outcomes = Object.entries(view.routeOutcomes || {});
  return [
    stat("This thread",money(t.costUsd),t.turns + (t.turns === 1 ? " turn" : " turns") + (t.unpriced ? " · " + t.unpriced + " unpriced" : "")),
    section("TURNS",...view.thread.turns.map((turn) => panelRow(aiIcon(turn.agent),el("span","grow",(turn.model || agentName(turn.agent)) + " · " + turn.tier),
      badge(turn.ok ? "done" : "failed",turn.ok ? "good" : "bad"),el("span","mono",turn.costUsd === undefined ? "unpriced" : money(turn.costUsd))))),
    section("WHAT HAS PASSED HERE",...(outcomes.length ? outcomes.map(([shape,s]) => panelRow(el("span","grow",shape.replace("-"," ")),el("span","mono",s.passes + "/" + s.attempts),s.recommendedFloor ? badge("floor " + s.recommendedFloor,"warn") : null)) : [empty("Outcomes build up as turns finish.")])),
    el("p","note","API list prices. On a Claude or ChatGPT plan this is what the same work would cost on the API."),
  ];
}
async function loadOverview() { overview = await api("/api/overview"); project(overview); return overview; }
async function loadHub() {
  [hub,onboarding,hubProfile] = await Promise.all([api("/api/sessions"),api("/api/onboarding"),api("/api/profile")]);
  renderRail();
  if (sessionCounter) sessionCounter.textContent = num(hub.activeCount)+" active · "+num(hub.settledCount)+" settled";
}
async function load() {
  const run = ++ticket, selected = tab;
  say("Loading…"); head();
  try {
    if (selected === "chat") {
      await loadChat(run);
    } else if (selected === "overview") {
      const [data] = await Promise.all([loadOverview(),loadHub()]);
      if (run === ticket) {
        showOverview(data);
        if (onboarding.needsSetup && $("setup") && !offeredSetup) {
          offeredSetup = true; void openSetup().catch((e) => say(e.message,true));
        }
      }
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
  if (tab !== "overview") void Promise.all([loadOverview(),loadHub()]).catch((e) => say(e.message,true));
  void load();
});
$("setup")?.addEventListener("click",() => { void openSetup().catch((e) => say(e.message,true)); });
$("new-task")?.addEventListener("click",() => {
  if (chat.controller) { say("Stop the running turn first.",true); return; }
  resetChat(null);
  void (tab === "chat" ? load() : openTab("chat")).then(() => chat.input?.focus?.());
});
// Warm charcoal is the workbench's home; light stays one click away.
let theme = "dark";
try { const saved = localStorage.getItem("snout-theme"); if (saved === "light" || saved === "dark") theme = saved; } catch { /* Theme still works when local storage is disabled. */ }
function applyTheme() {
  document.documentElement?.setAttribute("data-theme",theme);
  const control = $("theme");
  if (control) { control.textContent = theme === "dark" ? "Light" : "Dark"; control.setAttribute("aria-label","Switch to "+(theme === "dark" ? "light" : "dark")+" theme"); }
}
$("theme")?.addEventListener("click",() => {
  theme = theme === "dark" ? "light" : "dark"; applyTheme();
  try { localStorage.setItem("snout-theme",theme); } catch { /* This session keeps the selected theme. */ }
});
applyTheme();
// Poll only in the browser; refreshing details keeps the relay draft and confirmation intact.
if (document.addEventListener && $("session-rail")) {
  let refreshing = false;
  const refreshHub = async () => {
    if (document.visibilityState !== "visible" || refreshing) return;
    refreshing = true;
    try { await loadHub(); if (tab === "overview") renderSession(); } catch (e) { say(e.message,true); }
    finally { refreshing = false; }
  };
  document.addEventListener("visibilitychange",() => { void refreshHub(); });
  const poll = () => { setTimeout(async () => { await refreshHub(); poll(); },15000); };
  poll();
}
void load();
