import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDocIndex, startUiServer } from "../dist/lib.mjs";

function provider() {
  const [agent, trace, scenario] = process.argv.slice(2);
  require("node:fs").appendFileSync(trace, agent + "\n");
  const emit = row => console.log(JSON.stringify(row));
  const id = require("node:crypto").randomUUID();
  if (agent === "codex") {
    emit({ type: "thread.started", thread_id: id });
    emit({ type: "item.completed", item: { type: "agent_message", text: "Checked." } });
    emit({ type: "turn.completed" });
  } else {
    emit({ type: "system", subtype: "init", session_id: id });
    if (scenario === "denied") {
      emit({ type: "assistant", error: "oauth_org_not_allowed", message: { content: [] } });
      emit({ type: "result", subtype: "error_during_execution", is_error: true, result: "Request failed" });
      process.exitCode = 1;
      return;
    }
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Checked." }] } });
    emit({ type: "result", subtype: "success", is_error: false });
  }
}

function fixture(t) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snout-auto-"));
  const fake = join(base, "provider.cjs"), trace = join(base, "calls.txt");
  const privateDir = join(base, "personal");
  const roots = { claude: join(base, "cc"), codex: join(base, "cx"), antigravity: join(base, "agy") };
  writeFileSync(fake, "(" + provider + ")();");
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const open = async (name, options = {}) => {
    const root = join(base, name), configDir = options.configDir ?? join(base, name + "-settings");
    mkdirSync(root, { recursive: true });
    const ui = await startUiServer(root, {
      port: 0, configDir, autoConfigDir: options.autoConfigDir, spendRoots: roots, terminalRoots: roots,
      resolveSendBin(agent) {
        if ((options.installed ?? ["claude", "codex"]).includes(agent))
          return { file: process.execPath, args: [fake, agent, trace, agent === options.denied ? "denied" : "ok"] };
      },
    });
    const stop = async () => {
      if (ui.server.listening) await new Promise(done => ui.server.close(done));
      closeDocIndex(root, configDir);
    };
    stops.push(stop);
    const html = await (await fetch(ui.url + "/")).text();
    const headers = { "X-Snout-Token": /name="snout-token" content="([a-f0-9]+)"/.exec(html)[1], "Content-Type": "application/json" };
    const post = (path, body) => fetch(ui.url + "/api/" + path, { method: "POST", headers, body: JSON.stringify(body) });
    const save = (excluded, confirmed = true) => post("threads/auto-agents", { excluded, confirmed });
    const info = async () => (await fetch(ui.url + "/api/threads", { headers })).json();
    const turn = async (agent, status = 200) => {
      const response = await post("threads/turn", { agent, prompt: "Review this implementation plan." });
      const result = await response.text();
      assert.equal(response.status, status, result);
      if (status !== 200) return;
      const done = JSON.parse(result.trim().split("\n").at(-1));
      assert.equal(done.turn.ok, agent !== options.denied, result);
      if (agent === options.denied) assert.equal(done.turn.accessBlocked, true, result);
      return done.turn.agent;
    };
    return { root, stop, post, save, info, turn };
  };
  return { open, privateDir, file: join(privateDir, "auto-agents.json"),
    calls: () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [] };
}

test("Auto exclusions follow the user to another checkout, without sharing chat history or blocking manual turns", async t => {
  const f = fixture(t);
  const first = await f.open("one", { configDir: f.privateDir });
  assert.equal((await first.save(["claude"])).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")), { excluded: ["claude"] });
  assert.equal(await first.turn("claude"), "claude");
  assert.equal(await first.turn("auto"), "codex");
  await first.stop();
  const other = await f.open("two", { autoConfigDir: f.privateDir });
  const info = await other.info();
  assert.deepEqual(info.threads, []);
  assert.deepEqual(info.autoExcluded, ["claude"]);
  assert.ok(info.agents.includes("claude"));
  assert.equal(await other.turn("auto"), "codex");
  const relay = await other.post("send", { target: "auto", task: "Review this implementation plan.", dryRun: true });
  assert.equal((await relay.json()).target, "codex");
  const separate = await f.open("three");
  assert.equal((await separate.info()).autoExcluded, undefined);
  assert.equal((await other.save([])).status, 200);
  assert.equal(await other.turn("auto"), "claude");
  assert.deepEqual(f.calls(), ["claude", "codex", "codex", "claude"]);
});

test("Auto exclusions validate eligible choices, deny empty routing and keep manual selection available", async t => {
  const f = fixture(t);
  const ui = await f.open("one", { configDir: f.privateDir });
  for (const bad of ["claude", ["other"], ["gemini"], ["grok"], ["claude", "claude"]])
    assert.equal((await ui.save(bad)).status, 400);
  assert.equal((await ui.save(["claude"], false)).status, 400);
  assert.equal(existsSync(f.file), false);
  assert.equal((await ui.save(["codex", "claude"])).status, 200);
  await ui.turn("auto", 400);
  assert.deepEqual(f.calls(), []);
  assert.equal(await ui.turn("claude"), "claude");
  writeFileSync(f.file, "malformed");
  await ui.turn("auto", 400);
  assert.deepEqual(f.calls(), ["claude"]);
  assert.equal(readFileSync(f.file, "utf8"), "malformed");
  const unsafe = await f.open("two", { autoConfigDir: join(ui.root, "..", "two", "settings") });
  assert.equal((await unsafe.save(["claude"])).status, 400);
  assert.equal(existsSync(join(unsafe.root, "settings", "auto-agents.json")), false);
});

test("Auto relay never falls back to Gemini or a disabled Antigravity alias, including on confirmed sends", async t => {
  const f = fixture(t);
  const ui = await f.open("one", { installed: ["claude", "codex", "agy", "gemini"] });
  const task = "Review this implementation plan.";
  assert.equal((await ui.save(["claude", "codex"])).status, 200);
  const eligible = await ui.post("send", { target: "auto", task, dryRun: true });
  assert.equal((await eligible.json()).target, "antigravity");
  assert.equal((await ui.save(["claude", "codex", "antigravity"])).status, 200);
  for (const mode of [{ dryRun: true }, { confirmed: true }]) {
    const blocked = await ui.post("send", { target: "auto", task, ...mode });
    assert.equal(blocked.status, 400);
    assert.match((await blocked.json()).error, /Auto has no available agents/);
  }
  for (const target of ["gemini", "claude", "antigravity"]) {
    const direct = await ui.post("send", { target, task, dryRun: true });
    assert.equal((await direct.json()).target, target);
  }
  assert.deepEqual(f.calls(), []);
});

test("Auto relay respects verified access denials and keeps a direct retry available", async t => {
  const f = fixture(t);
  const ui = await f.open("one", { denied: "claude" });
  const relay = async target => (await ui.post("send", { target, task: "Review this implementation plan.", dryRun: true })).json();
  assert.equal((await relay("auto")).target, "claude");
  assert.equal(await ui.turn("claude"), "claude");
  assert.deepEqual((await ui.info()).blockedAgents, ["claude"]);
  assert.equal((await relay("auto")).target, "codex");
  assert.equal((await relay("claude")).target, "claude");
  assert.deepEqual(f.calls(), ["claude"]);
});
