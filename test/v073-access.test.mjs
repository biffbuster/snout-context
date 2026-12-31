import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDocIndex, readRouteOutcomes, startUiServer } from "../dist/lib.mjs";

// Match Claude Code's subscription denial on both current and older stream formats.
const denial = "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
function peer() {
  const [agent, scenario, trace, denial] = process.argv.slice(2);
  require("node:fs").appendFileSync(trace, agent + "\n");
  const send = row => process.stdout.write(JSON.stringify(row) + "\n");
  const session = require("node:crypto").randomUUID();
  if (agent === "codex") {
    send({ type: "thread.started", thread_id: session });
    send({ type: "item.completed", item: { type: "agent_message", text: "Reviewed by Codex." } });
    send({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 4 } });
    return;
  }
  send({ type: "system", subtype: "init", session_id: session });
  if (scenario === "structured") {
    send({ type: "assistant", error: "oauth_org_not_allowed",
      message: { content: [{ type: "text", text: "Private provider diagnostic" }] } });
    send({ type: "result", subtype: "error_during_execution", is_error: true, result: "Request failed" });
    process.exitCode = 1;
  } else if (scenario === "text") {
    send({ type: "result", subtype: "success", is_error: true, result: denial });
    process.exitCode = 1;
  } else {
    send({ type: "assistant", message: { content: [{ type: "text", text: denial }] } });
    send({ type: "result", subtype: "success", is_error: false, result: denial });
  }
}

async function fixture(t) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snout-access-"));
  const root = join(base, "project"), configDir = join(base, "config");
  const fake = join(base, "peer.cjs"), trace = join(base, "calls");
  const roots = { claude: join(base, "cc"), codex: join(base, "cx"), antigravity: join(base, "agy") };
  mkdirSync(root);
  writeFileSync(fake, "(" + peer + ")();");
  let ui, headers, scenario = "ok";
  const stop = async () => {
    if (ui?.server.listening) await new Promise(done => ui.server.close(done));
    closeDocIndex(root, configDir);
  };
  t.after(async () => {
    await stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const start = async (installed = ["claude", "codex"]) => {
    if (ui) await stop();
    ui = await startUiServer(root, {
      port: 0, configDir, spendRoots: roots, terminalRoots: roots,
      resolveSendBin(name) {
        if (installed.includes(name)) return { file: process.execPath, args: [fake, name, scenario, trace, denial] };
      },
    });
    const html = await (await fetch(ui.url + "/")).text();
    headers = { "X-Snout-Token": /name="snout-token" content="([a-f0-9]+)"/.exec(html)[1], "Content-Type": "application/json" };
  };
  const get = async path => {
    const response = await fetch(ui.url + "/api/" + path, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const turn = async (agent, result, status = 200) => {
    scenario = result;
    const response = await fetch(ui.url + "/api/threads/turn", {
      method: "POST", headers, body: JSON.stringify({ agent, prompt: "Review the implementation plan." }),
    });
    const body = await response.text();
    assert.equal(response.status, status, body);
    assert.doesNotMatch(body, /Private provider diagnostic/);
    if (status !== 200) return;
    const rows = body.trim().split("\n").map(line => JSON.parse(line));
    const done = rows.at(-1);
    assert.equal(done.type, "done", body);
    assert.equal(done.saved, true);
    const replies = rows.filter(row => row.event?.type === "text").map(row => row.event.text);
    return { ...done, replies };
  };
  await start();
  return { start, get, turn, calls: () => readFileSync(trace, "utf8").trim().split("\n"),
    outcomes: () => readRouteOutcomes(root, join(root, ".snout")) };
}

for (const scenario of ["structured", "text"]) {
  test("Claude subscription denial (" + scenario + ") keeps the agent selectable but excludes it from Auto across restarts", async t => {
    const f = await fixture(t);
    const denied = await f.turn("claude", scenario);
    assert.equal(denied.turn.ok, false);
    assert.equal(denied.turn.accessBlocked, true);
    assert.match(denied.turn.error, /organization.*subscription access/i);
    assert.equal(denied.turn.postHandoffId, undefined);
    assert.deepEqual(denied.replies, []);
    assert.deepEqual((await f.get("thread?id=" + denied.thread.id)).messages[0].replies, []);
    assert.deepEqual(f.outcomes(), [], "access failures must not influence later effort choices");
    const checkBlocked = async () => {
      const list = await f.get("threads");
      assert.ok(list.agents.includes("claude"));
      assert.ok(list.blockedAgents.includes("claude"));
      const routed = await f.turn("auto", "ok");
      assert.equal(routed.turn.ok, true);
      assert.equal(routed.turn.agent, "codex");
    };
    await checkBlocked();
    await f.start();
    await checkBlocked();
    await f.start(["claude"]);
    await f.turn("auto", "ok", 400);
    assert.deepEqual(f.calls(), ["claude", "codex", "codex"], "no fallback retries or blocked launches");

    // Quoting the denial in a successful response must not be treated as an access error.
    const retry = await f.turn("claude", "ok");
    assert.equal(retry.turn.ok, true);
    assert.deepEqual(retry.replies, [denial]);
    assert.ok(!retry.turn.accessBlocked);
    await f.start();
    assert.ok(!(await f.get("threads")).blockedAgents?.includes("claude"));
    const recovered = await f.turn("auto", "ok");
    assert.equal(recovered.turn.agent, "claude");
    assert.equal(recovered.turn.ok, true);
    assert.deepEqual(f.calls(), ["claude", "codex", "codex", "claude", "claude"]);
  });
}
