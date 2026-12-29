import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeDocIndex, recordPeerActivity, startUiServer, writeHandoff } from "../dist/lib.mjs";

// Prints each CLI's real line format. FAKE_SLOW keeps the turn open until it is stopped.
const FAKE = String.raw`
const [agent, ...args] = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (agent === "claude") {
  const at = args.indexOf("--resume");
  out({ type: "system", subtype: "init", session_id: at >= 0 ? args[at + 1] : "11111111-2222-3333-4444-555555555555", model: "claude-haiku-5-5" });
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: process.cwd() + "/notes.txt" } }],
    usage: { input_tokens: 4, cache_read_input_tokens: 20000, cache_creation_input_tokens: 600, output_tokens: 40 } } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "alpha line" }] } });
  if (process.env.FAKE_SLOW) { setTimeout(() => {}, 60_000); }
  else out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.004, usage: { input_tokens: 4, cache_read_input_tokens: 20000, cache_creation_input_tokens: 600, output_tokens: 40 } });
} else if (agent === "agy") {
  const at = args.indexOf("--conversation");
  if (args.at(-1).endsWith("Send this to Neon for independent review.") && !args.includes("gemini-4-neon-medium")) throw Error("Incorrect model");
  const id = args.at(-1).endsWith("Wrong identity") ? "88888888-2222-3333-4444-555555555555" : "77777777-2222-3333-4444-555555555555";
  if (!args.includes("--sandbox") || args[args.indexOf("--mode") + 1] !== "plan" ||
      (at >= 0 ? args[at + 1] !== "77777777-2222-3333-4444-555555555555" : !args.at(-1).includes("Snout Handoff v2") && !args.at(-1).endsWith("Independent Neon check"))) {
    out({ event: "result", result: { status: "ERROR", error: "Missing scoped handoff or exact resume" } });
  } else {
    out({ event: "init", conversation_id: id, init: { model: "gemini-test" } });
    out({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "view_file" } });
    out({ event: "result", result: { status: "SUCCESS", response: args.at(-1).endsWith("Invoice review") ?
      "Reviewed [invoice.cjs](file:///C:/Users/test/project/invoice.cjs#L1):\n- **Correct totals:** (120,30) -> 90. (40,65) -> 0.\n- **Bug:** Math.min sets zero as an upper bound instead of a lower bound.\n- **Fix:** Math.max(0, price - credit)" : "Neon review complete",
      usage: { input_tokens: at >= 0 ? 12500 : 12000, output_tokens: at >= 0 ? 100 : 60 } } });
  }
} else {
  if (args.at(-1).endsWith("Review Neon's findings and recommend the next step.") &&
      (!args.includes("resume") || args.at(-2) !== "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" || !args.at(-1).includes("Neon review complete"))) throw Error("Missing exact resume or worker evidence");
  out({ type: "thread.started", thread_id: args.includes("resume") ? args.at(-2) : "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
  if (args.at(-1).startsWith("Astra, preserve the entire response")) {
    out({type:"item.completed",item:{type:"agent_message",text:"LONG_START"+"z".repeat(20000)+"LONG_END"}});
  }
  out({ type: "item.completed", item: { type: "agent_message", text: args.at(-1).startsWith("Check the second line.") ? "bravo line is correct. The boundary condition is an empty final line. Verified with node --test." : "bravo line" } });
  out({ type: "turn.completed", usage: { input_tokens: 9000, cached_input_tokens: 6000, output_tokens: 50 } });
}
`;

function fixture(t, { antigravity = false } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snout-workbench-"));
  const root = join(base, "project"), config = join(base, "config");
  mkdirSync(root);
  spawnSync("git", ["init", "-q", root], { windowsHide: true });
  writeFileSync(join(root, "notes.txt"), "alpha line\nbravo line\n");
  const fake = join(base, "fake-agent.cjs");
  writeFileSync(fake, FAKE);
  let ui;
  t.after(async () => {
    delete process.env.FAKE_SLOW;
    if (ui?.server.listening) await new Promise((done) => ui.server.close(done));
    closeDocIndex(root, config);
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const start = async (resolveSendBin = (name) => (name === "claude" || name === "codex" || (antigravity && name === "agy")
    ? { file: process.execPath, args: [fake, name] } : undefined)) => {
    ui = await startUiServer(root, { port: 0, configDir: config, spendRoots: { claude: join(base, "claude"), codex: join(base, "codex") }, resolveSendBin });
    const html = await (await fetch(ui.url + "/")).text();
    const token = /name="snout-token" content="([a-f0-9]{48})"/.exec(html)[1];
    const headers = { "X-Snout-Token": token, "Content-Type": "application/json" };
    const get = async (path) => (await fetch(ui.url + "/api/" + path, { headers })).json();
    const post = (body, signal) => fetch(ui.url + "/api/threads/turn", { method: "POST", headers, body: JSON.stringify(body), signal });
    const turn = async (body) => {
      const r = await post(body);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /ndjson/);
      return (await r.text()).trim().split("\n").map((line) => JSON.parse(line));
    };
    return { ui, html, token, get, post, turn };
  };
  return { root, config, start };
}

test("the workbench page keeps every existing view and adds the thread rail, context panel and new task", async (t) => {
  const { html } = await fixture(t).start();
  for (const id of ["thread-rail", "session-rail", "usage-rail", "panel", "meter", "new-task", "content", "heading", "status", "project", "theme", "setup", "refresh"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  for (const tab of ["chat", "overview", "handoffs", "memory", "audit"]) assert.ok(html.includes(`data-tab="${tab}"`), tab);
  assert.doesNotMatch(html,/id="(?:open-sessions|agent-rail)"|>Recent sessions</);
  assert.match(html,/id="rail-filter"/);
  assert.match(html,/id="rail-picker"/);
});

test("brand marks are served same-origin as PNG under a CSP that allows only local images", async (t) => {
  const { ui } = await fixture(t).start();
  for (const name of ["snout", "claude", "openai", "antigravity"]) {
    const r = await fetch(ui.url + "/brand/" + name + ".png");
    assert.equal(r.status, 200, name);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.match(r.headers.get("content-security-policy"), /img-src 'self';/);
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
  for (const path of ["/brand/gemini.png", "/brand/snout.svg", "/brand/constructor.png", "/brand/SNOUT.png", "/brand/snout.png/x"]) assert.equal((await fetch(ui.url + path)).status, 404, path);
});

test("a chat turn streams agent events, resumes on the same agent and hands off on a switch", async (t) => {
  const { root, start } = fixture(t);
  const s = await start();
  assert.deepEqual(await s.get("threads"), { threads: [], agents: ["claude", "codex"] });

  const first = await s.turn({ prompt: "Read notes.txt and reply with its first line.", agent: "claude", model: "haiku" });
  assert.deepEqual(first.filter((l) => l.type === "event").map((l) => l.event.type), ["session", "tool", "usage", "text", "result"]);
  const tool = first.find((l) => l.event?.type === "tool").event;
  assert.ok(!tool.detail.includes(root) && tool.detail.includes("[local path]"), "absolute paths never reach the page");
  const done = first.at(-1);
  assert.equal(done.type, "done");
  assert.equal(done.turn.ok, true);
  assert.equal(done.turn.costUsd, 0.004);
  assert.equal(done.checkpoint.steps.length, 1);
  assert.deepEqual(done.checkpoint.decisions, []);
  const id = done.thread.id;

  const again = await s.turn({ prompt: "Now the second line.", agent: "claude", threadId: id });
  assert.equal(again.at(-1).turn.handoffId, undefined, "same agent resumes its session");

  const switched = await s.turn({ prompt: "Reply with the second line.", agent: "codex", threadId: id });
  const end = switched.at(-1);
  assert.ok(end.turn.handoffId, "a new agent opens with the checkpoint");
  assert.equal(end.totals.handoffs, 1);
  assert.deepEqual(end.totals.agents, ["claude", "codex"]);

  const view = await s.get("thread?id=" + id);
  assert.equal(view.thread.turns.length, 3);
  assert.ok(view.checkpoint.steps.some((step) => step.includes("Reply with the second line")));
  const list = await s.get("threads");
  assert.equal(list.threads[0].id, id);
  assert.equal(list.threads[0].turns, 3);
  assert.ok(!readFileSync(join(root, ".snout", "threads", id + ".json"), "utf8").includes("alpha line"), "replies stay in the agents' transcripts");
});

test("Auto routes each message to an installed agent and says why", async (t) => {
  const s = await fixture(t).start((name) => (name === "codex" ? { file: process.execPath, args: [join(process.cwd(), "missing.cjs"), name] } : undefined));
  const r = await s.post({ prompt: "Find where the drift check runs", agent: "auto" });
  const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "route");
  assert.equal(lines[0].agent, "codex", "only an installed agent is picked");
  assert.ok(["fast", "balanced", "deep"].includes(lines[0].tier));
  assert.equal(lines.at(-1).type, "done");
  assert.equal(lines.at(-1).turn.ok, false, "a CLI that cannot run is a failed turn, not a crash");
});

test("the same Workbench thread switches from Codex to Antigravity and resumes it by id", async (t) => {
  const s = await fixture(t, { antigravity: true }).start();
  assert.deepEqual((await s.get("threads")).agents, ["claude", "codex", "antigravity"]);
  const first = (await s.turn({ prompt: "Prepare the benchmark review", agent: "codex" })).at(-1);
  const threadId = first.thread.id;
  const switched = await s.turn({ prompt: "Review the prior result", agent: "antigravity", threadId });
  const change = switched.at(-1);
  assert.equal(change.turn.ok, true);
  assert.equal(change.turn.handoffId, first.turn.postHandoffId);
  assert.deepEqual(change.totals.agents, ["codex", "antigravity"]);
  assert.ok(switched.some((row) => row.event?.text === "Neon review complete"));
  const again = (await s.turn({ prompt: "Outline the next benchmark", agent: "antigravity", threadId })).at(-1);
  assert.equal(again.turn.ok, true);
  assert.equal(again.turn.sessionId, change.turn.sessionId);
  assert.deepEqual(again.turn.tokens, { input: 500, cacheRead: 0, cacheWrite: 0, output: 40 });
});

test("turn requests are checked before any agent starts", async (t) => {
  const s = await fixture(t).start();
  const refused = async (body, pattern) => {
    const r = await s.post(body);
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, pattern);
  };
  await refused({ prompt: "x", agent: "gemini" }, /Claude, Codex, Antigravity, or Auto/);
  await refused({ prompt: "--dangerously-skip-permissions", agent: "claude" }, /dash/);
  await refused({ prompt: "x", agent: "claude", threadId: "th_doesnotexist1" }, /saved thread/);
  await refused({ prompt: "x", agent: "claude", threadId: "../../etc" }, /saved thread/);
  await refused({ prompt: "x", agent: "claude", model: "sonnet; rm -rf" }, /model name/);
  await refused({ prompt: "x", agent: "claude", model: "fast" }, /model name/);
  await refused({ prompt: "x", agent: "claude", write: true }, /Confirm/);
  const noToken = await fetch(s.ui.url + "/api/threads/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(noToken.status, 403);
  const crossSite = await fetch(s.ui.url + "/api/threads/turn", { method: "POST", headers: { "X-Snout-Token": s.token, "Content-Type": "application/json", Origin: "https://example.com" }, body: JSON.stringify({ prompt: "x", agent: "claude" }) });
  assert.equal(crossSite.status, 403);
  assert.deepEqual((await s.get("threads")).threads, []);
});

// The shipped client against the live server, in a minimal DOM: no markup parser, so text stays text.
function client(s, overview, crypto) {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; this.attributes = {}; this.dataset = {}; this.value = ""; }
    append(...nodes) { this.children.push(...nodes); }
    contains(node) { return this === node || this.children.some(n => n.contains(node)); }
    replaceChildren(...nodes) { this.children = nodes; this._text = ""; }
    set textContent(text) { this._text = String(text); this.children = []; }
    get textContent() { return (this._text || "") + this.children.map((n) => n.textContent).join(""); }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(type, fn) { (this.events[type] ??= []).push(fn); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return {top:0,bottom:40,height:640}; }
    querySelector() { return null; }
    get style() { return this._style ??= {}; }
    get options() { return this.children; }
    async emit(type, extra = {}) { for (const fn of this.events[type] ?? []) await fn({ preventDefault() {}, currentTarget: this, ...extra }); }
  }
  const ids = Object.fromEntries(["navigation","rail-picker","primary-tabs", "upper-tabs", "lower-tabs", "upper-body", "lower-body", "runtime", "open-sessions", "usage-rail", "terminal-rail", "content", "dialog", "status", "heading", "project", "refresh", "session-rail", "setup", "theme", "thread-rail", "panel", "meter", "new-task", "theme-label", "context-toggle", "find-session"]
    .map((id) => [id, new Element("div")]));
  const nav = ["chat", "overview", "handoffs", "memory", "audit"].map((tab) => { const b = new Element("button"); b.dataset.tab = tab; return b; });
  const context = createContext({ crypto, Node: Element, URLSearchParams, setTimeout, clearTimeout, TextDecoder, AbortController,
    navigator: { clipboard: { writeText: async () => {} } }, localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: new Element("html"), createElement: (tag) => new Element(tag), getElementById: (id) => ids[id],
      querySelector: () => ({ content: s.token }), querySelectorAll: () => nav },
    fetch: (path, options) => overview && path === "/api/overview"
      ? Promise.resolve(Response.json(overview)) : fetch(s.ui.url + path, options) });
  runInContext(readFileSync(new URL("../src/ui/client.browser.js", import.meta.url), "utf8"), context);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const wait = async (fn, what) => {
    for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((done) => setTimeout(done, 10)); }
    assert.fail("Client did not settle: " + what + " / " + ids.status.textContent);
  };
  const button = (node, text) => all(node).find((n) => n.tagName === "button" && n.textContent === text);
  return { ids, all, wait, button, nav };
}

test("Context library searches visible memory, inspects original evidence and separates archived entries", async t => {
  const s = await fixture(t).start(), c = client(s);
  assert.match(s.html,/data-tab="memory".*<span class="grow">Context library<\/span>/);
  assert.doesNotMatch(s.html,/Project memory/);
  await c.wait(() => c.ids.content.textContent.includes("What are we working on?"), "welcome");
  await c.nav.find(n => n.dataset.tab === "memory").emit("click");
  const {content,dialog} = c.ids;
  assert.match(content.textContent,/No saved context yet/);
  await c.button(content,"+ Add memory").emit("click");
  const find = (node,tag) => c.all(node).find(n => n.tagName === tag);
  find(dialog,"select").value = "decision";
  find(dialog,"textarea").value = "Invoice totals: Apply the discount before tax. token=abcdef1234567890";
  await find(dialog,"form").emit("submit");
  await c.wait(() => content.textContent.includes("Invoice totals"),"created note");
  const search = find(content,"input"), filters = c.all(content).filter(n => n.tagName === "select");
  const rows = () => c.all(content).filter(n => n.className === "btn library-row");
  filters[0].value = "fact"; await filters[0].emit("change");
  assert.equal(rows().length,0);
  await c.button(content,"Clear filters").emit("click");
  search.value = "DISCOUNT"; await search.emit("input");
  assert.equal(rows().length,1);
  assert.equal(find(rows()[0],"strong").textContent,"Invoice totals");
  await rows()[0].emit("click");
  assert.match(dialog.textContent,/Invoice totals: Apply the discount before tax/);
  assert.match(dialog.textContent,/added by you/);
  assert.doesNotMatch(dialog.textContent+content.textContent,/abcdef1234567890/);
  await c.button(dialog,"Archive").emit("click");
  await c.button(dialog,"Confirm").emit("click");
  await c.button(content,"History1").emit("click");
  assert.match(rows()[0].textContent,/Archived/);
  filters[1].value = "active"; await filters[1].emit("change");
  assert.equal(rows().length,0);
});

test("Context groups checkpoint receipts by saved thread and inspects standalone handoffs by exact ID", async t => {
  const f = fixture(t), dir = join(f.root,".snout");
  mkdirSync(dir,{recursive:true});
  const pkt = writeHandoff(f.root,dir,{objective:"Check line endings",sourceHarness:"claude",
    changedFiles:["notes.txt"],evidence:{verdict:"Found a trailing newline.",rootCause:"A blank final line."}});
  const s = await f.start();
  await s.turn({prompt:"Read the first line in notes.txt",agent:"claude"});
  const data = await s.get("context/library");
  assert.equal(data.project,"project");
  assert.equal(data.threads.length,1);
  assert.equal(data.threads[0].turns,1);
  assert.deepEqual(data.handoffs.map(h=>h.id),[pkt.id]);
  assert.match(data.handoffs[0].summary,/trailing newline/);
  assert.doesNotMatch(JSON.stringify(data),/11111111-2222-3333-4444-555555555555/);
  const c = client(s);
  await c.wait(() => c.ids.content.textContent.includes("What are we working on?"),"welcome");
  await c.nav.find(n => n.dataset.tab === "memory").emit("click");
  await c.button(c.ids.content,"Sessions2").emit("click");
  const row = text => c.all(c.ids.content).find(n => n.className === "btn library-row" && n.textContent.includes(text));
  await row("Check line endings").emit("click");
  assert.ok(c.ids.dialog.textContent.includes(pkt.id));
  assert.match(c.ids.dialog.textContent,/A blank final line/);
  await c.button(c.ids.dialog,"Close").emit("click");
  await row("Read the first line").emit("click");
  assert.ok(c.ids.dialog.textContent.includes(data.threads[0].id));
  assert.ok(c.button(c.ids.dialog,"Open session"));
  await c.button(c.ids.dialog,"View handoff").emit("click");
  assert.doesNotMatch(c.ids.dialog.textContent,/Check line endings/);
  assert.ok(c.button(c.ids.dialog,"← Back to session"));
});

test("the context inspector classifies project files and returns cited, scrubbed document excerpts", async (t) => {
  const f = fixture(t), s = await f.start();
  writeFileSync(join(f.root, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(f.root, ".env"), "SECRET=fixture-secret-value\n");
  writeFileSync(join(f.root, "runbook.md"), "# Billing retry policy\n\nThe invoice idempotency window is 24 hours.\npassword=fixture-secret-value\n");
  const classify = (path) => fetch(s.ui.url + "/api/context/classify?" + new URLSearchParams({ path }), { headers: { "X-Snout-Token": s.token } });
  const ordinary = await classify("notes.txt");
  assert.equal(ordinary.status, 200);
  assert.equal((await ordinary.json()).verdict, "allow");
  const lock = await (await classify("package-lock.json")).json();
  assert.equal(lock.path, "package-lock.json");
  assert.equal(lock.rule, "lockfile");
  for (const path of ["../outside.txt", ".env", ".git/config", f.root]) assert.equal((await classify(path)).status, 400);
  assert.equal((await classify("missing.ts")).status, 404);
  assert.equal((await fetch(s.ui.url + "/api/context/docs?q=retry")).status, 403);
  const { matches } = await s.get("context/docs?q=invoice+idempotency");
  assert.equal(matches.length, 1);
  assert.match(matches[0].excerpt, /runbook\.md:1-4/);
  assert.match(matches[0].excerpt, /3: The invoice idempotency window is 24 hours\./);
  assert.doesNotMatch(JSON.stringify(matches), /fixture-secret-value/);
});

test("inspector controls open the requested views and classify a file through the browser client", async (t) => {
  const f = fixture(t), s = await f.start(), c = client(s);
  await c.wait(() => c.ids.content.textContent.includes("What are we working on?"), "coordinator");
  await c.ids["context-toggle"].emit("click");
  await c.wait(() => c.ids.panel.textContent.includes("Context score"), "context overview");
  await c.ids["context-toggle"].emit("click");
  assert.equal(c.ids.panel.hidden, true);
  await c.ids["context-toggle"].emit("click");
  await c.button(c.ids.panel,"Sessions").emit("click");
  assert.equal(c.ids.panel.hidden, false);
  assert.match(c.ids.panel.textContent, /Chat threads/);
  await c.button(c.ids.panel, "Files").emit("click");
  const field = c.all(c.ids.panel).find((n) => n.tagName === "input");
  field.value = "notes.txt";
  await c.all(c.ids.panel).find((n) => n.tagName === "form").emit("submit");
  await c.wait(() => c.ids.panel.textContent.includes("No local context rule flagged this file."), "file classification");
  assert.match(c.ids.panel.textContent, /Read as usual/);
  await c.button(c.ids.panel, "Docs").emit("click");
  assert.ok(c.button(c.ids.panel, "Search docs"));
  await c.ids.theme.emit("click");
  assert.equal(c.ids["theme-label"].textContent, "Dark mode");
});

test("the shipped client opens on Chat, streams a turn, lists the thread and shows the handoff after a switch", async (t) => {
  const s = await fixture(t).start();
  const c = client(s);
  await c.wait(() => c.ids.content.textContent.includes("What are we working on?"), "welcome");
  assert.equal(c.ids.panel.hidden, true);
  const send = async (text, agent) => {
    const picks = c.all(c.ids.content).filter((n) => n.tagName === "select");
    picks[0].value = agent; await picks[0].emit("change");
    const box = c.all(c.ids.content).find((n) => n.tagName === "textarea");
    box.value = text;
    await c.button(c.ids.content, "Send ↑").emit("click");
  };
  await send("Read notes.txt and reply with its first line.\nDecision: Preserve letter case.", "claude");
  await c.wait(() => c.ids.content.textContent.includes("alpha line"), "first turn");
  assert.match(c.ids.content.textContent, /alpha line/);
  assert.match(c.ids.content.textContent, /Read\[local path\]/);
  assert.match(c.ids["thread-rail"].textContent, /Read notes\.txt and reply/);

  await send("Reply with the second line.", "codex");
  await c.wait(() => c.ids.content.textContent.includes("Switched from Claude to Codex"), "handoff");
  assert.match(c.ids.content.textContent, /bravo line/);
  assert.match(c.ids.heading.textContent, /Claude→Codex·2 turns/);
  await c.button(c.ids.content, "Details").emit("click");
  assert.match(c.ids.panel.textContent, /DECISIONSDecision: Preserve letter case\./);
  assert.match(c.ids.panel.textContent, /AGENT HISTORY \(UNVERIFIED\)/);
  assert.doesNotMatch(c.ids.content.textContent, /✓(?:claude|codex):/);
  assert.match(c.ids.panel.textContent, /claude: Read notes\.txt/);
  assert.doesNotMatch(c.ids.panel.textContent, /bravo line|Reply with the second line/);
  await c.button(c.ids.panel, "×").emit("click");
  await c.ids["context-toggle"].emit("click");
  assert.match(c.ids.panel.textContent, /bravo line/);
  assert.equal((await s.get("threads")).threads[0].turns,2);
});

test("closing the stream stops the agent and records the turn as not finished", async (t) => {
  const { start } = fixture(t);
  process.env.FAKE_SLOW = "1";
  const s = await start();
  const controller = new AbortController();
  const r = await s.post({ prompt: "Read notes.txt", agent: "claude" }, controller.signal);
  const reader = r.body.getReader();
  let seen = "";
  while (!seen.includes('"text"')) seen += new TextDecoder().decode((await reader.read()).value);
  controller.abort();
  let list;
  for (let i = 0; i < 100; i++) {
    list = await s.get("threads");
    if (list.threads.length) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.equal(list.threads.length, 1);
  assert.equal(list.threads[0].ok, false);
  const stopped = await s.get("thread?id="+list.threads[0].id);
  assert.equal(stopped.messages[0].prompt,"Read notes.txt");
  assert.deepEqual(stopped.messages[0].replies,["alpha line"]);
});

test("self-hosted Geist fonts are served same-origin under font-src self CSP", async (t) => {
  const { ui } = await fixture(t).start();
  for (const name of ["geist", "geist-mono"]) {
    const r = await fetch(ui.url + "/fonts/" + name + ".woff2");
    assert.equal(r.status, 200, name);
    assert.equal(r.headers.get("content-type"), "font/woff2");
    assert.match(r.headers.get("content-security-policy"), /font-src 'self';/);
    const magic = new TextDecoder().decode(new Uint8Array(await r.arrayBuffer()).subarray(0, 4));
    assert.equal(magic, "wOF2", name);
  }
  assert.equal((await fetch(ui.url + "/fonts/unknown.woff2")).status, 404);
});

test("GET /api/peers, GET /api/handoff and brief/checkpoint turn attachments enforce local containment and drift checks", async (t) => {
  const f = fixture(t);
  const snoutDir = join(f.root, ".snout");
  mkdirSync(snoutDir, { recursive: true });
  writeFileSync(join(f.root, "GUIDE.md"), "# Task brief\nKeep outputs concise.\n");
  const pkt = writeHandoff(f.root, snoutDir, {
    objective: "Investigate notes.txt newline bug",
    sourceHarness: "claude",
    changedFiles: ["notes.txt"],
    evidence: {
      verdict: "Confirmed trailing newline drop.",
      locations: ["notes.txt:1"],
      rootCause: "split() strips final line.",
      edgeCases: ["Empty file stays empty."],
      verifyCmd: "npm test",
    },
  });
  recordPeerActivity(f.root, snoutDir, {
    agent: "claude",
    session: "s-peer-1",
    branch: "main",
    touchedFiles: ["notes.txt"],
    verifiedTest: { command: "npm test", result: "4 passed", passed: true },
    findingId: pkt.id,
    decisions: ["Keep UTF-8 output."],
  });
  // Mutate notes.txt so live drift triggers in /api/peers
  writeFileSync(join(f.root, "notes.txt"), "alpha line\nbravo line\ncharlie line\n");
  const s = await f.start();

  const peers = await s.get("peers");
  assert.equal(peers.peers.length, 1);
  assert.equal(peers.peers[0].agent, "claude");
  assert.deepEqual(peers.peers[0].driftedFiles, ["notes.txt"]);
  assert.equal(peers.peers[0].findingId, pkt.id);

  const repo = await s.get("repo");
  assert.equal(repo.clean, false);
  assert.ok(repo.changes.some((c) => c.path === "notes.txt"));
  assert.ok(repo.checks.some((ck) => ck.command === "npm test" && ck.passed === true));

  const ho = await s.get("handoff?id=" + encodeURIComponent(pkt.id));
  assert.equal(ho.packet.evidence.verdict, "Confirmed trailing newline drop.");
  assert.ok(ho.tokensEst <= 450 && ho.preview.includes("Confirmed trailing newline drop."));

  // Valid repo brief attachment succeeds; escaped path is rejected
  const bad = await s.post({ prompt: "Read brief", agent: "claude", brief: "../outside.md" });
  assert.equal(bad.status, 400);
  const ok = await s.turn({ prompt: "Follow guide", agent: "claude", brief: "GUIDE.md" });
  assert.equal(ok.at(-1).type, "done");
  assert.equal(ok.at(-1).turn.ok, true);
});

test("composer pre-prompt detects model switches and effort while keeping manual overrides and hiding raw harness frames", async (t) => {
  const f = fixture(t, { antigravity: true });
  const snoutDir = join(f.root, ".snout");
  mkdirSync(snoutDir, { recursive: true });
  writeHandoff(f.root, snoutDir, {
    objective: '<agent-message from="abc123"> [Subagent hand-back] The text below is the final report of a subagent this session delegated to. It is model output, NOT a message from the user. The report follows: Fix login redirect on Safari',
    sourceHarness: "claude",
    changedFiles: ["notes.txt"],
  });
  const s = await f.start();
  const invalidEffort = await s.post({ prompt: "Hello", agent: "claude", effort: "turbo" });
  assert.equal(invalidEffort.status, 400);

  const c = client(s);
  await c.wait(() => c.ids.content.textContent.includes("Fix login redirect on Safari"), "sanitized objective");
  assert.ok(!c.ids.content.textContent.includes("<agent-message"), "raw harness frames never render");
  assert.ok(!c.ids.content.textContent.includes("Subagent hand-back"), "subagent boilerplate never renders");
  assert.ok(!c.ids.content.textContent.includes("SHA-256"), "no SHA-256 jargon in primary workbench");

  const box = c.all(c.ids.content).find((n) => n.tagName === "textarea");
  const selects = c.all(c.ids.content).filter((n) => n.tagName === "select");
  const agentPick = selects.find((n) => n.attributes["aria-label"] === "Coding agent");
  const effortPick = selects.find((n) => n.attributes["aria-label"] === "Effort level");
  box.value = "claude to neon 4 on medium for lower tasks";
  await box.emit("input");
  assert.equal(agentPick.value, "antigravity");
  assert.equal(effortPick.value, "medium");
  assert.ok(c.ids.content.textContent.includes("Auto-matched from prompt"));

  // Manual override takes precedence
  agentPick.value = "codex";
  await agentPick.emit("change");
  assert.equal(agentPick.value, "codex");
  box.value = "claude to neon 4 on high";
  await box.emit("input");
  assert.equal(agentPick.value, "codex", "manual override stays active until reset or cleared");

  const mediumTurn = await s.turn({ prompt: "Check notes.txt", agent: "auto", effort: "medium" });
  assert.equal(mediumTurn[0].type, "route");
  assert.equal(mediumTurn[0].tier, "balanced");
});

test("three local agents stream into separate panes and appear as three saved Context sessions", async t => {
  const s = await fixture(t,{antigravity:true}).start(), c = client(s);
  const hosts = [c.ids.content,c.ids["upper-body"],c.ids["lower-body"]];
  const input = host => c.all(host).find(n => n.tagName === "textarea");
  await c.wait(() => hosts.every(input),"three composers");
  const launch = async (host,agent,prompt) => {
    const pick = c.all(host).find(n => n.attributes["aria-label"] === "Coding agent");
    pick.value = agent; await pick.emit("change");
    const box = input(host);
    box.value = prompt; await box.emit("input");
    await c.button(host,"Send ↑").emit("click");
  };
  await Promise.all([launch(hosts[0],"codex","Independent Codex check"),
    launch(hosts[1],"claude","Independent Claude check"),launch(hosts[2],"antigravity","Independent Neon check")]);
  const replies = ["bravo line","alpha line","Neon review complete"];
  for (const [i,host] of hosts.entries()) {
    assert.ok(host.textContent.includes(replies[i]),host.textContent);
    assert.ok(replies.every((text,j) => i === j || !host.textContent.includes(text)));
  }
  const {threads,handoffs} = await s.get("context/library");
  assert.deepEqual(threads.map(t => t.agent).sort(),["antigravity","claude","codex"]);
  assert.equal(handoffs.length,0);
  await c.nav.find(n => n.dataset.tab === "memory").emit("click");
  assert.ok(c.button(c.ids.content,"Sessions3"));
  await c.nav.find(n => n.dataset.tab === "chat").emit("click");
  assert.ok(hosts.every((host,i) => host.textContent.includes(replies[i])));
});

test("parallel panes isolate model, streamed reply, draft, tab selection and stopped turn", async (t) => {
  const s = await fixture(t).start(), c = client(s);
  const top = c.ids["upper-body"], bottom = c.ids["lower-body"], center = c.ids.content;
  const input = (host) => c.all(host).find((n) => n.tagName === "textarea");
  const set = async (host, text) => { const box = input(host); box.value = text; await box.emit("input"); };
  await c.wait(() => input(top) && input(bottom), "worker panes");
  await set(center, "Coordinator draft");
  await set(top, "First independent task");
  await set(bottom, "Second independent task");
  process.env.FAKE_SLOW = "1";
  const slow = c.button(top, "Send ↑").emit("click");
  await c.wait(() => top.textContent.includes("alpha line"), "first worker streaming");
  assert.ok(c.button(top, "Stop"));
  await c.button(bottom, "Send ↑").emit("click");
  assert.match(bottom.textContent, /bravo line/);
  assert.doesNotMatch(top.textContent, /bravo line/);
  assert.equal(input(center).value, "Coordinator draft");
  const tabs = c.ids["upper-tabs"];
  await c.button(tabs, "+").emit("click");
  assert.equal(input(top).value, "");
  await set(top, "Separate unsent draft");
  const first = c.all(tabs).find((n) => n.tagName === "button" && n.textContent.includes("First independent task"));
  await first.emit("click");
  await c.button(top, "Stop").emit("click");
  await slow;
  assert.doesNotMatch(top.textContent, /Second independent task|bravo line/);
  assert.match(top.textContent, /Stopped/);
  assert.equal(input(center).value, "Coordinator draft");
  assert.match(bottom.textContent, /bravo line/);
});

test("delegation prepares an independent read-only draft without starting a worker", async (t) => {
  const s = await fixture(t).start(), c = client(s);
  await c.wait(() => c.button(c.ids.content, "New task in Agent 1"), "delegate menu");
  const draft = c.all(c.ids.content).find((n) => n.tagName === "textarea");
  draft.value = "Review the new implementation.";
  await draft.emit("input");
  await c.button(c.ids.content, "New task in Agent 1").emit("click");
  const worker = c.ids["upper-body"];
  assert.equal(c.all(worker).find((n) => n.tagName === "textarea").value, draft.value);
  assert.ok(c.button(worker, "Read only"));
  assert.match(worker.textContent, /From Coordinator/);
  assert.deepEqual((await s.get("threads")).threads, []);
});

test("a delegated result goes back to the original session only after review of its latest read-only excerpt", async (t) => {
  const s = await fixture(t, { antigravity: true }).start();
  const planner = (await s.turn({ agent:"claude", prompt:"Plan a change to notes.txt." })).at(-1);
  const writer = (await s.turn({ agent:"codex", prompt:"Check the second line.", handoffId:planner.turn.postHandoffId })).at(-1);
  const preview = (body) => fetch(s.ui.url+"/api/threads/result-preview", {
    method:"POST", headers:{"Content-Type":"application/json","X-Snout-Token":s.token}, body:JSON.stringify(body),
  });
  const request = {threadId:planner.thread.id, returnFrom:writer.thread.id, handoffId:writer.turn.postHandoffId};
  const first = await (await preview(request)).json();
  assert.equal(first.target,"claude");
  assert.match(first.preview,/bravo line.*empty final line.*node --test/);
  assert.equal(writer.thread.title,"Check the second line.");
  assert.doesNotMatch(first.preview,/Attached project context/);
  const message = {...request,agent:"claude",prompt:"Summarize the result."};
  assert.equal((await s.post(message)).status,409);
  assert.equal((await s.post({...message,fingerprint:first.fingerprint,write:true})).status,400);
  const reviewed = (await s.turn({ threadId:writer.thread.id,agent:"antigravity",prompt:"Verify the second line." })).at(-1);
  assert.equal(reviewed.turn.ok,true);
  assert.equal((await s.post({...message,fingerprint:first.fingerprint})).status,409);
  assert.equal((await preview(request)).status,409);
  const latest = {...message,handoffId:reviewed.turn.postHandoffId};
  const proof = await (await preview(latest)).json();
  assert.match(proof.preview,/Neon review complete/);
  assert.ok(proof.tokensEst > 0);
  const result = (await s.turn({...latest,fingerprint:proof.fingerprint})).at(-1);
  assert.equal(result.turn.ok,true);
  assert.equal(result.thread.id,planner.thread.id);
  assert.equal((await s.get("thread?id="+planner.thread.id)).thread.turns.length,2);
  assert.equal((await s.post({...latest,fingerprint:proof.fingerprint})).status,409);
});

test("the worker composer clears write approval on agent switch and after each send", async (t) => {
  const s = await fixture(t).start(), c = client(s);
  const worker = c.ids["upper-body"];
  await c.wait(() => c.button(worker, "Read only"), "worker ready");
  const allow = async () => {
    await c.button(worker,"Read only").emit("click");
    await c.button(c.ids.dialog,"Confirm").emit("click");
    assert.ok(c.button(worker,"Edit once"));
  };
  await allow();
  const pick = c.all(worker).find((n) => n.tagName === "select");
  pick.value = "codex"; await pick.emit("change");
  assert.ok(c.button(worker,"Read only"));
  await allow();
  c.all(worker).find((n) => n.tagName === "textarea").value = "Check notes.txt.";
  await c.button(worker,"Send ↑").emit("click");
  await c.wait(() => worker.textContent.includes("bravo line"),"worker finished");
  assert.ok(c.button(worker,"Read only"));
});

function nativeCodex(f) {
  const id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  const dir = join(f.root,"..","codex","2026","12","27");
  mkdirSync(dir,{recursive:true});
  const file = join(dir,"rollout-"+id+".jsonl");
  const idle = () => utimesSync(file,1,1);
  writeFileSync(file,[
    {type:"session_meta",payload:{cwd:f.root,id}},
    {type:"response_item",payload:{type:"message",role:"user",content:[{text:"Audit dispatch limits"}]}},
    {type:"response_item",payload:{type:"message",role:"assistant",content:[{text:"Test the cutoff next."}]}},
  ].map(JSON.stringify).join("\n")+"\n");
  idle();
  return {file,id,idle};
}

test("Resume original opens a read-only draft, confirms the exact Codex session and reconnects after restart",async t=>{
  const f=fixture(t,{antigravity:true}), source=nativeCodex(f);
  const s=await f.start(), c=client(s), host=c.ids.content, dialog=c.ids.dialog;
  const item=()=>c.all(c.ids["thread-rail"]).find(n=>n.tagName==="button" && n.textContent.includes("Audit dispatch"));
  await c.wait(item,"native session");
  await item().emit("click");
  await c.wait(()=>c.button(dialog,"Resume original"),"original resume option");
  await c.button(dialog,"Resume original").emit("click");
  assert.match(host.textContent,/Resume original/);
  assert.ok(c.button(host,"Read only").disabled);
  assert.equal((await s.get("threads")).threads.length,0);
  await c.button(host,"Send ↑").emit("click");
  await c.wait(()=>host.textContent.includes("bravo line") && c.button(host,"Hand off"),"confirmed reply");
  const [thread]=(await s.get("threads")).threads;
  const first=(await s.get("thread?id="+thread.id)).thread.turns[0];
  assert.equal(first.sessionId,source.id);
  assert.ok(first.rejoined);
  const second=(await s.turn({agent:"antigravity",threadId:thread.id,prompt:"Review the cutoff"})).at(-1);
  assert.equal(second.turn.handoffId,first.postHandoffId);
  await new Promise(done=>s.ui.server.close(done));
  const again=await f.start();
  appendFileSync(source.file,JSON.stringify({type:"response_item",payload:{type:"message",role:"assistant",content:[{text:"Native follow-up"}]}})+"\n");
  source.idle();
  const {session}=await again.get("terminal/session?key="+first.sourceTerminal);
  assert.equal(session.linkedThread,thread.id);
  assert.match(session.handoffBrief,/Native follow-up/);
  const last=(await again.turn({agent:"codex",threadId:thread.id,expectedTurns:2,terminalKey:session.key,
    resumeOriginal:true,terminalVersion:session.version,prompt:"Verify the handoff after restart."})).at(-1);
  assert.equal(last.turn.sessionId,source.id);
  assert.ok(last.turn.rejoined && last.turn.ok);
  assert.equal(last.turn.handoffId,second.turn.postHandoffId);
  assert.equal((await again.get("threads")).threads.length,1);
});

test("original resume refuses stale previews, busy transcripts, write grants and a different agent",async t=>{
  const f=fixture(t,{antigravity:true}), source=nativeCodex(f), s=await f.start();
  const [entry]=(await s.get("terminal/sessions")).sessions;
  const get=async()=> (await s.get("terminal/session?key="+entry.key)).session;
  const initial=await get();
  const body={agent:"codex",terminalKey:entry.key,terminalVersion:initial.version,resumeOriginal:true,prompt:"Review"};
  assert.equal((await s.post({...body,write:true,confirmed:true})).status,400);
  assert.equal((await s.post({...body,agent:"antigravity"})).status,409);
  assert.equal((await s.post({...body,terminalVersion:undefined})).status,400);
  appendFileSync(source.file,"{}\n");
  assert.equal((await s.post(body)).status,409);
  assert.equal((await s.post({...body,resumeOriginal:undefined})).status,409);
  const busy=await get();
  assert.equal(busy.canResume,false);
  assert.equal((await s.post({...body,terminalVersion:busy.version})).status,409);
  source.idle();
  writeFileSync(source.file,readFileSync(source.file,"utf8").replace(source.id,"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"));
  source.idle();
  assert.equal((await get()).canResume,false);
  assert.equal((await s.get("threads")).threads.length,0);
});

test("terminal mirror opens a separate draft for the chosen agent without overwriting unsent work", async t => {
  const f = fixture(t, {antigravity:true});
  const dir = join(f.root,"..","codex","2026","12","27");
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,"rollout-example.jsonl"),[
    {type:"session_meta",payload:{cwd:f.root}},
    {type:"response_item",payload:{type:"message",role:"user",content:[{text:"Audit dispatch limits"}]}},
    {type:"response_item",payload:{type:"message",role:"assistant",content:[{text:"Test the cutoff next."}]}},
  ].map(JSON.stringify).join("\n")+"\n");
  const s = await f.start(), c=client(s), host=c.ids.content, dialog=c.ids.dialog;
  const field = (node,label) => c.all(node).find(n=>n.attributes["aria-label"]===label);
  const item = () => c.all(c.ids["thread-rail"]).find(n=>n.tagName==="button" && n.textContent.includes("Audit dispatch"));
  await c.wait(item,"external session");
  const box=field(host,"Message an agent");
  box.value="Original draft"; await box.emit("input");
  await item().emit("click");
  await c.wait(()=>c.button(dialog,"Open draft"),"live terminal view");
  assert.match(dialog.textContent,/Test the cutoff next/);
  field(dialog,"Receiving agent").value="antigravity";
  await c.button(dialog,"Open draft").emit("click");
  assert.equal(field(host,"Coding agent").value,"antigravity");
  assert.match(host.textContent,/Continuing terminal/);
  assert.ok(c.button(host,"Read only"));
  assert.equal((await s.get("threads")).threads.length,0);
  assert.equal(box.value,"Original draft");
});

test("New session opens a selected handoff and switches agents without sending until review", async t => {
  const f = fixture(t, {antigravity:true});
  const source = writeHandoff(f.root,join(f.root,".snout"),{
    objective:"Check pricing", sourceHarness:"antigravity", decisions:["Keep prices in cents."],
  });
  writeHandoff(f.root,join(f.root,".snout"),{objective:"Another task",sourceHarness:"codex"});
  const s = await f.start(), c = client(s), host = c.ids.content;
  const field = (node,label) => c.all(node).find(n => n.attributes["aria-label"] === label);
  const click = async (node,label) => {
    await c.wait(() => c.button(node,label),label); await c.button(node,label).emit("click");
  };
  const menu=c.ids["rail-picker"], dialog=c.ids.dialog;
  await c.wait(()=>field(host,"Coding agent"),"ready");
  await c.ids["new-task"].emit("click");
  await click(menu,"From a saved handoff…");
  const pick=c.all(dialog).find(n=>n.tagName==="select");
  pick.value=source.id; await pick.emit("change");
  field(dialog,"Receiving agent").value="codex";
  await click(dialog,"Open draft");
  assert.match(host.textContent,/Keep prices in cents/);
  assert.equal(field(host,"Coding agent").value,"codex");
  assert.equal((await s.get("threads")).threads.length,0);
  await click(host,"Send ↑");
  await click(host,"Details");
  assert.match(dialog.textContent,/Keep prices in cents/);
  await click(dialog,"Close");
  await click(host,"Hand off");
  const target=field(dialog,"Receiving agent");
  target.value="antigravity"; await target.emit("change");
  await click(dialog,"Prepare handoff");
  assert.equal(field(host,"Coding agent").value,"antigravity");
  assert.ok(c.button(host,"Read only"));
  const [first] = (await s.get("threads")).threads;
  assert.equal(first.turns,1);
  await click(host,"Send ↑");
  await c.wait(()=>host.textContent.includes("Neon review complete") && c.button(host,"Hand off"),"Neon response");
  const saved=await s.get("thread?id="+first.id);
  assert.equal(saved.thread.turns[0].handoffId,source.id);
  assert.equal(saved.thread.turns[1].handoffId,saved.thread.turns[0].postHandoffId);
  assert.deepEqual(saved.thread.turns.map(t=>t.agent),["codex","antigravity"]);
  assert.equal(saved.messages.length,2);
});

test("Astra drafts before Neon receives anything, then both rejoin their own conversations with the latest checkpoint", async (t) => {
  const s = await fixture(t,{antigravity:true}).start(), c = client(s), host = c.ids.content;
  const field = label => c.all(host).find(n => n.attributes["aria-label"] === label);
  const type = async text => { const box = field("Message an agent"); box.value = text; await box.emit("input"); };
  const click = async label => { await c.wait(() => c.button(host,label),label); await c.button(host,label).emit("click"); };
  await c.wait(() => field("Coding agent"),"composer");
  for (const [prompt,agent] of [
    ["Send this to Neon","antigravity"],["ask Astra to draft a review","codex"],["Draft instructions for Neon","codex"],
    ["Neon 4, verify the diff","antigravity"],["Explain the role of Neon","auto"],["Codex, draft the instructions for Neon","codex"],
  ]) {
    await type(prompt);
    assert.equal(field("Coding agent").value,agent,prompt);
  }
  await type("Astra, draft instructions for Neon");
  assert.equal(field("Model").value,"gpt-6-astra");
  assert.match(host.textContent,/Draft only/);
  await click("Send ↑");
  await click("Prepare for Neon");
  const [thread] = (await s.get("threads")).threads;
  assert.deepEqual(thread.agents,["codex"]);
  assert.equal(thread.turns,1);
  assert.equal(field("Coding agent").value,"antigravity");
  assert.equal(field("Model").value,"gemini-4-neon-medium");
  assert.equal(field("Message an agent").value,"bravo line");
  await type("Send this to Neon for independent review.");
  await click("Send ↑");
  await click("Return to Astra");
  assert.equal((await s.get("threads")).threads[0].turns,2);
  assert.equal(field("Coding agent").value,"codex");
  await click("Send ↑");
  await c.wait(() => host.textContent.includes("Resumed Codex"),"resumed coordinator");
  const view = await s.get("thread?id="+thread.id);
  const [a,b,back] = view.thread.turns;
  assert.equal(back.sessionId,a.sessionId);
  assert.equal(back.handoffId,b.postHandoffId);
  assert.equal(back.rejoined,true);
  const again = (await s.turn({threadId:thread.id,agent:"antigravity",prompt:"Check the next step."})).at(-1);
  assert.equal(again.turn.ok,true,again.turn.error);
  assert.equal(again.turn.rejoined,true);
  assert.equal(again.turn.sessionId,b.sessionId);
  assert.equal(again.turn.handoffId,back.postHandoffId);
  assert.equal(again.turn.tokens.input,500);
  assert.equal((await s.get("threads")).threads.length,1);
});

test("a named target missing from this installation cannot silently fall through to another provider", async (t) => {
  const s = await fixture(t).start(), c = client(s), host = c.ids.content;
  await c.wait(() => c.button(host,"Send ↑"),"composer");
  const box = c.all(host).find(n => n.tagName === "textarea");
  box.value = "Ask Neon to review the migration.";
  await box.emit("input"); await c.button(host,"Send ↑").emit("click");
  assert.match(c.ids.status.textContent,/unavailable/);
  assert.equal((await s.get("threads")).threads.length,0);
});

test("reopening the server and client restores all three conversations, models, long replies and exact provider IDs", async t => {
  const f = fixture(t,{antigravity:true}), s = await f.start(), c = client(s);
  const panes = ["content","upper-body","lower-body"];
  const messages = ["Astra, preserve the entire response\nincluding the final line.", "Claude, inspect this example", "Independent Neon check"];
  const agents = ["codex","claude","antigravity"];
  const models = ["gpt-6-astra","claude-test","gemini-4-neon-high"];
  const replies = ["bravo line","alpha line","Neon review complete"];
  const field = (c,host,label) => c.all(host).find(n => n.attributes["aria-label"] === label);
  const send = async (c,host,prompt) => {
    const box = c.all(host).find(n => n.tagName === "textarea");
    box.value = prompt; await box.emit("input");
    await c.button(host,"Send ↑").emit("click");
  };
  await c.wait(() => panes.every(p => c.button(c.ids[p],"Send ↑")),"composers");
  for (const [i,key] of panes.entries()) {
    const host = c.ids[key], pick = field(c,host,"Coding agent");
    pick.value = agents[i]; await pick.emit("change");
    const model = field(c,host,"Model");
    model.value = models[i]; await model.emit("change");
    await send(c,host,messages[i]);
    assert.ok(host.textContent.includes(replies[i]));
  }
  await c.button(c.ids.content,"Read only").emit("click");
  await c.button(c.ids.dialog,"Confirm").emit("click");
  const draft = field(c,c.ids.content,"Message an agent");
  draft.value = "Unsent text stays private"; await draft.emit("input");
  const layout = (await s.get("threads")).layout;
  assert.deepEqual(layout.tabs.map(t => t.pane),["primary","upper","lower"]);
  assert.doesNotMatch(JSON.stringify(layout),/Unsent|bravo|response|write|confirmed/);
  const ids = layout.tabs.map(t => t.id);
  const views = await Promise.all(ids.map(id => s.get("thread?id="+id)));
  assert.equal(views[0].messages[0].replies.length,2);
  assert.ok(views[0].messages[0].replies[0].endsWith("LONG_END"));
  await new Promise(done => s.ui.server.close(done));
  const reopened = await f.start(), rc = client(reopened);
  await rc.wait(() => panes.every((key,i) => rc.ids[key].textContent.includes(replies[i])),"restored histories");
  assert.match(rc.ids.content.textContent,/LONG_START.*LONG_END.*bravo line/s);
  assert.doesNotMatch(rc.ids.content.textContent,/Unsent text|Saved excerpts|only have saved excerpts/);
  for (const [i,key] of panes.entries()) {
    const host = rc.ids[key];
    assert.ok(host.textContent.includes(messages[i]));
    assert.equal(field(rc,host,"Coding agent").value,agents[i]);
    assert.equal(field(rc,host,"Model").value,models[i]);
    assert.ok(rc.button(host,"Read only"));
    assert.equal(rc.all(host).find(n => n.tagName === "textarea").value,"");
    assert.ok(replies.every((reply,j) => j === i || !host.textContent.includes(reply)));
    await send(rc,host,"Continue where we stopped.");
    const view = await reopened.get("thread?id="+ids[i]);
    assert.equal(view.thread.turns.length,2);
    assert.equal(view.thread.turns[1].sessionId,views[i].thread.turns[0].sessionId);
    assert.ok(view.thread.turns[1].ok);
    assert.equal(view.messages[1].prompt,"Continue where we stopped.");
    assert.ok(host.textContent.includes(messages[i]));
    assert.equal(host.textContent.split(messages[i]).length,2);
  }
  assert.equal((await reopened.get("threads")).threads.length,3);
});

test("private history excludes credentials and injected briefs, and degrades to excerpts when missing",async t=>{
  const f=fixture(t), s=await f.start();
  writeFileSync(join(f.root,"guide.md"),"INJECTED_BRIEF_CONTENT");
  const prompt="Inspect the guide. password=supersecret123456";
  const first=(await s.turn({agent:"codex",prompt,brief:"guide.md"})).at(-1);
  assert.equal(first.saved,true);
  const id=first.thread.id;
  const view=await s.get("thread?id="+id);
  assert.match(view.messages[0].prompt,/\[redacted\]/);
  assert.equal((await s.get("thread?id="+id+"&summary=1")).messages,undefined);
  const dir=join(f.config,"conversations");
  const files=readdirSync(dir,{recursive:true}).filter(f=>f.endsWith(".json"));
  assert.equal(files.length,1);
  const file=join(dir,files[0]);
  const stored=readFileSync(file,"utf8");
  assert.doesNotMatch(stored,/supersecret|INJECTED|aaaaaaaa-bbbb|sessionId|confirmed|write/);
  assert.doesNotMatch(JSON.stringify(await s.get("threads")),/bravo line|supersecret|INJECTED/);
  assert.equal((await fetch(s.ui.url+"/api/thread?id="+id)).status,403);
  writeFileSync(file,"{invalid");
  assert.deepEqual((await s.get("thread?id="+id)).messages,[null]);
  const c=client(s);
  await c.wait(()=>c.ids["thread-rail"].textContent.includes("Inspect the guide"),"thread in rail");
  await c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===id).emit("click");
  await c.wait(()=>c.ids.content.textContent.includes("only have saved excerpts"),"legacy fallback");
  assert.match(c.ids.content.textContent,/bravo line/);
});

test("the timeline rebuilds outcomes and task links from saved checkpoints after server restart", async t => {
  const f = fixture(t,{antigravity:true}), s = await f.start();
  const a = (await s.turn({agent:"codex",prompt:"Draft instructions for Neon",draftFor:"antigravity"})).at(-1);
  const b = (await s.turn({agent:"antigravity",prompt:"Invoice review",threadId:a.thread.id,expectedTurns:1})).at(-1);
  const child = (await s.turn({agent:"claude",prompt:"Second opinion",parentId:a.thread.id,handoffId:b.turn.postHandoffId})).at(-1);
  await new Promise(resolve => s.ui.server.close(resolve));
  const reopened = await f.start();
  const view = await reopened.get("thread?id="+a.thread.id);
  assert.equal(view.thread.turns[0].draftFor,"antigravity");
  assert.equal(view.thread.turns[1].postHandoffId,b.turn.postHandoffId);
  assert.match(view.thread.turns[1].outcome,/invoice.cjs.*90.*65\) -> 0.*upper bound.*Math.max/);
  assert.doesNotMatch(JSON.stringify(view),/Users|file:\/\//);
  assert.ok(view.checkpoint.tokensEst <= 450);
  assert.match(view.checkpoint.preview,/90.*65\) -> 0.*upper bound.*Math.max/);
  assert.equal((await reopened.get("threads")).threads.find(t=>t.id===child.thread.id).parentId,a.thread.id);
  assert.equal((await reopened.get("thread?id="+a.thread.id)).thread.turns.length,2);
  const c = client(reopened);
  await c.wait(() => c.button(c.ids.content,"Send ↑"),"reopened client");
  await c.nav.find(n => n.dataset.tab === "memory").emit("click");
  await c.all(c.ids.content).find(n => n.className==="btn library-row" && n.textContent.includes("Draft instructions")).emit("click");
  const timeline = c.all(c.ids.dialog).find(n=>n.className==="library-timeline");
  assert.match(timeline.textContent,/Codex1→Antigravity2/);
  assert.ok(timeline.children.at(-1).title.includes(a.turn.postHandoffId));
  await c.button(c.ids.dialog,"Open session").emit("click");
  await c.wait(()=>c.ids.content.textContent.includes("Correct totals"),"original messages");
  assert.match(c.ids.content.textContent,/Draft instructions for Neon.*bravo line.*Invoice review.*Correct totals/s);
  const mismatch = (await reopened.turn({agent:"antigravity",threadId:a.thread.id,prompt:"Wrong identity"})).at(-1);
  assert.equal(mismatch.turn.ok,false);
  assert.match(mismatch.turn.error,/conversation ID/);
  assert.equal(mismatch.turn.postHandoffId,undefined);
  assert.deepEqual((await reopened.get("thread?id="+a.thread.id)).messages.at(-1).replies,[]);
});

test("conversation storage stays separate across checkouts and reports unavailable private storage", async t => {
  const f = fixture(t), s = await f.start();
  const first = (await s.turn({agent:"codex",prompt:"Test private history"})).at(-1);
  const id = first.thread.id;
  const other = join(f.config,"..","other");
  mkdirSync(join(other,".snout","threads"),{recursive:true});
  writeFileSync(join(other,".snout","threads",id+".json"),JSON.stringify(first.thread));
  const server = await startUiServer(other,{port:0,configDir:f.config,resolveSendBin:()=>undefined});
  try {
    const token = /name="snout-token" content="([a-f0-9]{48})"/.exec(await (await fetch(server.url+"/")).text())[1];
    const view = await (await fetch(server.url+"/api/thread?id="+id,{headers:{"X-Snout-Token":token}})).json();
    assert.deepEqual(view.messages,[null]);
  } finally { await new Promise(resolve => server.server.close(resolve)); }
  const blocked = fixture(t);
  mkdirSync(blocked.config,{recursive:true});
  writeFileSync(join(blocked.config,"conversations"),"Preserve this file");
  const b = await blocked.start();
  const last = (await b.turn({agent:"codex",prompt:"Keep the receipt if history fails"})).at(-1);
  assert.equal(last.turn.ok,true);
  assert.equal(last.saved,false);
  assert.deepEqual((await b.get("thread?id="+last.thread.id)).messages,[null]);
  assert.equal(readFileSync(join(blocked.config,"conversations"),"utf8"),"Preserve this file");
});

test("stale, duplicate and overlapping workbench sends cannot overwrite a receipt", async t => {
  const s = await fixture(t).start();
  const a = (await s.turn({agent:"codex",prompt:"First",requestId:"thread-first-send"})).at(-1);
  const msg = {agent:"codex",prompt:"Second",threadId:a.thread.id,expectedTurns:1,requestId:"thread-second-send"};
  const replies = await Promise.all([s.post(msg),s.post({...msg,requestId:"another-request-id"})]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  await Promise.all(replies.map(r=>r.text()));
  assert.equal((await s.post(msg)).status,409);
  assert.equal((await s.post({agent:"codex",prompt:"First",requestId:"thread-first-send"})).status,409);
  assert.equal((await s.get("thread?id="+a.thread.id)).thread.turns.length,2);
});

test("Neon status checks disclose no conversation titles or ability to attach by external ID", async t => {
  const f = fixture(t);
  const active = "aaaabbbb-1111-2222-3333-444455556666", idle = "00000000-1111-2222-3333-444455556666";
  const stub = "if (process.argv.slice(1).join(' ') !== 'conversations list --limit 0') process.exit(1);" +
    "console.log('ID  SIZE  MODIFIED  STATUS  TITLE');" +
    "console.log('" + active + "  1 MB  2026-12-17 10:12  active  Hidden project name');" +
    "console.log('" + idle + "  1 MB  2026-12-17 10:12  idle  Hidden project name');";
  const s = await f.start(name => name === "agy" ? {file:process.execPath,args:["-e",stub,"--"]} : undefined);
  const check = async id => fetch(s.ui.url+"/api/threads/neon-status",{
    method:"POST",headers:{"X-Snout-Token":s.token,"Content-Type":"application/json"},body:JSON.stringify({id})});
  assert.deepEqual(await (await check(active)).json(),{state:"busy"});
  assert.deepEqual(await (await check(idle)).json(),{state:"unverified"});
  assert.deepEqual(await (await check(idle.replace("0000","8888"))).json(),{state:"missing"});
  assert.equal((await check("--continue")).status,400);
  assert.equal((await s.post({agent:"antigravity",sessionId:idle,prompt:"Check notes."})).status,400);
  assert.deepEqual((await s.get("threads")).threads,[]);
});

async function codingFixture(t) {
  const {root,start}=fixture(t,{antigravity:true});
  const fake=join(root,"..","coding-agent.cjs");
  writeFileSync(fake,String.raw`
const [agent,...args]=process.argv.slice(2), prompt=args.at(-1);
const out=value=>console.log(JSON.stringify(value));
const item=record=>out({type:"item.completed",item:record});
if(agent==="agy"){
  if(!prompt.includes("+new calculation")||prompt.includes("other work")||!args.includes("plan"))throw Error("Incorrect review patch");
  out({event:"init",conversation_id:"11112222-2222-3333-4444-555555555555"});
  out({event:"result",result:{status:"SUCCESS",response:"Add a test for a negative balance."}});
}else{
  const session="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  out({type:"thread.started",thread_id:session});
  if(prompt==="blocked")item({type:"command_execution",command:"node --test",exit_code:-1});
  else if(prompt!=="empty"){
    const applying=args.includes("resume");
    if(applying && (args.at(-2)!==session||!prompt.includes("negative balance")))throw Error("Wrong return");
    const file=prompt==="secret"?".env.local":prompt==="new"?"new.js":"notes.txt";
    require("fs").writeFileSync(file,prompt==="credential"?"password=secretstuff\n":applying?"fixed calculation\n":"new calculation\n");
    item({type:"file_change",status:"completed",changes:[{path:require("path").resolve(file)}]});
    if(prompt!=="prose")item({type:"command_execution",command:prompt==="spoof"?"echo node --test":"node --test",
      exit_code:prompt==="fail"?1:0,aggregated_output:"# tests 2\n# pass 2\n# fail 0\n"});
    if(prompt==="later")setTimeout(()=>require("fs").appendFileSync(file,"after tests\n"),700);
  }
  item({type:"agent_message",text:"All tests passed."});
  out({type:"turn.completed"});
}`);
  assert.equal(spawnSync("git",["add","--","notes.txt"],{cwd:root,windowsHide:true}).status,0);
  writeFileSync(join(root,"unrelated.txt"),"other work");
  const s=await start(name=>["codex","agy"].includes(name)?{file:process.execPath,args:[fake,name]}:undefined);
  const inspect=(threadId,expectedTurns,action)=>fetch(s.ui.url+"/api/threads/work",{method:"POST",
    headers:{"X-Snout-Token":s.token,"Content-Type":"application/json"},body:JSON.stringify({threadId,expectedTurns,action})});
  const write=async prompt=>(await s.turn({agent:"codex",prompt,write:true,confirmed:true})).at(-1);
  return {...s,root,write,inspect};
}

test("coding workflow binds the exact reviewed patch and tests to the original conversation",async t=>{
  const s=await codingFixture(t);
  const first=await s.write("implement"),threadId=first.thread.id;
  assert.equal(first.turn.work.state,"changed");
  const p=await (await s.inspect(threadId,1,"review")).json();
  assert.match(p.preview,/\+new calculation/);
  assert.doesNotMatch(p.preview,/other work/);
  const review={threadId,expectedTurns:1,agent:"antigravity",model:"gemini-4-neon-medium",prompt:"Review",
    workAction:"review",workFingerprint:p.fingerprint};
  assert.equal((await s.post({...review,write:true,confirmed:true})).status,400);
  assert.equal((await s.post({...review,workFingerprint:"stale"})).status,409);
  writeFileSync(join(s.root,"notes.txt"),"different calculation\n");
  assert.equal((await s.post(review)).status,409);
  writeFileSync(join(s.root,"notes.txt"),"new calculation\n");
  const second=(await s.turn(review)).at(-1);
  assert.equal(second.turn.work.state,"reviewed");
  const dock=await (await s.inspect(threadId,2,"changes")).json();
  assert.equal(dock.preview,p.preview,"the review pane still shows the original diff after Neon replies");
  assert.equal((await s.inspect(threadId,2,"verify")).status,409,"a review does not prove tests passed");
  const apply=await (await s.inspect(threadId,2,"apply")).json();
  assert.match(apply.preview,/negative balance/);
  const message={threadId,expectedTurns:2,workAction:"apply",workFingerprint:apply.fingerprint,agent:"codex",model:"gpt-6-astra",prompt:"Apply"};
  assert.equal((await s.post(message)).status,400);
  const third=(await s.turn({...message,write:true,confirmed:true})).at(-1);
  assert.equal(third.turn.rejoined,true);
  const verified=await (await s.inspect(threadId,3,"verify")).json();
  assert.equal(verified.check.passed,2);
  assert.match(verified.preview,/fixed calculation/);
  writeFileSync(join(s.root,"notes.txt"),"new edit\n");
  assert.equal((await s.inspect(threadId,3,"verify")).status,409);
  assert.equal((await s.inspect(threadId,2,"apply")).status,409);
  assert.doesNotMatch(readFileSync(join(s.root,".snout","threads",threadId+".json"),"utf8"),/diff --git/);
});

test("coding workflow rejects blocked CLI success, unsupported evidence and sensitive diffs",async t=>{
  const s=await codingFixture(t);
  for(const prompt of ["blocked","empty","fail","prose","spoof","later","credential","secret","new"]){
    writeFileSync(join(s.root,"notes.txt"),"alpha line\nbravo line\n");
    const r=await s.write(prompt);
    if(["blocked","empty","fail"].includes(prompt)) {
      assert.equal(r.turn.ok,false,prompt);
      assert.equal(r.turn.postHandoffId,undefined);
    }
    if(["secret","credential"].includes(prompt))assert.equal(r.turn.work.state,"unverified",prompt);
    const v=await s.inspect(r.thread.id,1,"verify");
    assert.equal(v.status,prompt==="new"?200:409,prompt);
    if(prompt==="new")assert.match((await v.json()).preview,/new file mode/);
  }
  writeFileSync(join(s.root,"notes.txt"),"uncommitted before turn\n");
  const r=await s.write("dirty");
  assert.equal(r.turn.work.state,"unverified");
  assert.equal((await s.inspect(r.thread.id,1,"review")).status,409);
});

test("unified sidebar keeps one entry per thread, preserves drafts and searches every participating agent",async t=>{
  const s = await fixture(t,{antigravity:true}).start();
  const first = (await s.turn({prompt:"Review the timeout",agent:"codex"})).at(-1);
  await s.turn({prompt:"Review result",agent:"antigravity",threadId:first.thread.id});
  const second = (await s.turn({prompt:"Review the timeout",agent:"claude"})).at(-1);
  const c = client(s), rail=c.ids["thread-rail"], search=c.ids["find-session"];
  const ids=()=>c.all(rail).filter(n=>n.dataset.thread).map(n=>n.dataset.thread).sort();
  await c.wait(()=>ids().length===2,"two distinct threads");
  const expected=[first.thread.id,second.thread.id].sort();
  assert.deepEqual(ids(),expected);
  await c.all(rail).find(n=>n.dataset.thread===first.thread.id).emit("click");
  assert.deepEqual(ids(),expected);
  assert.match(rail.textContent,/Open/);
  for (const term of ["astra","NEON","codex","Antigravity"]) {
    search.value=term; await search.emit("input");
    assert.deepEqual(ids(),[first.thread.id]);
  }
  search.value="Claude"; await search.emit("input");
  assert.deepEqual(ids(),[second.thread.id]);
  search.value=""; await search.emit("input");
  const box=c.all(c.ids.content).find(n=>n.tagName==="textarea");
  box.value="Unsent checkout changes";await box.emit("input");
  await c.all(rail).find(n=>n.dataset.thread===second.thread.id).emit("click");
  await c.all(rail).find(n=>n.dataset.thread===first.thread.id).emit("click");
  assert.deepEqual(ids(),expected);
  assert.equal(c.all(c.ids.content).find(n=>n.tagName==="textarea").value,box.value);
});

test("compact usage rail shows remaining quotas, resets and provider-specific shared limits", async (t) => {
  const f = fixture(t, { antigravity: true });
  const s = await f.start();
  const first = (await s.turn({ prompt: "Prepare review", agent: "codex" })).at(-1);
  await s.turn({ prompt: "Review result", agent: "antigravity", threadId: first.thread.id });
  const ov = await s.get("overview");
  assert.ok(Array.isArray(ov.spend.byClient), "overview exposes spend.byClient");
  assert.ok(ov.spend.byClient.some((c) => c.key === "codex" && c.tokens > 0), "codex thread turns count when external spend logs are empty");
  assert.ok(ov.spend.byClient.some((c) => c.key === "antigravity" && c.tokens > 0), "antigravity thread turns count in byClient");
  assert.ok(ov.spend.todayTokens > 0, "todayTokens includes recorded turns");

  const limit = (windowMinutes,remainingPct) => ({windowMinutes,remainingPct});
  ov.quotas = {
    codex:{primary:limit(300,9),secondary:limit(10080,78)},
    antigravity:{primary:limit(1440,42),secondary:limit(10080,85),extraWindows:[
      {label:"Claude/GPT Weekly",window:limit(10080,25)},
      {label:"Claude/GPT 5h",window:limit(300,16)},
    ]},
  };
  const c = client(s,ov), rail = c.ids["usage-rail"];
  await c.wait(() => rail.textContent.includes("Gemini"), "quota bars");
  const groups = rail.children.slice(1);
  assert.equal(groups.length,3);
  assert.ok(groups.every(g => g.tagName === "details" && !g.open && g.attributes.name === "usage-provider"));
  const summaries = groups.map(g => g.children[0]);
  const meters = node => c.all(node).filter(n => n.tagName === "meter").map(n => n.value);
  assert.deepEqual(summaries.map(meters),[[9],[16],[42]]);
  assert.match(summaries[0].textContent,/Codex5h9%/);
  assert.match(summaries[1].textContent,/ClaudeShared5h16%/);
  assert.match(groups[1].children[1].textContent,/shared with GPT/);
  assert.match(summaries[2].textContent,/GeminiDaily42%/);
  assert.deepEqual(meters(groups[0].children[1]),[78]);
  assert.deepEqual(meters(groups[2].children[1]),[85,25,16]);
  assert.doesNotMatch(rail.textContent,/request|savings|tok|30d|gemini-test|\$/i);
  groups[2].open = true;
  ov.quotas.claude = {primary:limit(300,0),secondary:limit(10080,100)};
  ov.quotas.codex = {secondary:limit(10080,52)};
  ov.quotas.antigravity.primary.remainingPct = 35;
  await c.ids.refresh.emit("click");
  await c.wait(() => summaries[2].textContent.includes("35%"), "quota refresh");
  assert.equal(rail.children[3],groups[2]);
  assert.equal(groups[2].open,true);
  assert.match(summaries[0].textContent,/Weekly52%/);
  assert.doesNotMatch(summaries[1].textContent,/Shared/);
  assert.deepEqual(meters(groups[1]),[0,100]);
  ov.quotas = {};
  await c.ids.refresh.emit("click");
  await c.wait(() => summaries.every(s => s.textContent.includes("Unavailable")), "missing limits");
  assert.deepEqual(meters(rail),[]);
});

test("verified turn outcomes propose reviewable memories and context preview selects active memories reversibly", async (t) => {
  const f = fixture(t);
  const s = await f.start();
  const headers = { "X-Snout-Token": s.token, "Content-Type": "application/json" };
  const postJson = async (path, body) => fetch(s.ui.url + "/api/" + path, { method: "POST", headers, body: JSON.stringify(body) });

  // Create one active approved memory
  const created = await (await postJson("memory/create", { kind: "decision", text: "Always keep billing webhook retries idempotent across notes.txt updates." })).json();
  assert.equal(created.status, "active");

  // Run a turn with an explicit standing rule -> should create a reviewable verified proposal (never auto-approved)
  const done = (await s.turn({ prompt: "Always run unit checks before changing notes.txt retry logic.", agent: "claude" })).at(-1);
  assert.equal(done.turn.ok, true);
  assert.equal(done.proposedMemories, 1);

  const lib = await s.get("context/library");
  const proposed = lib.observations.find((o) => o.status === "proposed");
  assert.ok(proposed, "verified rule proposal appears in Context library");
  assert.equal(proposed.lesson.check, "verified");

  // Context preview includes only active memories, never proposed ones
  const preview = await (await postJson("context/preview", { target: "codex", threadId: done.thread.id, prompt: "Update billing webhook retries in notes.txt" })).json();
  assert.ok(preview.candidates.some((c) => c.id === created.id), "active memory ranked as candidate");
  assert.ok(!preview.candidates.some((c) => c.id === proposed.id), "proposed memory excluded from model context");
  assert.ok(preview.selectedIds.includes(created.id), "matching active memory selected by default");
  assert.match(preview.preview, /billing webhook retries idempotent/);
  assert.ok(preview.totalTokensEst > 0);

  // Reversible clear removes all memories from preview
  const cleared = await (await postJson("context/preview", { target: "codex", prompt: "Update billing webhook retries", includeIds: [] })).json();
  assert.deepEqual(cleared.selectedIds, []);
  assert.equal(cleared.memoryTokensEst, 0);

  // Turn rejects proposed memory IDs, accepts active memory IDs
  assert.equal((await s.post({ prompt: "Follow up", agent: "codex", threadId: done.thread.id, contextIds: [proposed.id] })).status, 400);
  const okTurn = (await s.turn({ prompt: "Follow up with selected memory", agent: "codex", threadId: done.thread.id, contextIds: [created.id] })).at(-1);
  assert.equal(okTurn.turn.ok, true);
});

test("GET /api/repo discovers sibling linked git worktrees read-only without leaking paths or writing across checkouts", async (t) => {
  const f = fixture(t);
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  };
  git(f.root, "config", "user.email", "test@local.test");
  git(f.root, "config", "user.name", "Test");
  git(f.root, "add", ".");
  git(f.root, "commit", "-q", "-m", "initial");
  const sibling = join(f.root, "..", "wt-peer");
  git(f.root, "worktree", "add", "-q", "-b", "feat/peer-ui", sibling);
  mkdirSync(join(sibling, ".snout"), { recursive: true });
  writeHandoff(sibling, join(sibling, ".snout"), {
    objective: "Polish billing retry panel in sibling worktree",
    sourceHarness: "codex",
    branch: "feat/peer-ui",
    changedFiles: ["notes.txt"],
  });

  const s = await f.start();
  const repo = await s.get("repo");
  assert.equal(repo.worktrees.length, 1);
  assert.equal(repo.worktrees[0].branch, "feat/peer-ui");
  assert.equal(repo.worktrees[0].latestHandoff.sourceHarness, "codex");
  assert.match(repo.worktrees[0].latestHandoff.objective, /Polish billing retry panel/);
  assert.doesNotMatch(JSON.stringify(repo.worktrees), new RegExp(sibling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
});

test("a Workbench process exit preserves the typed request privately without dispatching it again", async t => {
  const f=fixture(t,{antigravity:true}), firstServer=await f.start();
  const a=(await firstServer.turn({agent:"codex",prompt:"Trace a checkout"})).at(-1);
  await new Promise(done=>firstServer.ui.server.close(done));
  const threadId=a.thread.id, requestId="checkout-recovery-002";
  const body={agent:"antigravity",prompt:"Keep my pending request private.",threadId,requestId};
  // Exit in an independent Workbench after the snapshot and before opening an agent.
  const script = 'import {startUiServer} from '+JSON.stringify(new URL("../dist/lib.mjs",import.meta.url).href)+';\n'+
    'const fs=await import("node:fs");const file='+JSON.stringify(join(f.root,".snout","threads",threadId+".json"))+';\n'+
    'const server=await startUiServer(process.cwd(),{port:0,configDir:'+JSON.stringify(f.config)+
    ',resolveSendBin:name=>{if(JSON.parse(fs.readFileSync(file,"utf8")).pending)process.exit(75);return {file:process.execPath,args:["-e","process.exit(99)","--"]}}});\n'+
    'const page=await (await fetch(server.url+"/")).text();\n'+
    'const token=/name="snout-token" content="([a-f0-9]{48})"/.exec(page)[1];\n'+
    'await fetch(server.url+"/api/threads/turn",{method:"POST",headers:{"X-Snout-Token":token,"Content-Type":"application/json"},body:JSON.stringify('+JSON.stringify(body)+')});\n'+
    'process.exit(76);';
  const crash=spawnSync(process.execPath,["--input-type=module","-e",script],{cwd:f.root,encoding:"utf8",windowsHide:true,timeout:15000});
  assert.equal(crash.status,75,crash.stderr);
  const reopened=await f.start();
  const view=await reopened.get("thread?id="+threadId);
  assert.equal(view.thread.turns.length,2);
  assert.equal(view.thread.turns[1].interrupted,true);
  assert.equal(view.thread.turns[1].handoffId,a.turn.postHandoffId);
  assert.equal(view.messages[1].prompt,body.prompt);
  assert.deepEqual(view.messages[1].replies,[]);
  assert.equal(view.checkpoint.id,a.turn.postHandoffId);
  assert.ok(!readFileSync(join(f.root,".snout","threads",threadId+".json"),"utf8").includes(body.prompt));
  assert.equal((await reopened.post(body)).status,409);
  const retry=(await reopened.turn({...body,requestId:"checkout-recovery-003"})).at(-1);
  assert.equal(retry.turn.handoffId,a.turn.postHandoffId);
  assert.ok(retry.turn.ok);
  assert.equal((await reopened.get("thread?id="+threadId)).messages[1].prompt,body.prompt);
});

for (const agent of ["codex","antigravity"]) {
  test(agent+" recovers an edit made before the provider reports it, with no second grant", async t => {
    const f=fixture(t,{antigravity:true});
    const git=(...args)=>assert.equal(spawnSync("git",args,{cwd:f.root,windowsHide:true}).status,0);
    git("add","--","notes.txt");
    writeFileSync(join(f.root,"unrelated.txt"),"preserve this local draft\n");
    const helper=join(f.root,"..","interrupt.cjs");
    writeFileSync(helper, String.raw`
      const fs=require("node:fs");
      const args=process.argv.slice(2),prompt=args.at(-1),codex=args.includes("exec");
      const out=obj=>console.log(JSON.stringify(obj));
      const id="abcd1234-1234-4567-abcd-abcd12345678";
      if(prompt.endsWith("Edit once")){
        fs.appendFileSync("notes.txt","single edit\n");
        out(codex?{type:"thread.started",thread_id:id}:{event:"init",conversation_id:id,init:{model:"gemini-4-neon-low"}});
        setTimeout(()=>process.exit(1),15000);
      }else{
        out(codex?{type:"thread.started",thread_id:id}:{event:"init",conversation_id:id,init:{model:"gemini-4-neon-low"}});
        if(prompt.endsWith("Inspect")){
          if(!prompt.includes("still on disk") || !args.includes(id))process.exit(3);
          if(codex?!args.includes('sandbox_mode="read-only"'):!args.includes("plan"))process.exit(4);
        }
        if(prompt.endsWith("Finish")){
          if(!prompt.includes("still on disk")||!args.includes(id))process.exit(5);
          fs.appendFileSync("notes.txt","next step\n");
          if(codex)out({type:"item.completed",item:{type:"file_change",changes:[{path:"notes.txt",kind:"update"}]}});
        }
        if(codex){
          out({type:"item.completed",item:{type:"agent_message",text:"OK"}});
          out({type:"turn.completed",usage:{input_tokens:100,output_tokens:10}});
        }else out({event:"result",result:{status:"SUCCESS",response:"OK"}});
      }
    `);
    const start=()=>f.start(name=>["codex","agy"].includes(name)?{file:process.execPath,args:[helper]}:undefined);
    const s=await start(), a=(await s.turn({agent,prompt:"Start"})).at(-1);
    const threadId=a.thread.id,request={agent,threadId,write:true,confirmed:true,prompt:"Edit once"};
    if (agent==="codex") {
      const live=client(s,undefined,{randomUUID:()=>"interrupted-12345678"}), host=live.ids.content;
      const row=()=>live.all(live.ids["thread-rail"]).find(n=>n.dataset.thread===threadId);
      await live.wait(row,"saved thread");
      await row().emit("click");
      await live.wait(()=>host.textContent.includes("OK"),"open saved thread");
      await live.button(host,"Read only").emit("click");
      await live.button(live.ids.dialog,"Confirm").emit("click");
      const box=live.all(host).find(n=>n.tagName==="textarea");
      box.value="Edit once";
      await box.emit("input");
      const sending=live.button(host,"Send ↑").emit("click");
      await live.wait(()=>readFileSync(join(f.root,"notes.txt"),"utf8").includes("single edit"),"edit on disk");
      await live.button(host,"Stop").emit("click");
      await sending;
      await live.wait(()=>live.button(host,"Inspect changes"),"inspect without reloading");
      assert.ok(live.button(host,"Read only"));
    } else {
      const cancel=new AbortController();
      const stream=await s.post(request,cancel.signal),reader=stream.body.getReader();
      let text="";
      while(!text.includes('"session"')) {
        const next=await reader.read();
        assert.ok(!next.done,text);
        text+=new TextDecoder().decode(next.value);
      }
      cancel.abort();
    }
    let view;
    for (let i=0;i<100;i++) {
      view=await s.get("thread?id="+threadId);
      if(view.thread.turns.length===2)break;
      await new Promise(done=>setTimeout(done,50));
    }
    const stop=view.thread.turns[1];
    assert.ok(stop.interrupted&&!stop.ok&&!stop.postHandoffId);
    assert.equal(stop.writeRecovery.state,"observed");
    assert.deepEqual(stop.writeRecovery.patch.files,["notes.txt"]);
    assert.equal(view.checkpoint.id,a.turn.postHandoffId);
    assert.equal(view.messages[1].prompt,"Edit once");
    assert.doesNotMatch(JSON.stringify(stop),/single edit|unrelated.txt|No new file edits/);
    await new Promise(done=>s.ui.server.close(done));
    const reopened=await start();
    const preview=(expectedTurns=2)=>fetch(reopened.ui.url+"/api/threads/work",{
      method:"POST",headers:{"X-Snout-Token":reopened.token,"Content-Type":"application/json"},
      body:JSON.stringify({threadId,action:"recovery",expectedTurns,files:["unrelated.txt"]})
    });
    assert.equal((await preview(1)).status,409);
    const data=await (await preview()).json();
    assert.deepEqual(data.files,["notes.txt"]);
    assert.match(data.preview,/\+single edit/);
    assert.doesNotMatch(data.preview,/unrelated|local draft/);
    assert.equal(data.fingerprint,undefined);
    const c=client(reopened), host=c.ids.content;
    const row=()=>c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===threadId);
    await c.wait(row,"interrupted thread");
    await row().emit("click");
    await c.wait(()=>c.button(host,"Inspect changes"),"interrupted changes action");
    const draft=c.all(host).find(n=>n.tagName==="textarea");
    draft.value="My next instruction";
    await draft.emit("input");
    await c.button(host,"Inspect changes").emit("click");
    await c.wait(()=>c.ids.dialog.textContent.includes("+single edit"),"local diff");
    assert.doesNotMatch(c.ids.dialog.textContent,/Allow edits|Send to Neon|Patch verified/);
    assert.equal(draft.value,"My next instruction");
    assert.equal((await reopened.get("thread?id="+threadId)).thread.turns.length,2);
    const file=join(f.root,"notes.txt"), original=readFileSync(file,"utf8");
    writeFileSync(file,original+"external edit");
    assert.equal((await preview()).status,409);
    writeFileSync(file,original);
    assert.equal((await reopened.post({...request,prompt:"Finish",confirmed:false})).status,400);
    const inspect=(await reopened.turn({agent,threadId,prompt:"Inspect"})).at(-1);
    assert.ok(inspect.turn.ok,inspect.turn.error);
    assert.equal(inspect.turn.sessionId,a.turn.sessionId);
    assert.equal((await preview(3)).status,409);
    const path=join(f.root,"notes.txt"),saved=readFileSync(path,"utf8");
    assert.equal(saved,"alpha line\nbravo line\nsingle edit\n");
    writeFileSync(path,saved+"outside edit\n");
    const blocked=(await reopened.turn({...request,prompt:"Finish"})).at(-1);
    assert.equal(blocked.type,"error");
    assert.match(blocked.error,/changed since/);
    assert.equal(readFileSync(path,"utf8"),saved+"outside edit\n");
    writeFileSync(path,saved);
    const finish=(await reopened.turn({...request,prompt:"Finish"})).at(-1);
    assert.equal(finish.turn.completedWrite,true);
    assert.equal(finish.turn.sessionId,a.turn.sessionId);
    assert.equal(readFileSync(path,"utf8"),saved+"next step\n");
    assert.equal(readFileSync(join(f.root,"unrelated.txt"),"utf8"),"preserve this local draft\n");
  });
}

test("a selected handoff marks only a passing test as checked and leaves stale advice behind", async t => {
  const f = fixture(t);
  const source = writeHandoff(f.root,join(f.root,".snout"),{
    objective:"Review note formatting", sourceHarness:"claude", changedFiles:["notes.txt"],
    decisions:["Preserve letter case."], agentSteps:["claude: Try uppercase."],
    testStatus:{command:"node --test",result:"1 passed",passed:true},
  });
  const s = await f.start(), c = client(s);
  const pick = () => c.all(c.ids.content).find(n => n.tagName === "button" && n.textContent.includes("Review note formatting"));
  await c.wait(pick,"saved handoff");
  await pick().emit("click");
  await c.wait(() => c.ids.content.textContent.includes("Agent history (unverified)"),"handoff preview");
  const rows = c.all(c.ids.content).filter(n => n.className === "checklist-row").map(n => n.textContent);
  assert.ok(rows.some(row => row.includes("Decision: Preserve letter case.")));
  assert.ok(rows.some(row => row.includes("Try uppercase.")));
  assert.deepEqual(rows.filter(row => row.startsWith("✓")),["✓Last test (passed): node --test"]);
  writeFileSync(join(f.root,"notes.txt"),"Different notes.\n");
  const next = (await s.turn({agent:"codex",prompt:"Read notes.txt.",handoffId:source.id})).at(-1);
  assert.deepEqual(next.checkpoint.decisions,[]);
  assert.doesNotMatch(next.checkpoint.preview,/Try uppercase/);
});

test("selected checkpoint carries tasks and blockers through a new thread, reload and agent switch", async t => {
  const {root, start} = fixture(t, {antigravity:true});
  const source = writeHandoff(root,join(root,".snout"),{
    sourceHarness:"antigravity", objective:"Check cart", openTasks:["Keep the retry key"],
    blockers:["Review required"], decisions:["Preserve the retry key."],
    agentSteps:["claude: Consider replacing the retry key."],
  });
  const s = await start();
  const first = (await s.turn({agent:"codex",prompt:"Read the notes.",handoffId:source.id})).at(-1);
  assert.deepEqual(first.checkpoint.openTasks,source.openTasks);
  assert.deepEqual(first.checkpoint.decisions, ["Preserve the retry key."]);
  assert.ok(first.checkpoint.steps.includes(source.agentSteps[0]));
  assert.deepEqual(first.checkpoint.blockers,source.blockers);
  await new Promise(done=>s.ui.server.close(done));
  const reopened = await start();
  const threadId = first.thread.id;
  const saved = await reopened.get("thread?id="+threadId);
  assert.match(saved.checkpoint.preview,/Review required/);
  const next = (await reopened.turn({threadId,agent:"antigravity",prompt:"Review the notes."})).at(-1);
  assert.equal(next.turn.handoffId,first.checkpoint.id);
  assert.ok(next.checkpoint.tokenBudget >= next.checkpoint.tokensEst);
  assert.deepEqual(next.checkpoint.blockers,source.blockers);
  assert.deepEqual(next.checkpoint.decisions, ["Preserve the retry key."]);
  assert.match(next.checkpoint.preview, /Agent history \(unverified\):[\s\S]*Consider replacing/);
  assert.deepEqual(next.checkpoint.openTasks,source.openTasks);
  const sessions = await reopened.get("sessions");
  assert.equal(sessions.sessions.find(s=>s.id===next.checkpoint.id).status,"attention");
});
