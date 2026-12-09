import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { startUiServer, writeHandoff } from "../dist/lib.mjs";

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
} else if (agent === "agy" || agent === "antigravity") {
  out({ event: "init", conversation_id: "cccccccc-2222-3333-4444-555555555555" });
  out({ event: "result", result: { status: "SUCCESS", response: "neon reply", usage: { input_tokens: 100, cache_read_tokens: 1000, output_tokens: 30 } } });
} else {
  out({ type: "thread.started", thread_id: args.includes("resume") ? args.at(-2) : "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
  out({ type: "item.completed", item: { type: "agent_message", text: "bravo line" } });
  out({ type: "turn.completed", usage: { input_tokens: 9000, cached_input_tokens: 6000, output_tokens: 50 } });
}
`;

function fixture(t) {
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
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const start = async (resolveSendBin = (name) => (name === "claude" || name === "codex" || name === "agy" ? { file: process.execPath, args: [fake, name] } : undefined)) => {
    ui = await startUiServer(root, { port: 0, configDir: config, spendRoots: { claude: join(base, "claude"), codex: join(base, "codex") }, resolveSendBin });
    const html = await (await fetch(ui.url + "/")).text();
    const script = await (await fetch(ui.url + "/ui.js")).text();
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
    return { ui, html, script, token, get, post, turn };
  };
  return { root, start };
}

test("the workbench page keeps every existing view and adds the thread rail, context panel and new task", async (t) => {
  const { html } = await fixture(t).start();
  for (const id of ["thread-rail", "session-rail", "panel", "meter", "new-task", "content", "heading", "status", "project", "theme", "setup", "refresh"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  for (const tab of ["chat", "overview", "handoffs", "memory", "audit"]) assert.ok(html.includes(`data-tab="${tab}"`), tab);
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
  assert.deepEqual(await s.get("threads"), { threads: [], agents: ["claude", "codex", "antigravity"] });

  const first = await s.turn({ prompt: "Read notes.txt and reply with its first line.", agent: "claude", model: "haiku" });
  assert.deepEqual(first.filter((l) => l.type === "event").map((l) => l.event.type), ["session", "tool", "usage", "text", "result"]);
  const tool = first.find((l) => l.event?.type === "tool").event;
  assert.ok(!tool.detail.includes(root) && tool.detail.includes("[local path]"), "absolute paths never reach the page");
  const done = first.at(-1);
  assert.equal(done.type, "done");
  assert.equal(done.turn.ok, true);
  assert.equal(done.turn.costUsd, 0.004);
  assert.equal(done.checkpoint.steps.length, 1);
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

test("turn requests are checked before any agent starts", async (t) => {
  const s = await fixture(t).start();
  const refused = async (body, pattern) => {
    const r = await s.post(body);
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, pattern);
  };
  await refused({ prompt: "x", agent: "gemini" }, /Claude, Codex, Antigravity or Auto/);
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
function client(s) {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; this.attributes = {}; this.dataset = {}; this.value = ""; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; this._text = ""; }
    set textContent(text) { this._text = String(text); this.children = []; }
    get textContent() { return (this._text || "") + this.children.map((n) => n.textContent).join(""); }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(type, fn) { (this.events[type] ??= []).push(fn); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    get options() { return this.children; }
    async emit(type, extra = {}) { for (const fn of this.events[type] ?? []) await fn({ preventDefault() {}, currentTarget: this, ...extra }); }
  }
  const ids = Object.fromEntries(["content", "dialog", "status", "heading", "project", "refresh", "session-rail", "setup", "theme", "thread-rail", "panel", "meter", "new-task"]
    .map((id) => [id, new Element("div")]));
  const nav = ["chat", "overview", "handoffs", "memory", "audit"].map((tab) => { const b = new Element("button"); b.dataset.tab = tab; return b; });
  const context = createContext({ Node: Element, URLSearchParams, setTimeout, clearTimeout, TextDecoder, AbortController,
    navigator: { clipboard: { writeText: async () => {} } }, localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: new Element("html"), createElement: (tag) => new Element(tag), getElementById: (id) => ids[id],
      querySelector: () => ({ content: s.token }), querySelectorAll: () => nav },
    fetch: (path, options) => fetch(s.ui.url + path, options) });
  runInContext(s.script, context);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const wait = async (fn, what) => {
    for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((done) => setTimeout(done, 10)); }
    assert.fail("Client did not settle: " + what + " / " + ids.status.textContent);
  };
  const button = (node, text) => all(node).find((n) => n.tagName === "button" && n.textContent === text);
  return { ids, all, wait, button, nav };
}

test("the shipped client opens on Chat, streams a turn, lists the thread and shows the handoff after a switch", async (t) => {
  const s = await fixture(t).start();
  const c = client(s);
  await c.wait(() => c.ids.content.textContent.includes("What should we work on?"), "welcome");
  assert.equal(c.ids.panel.hidden, false);
  const send = async (text, agent) => {
    const picks = c.all(c.ids.content).filter((n) => n.tagName === "select");
    picks[0].value = agent; await picks[0].emit("change");
    const box = c.all(c.ids.content).find((n) => n.tagName === "textarea");
    box.value = text;
    await c.button(c.ids.content, "Send").emit("click");
  };
  await send("Read notes.txt and reply with its first line.", "claude");
  await c.wait(() => c.ids.content.textContent.includes("Done"), "first turn");
  assert.match(c.ids.content.textContent, /alpha line/);
  assert.match(c.ids.content.textContent, /Read\[local path\]/);
  assert.match(c.ids["thread-rail"].textContent, /Read notes\.txt and reply/);

  await send("Reply with the second line.", "codex");
  await c.wait(() => c.ids.content.textContent.includes("Snout handed this task from Claude to Codex"), "handoff");
  assert.match(c.ids.content.textContent, /bravo line/);
  assert.match(c.ids.heading.textContent, /Claude→Codex·2 turns/);
  await c.button(c.ids.content, "View handoff").emit("click");
  assert.match(c.ids.panel.textContent, /STEPS CARRIED/);
  assert.match(c.ids.panel.textContent, /claude: Read notes\.txt/);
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
});
test("Hub pickup validates handoff ids before streaming and records Turn 1 checkpoint metadata",async(t)=>{
  const {root,start}=fixture(t),s=await start();
  for(const handoffId of ["../escape",42]) assert.equal((await s.post({prompt:"x",agent:"antigravity",handoffId})).status,400);
  assert.equal((await s.post({prompt:"x",agent:"antigravity",handoffId:"ho_missing123"})).status,404);
  const packet=writeHandoff(root,join(root,".snout"),{objective:"Pick up this exact work",sourceHarness:"claude",hardConstraints:["Keep it local"]});
  const lines=await s.turn({prompt:"Continue",agent:"antigravity",handoffId:packet.id});
  const done=lines.at(-1); assert.equal(done.turn.handoffId,packet.id); assert.ok(done.turn.handoffTokensEst>0);
  assert.ok(done.checkpoint.id); assert.match(lines.find(l=>l.event?.type==="text").event.text,/neon reply/);
  assert.equal((await s.post({prompt:"x",agent:"codex",threadId:done.thread.id,handoffId:packet.id})).status,400);
  const profiles=await s.get("profiles");
  assert.deepEqual(profiles.suggested.antigravity,{fast:"gemini-4-neon-low",balanced:"gemini-4-neon-medium",deep:"gemini-4-neon-high"});
});

test("shipped client continues a Hub checkpoint in Chat with all three agents",async(t)=>{
  const {root,start}=fixture(t);
  const packet=writeHandoff(root,join(root,".snout"),{objective:"Continue selected checkpoint",sourceHarness:"antigravity",sourceModel:"gemini-4-neon-high",hardConstraints:["No schema changes"]});
  const s=await start(),c=client(s);
  await c.wait(()=>c.ids.content.textContent.includes("What should we work on?"),"chat");
  const pick=c.all(c.ids.content).find(n=>n.tagName==="select");
  assert.deepEqual(Array.from(pick.options,n=>n.textContent),["Auto \u00b7 Snout picks","Claude Code","Codex","Antigravity"]);
  await c.nav.find(n=>n.dataset.tab==="overview").emit("click");
  await c.wait(()=>c.button(c.ids.content,"Continue in Chat"),"hub pickup");
  await c.button(c.ids.content,"Continue in Chat").emit("click");
  await c.wait(()=>c.button(c.ids.content,"Dismiss checkpoint"),"seed banner");
  assert.match(c.ids.content.textContent,/gemini-4-neon-high/); assert.match(c.ids.content.textContent,/~[\d,]+ tok \(est\.\)/);
  const agent=c.all(c.ids.content).find(n=>n.tagName==="select");agent.value="antigravity";await agent.emit("change");
  const box=c.all(c.ids.content).find(n=>n.tagName==="textarea");box.value="Continue selected work";
  await c.button(c.ids.content,"Send").emit("click");
  await c.wait(()=>c.ids.content.textContent.includes("neon reply"),"pickup turn");
  const threads=await s.get("threads"),view=await s.get("thread?id="+threads.threads[0].id);
  assert.equal(view.thread.turns[0].handoffId,packet.id);
});
