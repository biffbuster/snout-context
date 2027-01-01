import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDocIndex, startUiServer } from "../dist/lib.mjs";

function fakeAgents() {
  const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
  const path = require("node:path");
  const [agent, trace, scenarioFile, ...args] = process.argv.slice(2);
  const prompt = args.at(-1);
  const emit = row => console.log(JSON.stringify(row));
  const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
  appendFileSync(trace, JSON.stringify({ agent, args: args.slice(0, -1), prompt }) + "\n");

  if (agent === "codex") {
    const session = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    emit({ type: "thread.started", thread_id: session });
    const applying = args.includes("resume");
    const content = applying ? "fixed calculation\n" : "new calculation\n";
    writeFileSync("calc.js", content);
    emit({ type: "item.completed", item: { type: "file_change", status: "completed", changes: [{ path: path.resolve("calc.js") }] } });
    emit({ type: "item.completed", item: { type: "command_execution", command: "node --test", exit_code: 0, aggregated_output: "# tests 2\n# pass 2\n# fail 0\n" } });
    emit({ type: "item.completed", item: { type: "agent_message", text: applying ? "Applied review fix." : "Implemented change." } });
    emit({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 12 } });
    return;
  }

  if (agent === "claude") {
    if (args.includes("--permission-mode")) throw Error("Claude review must not request edit permissions");
    if (!prompt.includes("+new calculation") || !prompt.includes("INCOMPLETE")) throw Error("Missing diff or verdict contract");
    if (scenario.tamper) writeFileSync("calc.js", "tampered during review\n");
    const session = "11111111-2222-3333-4444-555555555555";
    emit({ type: "system", subtype: "init", session_id: session, model: "claude-sonnet-4-6" });
    emit({ type: "assistant", message: { content: [{ type: "text", text: scenario.claudeReply }], usage: { input_tokens: 30, output_tokens: 10 } } });
    emit({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 30, output_tokens: 10 } });
    return;
  }

  // Minimal read-only ACP reviewer for cross-reviewer fingerprint checks.
  const session = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const rpc = msg => emit({ jsonrpc: "2.0", ...msg });
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") rpc({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (method === "session/new" || method === "session/load") rpc({ id, result: { sessionId: session, modes: { currentModeId: "plan" } } });
    else if (method === "session/prompt") {
      rpc({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CLEAN\nNo issues." } } } });
      rpc({ id, result: { stopReason: "end_turn" } });
    }
  });
}

async function reviewFixture(t, installed = ["codex", "claude", "gemini"]) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snout-m8-review-"));
  const root = join(base, "project"), configDir = join(base, "config");
  const fake = join(base, "agents.cjs"), trace = join(base, "trace.jsonl"), scenarioFile = join(base, "scenario.json");
  const roots = { claude: join(base, "cc"), codex: join(base, "cx"), antigravity: join(base, "agy") };
  mkdirSync(root, { recursive: true });
  writeFileSync(fake, `(${fakeAgents})();`);
  writeFileSync(scenarioFile, JSON.stringify({ claudeReply: "FINDINGS\nClamp negative values and add a regression test.", tamper: false }));
  writeFileSync(join(root, "calc.js"), "old calculation\n");
  for (const args of [
    ["init"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test"],
    ["add", "calc.js"],
    ["commit", "-m", "init"],
  ]) {
    const r = spawnSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  const ui = await startUiServer(root, {
    port: 0, configDir, spendRoots: roots, terminalRoots: roots,
    resolveSendBin(name) {
      if (installed.includes(name)) return { file: process.execPath, args: [fake, name, trace, scenarioFile] };
    },
  });
  t.after(async () => {
    if (ui.server.listening) await new Promise(done => ui.server.close(done));
    closeDocIndex(root, configDir);
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const html = await (await fetch(ui.url + "/")).text();
  const headers = { "X-Snout-Token": /name="snout-token" content="([a-f0-9]+)"/.exec(html)[1], "Content-Type": "application/json" };
  const post = (route, body) => fetch(ui.url + "/api/threads/" + route, { method: "POST", headers, body: JSON.stringify(body) });
  const setScenario = patch => writeFileSync(scenarioFile, JSON.stringify({ ...JSON.parse(readFileSync(scenarioFile, "utf8")), ...patch }));
  const calls = () => readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const turn = async (body, status = 200) => {
    const res = await post("turn", body);
    const text = await res.text();
    assert.equal(res.status, status, text);
    if (status !== 200) return;
    return JSON.parse(text.trim().split("\n").at(-1));
  };
  return { root, post, turn, setScenario, calls };
}

test("Claude reviews a Codex edit read-only and Apply honors the writer's exact Codex model", async t => {
  const f = await reviewFixture(t);
  const edit = await f.turn({ agent: "codex", model: "gpt-5.4", prompt: "Update calc.js", write: true, confirmed: true });
  const threadId = edit.thread.id;
  assert.equal(edit.turn.work.state, "changed");
  assert.equal(edit.turn.model, "gpt-5.4");

  const claudePreview = await (await f.post("work", { threadId, expectedTurns: 1, action: "review", reviewer: "claude" })).json();
  assert.equal(claudePreview.reviewer, "claude");
  assert.match(claudePreview.preview, /\+new calculation/);

  // Security invariants on Claude review: read-only only, no model override, no cross-reviewer replay.
  await f.turn({ threadId, expectedTurns: 1, agent: "claude", prompt: "Review", write: true, confirmed: true, workAction: "review", workFingerprint: claudePreview.fingerprint }, 400);
  await f.turn({ threadId, expectedTurns: 1, agent: "claude", model: "opus", prompt: "Review", workAction: "review", workFingerprint: claudePreview.fingerprint }, 400);
  await f.turn({ threadId, expectedTurns: 1, agent: "gemini", prompt: "Review", workAction: "review", workFingerprint: claudePreview.fingerprint }, 409);

  // Refusal under FINDINGS must stay incomplete and preserve retryReviewIndex.
  f.setScenario({ claudeReply: "FINDINGS\nI cannot review this patch." });
  const refused = await f.turn({ threadId, expectedTurns: 1, agent: "claude", prompt: "Review", workAction: "review", workFingerprint: claudePreview.fingerprint });
  assert.equal(refused.turn.ok, false);
  assert.equal(refused.turn.work.verdict, "incomplete");
  assert.equal(refused.thread.retryReviewIndex, 0);
  assert.equal((await f.post("work", { threadId, expectedTurns: 2, action: "apply" })).status, 409);

  // Retry with CLEAN completes the review without unlocking Apply.
  const retryPreview = await (await f.post("work", { threadId, expectedTurns: 2, action: "review", reviewer: "claude" })).json();
  f.setScenario({ claudeReply: "CLEAN\nCalculation handles boundary values cleanly." });
  const clean = await f.turn({ threadId, expectedTurns: 2, agent: "claude", prompt: "Review again", workAction: "review", workFingerprint: retryPreview.fingerprint });
  assert.equal(clean.turn.ok, true);
  assert.equal(clean.turn.work.state, "reviewed");
  assert.equal(clean.turn.work.verdict, "clean");
  assert.equal((await f.post("work", { threadId, expectedTurns: 3, action: "apply" })).status, 409);

  // FINDINGS from Claude unlocks Apply bound strictly to the writer's model (gpt-5.4).
  const findingsPreview = await (await f.post("work", { threadId, expectedTurns: 3, action: "review", reviewer: "claude" })).json();
  f.setScenario({ claudeReply: "FINDINGS\nClamp negative values and add a regression test." });
  const findings = await f.turn({ threadId, expectedTurns: 3, agent: "claude", prompt: "Check negatives", workAction: "review", workFingerprint: findingsPreview.fingerprint });
  assert.equal(findings.turn.ok, true);
  assert.equal(findings.turn.work.verdict, "findings");

  const applyPreview = await (await f.post("work", { threadId, expectedTurns: 4, action: "apply" })).json();
  assert.equal(applyPreview.writerModel, "gpt-5.4");
  assert.match(applyPreview.preview, /Clamp negative values/);

  // Apply rejects mismatched or missing models when the original edit pinned a model.
  await f.turn({ threadId, expectedTurns: 4, agent: "codex", model: "gpt-6-astra", prompt: "Apply", write: true, confirmed: true, workAction: "apply", workFingerprint: applyPreview.fingerprint }, 400);
  await f.turn({ threadId, expectedTurns: 4, agent: "codex", prompt: "Apply", write: true, confirmed: true, workAction: "apply", workFingerprint: applyPreview.fingerprint }, 400);

  const applied = await f.turn({ threadId, expectedTurns: 4, agent: "codex", model: "gpt-5.4", prompt: "Apply", write: true, confirmed: true, workAction: "apply", workFingerprint: applyPreview.fingerprint });
  assert.equal(applied.turn.ok, true);
  assert.equal(applied.turn.rejoined, true);
  assert.equal(applied.turn.model, "gpt-5.4");
  const verified = await (await f.post("work", { threadId, expectedTurns: 5, action: "verify" })).json();
  assert.equal(verified.check.passed, 2);
  assert.match(verified.preview, /\+fixed calculation/);
  assert.deepEqual(f.calls().map(c => c.agent), ["codex", "claude", "claude", "claude", "codex"]);
});

test("Apply works with Codex default model when no explicit model was pinned on the edit", async t => {
  const f = await reviewFixture(t, ["codex", "claude"]);
  const edit = await f.turn({ agent: "codex", prompt: "Update calc.js", write: true, confirmed: true });
  const threadId = edit.thread.id;
  assert.equal(edit.turn.model, undefined);

  const reviewPreview = await (await f.post("work", { threadId, expectedTurns: 1, action: "review", reviewer: "claude" })).json();
  const reviewed = await f.turn({ threadId, expectedTurns: 1, agent: "claude", prompt: "Review", workAction: "review", workFingerprint: reviewPreview.fingerprint });
  assert.equal(reviewed.turn.work.verdict, "findings");

  const applyPreview = await (await f.post("work", { threadId, expectedTurns: 2, action: "apply" })).json();
  assert.equal(applyPreview.writerModel, undefined);
  await f.turn({ threadId, expectedTurns: 2, agent: "codex", model: "gpt-4o", prompt: "Apply", write: true, confirmed: true, workAction: "apply", workFingerprint: applyPreview.fingerprint }, 400);

  const applied = await f.turn({ threadId, expectedTurns: 2, agent: "codex", prompt: "Apply", write: true, confirmed: true, workAction: "apply", workFingerprint: applyPreview.fingerprint });
  assert.equal(applied.turn.ok, true);
  assert.equal(applied.turn.rejoined, true);
  const lastCodex = f.calls().at(-1);
  assert.equal(lastCodex.agent, "codex");
  assert.ok(!lastCodex.args.includes("-m"), "default-model Apply should not force a hardcoded model flag");
});

test("Claude review fails closed if the reviewed file changes during review", async t => {
  const f = await reviewFixture(t, ["codex", "claude"]);
  const edit = await f.turn({ agent: "codex", prompt: "Update calc.js", write: true, confirmed: true });
  const threadId = edit.thread.id;
  const preview = await (await f.post("work", { threadId, expectedTurns: 1, action: "review", reviewer: "claude" })).json();
  f.setScenario({ tamper: true });
  const tampered = await f.turn({ threadId, expectedTurns: 1, agent: "claude", prompt: "Review", workAction: "review", workFingerprint: preview.fingerprint });
  assert.equal(tampered.turn.ok, false);
  assert.equal(tampered.turn.work.state, "blocked");
  assert.equal((await f.post("work", { threadId, expectedTurns: 2, action: "apply" })).status, 409);
});
