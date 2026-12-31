import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeDocIndex, readRouteOutcomes, recordPeerActivity, startUiServer, writeHandoff } from "../dist/lib.mjs";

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
    const desktop = (threadId, expectedTurns) => fetch(ui.url + "/api/desktop", {
      method: "POST", headers, body: JSON.stringify({ threadId, expectedTurns }),
    });
    const turn = async (body) => {
      const r = await post(body);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /ndjson/);
      return (await r.text()).trim().split("\n").map((line) => JSON.parse(line));
    };
    return { ui, html, token, get, post, turn, desktop };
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
  const { agentCapabilities, ...initial } = await s.get("threads");
  assert.deepEqual(initial, { threads: [], agents: ["claude", "codex"] });
  for (const [agent, label] of [["claude", "Claude"], ["codex", "Codex"], ["antigravity", "Antigravity"]]) {
    assert.deepEqual(agentCapabilities[agent], { label, write: true, auto: true, model: true, desktop: true });
  }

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

test("Auto records the selected effort in the saved turn and in project outcomes", async t => {
  const f = fixture(t), s = await f.start();
  const lines = await s.turn({prompt:"Find the definition of total",agent:"auto",effort:"high"});
  assert.equal(lines[0].shape,"lookup");
  assert.equal(lines[0].tier,"deep");
  const done = lines.at(-1);
  assert.equal(done.turn.ok,true);
  assert.equal(done.turn.tier,lines[0].tier);
  const view = await s.get("thread?id="+done.thread.id);
  assert.equal(view.thread.turns[0].tier,"deep");
  assert.equal(readRouteOutcomes(f.root,join(f.root,".snout")).at(-1).tier,"deep");
});

test("Auto keeps a working Neon session when a different CLI is also installed", async t => {
  const s = await fixture(t,{antigravity:true}).start();
  const first = (await s.turn({agent:"antigravity",prompt:"Independent Neon check"})).at(-1);
  assert.equal(first.turn.ok,true);
  const lines = await s.turn({agent:"auto",threadId:first.thread.id,prompt:"Find the definition of total"});
  assert.equal(lines[0].agent,"antigravity");
  assert.equal(lines.at(-1).turn.sessionId,first.turn.sessionId);
  assert.equal(lines.at(-1).turn.ok,true);
});

test("read-only Auto returns to the exact earlier recipient with the intervening checkpoint", async t => {
  const s = await fixture(t,{antigravity:true}).start();
  const first = (await s.turn({agent:"codex",prompt:"Check the second line."})).at(-1);
  const threadId = first.thread.id;
  const second = (await s.turn({agent:"antigravity",threadId,prompt:"Review the finding"})).at(-1);
  assert.equal(second.turn.ok,true);
  const settings = await fetch(s.ui.url+"/api/profiles",{method:"POST",headers:{
    "X-Snout-Token":s.token,"Content-Type":"application/json"
  },body:JSON.stringify({routeProfiles:{codex:{balanced:"gpt-6-astra"}}})});
  assert.equal(settings.status,200);
  const lines = await s.turn({agent:"auto",threadId,prompt:"Review Neon's findings and recommend the next step."});
  assert.equal(lines[0].agent,"codex");
  const back = lines.at(-1).turn;
  assert.equal(back.ok,true);
  assert.equal(back.rejoined,true);
  assert.equal(back.sessionId,first.turn.sessionId);
  assert.equal(back.handoffId,second.turn.postHandoffId);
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
  await refused({ prompt: "x", agent: "unknown" }, /supported agent/);
  await refused({ prompt: "x", agent: "gemini" }, /No usable gemini CLI/);
  await refused({ prompt: "x", agent: "grok" }, /No usable grok CLI/);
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

test("Gemini CLI and Grok Build require explicit read-only turns with CLI-managed models", async t => {
  const f = fixture(t);
  const s = await f.start(name => ["gemini", "grok"].includes(name)
    ? { file: process.execPath, args: ["-e", 'require("node:fs").writeFileSync("unexpected-launch", "started")', "--"] }
    : undefined);
  const { agents, agentCapabilities } = await s.get("threads");
  assert.deepEqual(agents, ["gemini", "grok"]);
  const refused = async (agent, options, reason) => {
    const response = await s.post({ agent, prompt: "Review the notes", ...options });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, reason);
  };
  for (const [agent, label] of [["gemini", "Gemini CLI"], ["grok", "Grok Build"]]) {
    assert.deepEqual(agentCapabilities[agent], { label, write: false, auto: false, model: false, desktop: false });
    await refused(agent, { write: true, confirmed: true }, /read-only/);
    await refused(agent, { model: "custom-model" }, /model/);
    await refused(agent, { effort: "high" }, /effort/);
    await refused(agent, { resumeOriginal: true }, /desktop/);
    await refused(agent, { nativeResume: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }, /External conversation IDs/);
  }
  await refused("auto", {}, /Auto requires/);
  await refused("auto", { write: true, confirmed: true }, /Auto requires/);
  assert.deepEqual((await s.get("threads")).threads, []);
  assert.ok(!readdirSync(f.root).includes("unexpected-launch"));

  // One-shot Gemini sends retain their separate model override.
  const preview = await fetch(s.ui.url + "/api/send", {
    method: "POST", headers: { "X-Snout-Token": s.token, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "gemini", task: "Review the notes", model: "custom-model", dryRun: true }),
  });
  assert.equal(preview.status, 200);
  const plan = await preview.json();
  assert.equal(plan.target, "gemini");
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.command.args.slice(-4), ["-m", "custom-model", "-p", "Review the notes"]);
});

// The shipped client against the live server, in a minimal DOM: no markup parser, so text stays text.
function client(s, overview, crypto, request = fetch) {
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
    dispatchEvent(event) { for (const fn of this.events[event.type] ?? []) fn(event); }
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
  const context = createContext({ crypto, Event, Node: Element, URLSearchParams, setTimeout, clearTimeout, TextDecoder, AbortController,
    navigator: { clipboard: { writeText: async () => {} } }, localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: new Element("html"), createElement: (tag) => new Element(tag), getElementById: (id) => ids[id],
      querySelector: () => ({ content: s.token }), querySelectorAll: () => nav },
    fetch: (path, options) => overview && path === "/api/overview"
      ? Promise.resolve(Response.json(overview)) : request(s.ui.url + path, options) });
  runInContext(readFileSync(new URL("../src/ui/desktop.browser.js", import.meta.url), "utf8"), context);
  runInContext(readFileSync(new URL("../src/ui/presentation.browser.js", import.meta.url), "utf8"), context);
  runInContext(readFileSync(new URL("../src/ui/client.browser.js", import.meta.url), "utf8"), context);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const wait = async (fn, what) => {
    for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((done) => setTimeout(done, 10)); }
    assert.fail("Client did not settle: " + what + " / " + ids.status.textContent);
  };
  const button = (node, text) => all(node).find((n) => n.tagName === "button" && n.textContent === text);
  return { ids, all, wait, button, nav };
}

test("the welcome screen offers setup until it detects a CLI, then suggests tasks for the current project", async t => {
  const f = fixture(t);
  let detected = false;
  const s = await f.start(name => detected && name === "codex" ? {file:process.execPath,args:[]} : undefined);
  const c = client(s), {content,dialog} = c.ids;
  await c.wait(() => c.button(content,"Check again"),"agent setup");
  assert.ok(c.button(content,"Project setup"));
  assert.doesNotMatch(content.textContent,/Review changes|Start with a draft/);
  detected = true;
  await c.button(content,"Check again").emit("click");
  await c.wait(() => content.textContent.includes("Review changes"),"suggestions for notes.txt");
  const input = c.all(content).find(n => n.tagName === "textarea");
  input.value = "Keep this unsent draft";
  await input.emit("input");
  const suggest = () => c.all(content).find(n => n.tagName === "button" && n.textContent.startsWith("Review changes")).emit("click");
  await suggest();
  await c.button(dialog,"Cancel").emit("click");
  assert.equal(input.value,"Keep this unsent draft");
  await suggest();
  await c.button(dialog,"Confirm").emit("click");
  assert.match(input.value,/uncommitted changes/);
  assert.deepEqual((await s.get("threads")).threads,[]);
});

test("a clean checkout offers project orientation and tests without suggesting a nonexistent diff", async t => {
  const f = fixture(t);
  rmSync(join(f.root,"notes.txt"));
  const c = client(await f.start());
  await c.wait(() => c.ids.content.textContent.includes("Explore the project"),"clean checkout");
  assert.match(c.ids.content.textContent,/Find the tests/);
  assert.doesNotMatch(c.ids.content.textContent,/Review changes|Check test coverage/);
});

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

test("reselecting a conversation or switching tabs preserves the reading position and the latest reply",async t => {
  const s = await fixture(t).start();
  const task = (await s.turn({agent:"codex",prompt:"Inspect ordering"})).at(-1).thread;
  const c = client(s);
  const host = c.ids.content, tabs = c.ids["primary-tabs"];
  const row = () => c.all(c.ids["thread-rail"]).find(n => n.dataset.thread === task.id);
  const pick = () => row().emit("click");
  await c.wait(row,"saved conversation");
  await pick();
  await c.wait(() => host.textContent.includes("bravo line"),"saved reply");
  const log = c.all(host).find(n => n.className === "chat-log");
  Object.assign(log,{scrollTop:125,scrollHeight:1000,clientHeight:300});
  // Browsers discard the scroll offset on DOM removal, including same-node replacement.
  const replace = host.replaceChildren.bind(host);
  host.replaceChildren = (...nodes) => { if (host.contains(log)) log.scrollTop = 0; replace(...nodes); };
  await pick();
  assert.equal(log.scrollTop,125);
  await c.button(tabs,"+").emit("click");
  assert.ok(!host.contains(log));
  await pick();
  assert.equal(log.scrollTop,125);
  log.scrollTop = 700;
  await c.button(tabs,"+").emit("click");
  log.scrollHeight = 1400;
  await pick();
  assert.ok(log.scrollTop >= log.scrollHeight-log.clientHeight);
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

test("desktop handoff pairs the latest checkpoint with the verified Codex turn after a switch", async t => {
  const f = fixture(t), source = nativeCodex(f), s = await f.start();
  const [entry] = (await s.get("terminal/sessions")).sessions;
  const mirror = async () => (await s.get("terminal/session?key=" + entry.key)).session;
  const initial = await mirror();
  assert.equal(initial.codexId, source.id);
  const first = (await s.turn({ agent:"codex", prompt:"Review private-marker-123.", terminalKey:entry.key,
    resumeOriginal:true, terminalVersion:initial.version })).at(-1);
  const threadId = first.thread.id;
  const latest = (await s.turn({ threadId, agent:"claude", prompt:"Check private-marker-456 in payroll/secret.txt." })).at(-1);
  assert.ok(first.turn.ok && latest.turn.ok);
  const id = latest.turn.postHandoffId;
  assert.match(id, /^ho_\d{14}_[a-f0-9]{6}$/);
  const response = await s.desktop(threadId, 2);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data, { codexId:source.id, codexKey:entry.key, codexTurn:1, checkpointTurn:2, prompt:data.prompt });
  assert.ok(data.prompt.startsWith("Snout checkpoint " + id + "\n"));
  assert.ok(data.prompt.includes(".snout/handoffs/" + id + ".json"));
  assert.doesNotMatch(data.prompt, /private-marker|payroll|secret\.txt|Audit dispatch|alpha line|bravo line|[A-Za-z]:[\\/]/i);
  for (const value of [f.root, source.id, threadId, first.turn.postHandoffId]) assert.ok(!data.prompt.includes(value));
  assert.equal((await s.desktop(threadId, 1)).status, 409, "a stale turn count cannot open an older handoff");

  const c = client(s), {content,dialog} = c.ids;
  const row = () => c.all(c.ids["thread-rail"]).find(n => n.dataset.thread === threadId);
  await c.wait(row, "saved desktop task");
  await row().emit("click");
  await c.wait(() => c.button(content,"Desktop"), "desktop action");
  await c.button(content,"Desktop").emit("click");
  await c.wait(() => c.button(dialog,"Copy checkpoint"), "desktop handoff preview");
  const links = c.all(dialog).filter(n => n.tagName === "a");
  assert.deepEqual(links.map(n => n.href), [
    "codex://threads/" + source.id, "antigravity://open?prompt=" + encodeURIComponent(data.prompt)
  ]);
  assert.ok(links.every(n => n.referrerPolicy === "no-referrer"));
  assert.match(dialog.textContent,/turn 1/);
  assert.match(dialog.textContent,/Gemini Neon.*Local.*Projects.*Add Folder.*Create/);
  assert.ok(dialog.textContent.includes(data.prompt));
  await c.button(dialog,"Copy checkpoint").emit("click");
  assert.match(dialog.textContent,/Copied/);
  const viewing = c.button(dialog,"View Codex replies").emit("click");
  await c.wait(() => c.button(dialog,"Open draft"), "linked Codex history");
  assert.ok(dialog.textContent.includes("Test the cutoff next."));
  await c.button(dialog,"Open linked chat").emit("click");
  await viewing;

  // Matching UUID and filename are not enough if the metadata belongs to a nested checkout.
  const rows = readFileSync(source.file,"utf8").trim().split("\n").map(JSON.parse);
  rows[0].payload.cwd = join(f.root,"nested");
  writeFileSync(source.file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  source.idle();
  assert.equal((await mirror()).codexId ?? null, null);
  assert.deepEqual(await (await s.desktop(threadId, 2)).json(), { codexId:null, codexTurn:null, checkpointTurn:2, prompt:data.prompt });
  assert.equal((await s.get("thread?id=" + threadId)).thread.turns.length, 2, "desktop preparation does not send");
});

test("a quiet Codex thread held open by desktop offers a separate draft and never attempts a resume",async t => {
  const f = fixture(t), source = nativeCodex(f), s = await f.start();
  const [entry] = (await s.get("terminal/sessions")).sessions;
  const mirror = async () => (await s.get("terminal/session?key="+entry.key)).session;
  const initial = await mirror();
  assert.equal(initial.canResume,true);
  const first = (await s.turn({agent:"codex",prompt:"Review the cutoff",terminalKey:entry.key,
    terminalVersion:initial.version,resumeOriginal:true})).at(-1);
  const threadId = first.thread.id;
  const dir = join(f.root,"..","thread-writer-locks");
  mkdirSync(dir);
  writeFileSync(join(dir,source.id+".lock"),"");
  const locked = await mirror();
  assert.ok(locked.codexBusy && !locked.canResume && !locked.active);
  assert.equal(locked.codexId,source.id);
  assert.equal((await s.desktop(threadId,1)).status,200);
  const message = {threadId,agent:"codex",prompt:"Do not send this"};
  assert.equal((await s.post(message)).status,409);
  assert.equal((await s.post({...message,terminalKey:entry.key,terminalVersion:initial.version,resumeOriginal:true})).status,409);
  assert.equal((await s.get("thread?id="+threadId)).thread.turns.length,1);
  const draft = (await s.turn({agent:"codex",prompt:"Separate conversation",terminalKey:entry.key,terminalVersion:locked.version})).at(-1);
  assert.ok(draft.turn.ok && draft.turn.sessionId !== source.id && draft.thread.id !== threadId);
});

test("a desktop conversation can still be reviewed after it leaves the recent history list",async t => {
  const f = fixture(t), source = nativeCodex(f), s = await f.start();
  const [entry] = (await s.get("terminal/sessions")).sessions;
  for (let i=0;i<61;i++) {
    const file=join(f.root,"..","codex","rollout-other-"+i+".jsonl");
    writeFileSync(file,JSON.stringify({type:"session_meta",payload:{cwd:join(f.root,"..","other")}})+"\n");
  }
  assert.equal((await s.get("terminal/sessions")).sessions.length,0);
  const {session}=await s.get("terminal/session?key="+entry.key);
  assert.equal(session.codexId,source.id);
});

test("a duplicate active rollout in another project cannot be opened or resumed",async t => {
  const f = fixture(t), source = nativeCodex(f), s = await f.start();
  const [entry] = (await s.get("terminal/sessions")).sessions;
  const mirror = async () => (await s.get("terminal/session?key="+entry.key)).session;
  const initial = await mirror();
  const first = (await s.turn({agent:"codex",prompt:"Review",terminalKey:entry.key,
    terminalVersion:initial.version,resumeOriginal:true})).at(-1);
  const other = join(f.root,"..","codex","rollout-copy-"+source.id+".jsonl");
  writeFileSync(other,JSON.stringify({type:"session_meta",payload:{cwd:join(f.root,"..","other"),id:source.id}})+"\n");
  const ambiguous = await mirror();
  assert.ok(!ambiguous.canResume && !ambiguous.codexId);
  assert.equal((await (await s.desktop(first.thread.id,1)).json()).codexId,null);
});

test("desktop handoff never substitutes the source of a copied brief for an absent native conversation", async t => {
  const f = fixture(t), source = nativeCodex(f), s = await f.start();
  const [entry] = (await s.get("terminal/sessions")).sessions;
  const done = (await s.turn({ agent:"codex", prompt:"Start a separate draft", terminalKey:entry.key })).at(-1);
  assert.ok(done.turn.ok);
  assert.notEqual(done.turn.sessionId, source.id);
  assert.equal(done.turn.sourceTerminal, entry.key);
  const response = await s.desktop(done.thread.id, 1);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data, { codexId:null, codexTurn:null, checkpointTurn:1, prompt:data.prompt });
  assert.ok(data.prompt.startsWith("Snout checkpoint " + done.turn.postHandoffId + "\n"));
  assert.ok(!data.prompt.includes(source.id) && !data.prompt.includes(done.turn.sessionId));
});

test("desktop handoff rejects a replaced or missing checkpoint and a missing private receipt", async t => {
  const f = fixture(t), s = await f.start();
  const done = (await s.turn({ agent:"codex", prompt:"Check the totals" })).at(-1);
  const file = join(f.root,".snout","handoffs",done.turn.postHandoffId + ".json");
  const original = readFileSync(file,"utf8"), open = () => s.desktop(done.thread.id, 1);
  assert.equal((await open()).status, 200);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), objective:"An unrelated task" }));
  assert.equal((await open()).status, 409, "checkpoint digest mismatch");
  rmSync(file);
  assert.equal((await open()).status, 409, "missing checkpoint");
  writeFileSync(file, original);
  assert.equal((await open()).status, 200);
  const dir = join(f.config,"conversations");
  const receipts = readdirSync(dir,{recursive:true}).filter(name => name.endsWith(".json"));
  assert.equal(receipts.length, 1);
  rmSync(join(dir,receipts[0]));
  assert.equal((await open()).status, 409, "missing private receipt");
});

test("desktop handoff refuses the previous checkpoint while a turn is pending", async t => {
  const s = await fixture(t).start();
  const first = (await s.turn({ agent:"codex", prompt:"Check the totals" })).at(-1);
  const threadId = first.thread.id;
  process.env.FAKE_SLOW = "1";
  const controller = new AbortController();
  try {
    const pending = await s.post({ threadId, agent:"claude", prompt:"Review the totals" }, controller.signal);
    assert.equal(pending.status, 200);
    const reader = pending.body.getReader();
    let seen = "";
    while (!seen.includes('"text"')) {
      const chunk = await reader.read();
      assert.ok(!chunk.done, "expected the mock to stay in its pending turn");
      seen += new TextDecoder().decode(chunk.value);
    }
    assert.equal((await s.desktop(threadId, 1)).status, 409);
  } finally {
    controller.abort();
    delete process.env.FAKE_SLOW;
  }
  for (let i = 0; i < 100; i++) {
    if ((await s.get("thread?id=" + threadId)).thread.turns.length === 2) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail("interrupted mock turn did not settle");
});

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
  assert.match(c.ids["thread-rail"].textContent,/Agent history/);
  assert.doesNotMatch(item().textContent,/Live/,"recent local activity is not proof of a running agent");
  const box=field(host,"Message an agent");
  box.value="Original draft"; await box.emit("input");
  await item().emit("click");
  await c.wait(()=>c.button(dialog,"Open draft"),"live terminal view");
  assert.match(dialog.textContent,/Test the cutoff next/);
  field(dialog,"Receiving agent").value="antigravity";
  await c.button(dialog,"Open draft").emit("click");
  assert.equal(field(host,"Coding agent").value,"antigravity");
  assert.match(host.textContent,/From agent history/);
  assert.ok(c.button(host,"Read only"));
  assert.equal((await s.get("threads")).threads.length,0);
  assert.equal(box.value,"Original draft");
});

for (const agents of [["codex"], ["codex", "agy"]]) {
  test("saved handoff destinations agree in the welcome screen and picker with " + agents.join(" and "), async t => {
    const f = fixture(t), dir = join(f.root,".snout");
    const price = writeHandoff(f.root,dir,{ objective:"Review tax rules", sourceHarness:"codex" });
    const totals = writeHandoff(f.root,dir,{ objective:"Check totals", sourceHarness:"antigravity" });
    const s = await f.start(name => agents.includes(name) ? {file:process.execPath,args:["-e","process.exit(99)"]} : undefined);
    const c = client(s), host = c.ids.content, dialog = c.ids.dialog;
    const field = (node,label) => c.all(node).find(n => n.attributes["aria-label"] === label);
    const tile = () => c.all(host).find(n => n.tagName === "button" && n.textContent.includes(price.objective));
    const expected = agents.length > 1 ? "antigravity" : "codex";
    await c.wait(tile,"recent handoff");
    await tile().emit("click");
    await c.wait(() => c.button(host,"Prepare reply"),"welcome preview");
    assert.equal(field(host,"Coding agent").value,expected);
    await c.ids["new-task"].emit("click");
    await c.button(c.ids["rail-picker"],"From a saved handoff…").emit("click");
    const pick = c.all(dialog).find(n => n.tagName === "select");
    const target = field(dialog,"Receiving agent");
    pick.value = totals.id; await pick.emit("change");
    assert.equal(target.value,"codex");
    pick.value = price.id; await pick.emit("change");
    assert.equal(target.value,expected);
    target.value = "codex"; await target.emit("change");
    pick.value = totals.id; await pick.emit("change");
    pick.value = price.id; await pick.emit("change");
    assert.equal(target.value,"codex","an explicit recipient survives checkpoint changes");
    await c.button(dialog,"Open draft").emit("click");
    assert.equal(field(host,"Coding agent").value,"codex");
    assert.equal((await s.get("threads")).threads.length,0);
  });
}

test("a sole receiving agent keeps the project's fixed model on a saved handoff", async t => {
  const f = fixture(t);
  const cp = writeHandoff(f.root,join(f.root,".snout"),{ objective:"Check totals",sourceHarness:"antigravity" });
  const s = await f.start(name => name === "agy" ? {file:process.execPath,args:["-e","process.exit(99)"]} : undefined);
  const model = "gemini-3-flash-preview";
  const response = await fetch(s.ui.url + "/api/profiles",{method:"POST",headers:{
    "X-Snout-Token":s.token,"Content-Type":"application/json"
  },body:JSON.stringify({routeProfiles:{antigravity:{fast:model,balanced:model,deep:model}}})});
  assert.equal(response.status,200);
  const c = client(s), host = c.ids.content;
  const tile = () => c.all(host).find(n => n.tagName === "button" && n.textContent.includes(cp.objective));
  await c.wait(tile,"Antigravity checkpoint");
  await tile().emit("click");
  await c.wait(() => c.button(host,"Prepare reply"),"attached handoff");
  const field = label => c.all(host).find(n => n.attributes["aria-label"] === label);
  assert.equal(field("Coding agent").value,"antigravity");
  assert.equal(field("Model").value,model);
  assert.equal((await s.get("threads")).threads.length,0);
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
  const box = field(host,"Message an agent");
  box.value="Hold this draft for editing."; await box.emit("input");
  await click(host,"Hand off");
  const review = field(dialog,"Receiving agent");
  review.value="antigravity"; await review.emit("change");
  const warning = c.all(dialog).find(n => n.attributes.role === "alert");
  assert.equal(warning.hidden,true);
  await click(dialog,"Prepare handoff");
  assert.ok(dialog.open,"a blocked handoff keeps the reviewed checkpoint visible");
  assert.equal(warning.hidden,false);
  assert.match(dialog.textContent,/unsent message/i);
  assert.equal(review.value,"antigravity");
  assert.equal(field(host,"Message an agent").value,"Hold this draft for editing.");
  assert.equal(field(host,"Coding agent").value,"codex");
  await click(dialog,"Close");
  box.value=""; await box.emit("input");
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

test("Auto preserves a named blocked or manual-only recipient until explicitly selected",async () => {
  for (const explicitAuto of [false,true]) {
    const sent=[];
    const c=client({ui:{url:""},token:"test"},undefined,undefined,async (path,opts) => {
      if (path==="/api/threads") return Response.json({
        threads:[],agents:["codex","claude","gemini","grok"],blockedAgents:["claude"],
      });
      if (path==="/api/threads/turn") sent.push(JSON.parse(opts.body));
      return Response.json({error:"No agent launched"},{status:400});
    });
    const field=label=>c.all(c.ids.content).find(n=>n.attributes["aria-label"]===label);
    await c.wait(()=>field("Coding agent"),"composer");
    const pick=async agent=>{
      field("Coding agent").value=agent;
      await field("Coding agent").emit("change");
    };
    if (explicitAuto) { await pick("codex"); await pick("auto"); }
    for (const label of ["Claude","Grok Build","Gemini CLI"]) {
      const box=field("Message an agent");
      box.value="Ask "+label+" to review the migration.";
      await box.emit("input");
      await field("Send message").emit("click");
      assert.equal(sent.length,0,label+" needs an explicit choice");
      assert.equal(field("Coding agent").value,"auto");
      assert.equal(field("Message an agent").value,box.value);
      assert.match(c.ids.status.textContent,/choose|select/i);
    }
    await pick("gemini");
    await field("Send message").emit("click");
    assert.deepEqual(sent.map(s=>s.agent),["gemini"]);
  }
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

test("reopening an Auto chat keeps effort and reroutes around a newly excluded provider", async t => {
  const f = fixture(t), first = await f.start();
  const exclude = async agent => {
    const r = await fetch(first.ui.url+"/api/threads/auto-agents", {
      method:"POST", headers:{"X-Snout-Token":first.token,"Content-Type":"application/json"},
      body:JSON.stringify({excluded:[agent],confirmed:true})
    });
    assert.equal(r.status,200);
  };
  const field = (c,label) => c.all(c.ids.content).find(n => n.attributes["aria-label"] === label);
  const send = async (c,prompt) => {
    const box = field(c,"Message an agent");
    box.value = prompt;
    await box.emit("input");
    await c.button(c.ids.content,"Send ↑").emit("click");
  };
  await exclude("claude");
  const c = client(first);
  await c.wait(() => field(c,"Effort level"),"Auto composer");
  const effort = field(c,"Effort level");
  effort.value = "high";
  await effort.emit("change");
  await send(c,"Find the definition of total.");
  const id = (await first.get("threads")).layout.tabs[0].id;
  const saved = await first.get("thread?id="+id);
  assert.equal(saved.thread.turns[0].agent,"codex");
  assert.ok(saved.messages[0].auto && saved.messages[0].model);
  await exclude("codex");
  await new Promise(done => first.ui.server.close(done));

  const reopened = await f.start(), rc = client(reopened);
  await rc.wait(() => rc.ids.content.textContent.includes("bravo line"),"restored Auto chat");
  assert.equal(field(rc,"Coding agent").value,"auto");
  assert.equal(field(rc,"Model").value,"");
  assert.equal(field(rc,"Effort level").value,"high");
  assert.ok(rc.button(rc.ids.content,"Read only"));
  await send(rc,"Continue where we stopped.");
  const view = await reopened.get("thread?id="+id);
  assert.deepEqual(view.thread.turns.map(turn => turn.agent),["codex","claude"]);
  assert.ok(view.thread.turns[1].ok && view.messages[1].auto);
  assert.equal(view.messages[1].effort,"high");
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
  assert.match(c.ids.content.textContent,/Reviewed invoice\.cjs/);
  assert.doesNotMatch(c.ids.content.textContent,/\[invoice\.cjs\]\(|file:\/\/|Users/);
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

async function codingFixture(t,feedback="Add a test for a negative balance.") {
  const {root,start}=fixture(t,{antigravity:true});
  const fake=join(root,"..","coding-agent.cjs");
  writeFileSync(fake,String.raw`
const [agent,...args]=process.argv.slice(2), prompt=args.at(-1);
const out=value=>console.log(JSON.stringify(value));
const item=record=>out({type:"item.completed",item:record});
if(agent==="agy"){
  if(!prompt.includes("+new calculation")||prompt.includes("other work")||!args.includes("plan"))throw Error("Incorrect review patch");
  out({event:"init",conversation_id:"11112222-2222-3333-4444-555555555555"});
  if(prompt.includes("Review masked context") && (!prompt.includes("[local path]") || prompt.includes("/brand/snout.png") || prompt.includes("/api/handoff?id=")))throw Error("Unmasked context");
  if(prompt.includes("Interrupt the review"))process.exit(130);
  if(!prompt.includes("INCOMPLETE"))throw Error("Missing review contract");
  out({event:"result",result:{status:"SUCCESS",response:prompt.includes("Simulate unavailable reviewer")?"":${JSON.stringify("FINDINGS\n"+feedback)}}});
}else{
  const session="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  out({type:"thread.started",thread_id:session});
  if(args.includes('sandbox_mode="read-only"')){
    if(!args.includes("resume")||args.at(-2)!==session)throw Error("Wrong return");
    require("fs").writeFileSync(require("path").join(__dirname,"return-prompt.txt"),prompt);
  }else if(prompt==="blocked")item({type:"command_execution",command:"node --test",exit_code:-1});
  else if(prompt!=="empty"){
    const applying=args.includes("resume");
    if(applying && (args.at(-2)!==session||!prompt.includes("negative balance")))throw Error("Wrong return");
    const file=prompt==="secret"?".env.local":prompt==="new"||prompt==="Test negative balance"?"new.js":"notes.txt";
    const before = prompt==="edit with context" ? require("fs").readFileSync(file,"utf8").replace("old calculation\n","") :
      prompt.startsWith("edit regex") ? 'const ok = /^done$/m.test(s) && new RegExp("(\\\\d+)\\\\s*$").test(s);'+
        (prompt.endsWith("network path")?' readFileSync("\\\\server\\share\\private.txt")':'')+'\n' :
      prompt==="edit API" ? 'api("/api/context/preview", body)\n' :
      prompt==="edit private API" ? 'api("/api/private", body)\n' :
      prompt==="edit API as file" ? 'readFileSync("/api/context/preview")\n' :
      prompt==="edit with path" ? 'readFileSync("/private/notes.txt")\n' : "";
    require("fs").writeFileSync(file,before+(prompt==="credential"?"password=secretstuff\n":applying?"fixed calculation\n":"new calculation\n"));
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
  const review=async threadId=>{
    const {fingerprint}=await (await inspect(threadId,1,"review")).json();
    return (await s.turn({threadId,expectedTurns:1,agent:"antigravity",model:"gemini-4-neon-medium",
      prompt:"Review the calculation and suggest a specific regression test for any missing boundary case.",
      workAction:"review",workFingerprint:fingerprint})).at(-1);
  };
  const returnPrompt=()=>readFileSync(join(root,"..","return-prompt.txt"),"utf8");
  return {...s,root,write,inspect,review,returnPrompt};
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

test("large checkout checkpoints prioritize the edited file through review and read-only Codex return",async t=>{
  const s=await codingFixture(t);
  // Staged files precede untracked files in git status. Put notes.txt last in the index.
  const files=Array.from({length:198},(_,i)=>"a-"+i+".txt");
  for(const file of files)writeFileSync(join(s.root,file),"unrelated\n");
  assert.equal(spawnSync("git",["add","--",...files],{cwd:s.root,windowsHide:true}).status,0);
  const checkFiles=(result,expected)=>{
    assert.equal(result.turn.ok,true);
    const packet=JSON.parse(readFileSync(join(s.root,".snout","handoffs",result.turn.postHandoffId+".json"),"utf8"));
    assert.equal(packet.changedFiles.length,40);
    assert.deepEqual(result.checkpoint.changedFiles,packet.changedFiles.map(f=>f.path));
    assert.equal(new Set(result.checkpoint.changedFiles).size,40);
    assert.deepEqual(packet.changedFiles.slice(0,expected.length),expected.map(path=>({
      path,sha256:createHash("sha256").update(readFileSync(join(s.root,path))).digest("hex"),
    })));
    assert.deepEqual(result.checkpoint.drift.driftedFiles,[]);
  };
  const edit=await s.write("implement"),threadId=edit.thread.id;
  checkFiles(edit,["notes.txt"]);
  const review=await s.review(threadId);
  assert.equal(review.turn.work.state,"reviewed");
  checkFiles(review,["notes.txt"]);
  const back=(await s.turn({threadId,agent:"codex",prompt:"Summarize the review."})).at(-1);
  assert.equal(back.turn.handoffId,review.turn.postHandoffId);
  assert.match(s.returnPrompt(),/Changed files: notes\.txt/);
  checkFiles(back,["notes.txt"]);
  const next=(await s.turn({threadId,agent:"codex",prompt:"Test negative balance",write:true,confirmed:true})).at(-1);
  checkFiles(next,["new.js","notes.txt"]);
  appendFileSync(join(s.root,"notes.txt"),"later edit\n");
  const saved=await s.get("thread?id="+threadId);
  assert.deepEqual(saved.checkpoint.drift.driftedFiles,[{path:"notes.txt",reason:"modified"}]);
});

test("a read-only Codex return receives the complete regression test at the end of a review",async t=>{
  const feedback=[
    "The calculation correctly handles the sample invoices and keeps the original price unchanged when the credit is zero.",
    "The current examples cover a partial credit and an exact match, so both can pass even if a later refactor removes the lower bound.",
    "The remaining risk is a negative balance when a credit is larger than the original price of the items on the invoice.",
    "Add a regression test that calls balance(40, 65) and asserts that the result is exactly 0 even when the credit exceeds the price by 25.",
  ];
  const s=await codingFixture(t,feedback.join("\n"));
  const edit=await s.write("implement"),threadId=edit.thread.id;
  const review=await s.review(threadId);
  const normalized=feedback.join(" ");
  assert.equal(review.turn.work.feedback,normalized);
  assert.ok(review.checkpoint.steps[0].includes(normalized),review.checkpoint.steps[0]);
  const back=(await s.turn({threadId,agent:"codex",prompt:"Summarize the review."})).at(-1);
  assert.equal(back.turn.ok,true);
  const received=s.returnPrompt();
  assert.ok(received.includes(normalized),received);
});

test("a long independent review keeps its verdict and closing check within the compact limit",async t=>{
  const check="Apply two credits to the same invoice in reverse order and assert that the balance stays at zero.";
  const s=await codingFixture(t,"CONCERN. "+"The calculation is only checked with positive balances. ".repeat(12)+check);
  const edit=await s.write("implement"),threadId=edit.thread.id;
  const review=await s.review(threadId);
  const step=review.checkpoint.steps[0];
  assert.ok(step.length<=520);
  assert.match(step,/CONCERN.*…/);
  assert.ok(step.endsWith(check),step);
  const back=(await s.turn({threadId,agent:"codex",prompt:"Summarize the review."})).at(-1);
  assert.equal(back.turn.ok,true);
  assert.ok(s.returnPrompt().includes(check),s.returnPrompt());
});

test("a failed review keeps only the matching edit and its test evidence available",async t=>{
  const s=await codingFixture(t);
  const first=await s.write("implement"),threadId=first.thread.id;
  const prompt="Simulate unavailable reviewer";
  const original=await (await s.inspect(threadId,1,"review")).json();
  const review={threadId,expectedTurns:1,agent:"antigravity",model:"gemini-4-neon-medium",prompt,
    workAction:"review",workFingerprint:original.fingerprint};
  const headers={"X-Snout-Token":s.token,"Content-Type":"application/json"};
  const memory=await (await fetch(s.ui.url+"/api/memory/create",{method:"POST",headers,
    body:JSON.stringify({kind:"decision",text:"Preserve the private draft."})})).json();
  assert.ok(memory.id);
  assert.equal((await s.post({...review,contextIds:[memory.id]})).status,400);
  const failed=(await s.turn(review)).at(-1);
  assert.equal(failed.turn.ok,false);
  assert.equal(failed.turn.postHandoffId,undefined);
  assert.equal(failed.thread.retryReviewIndex,0);
  assert.equal(failed.checkpoint.id,first.turn.postHandoffId);
  const again=await (await s.inspect(threadId,2,"review")).json();
  assert.equal(again.preview,original.preview);
  assert.notEqual(again.fingerprint,original.fingerprint);
  assert.equal((await (await s.inspect(threadId,2,"verify")).json()).check.passed,2);
  assert.equal((await s.inspect(threadId,2,"apply")).status,409);
  assert.equal((await s.post({...review,expectedTurns:2})).status,409);
  const file=join(s.root,"notes.txt");
  writeFileSync(file,"after the failed review\n");
  for(const action of ["review","changes","verify","apply"])assert.equal((await s.inspect(threadId,2,action)).status,409);
  writeFileSync(file,"new calculation\n");
  const checkpoint=join(s.root,".snout","handoffs",first.turn.postHandoffId+".json");
  const saved=readFileSync(checkpoint,"utf8");
  writeFileSync(checkpoint,JSON.stringify({...JSON.parse(saved),objective:"Replaced"}));
  assert.equal((await s.inspect(threadId,2,"review")).status,409);
  assert.equal((await s.get("thread?id="+threadId)).thread.retryReviewIndex,undefined);
  writeFileSync(checkpoint,saved);
  // The portable checkpoint need not include a provider ID. A changed local
  // session, a forged test result or an unmarked failure cannot stand in for it.
  const path=join(s.root,".snout","threads",threadId+".json");
  const originalThread=readFileSync(path,"utf8");
  assert.equal(JSON.parse(originalThread).retryReviewIndex,undefined);
  for (const change of [
    turns=>{delete turns[0].sessionId},
    turns=>{turns[0].sessionId="ffffffff-ffff-ffff-ffff-ffffffffffff"},
    turns=>{turns[0].work.check.passed=42},
    turns=>{delete turns[1].reviewOf},
    turns=>{turns[1].handoffId="ho_20260928154000_abcdef"},
    turns=>{turns[1].writeRecovery={state:"unverified"}}
  ]) {
    const data=JSON.parse(originalThread);
    change(data.turns);
    writeFileSync(path,JSON.stringify(data));
    assert.equal((await s.inspect(threadId,2,"review")).status,409);
    assert.equal((await s.inspect(threadId,2,"verify")).status,409);
  }
  writeFileSync(path,originalThread);
  const third=(await s.turn({...review,prompt:"Interrupt the review",expectedTurns:2,workFingerprint:again.fingerprint})).at(-1);
  assert.equal(third.turn.interrupted,true);
  assert.equal(third.turn.ok,false);
  assert.equal(third.thread.retryReviewIndex,0);
  const current=await (await s.inspect(threadId,3,"review")).json();
  const done=(await s.turn({...review,expectedTurns:3,workFingerprint:current.fingerprint,prompt:"Review again"})).at(-1);
  assert.equal(done.turn.work?.state,"reviewed");
  assert.equal(done.thread.retryReviewIndex,undefined);
  assert.equal(done.turn.handoffId,first.turn.postHandoffId);
  const apply=await (await s.inspect(threadId,4,"apply")).json();
  assert.equal((await s.post({threadId,expectedTurns:4,agent:"codex",model:"gpt-6-astra",prompt:"Apply",
    workAction:"apply",workFingerprint:apply.fingerprint,write:true,confirmed:true,contextIds:[memory.id]})).status,400);
  assert.equal((await s.inspect(threadId,4,"apply")).status,200);
  assert.equal((await s.inspect(threadId,4,"verify")).status,409);
});

test("an unrelated failed switch cannot resurrect a prior edit",async t=>{
  const s=await codingFixture(t);
  const first=await s.write("implement"),threadId=first.thread.id;
  const fail=(await s.turn({threadId,agent:"antigravity",prompt:"No review requested"})).at(-1);
  assert.equal(fail.turn.ok,false);
  assert.equal(fail.thread.retryReviewIndex,undefined);
  for(const action of ["changes","review","verify","apply"])
    assert.equal((await s.inspect(threadId,2,action)).status,409);
});

for (const dropFinal of [false,true]) test("manual review retry preserves instructions and permissions "+(dropFinal?"after a lost final event":"with a complete stream"),async t=>{
  const s=await codingFixture(t);
  const {thread}=await s.write("implement");
  const headers={"X-Snout-Token":s.token,"Content-Type":"application/json"};
  const memory=await (await fetch(s.ui.url+"/api/memory/create",{method:"POST",headers,
    body:JSON.stringify({kind:"decision",text:"Preserve the private draft."})})).json();
  assert.ok(memory.id);
  let calls=0;
  const transport=async(url,opts)=>{
    if (url.endsWith("/api/threads/turn")) assert.equal(JSON.parse(opts.body).contextIds,undefined);
    const res=await fetch(url,opts);
    if (!url.endsWith("/api/threads/turn")) return res;
    calls++;
    if (!dropFinal || !res.ok) return res;
    const lines=(await res.text()).trim().split("\n");
    assert.equal(JSON.parse(lines.pop()).type,"done");
    return new Response(lines.join("\n")+"\n",{headers:{"Content-Type":"application/x-ndjson"}});
  };
  const c=client(s,undefined,{randomUUID:()=>"retry-review-message-"+calls},transport);
  const host=c.ids.content,dialog=c.ids.dialog;
  const row=()=>c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===thread.id);
  await c.wait(row,"saved edit");
  await row().emit("click");
  await c.wait(()=>c.button(host,"Request review"),"review action");
  // A user can pick context before typing. It belongs only to their next message.
  await c.all(host).find(n=>n.attributes?.["aria-label"]==="Pick approved project memories").emit("click");
  const checkbox=()=>c.all(dialog).find(n=>n.type==="checkbox");
  await c.wait(checkbox,"memory picker without a draft");
  const box=checkbox();
  if (!box.checked) {
    box.checked=true;
    await box.emit("change");
    await c.wait(()=>checkbox()!==box && checkbox()?.checked,"selected memory preview");
  }
  await c.button(dialog,"Apply to this turn").emit("click");
  const selected=/1 approved memory selected for your next message/;
  assert.match(host.textContent,selected);
  await c.button(host,"Request review").emit("click");
  const input=()=>c.all(dialog).find(n=>n.tagName==="textarea");
  input().value="Simulate unavailable reviewer";
  await input().emit("input");
  await c.button(dialog,"Send to Neon").emit("click");
  await c.wait(()=>c.button(host,"Request review") && host.textContent.includes("returned no reply"),"failed review");
  assert.ok(c.button(host,"Verify"));
  assert.ok(c.button(host,"Read only"));
  assert.ok(!c.button(host,"Apply feedback"));
  assert.match(host.textContent,selected);
  await c.button(host,"Request review").emit("click");
  assert.equal(input().value,"Simulate unavailable reviewer");
  assert.match(dialog.textContent,/\+new calculation/);
  assert.equal((await s.get("thread?id="+thread.id)).thread.turns.length,2);
  assert.equal(calls,1);
  input().value="Review again";
  await input().emit("input");
  await c.button(dialog,"Send to Neon").emit("click");
  await c.wait(()=>c.button(host,"Apply feedback"),"completed review");
  assert.match(host.textContent,/negative balance/);
  assert.match(host.textContent,selected);
  assert.ok(c.button(host,"Read only"));
  assert.equal(calls,2);
});

test("a lost final event recovers the exact saved chat reply after a failed read without resending or restoring the draft",async t=>{
  const s=await fixture(t).start();
  const first="Read the first line.", prompt="Repeat the first line.", later="Read the second line.";
  const {thread}=(await s.turn({agent:"claude",prompt:first})).at(-1);
  const requestId="ordinary-chat-lost-final", sent=[];
  let receipt, reads=0;
  const transport=async(url,opts)=>{
    // A sidebar failure and one transient thread read must not lose the saved reply.
    if (receipt && (url.endsWith("/api/threads") || (url.endsWith("/api/thread?id="+thread.id) && ++reads===1)))
      return Response.json({error:"Temporarily unavailable"},{status:503});
    if (!url.endsWith("/api/threads/turn")) return fetch(url,opts);
    sent.push(JSON.parse(opts.body).requestId);
    const res=await fetch(url,opts);
    const lines=(await res.text()).trim().split("\n");
    receipt=JSON.parse(lines.at(-1));
    // Another tab finishes a turn before this client can read its own receipt.
    await s.turn({threadId:thread.id,agent:"codex",prompt:later,requestId:"other-tab-later-turn"});
    // Disconnect before both the reply text and the final event.
    const cut=lines.findIndex(line=>JSON.parse(line).event?.type==="text");
    return new Response(lines.slice(0,cut).join("\n")+"\n",{headers:{"Content-Type":"application/x-ndjson"}});
  };
  const c=client(s,undefined,{randomUUID:()=>requestId},transport), host=c.ids.content;
  const row=()=>c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===thread.id);
  await c.wait(row,"existing chat");
  await row().emit("click");
  const input=()=>c.all(host).find(n=>n.attributes["aria-label"]==="Message an agent");
  input().value=prompt;
  await input().emit("input");
  await c.button(host,"Send ↑").emit("click");
  assert.deepEqual(sent,[requestId]);
  assert.equal(receipt.type,"done");
  assert.equal(receipt.turn.requestId,requestId);
  assert.equal(reads,2);
  const texts=cls=>c.all(host).filter(n=>n.className===cls).map(n=>n.textContent);
  assert.deepEqual(texts("bubble text"),[first,prompt,later]);
  assert.deepEqual(texts("msg-text"),["alpha line","alpha line","bravo line"]);
  assert.doesNotMatch(host.textContent,/Failed|connection closed/);
  assert.equal(input().value,"");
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
  const c=client(reopened);
  const row=()=>c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===threadId);
  await c.wait(row,"recovered thread");
  await row().emit("click");
  await c.wait(()=>c.ids.content.textContent.includes("Switched from Codex to Antigravity"),"original sender");
  assert.match(c.ids.content.textContent,/Handoff from Codex to Antigravity did not finish/);
  assert.doesNotMatch(c.ids.content.textContent,/from Antigravity to Antigravity/);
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
  await c.wait(() => c.ids.content.textContent.includes("Agent report · unverified"),"handoff preview");
  const rows = c.all(c.ids.content).filter(n => n.className === "checklist-row").map(n => n.textContent);
  assert.ok(rows.some(row => row.includes("Decision · Preserve letter case.")));
  assert.ok(rows.some(row => row.includes("Try uppercase.")));
  assert.deepEqual(rows.filter(row => row.startsWith("✓")),["✓Test passed · node --test"]);
  writeFileSync(join(f.root,"notes.txt"),"Different notes.\n");
  const next = (await s.turn({agent:"codex",prompt:"Read notes.txt.",handoffId:source.id})).at(-1);
  assert.deepEqual(next.checkpoint.decisions,[]);
  assert.doesNotMatch(next.checkpoint.preview,/Try uppercase/);
});

test("selected checkpoint carries tasks and blockers through a new thread, reload and agent switch", async t => {
  const {root, start} = fixture(t, {antigravity:true});
  const source = writeHandoff(root,join(root,".snout"),{
    sourceHarness:"antigravity", objective:"Check cart", openTasks:["Keep the retry key"],
    blockers:["Review required"], decisions:["Preserve the retry key."], hardConstraints:["Never change the public API."],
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
  assert.match(saved.checkpoint.preview,/Never change the public API/);
  const next = (await reopened.turn({threadId,agent:"antigravity",prompt:"Review the notes."})).at(-1);
  assert.equal(next.turn.handoffId,first.checkpoint.id);
  assert.ok(next.checkpoint.tokenBudget >= next.checkpoint.tokensEst);
  assert.deepEqual(next.checkpoint.blockers,source.blockers);
  assert.match(next.checkpoint.preview,/Never change the public API/);
  assert.deepEqual(next.checkpoint.decisions, ["Preserve the retry key."]);
  assert.match(next.checkpoint.preview, /Agent history \(unverified\):[\s\S]*Consider replacing/);
  assert.deepEqual(next.checkpoint.openTasks,source.openTasks);
  const sessions = await reopened.get("sessions");
  assert.equal(sessions.sessions.find(s=>s.id===next.checkpoint.id).status,"attention");
});

test("tokens count a completed retry once and only against its earlier source", async t => {
  const s=await fixture(t).start(), id="th_m5usagechart", title="Review the patch";
  const source=(postHandoffId,contextTokens)=>({agent:"claude",ok:true,postHandoffId,contextTokens});
  const receive=(handoffId,handoffTokensEst,ok=true)=>({agent:"codex",ok,handoffId,handoffTokensEst});
  const turns=[
    source("a",20604),receive("a",604,false),receive("a",404),
    source("b",14600),receive("b",undefined),
    source("c",9300),receive("later",300),source("later",7800),
    source("same",8700),{...receive("same",100),agent:"claude"},
    source("stop",6500),{...receive("stop",200),interrupted:true},
    source("bad",2999),receive("bad",-1)
  ];
  const agents=["claude","codex"];
  const c=client(s,undefined,undefined,(url,options)=>{
    if (url.endsWith("/api/threads")) return Promise.resolve(Response.json({agents,threads:[{id,title,agents,ok:true,turns:turns.length}]}));
    if (url.endsWith("/api/thread?id="+id)) return Promise.resolve(Response.json({thread:{id,title,turns},messages:[],totals:{ok:true,tokens:{input:45,output:7},turns:turns.length}}));
    if (url.endsWith("/api/threads/layout")) return Promise.resolve(Response.json({}));
    return fetch(url,options);
  });
  const row=()=>c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===id);
  await c.wait(row,"saved thread");
  await row().emit("click");
  const cards=()=>c.all(c.ids.content).filter(n=>n.className?.includes("snout-action-row"));
  await c.wait(()=>cards().length===7,"handoff cards");
  await c.ids["context-toggle"].emit("click");
  await c.button(c.ids.panel,"Score").emit("click");
  const reduced=/20(?:[.,]2k|[,\s.]?200)/ig;
  const [failed,retry,...unmatched]=cards();
  for(const node of [failed,...unmatched]) {
    assert.doesNotMatch(node.textContent,/20[.,]0k|20[,\s.]?000|14[.,]6k|14[,\s.]?600|7[.,]5k|7[,\s.]?500|9[.,]0k|9[,\s.]?000|8[.,]6k|6[.,]3k|3[.,]0k/i);
  }
  for(const node of [retry,c.ids.heading,c.ids.panel]) {
    assert.equal(node.textContent.match(reduced)?.length,1,node.textContent);
    assert.doesNotMatch(node.textContent,/tokens saved|Saved by handing off/i);
  }
});

// Hold the initial POST open so the next draft can change before the reply.
async function m5PendingDraft() {
  let answer, selection = ["a"];
  const sent = [], gate = new Promise(resolve => { answer = resolve; });
  const request = async (path,opts) => {
    if (path === "/api/threads") return Response.json({threads:[],agents:["codex"]});
    if (path === "/api/threads/turn") {
      sent.push(JSON.parse(opts.body));
      return gate;
    }
    if (path === "/api/context/preview") return Response.json({
      handoff:{summary:"Saved task",tokensEst:10}, preview:"Selected " + selection.join(","),
      candidates:[{id:"a",text:"Earlier choice",kind:"decision",tokensEst:11},
        {id:"b",text:"Newer choice",kind:"fact",tokensEst:29}],
      selectedIds:selection, memoryTokensEst:selection.length ? selection[0] === "a" ? 11 : 29 : 0,
    });
    return Response.json({error:"No other data"},{status:404});
  };
  const c = client({ui:{url:""},token:"test"},undefined,undefined,request);
  const {content,dialog} = c.ids;
  const byLabel = label => c.all(content).find(n => n.attributes["aria-label"] === label);
  const input = () => byLabel("Message an agent");
  const type = async text => { input().value = text; await input().emit("input"); };
  const choose = async ids => {
    selection = ids;
    await byLabel("Carry over handoff or guide").emit("click");
    const picker = byLabel("Attach context");
    picker.value = "memories";
    await picker.emit("change");
    const apply = () => c.button(dialog,"Apply to this turn");
    await c.wait(() => dialog.open && apply() && !apply().disabled,"confirmed selection");
    await apply().emit("click");
  };
  await c.wait(input,"message input");
  const original = "  Check the original changes.\n";
  await type(original);
  await choose(["a"]);
  await c.button(content,"Read only").emit("click");
  await c.button(dialog,"Confirm").emit("click");
  const pending = byLabel("Send message").emit("click");
  await c.wait(() => sent.length,"held send");
  assert.deepEqual(sent[0].contextIds,["a"]);
  assert.equal(sent[0].prompt,original.trim());
  assert.ok(sent[0].write && sent[0].confirmed);
  const finish = async (response = Response.json({error:"Session busy"},{status:409})) => {
    answer(response);
    await pending;
    assert.equal(sent.length,1,"No automatic retry");
    assert.ok(c.button(content,"Read only"),"One-time edit grant was consumed");
  };
  return {content,input,original,type,choose,finish};
}

test("draft restores text and memory only on an untouched rejected send",async () => {
  const p = await m5PendingDraft();
  await p.finish();
  assert.equal(p.input().value,p.original);
  assert.match(p.content.textContent,/1 approved memory selected for your next message .*~11 tokens/);
});

test("draft preserves a follow-up while the previous send is rejected",async () => {
  const p = await m5PendingDraft();
  await p.type("New question");
  await p.finish();
  assert.equal(p.input().value,"New question");
  assert.doesNotMatch(p.content.textContent,/approved memory selected/);
});

test("draft respects a follow-up that was typed and erased",async () => {
  const p = await m5PendingDraft();
  await p.type("New question");
  await p.type("");
  await p.finish();
  assert.equal(p.input().value,"");
  assert.doesNotMatch(p.content.textContent,/approved memory selected/);
});

test("draft never pairs a new memory with the failed request",async () => {
  const p = await m5PendingDraft();
  await p.choose(["b"]);
  await p.finish();
  assert.equal(p.input().value,"");
  assert.match(p.content.textContent,/1 approved memory selected for your next message .*~29 tokens/);
});

test("draft honors a cleared memory selection while waiting",async () => {
  const p = await m5PendingDraft();
  await p.choose([]);
  await p.finish();
  assert.equal(p.input().value,"");
  assert.doesNotMatch(p.content.textContent,/approved memory selected/);
});

test("draft keeps the next draft private after streaming starts",async () => {
  const p = await m5PendingDraft();
  await p.type("Follow-up");
  await p.finish(new Response(JSON.stringify({type:"error",error:"Stopped"}) + "\n"));
  assert.equal(p.input().value,"Follow-up");
  assert.doesNotMatch(p.content.textContent,/approved memory selected/);
});

test("draft does not restore consumed context after a streamed failure",async () => {
  const p = await m5PendingDraft();
  await p.finish(new Response(JSON.stringify({type:"error",error:"Stopped"}) + "\n"));
  assert.equal(p.input().value,p.original);
  assert.doesNotMatch(p.content.textContent,/approved memory selected/);
});

test("access blocked restores only the untouched memory draft and consumes the edit grant",async () => {
  const turn={agent:"codex",ok:false,accessBlocked:true,error:"Sign in first.",ts:new Date().toISOString()};
  const blocked=()=>new Response(JSON.stringify({type:"done",turn,saved:true,totals:{ok:false},
    thread:{id:"th_123456789abc",title:"Review changes",turns:[turn]}})+"\n");
  const original=await m5PendingDraft();
  await original.finish(blocked());
  assert.equal(original.input().value,original.original);
  assert.match(original.content.textContent,/1 approved memory selected for your next message .*~11 tokens/);
  const changed=await m5PendingDraft();
  await changed.type("A new question");
  await changed.finish(blocked());
  assert.equal(changed.input().value,"A new question");
  assert.doesNotMatch(changed.content.textContent,/approved memory selected/);
});

for (const kind of ["handoff", "brief", "history"]) {
  test("access blocked before the first reply keeps the " + kind + " for explicit retry", async t => {
    const f = fixture(t);
    const proof = "Check the cutoff after midnight.";
    const packet = writeHandoff(f.root,join(f.root,".snout"),{objective:proof,sourceHarness:"codex"});
    writeFileSync(join(f.root,"guide.md"),proof);
    if (kind === "history") {
      const dir = join(f.root,"..","codex","2026","12","27");
      mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,"rollout-example.jsonl"),[
        {type:"session_meta",payload:{cwd:f.root}},
        {type:"response_item",payload:{type:"message",role:"user",content:[{text:"Check the audit window"}]}},
        {type:"response_item",payload:{type:"message",role:"assistant",content:[{text:proof}]}},
      ].map(JSON.stringify).join("\n")+"\n");
    }
    const blocked = {type:"result",subtype:"error_during_execution",is_error:true,
      result:"Your organization has disabled Claude subscription access for Claude Code"};
    const claude = "console.log(" + JSON.stringify(JSON.stringify(blocked)) + ");process.exitCode=1;";
    const codex = "require('node:fs').writeFileSync('../received.txt',process.argv.at(-1));" + FAKE;
    const s = await f.start(name => ["claude","codex"].includes(name)
      ? {file:process.execPath,args:["-e",name === "claude" ? claude : codex,"--",name]} : undefined);
    const sent = [];
    const c = client(s,undefined,undefined,(url,opts) => {
      if (url.endsWith("/api/threads/turn")) sent.push(JSON.parse(opts.body));
      return fetch(url,opts);
    });
    const {content,dialog} = c.ids;
    const by = (label,root=content) => c.all(root).find(n => n.attributes["aria-label"] === label);
    const choose = async (label,value) => { const field=by(label); field.value=value; await field.emit("change"); };
    await c.wait(() => by("Coding agent"),"composer");
    if (kind === "history") {
      const item = () => c.all(c.ids["thread-rail"]).find(n=>n.tagName==="button" && n.textContent.includes("Check the audit window"));
      await c.wait(item,"external session"); await item().emit("click");
      await c.wait(()=>c.button(dialog,"Open draft"),"terminal preview");
      by("Receiving agent",dialog).value="claude";
      await c.button(dialog,"Open draft").emit("click");
    } else {
      await choose("Coding agent","claude");
      await by("Carry over handoff or guide").emit("click");
      await choose("Attach context",kind==="brief" ? "brief" : packet.id);
      if (kind === "brief") {
        by("Repo brief path").value="guide.md";
        await by("Repo brief path").emit("input");
      }
    }
    const ask="Please review the cutoff.";
    by("Message an agent").value=ask; await by("Message an agent").emit("input");
    await by("Send message").emit("click");
    const [first] = (await s.get("threads")).threads;
    assert.ok((await s.get("thread?id="+first.id)).thread.turns[0].accessBlocked);
    assert.equal(sent.length,1);
    assert.equal(by("Message an agent").value,ask);
    if (kind === "history") assert.match(content.textContent,/From agent history/);
    else if (kind === "brief") assert.equal(by("Repo brief path").value,"guide.md");
    else assert.equal(by("Attach context").value,packet.id);
    await choose("Coding agent","codex");
    assert.equal(sent.length,1,"changing agent only prepares the draft");
    assert.ok(c.button(content,"Read only").disabled,"an attached retry never grants edits");
    await by("Send message").emit("click");
    assert.equal(sent.length,2);
    assert.equal(sent[1].threadId,first.id);
    assert.ok(!sent[1].resumeOriginal && !sent[1].confirmed && !sent[1].write);
    const {thread} = await s.get("thread?id="+first.id);
    assert.deepEqual(thread.turns.map(turn=>turn.ok),[false,true]);
    assert.ok(readFileSync(join(f.root,"..","received.txt"),"utf8").includes(proof));
    if (kind === "handoff") assert.equal(thread.turns[1].handoffId,packet.id);
    if (kind === "history") assert.equal(sent[1].terminalVersion,sent[0].terminalVersion);
    assert.equal(by("Carry over handoff or guide"),undefined);
    assert.equal((await s.post({...sent[1],expectedTurns:2})).status,400,"completed chats cannot replay starting attachments");
  });
}

test("review hides path-like context without hiding a change or weakening the patch check",async t=>{
  const s=await codingFixture(t);
  const file=join(s.root,"notes.txt");
  const context='mark.src = "/brand/snout.png";\nconst reply = api("/api/handoff?id=" + id);\n';
  writeFileSync(file,context+"old calculation\n");
  assert.equal(spawnSync("git",["add","--","notes.txt"],{cwd:s.root,windowsHide:true}).status,0);
  const edit=await s.write("edit with context"),threadId=edit.thread.id;
  const check=await s.inspect(threadId,1,"verify");
  assert.equal(check.status,200);
  const data=await check.json();
  assert.match(data.preview,/-old calculation\n\+new calculation/);
  assert.match(data.preview,/\[local path\]/);
  assert.doesNotMatch(data.preview,/\/api\/handoff|\/brand\//);
  const review=await (await s.inspect(threadId,1,"review")).json();
  assert.equal(review.preview,data.preview);
  const request={threadId,expectedTurns:1,agent:"antigravity",model:"gemini-4-neon-medium",prompt:"Review masked context",
    workAction:"review",workFingerprint:review.fingerprint};
  writeFileSync(file,context.replace("snout.png","changed.png")+"new calculation\n");
  assert.equal((await s.post(request)).status,409,"masked lines are still covered by the digest");
  writeFileSync(file,context+"new calculation\n");
  const result=(await s.turn(request)).at(-1);
  assert.equal(result.turn.work?.state,"reviewed");
  assert.equal((await (await s.inspect(threadId,2,"changes")).json()).preview,review.preview);
});

test("review still refuses a path inside an actual edit",async t=>{
  const s=await codingFixture(t);
  const edit=await s.write("edit with path");
  assert.equal(edit.turn.work?.state,"changed");
  for(const action of ["changes","review","verify"])
    assert.equal((await s.inspect(edit.thread.id,1,action)).status,409);
});

test("review accepts regular expression operators but still blocks real network paths",async t=>{
  for(const [prompt,expected] of [["edit regex",200],["edit regex with network path",409],
    ["edit API",200],["edit private API",409],["edit API as file",409]]) {
    const s=await codingFixture(t);
    const edit=await s.write(prompt);
    assert.equal(edit.turn.work?.state,"changed");
    const review=await s.inspect(edit.thread.id,1,"review");
    assert.equal(review.status,expected);
    if(expected===200)assert.doesNotMatch((await review.json()).preview,/\[local path\]/);
  }
});

// Drive the actual composer against deliberately ordered local responses.
async function m5Picker() {
  const pending = [], sent = [];
  const candidates = [
    { id:"a", kind:"decision", text:"Keep reports private", tokensEst:11 },
    { id:"b", kind:"fact", text:"Use a daily build", tokensEst:23 },
  ];
  const preview = ids => ({
    handoff:{ summary:"Saved work", tokensEst:5 }, candidates, selectedIds:ids,
    preview:"Confirmed [" + ids.join(",") + "]",
    memoryTokensEst:candidates.reduce((n,m) => n + (ids.includes(m.id) ? m.tokensEst : 0),0),
  });
  const request = async (path, opts) => {
    if (path === "/api/threads") return Response.json({threads:[],agents:["codex"]});
    if (path === "/api/threads/turn") {
      sent.push(JSON.parse(opts.body));
      return Response.json({error:"End of mock transport"},{status:409});
    }
    if (path === "/api/context/preview") {
      const { includeIds } = JSON.parse(opts.body);
      if (!includeIds) return Response.json(preview(["a"]));
      return new Promise(resolve => pending.push({
        ids:includeIds,
        done:() => resolve(Response.json(preview(includeIds))),
        fail:() => resolve(Response.json({error:"Preview unavailable"},{status:503})),
      }));
    }
    return Response.json({error:"No other data"},{status:404});
  };
  const c = client({ui:{url:""}, token:"test"},undefined,undefined,request);
  const { content,dialog,status } = c.ids;
  const byLabel = label => c.all(content).find(n => n.attributes["aria-label"] === label);
  const apply = () => c.button(dialog,"Apply to this turn");
  const clear = () => c.button(dialog,"Clear selection");
  const boxes = () => c.all(dialog).filter(n => n.type === "checkbox");
  const toggle = async i => {
    const box = boxes()[i];
    if (!box || box.disabled) return false;
    box.checked = !box.checked;
    void box.emit("change");
    return true;
  };
  async function cannotApply() {
    const action = apply();
    if (action && !action.disabled) { void action.emit("click"); await new Promise(done => setImmediate(done)); }
    assert.ok(dialog.open,"Unconfirmed memory selection must not be applied");
    assert.doesNotMatch(content.textContent,/approved memor(?:y|ies) selected for your next message/);
  }
  async function sendSelected(expected) {
    await c.wait(() => apply() && !apply().disabled,"confirmed memory selection");
    await apply().emit("click");
    assert.equal(dialog.open,false);
    const text = byLabel("Message an agent");
    text.value = "Inspect this project";
    await text.emit("input");
    await byLabel("Send message").emit("click");
    await c.wait(() => sent.length,"mock send");
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0].contextIds || [],expected);
  }
  await c.wait(() => byLabel("Carry over handoff or guide"),"attachment button");
  await byLabel("Carry over handoff or guide").emit("click");
  const picker = byLabel("Attach context");
  picker.value = "memories";
  void picker.emit("change");
  await c.wait(() => apply() && boxes().length === 2,"memory choices");
  return { c,dialog,status,content,pending,clear,toggle,cannotApply,sendSelected };
}

test("picker sends only a confirmed selection",async () => {
  const p = await m5Picker();
  await p.toggle(1);
  await p.c.wait(() => p.pending.length,"updated preview request");
  assert.deepEqual(p.pending[0].ids,["a","b"]);
  p.pending[0].done();
  await p.c.wait(() => p.dialog.textContent.includes("Confirmed [a,b]"),"confirmed preview");
  await p.sendSelected(["a","b"]);
});

test("picker cannot apply an old selection during clear",async () => {
  const p = await m5Picker();
  void p.clear().emit("click");
  await p.c.wait(() => p.pending.length,"clear request");
  assert.deepEqual(p.pending[0].ids,[]);
  await p.cannotApply();
  p.pending[0].done();
  await p.c.wait(() => p.dialog.textContent.includes("Confirmed []"),"cleared preview");
  await p.clear().emit("click");
  assert.equal(p.pending.length,1,"clearing an already empty preview needs no request");
  await p.sendSelected([]);
});

test("picker keeps the latest choice when responses arrive out of order",async () => {
  const p = await m5Picker();
  await p.toggle(1);
  await p.c.wait(() => p.pending.length,"first update");
  // A serialized implementation can keep toggles disabled until confirmation.
  if (!await p.toggle(0)) {
    await p.cannotApply();
    p.pending[0].done();
    await p.c.wait(() => p.dialog.textContent.includes("Confirmed [a,b]"),"first preview");
    assert.ok(await p.toggle(0));
  }
  await p.c.wait(() => p.pending.length === 2,"second update");
  assert.deepEqual(p.pending[1].ids,["b"]);
  p.pending[1].done();
  await p.c.wait(() => p.dialog.textContent.includes("Confirmed [b]"),"latest preview");
  p.pending[0].done();
  await new Promise(done => setImmediate(done));
  assert.match(p.dialog.textContent,/Confirmed \[b\]/);
  await p.sendSelected(["b"]);
});

test("picker rejects a failed refresh and allows a new selection",async () => {
  const p = await m5Picker();
  await p.toggle(1);
  await p.c.wait(() => p.pending.length,"update request");
  p.pending[0].fail();
  await p.c.wait(() => /preview unavailable|couldn.t|could not|unable|failed|try again/i.test(
    p.dialog.textContent + " " + p.status.textContent),"visible preview error");
  assert.doesNotMatch(p.dialog.textContent,/Confirmed \[a\]/);
  await p.cannotApply();
  if (p.clear() && !p.clear().disabled) void p.clear().emit("click");
  else assert.ok(await p.toggle(0),"Memory choices or clear must stay usable");
  await p.c.wait(() => p.pending.length === 2,"recovery request");
  const selected = p.pending[1].ids;
  p.pending[1].done();
  await p.c.wait(() => p.dialog.textContent.includes("Confirmed [" + selected.join(",") + "]"),"recovered preview");
  await p.sendSelected(selected);
});

const tapPass = "# tests 2\n# pass 2\n# fail 0\n";
const specPass = "\u2139 tests 2\r\n\u2139 suites 0\r\n\u2139 pass 2\r\n\u2139 fail 0\r\n\u2139 cancelled 0\r\n\u2139 skipped 0\r\n\u2139 todo 0\r\n";
for (const [label, output, valid, preserveFailure] of [
  ["keeps a prior failure visible", "# tests 1\n# pass 0\n# fail 1\n" + tapPass, false, true],
  ["rejects counters split across reporters", "# tests 1\nℹ pass 1\n# fail 0\n", false],
  ["accepts a single TAP summary", tapPass, true],
  ["accepts a single Node spec summary", specPass, true],
  ["rejects a malformed second count", tapPass + "# pass unknown\n", false],
  ["rejects an unsafe total", "# tests 9007199254740993\n# pass 9007199254740992\n# fail 0\n", false],
  ["rejects an incomplete total", "# tests 3\n# pass 2\n# fail 0\n", false],
  ["rejects a contradictory skipped count", tapPass + "# skipped 1\n", false],
  ["rejects a contradictory todo count", tapPass + "# todo 1\n", false],
  ["rejects a second zero-test summary", tapPass + "# tests 0\n# pass 0\n# fail 0\n", false],
  ["rejects two identical summaries", specPass + specPass, false],
  ["rejects a repeated total", tapPass + "# tests 3\n", false],
  ["rejects a conflicting pass count", specPass + "\u2139 pass 1\n", false],
  ["rejects a conflicting failure in another reporter format", tapPass + "\u2139 fail 1\n", false],
  ["rejects a conflicting cancellation count", specPass + "\u2139 cancelled 1\n", false],
]) test("evidence " + label, async t => {
  const { root, start } = fixture(t);
  assert.equal(spawnSync("git", ["add", "--", "notes.txt"], { cwd: root, windowsHide: true }).status, 0);
  const agent = String.raw`
    const emit = event => console.log(JSON.stringify(event));
    const item = item => emit({ type: "item.completed", item });
    emit({ type: "thread.started", thread_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    require("node:fs").writeFileSync("notes.txt", "new calculation\n");
    item({ type: "file_change", status: "completed", changes: [{ path: require("node:path").resolve("notes.txt") }] });
    item({ type: "command_execution", command: "node --test", exit_code: 0, aggregated_output: JSON.parse(process.argv[1]) });
    item({ type: "agent_message", text: "All tests passed." });
    emit({ type: "turn.completed" });
  `;
  const s = await start(name => name === "codex"
    ? { file: process.execPath, args: ["-e", agent, "--", JSON.stringify(output)] } : undefined);
  const result = (await s.turn({ agent: "codex", prompt: "Update notes and run tests.", write: true, confirmed: true })).at(-1);
  assert.ok(result.turn.work?.patch?.digest, "The fixture must produce a reviewable edit");
  const verify = await fetch(s.ui.url + "/api/threads/work", {
    method: "POST", headers: { "X-Snout-Token": s.token, "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: result.thread.id, expectedTurns: 1, action: "verify" }),
  });
  assert.equal(verify.status, valid ? 200 : 409);
  if (preserveFailure) assert.equal(result.turn.work.state,"failed");
  if (valid) assert.equal((await verify.json()).check.passed, 2);
  else assert.doesNotMatch(result.turn.work.message, /tests passed at run time/i);
});

test("reviewer changes bind the preview and only explicit findings offer edits",async t=>{
  const {root,start}=fixture(t);
  assert.equal(spawnSync("git",["add","--","notes.txt"],{cwd:root,windowsHide:true}).status,0);
  function peer() {
    const [agent,reply]=process.argv.slice(1), send=value=>console.log(JSON.stringify(value));
    if (agent==="codex") {
      send({type:"thread.started",thread_id:"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"});
      require("node:fs").writeFileSync("notes.txt","new calculation\n");
      send({type:"item.completed",item:{type:"file_change",status:"completed",changes:[{path:require("node:path").resolve("notes.txt")}]}});
      send({type:"item.completed",item:{type:"agent_message",text:"Updated the calculation."}});
      send({type:"turn.completed"});
      return;
    }
    const rpc=value=>send({jsonrpc:"2.0",...value});
    const sessionId=agent==="gemini"?"11112222-2222-3333-4444-555555555555":"99992222-2222-3333-4444-555555555555";
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {id,method,params}=JSON.parse(line);
      if (method==="initialize") rpc({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]}});
      else if (method==="session/load"||method==="session/new") rpc({id,result:{sessionId,modes:{currentModeId:"plan"}}});
      else if (method==="session/prompt") {
        if (!params.prompt[0].text.includes("+new calculation")) throw Error("Wrong review patch");
        rpc({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:reply}}}});
        rpc({id,result:{stopReason:"end_turn"}});
      }
    });
  }
  let reply="INCOMPLETE\nI could not verify the change.";
  const s=await start(name=>["codex","agy","gemini","grok"].includes(name)
    ? {file:process.execPath,args:["-e","("+peer.toString()+")()","--",name,reply]} : undefined);
  const {turn,thread}=(await s.turn({agent:"codex",prompt:"Implement",write:true,confirmed:true})).at(-1);
  assert.equal(turn.work.state,"changed");
  const sent=[];
  let release;
  const transport=async(url,opts)=>{
    if (url.endsWith("/api/threads/turn")) sent.push(JSON.parse(opts.body));
    if (!release && url.endsWith("/api/threads/work") && JSON.parse(opts.body).reviewer==="gemini")
      await new Promise(resolve=>{release=resolve});
    return fetch(url,opts);
  };
  const c=client(s,undefined,{randomUUID:()=>"review-message-"+sent.length},transport), {content,dialog}=c.ids;
  const row=()=>c.all(c.ids["thread-rail"]).find(n=>n.dataset.thread===thread.id);
  const picker=()=>c.all(dialog).find(n=>n.attributes?.["aria-label"]==="Reviewer");
  const task=()=>c.all(dialog).find(n=>n.tagName==="textarea");
  const choose=agent=>{picker().value=agent;return picker().emit("change")};
  const open=()=>c.button(content,"Request review").emit("click");
  await c.wait(row,"saved edit");
  await row().emit("click");
  await c.wait(()=>c.button(content,"Request review"),"review action");
  await open();
  assert.equal(picker().value,"antigravity");
  assert.ok(c.button(dialog,"Send to Neon"));
  task().value="Review the boundary case.";
  await task().emit("input");
  const delayed=choose("gemini");
  await c.wait(()=>release,"pending preview");
  assert.ok(!c.button(dialog,"Send to Neon"));
  await choose("grok");
  release();
  await delayed;
  assert.ok(!c.button(dialog,"Send to Gemini CLI"));
  assert.equal(task().value,"Review the boundary case.");
  assert.equal(sent.length,0);
  await c.button(dialog,"Send to Grok Build").emit("click");
  assert.ok(!c.button(content,"Apply feedback"));
  await open();
  assert.equal(picker().value,"grok");
  assert.equal(task().value,"Review the boundary case.");
  await choose("gemini");
  assert.match(dialog.textContent,/Cannot open files/);
  reply="CLEAN\nI reviewed the diff and no changes are needed.";
  await c.button(dialog,"Send to Gemini CLI").emit("click");
  assert.match(content.textContent,/No changes requested/);
  assert.match(content.textContent,/I reviewed the diff and no changes are needed/);
  assert.doesNotMatch(content.textContent,/\bCLEAN\b/);
  assert.ok(!c.button(content,"Apply feedback"));
  await open();
  await choose("grok");
  reply="FINDINGS\nAdd a regression test for a negative balance.";
  await c.button(dialog,"Send to Grok Build").emit("click");
  assert.match(content.textContent,/Add a regression test for a negative balance/);
  assert.doesNotMatch(content.textContent,/\bFINDINGS\b/);
  await c.button(content,"Apply feedback").emit("click");
  assert.match(dialog.textContent,/Feedback from Grok Build/);
  assert.deepEqual(sent.map(r=>r.agent),["grok","gemini","grok"]);
  for (const r of sent) {
    assert.equal(r.workAction,"review");
    assert.ok(!r.model && !r.effort && !r.write && !r.confirmed);
  }
});

test("review API blocks declined and clean replies and binds Apply to the newest reviewer after restart", async t => {
  const s = await codingFixture(t);
  const edit = await s.write("implement"), threadId = edit.thread.id;
  const first = await s.review(threadId);
  assert.equal(first.turn.work.verdict, "findings");
  const older = await (await s.inspect(threadId, 2, "apply")).json();
  await new Promise(done => s.ui.server.close(done));

  // Restart with two additional reviewers. Neither can inspect the draft except through the supplied diff.
  function reviewer() {
    const [sessionId, reply] = process.argv.slice(1);
    const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({id, result:{protocolVersion:1, agentCapabilities:{loadSession:true}}});
      if (method === "session/new" || method === "session/load")
        send({id, result:{sessionId, modes:{currentModeId:"plan"}}});
      if (method === "session/prompt") {
        const text = params.prompt[0].text;
        if (!text.includes("+new calculation") || !text.includes("INCOMPLETE")) throw Error("Missing diff or verdict contract");
        send({method:"session/update", params:{sessionId, update:{sessionUpdate:"agent_message_chunk", content:{type:"text", text:reply}}}});
        send({id, result:{stopReason:"end_turn"}});
      }
    });
  }
  let reply, ui, headers;
  const base = join(s.root, ".."), configDir = join(base, "config");
  const roots = {claude:join(base,"claude"), codex:join(base,"codex"), antigravity:join(base,"agy")};
  const sessions = {gemini:"eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", grok:"dddddddd-dddd-dddd-dddd-dddddddddddd"};
  const close = async () => { if (ui?.server.listening) await new Promise(done => ui.server.close(done)); };
  t.after(close);
  async function restart() {
    await close();
    ui = await startUiServer(s.root, {port:0, configDir, spendRoots:roots, terminalRoots:roots, resolveSendBin(name) {
      if (name === "codex") return {file:process.execPath,args:[join(base,"coding-agent.cjs"),name]};
      if (Object.hasOwn(sessions,name))
        return {file:process.execPath,args:["-e","("+reviewer.toString()+")()","--",sessions[name],reply]};
    }});
    const html = await (await fetch(ui.url+"/")).text();
    headers = {"X-Snout-Token":/name="snout-token" content="([a-f0-9]+)"/.exec(html)[1],"Content-Type":"application/json"};
  }
  let expectedTurns = 2;
  const request = async (route, fields, status=200) => {
    const response = await fetch(ui.url+"/api/threads/"+route, {method:"POST",headers,
      body:JSON.stringify({threadId,expectedTurns,...fields})});
    const body = await response.text();
    assert.equal(response.status,status,body);
    if (status !== 200) return;
    if (route === "work") return JSON.parse(body);
    const result = JSON.parse(body.trim().split("\n").at(-1));
    assert.equal(result.type,"done",body);
    assert.equal(result.thread.turns.length,++expectedTurns);
    return result;
  };
  const review = (agent,workFingerprint,flags={},status) => request("turn",
    {agent,prompt:"Review the calculation.",workAction:"review",workFingerprint,...flags},status);
  const apply = (workFingerprint,status) => request("turn",{agent:"codex",model:"gpt-6-astra",prompt:"Apply",
    write:true,confirmed:true,workAction:"apply",workFingerprint},status);

  await restart();
  const gemini = await request("work",{action:"review",reviewer:"gemini"});
  const grok = await request("work",{action:"review",reviewer:"grok"});
  assert.equal(gemini.preview,grok.preview);
  assert.notEqual(gemini.fingerprint,grok.fingerprint);
  await review("grok",gemini.fingerprint,{},409);
  await review("gemini",grok.fingerprint,{},409);
  await review("gemini",gemini.fingerprint,{write:true,confirmed:true},400);
  await review("grok",grok.fingerprint,{write:true,confirmed:true},400);

  reply = "I cannot review the supplied patch.";
  const refused = await review("gemini",gemini.fingerprint);
  assert.equal(refused.turn.ok,false);
  assert.equal(refused.turn.work.verdict,"incomplete");
  assert.equal(refused.thread.retryReviewIndex,1);
  await request("work",{action:"apply"},409);
  await apply(older.fingerprint,409);

  reply = "CLEAN\nThe balance guard handles all cases in the supplied diff.";
  const retry = await request("work",{action:"review",reviewer:"grok"});
  const clean = await review("grok",retry.fingerprint);
  assert.equal(clean.turn.work.verdict,"clean");
  assert.equal(clean.turn.work.patch.digest,edit.turn.work.patch.digest);
  assert.equal(clean.turn.work.feedback,undefined);
  await restart();
  await request("work",{action:"apply"},409);
  await apply(older.fingerprint,409);

  reply = "FINDINGS\nCheck a negative balance when credit exceeds total.";
  const latest = await request("work",{action:"review",reviewer:"gemini"});
  const result = await review("gemini",latest.fingerprint);
  assert.equal(result.turn.work.verdict,"findings");
  assert.equal(result.turn.work.patch.digest,edit.turn.work.patch.digest);
  await restart();
  const ready = await request("work",{action:"apply"});
  assert.equal(ready.preview,reply.split("\n")[1]);
  await apply(older.fingerprint,409);
  const applied = await apply(ready.fingerprint);
  assert.ok(applied.turn.ok && applied.turn.rejoined);
  assert.equal(applied.turn.sessionId,edit.turn.sessionId);
  assert.equal((await request("work",{action:"verify"})).check.passed,2);
});
