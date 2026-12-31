import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adaptiveHandoffBudget, closeDocIndex, readRouteOutcomes, routeInProject, startUiServer, writeHandoff } from "../dist/lib.mjs";

// A new process for each invocation. Only the previous agent's actual reply carries the next marker.
function peer() {
  const { appendFileSync } = require("node:fs");
  const [agent, session, reply, trace, ...args] = process.argv.slice(2);
  const record = (prompt, resume) => appendFileSync(trace, JSON.stringify({ agent, prompt, resume }) + "\n");
  const send = msg => process.stdout.write(JSON.stringify(msg) + "\n");
  const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  if (agent === "codex") {
    record(args.at(-1), args.includes("resume") ? args.at(-2) : undefined);
    send({ type: "thread.started", thread_id: session });
    send({ type: "item.completed", item: { type: "agent_message", text: reply } });
    send({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 4 } });
  } else if (agent === "claude") {
    record(args.at(-1), value("--resume"));
    send({ type: "system", subtype: "init", session_id: session });
    send({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    send({ type: "result", subtype: "success", is_error: false });
  } else if (agent === "antigravity") {
    record(args.at(-1), value("--conversation"));
    send({ event: "init", conversation_id: session, init: { model: "test" } });
    send({ event: "result", result: { status: "SUCCESS", response: reply } });
  } else {
    let resume;
    const rpc = msg => send({ jsonrpc: "2.0", ...msg });
    const chunk = text => rpc({ method: "session/update", params: { sessionId: session,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        rpc({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
      } else if (method === "session/new" || method === "session/load") {
        if (reply === "signed-out") return rpc({ id, error: { code: -32000, message: "Authentication required" } });
        if (method === "session/load") {
          resume = params.sessionId;
          chunk("Discard this historical response");
        }
        rpc({ id, result: { ...(resume ? {} : { sessionId: session }), modes: { currentModeId: "plan" } } });
      } else if (method === "session/prompt") {
        if (params.sessionId !== session) throw Error("Incorrect recipient");
        record(params.prompt[0].text, resume);
        chunk(reply);
        rpc({ id, result: { stopReason: "end_turn" } });
      } else throw Error("Unexpected method " + method);
    });
  }
}

test("Workbench hands one task to five agents and reconnects each exact session after restart", async t => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snout-roundtrip-"));
  const root = join(base, "project"), configDir = join(base, "config");
  const fake = join(base, "peer.cjs"), trace = join(base, "requests.jsonl");
  mkdirSync(root);
  writeFileSync(fake, `(${peer})();`);
  const cycle = ["codex", "gemini", "claude", "grok", "antigravity"];
  const sessions = Object.fromEntries(cycle.map(agent => [agent, randomUUID()]));
  const steps = [...cycle, ...cycle].map((agent, i) => ({
    agent, prompt: `Continue the review at step ${i + 1}.`, reply: `Verified marker ${randomUUID().slice(0, 8)}.`,
  }));
  let ui, headers, reply, threadId, checkpoint;
  const stop = async () => {
    if (ui?.server.listening) await new Promise(done => ui.server.close(done));
    closeDocIndex(root, configDir);
  };
  t.after(async () => {
    await stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const start = async () => {
    ui = await startUiServer(root, {
      port: 0, configDir, spendRoots: { claude: join(base, "claude"), codex: join(base, "codex") },
      resolveSendBin() { return undefined; },
      resolveTurnBin(name) {
        const agent = name === "agy" ? "antigravity" : name;
        if (cycle.includes(agent)) return { file: process.execPath, args: [fake, agent, sessions[agent], reply, trace] };
      },
    });
    const html = await (await fetch(ui.url + "/")).text();
    headers = { "X-Snout-Token": /name="snout-token" content="([a-f0-9]{48})"/.exec(html)[1], "Content-Type": "application/json" };
  };

  for (const [i, step] of steps.entries()) {
    const { agent, prompt } = step;
    reply = step.reply;
    if (i % cycle.length === 0) {
      if (i) await stop();
      await start();
    }
    const response = await fetch(ui.url + "/api/threads/turn", {
      method: "POST", headers, body: JSON.stringify({ threadId, expectedTurns: i, agent, prompt }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const events = body.trim().split("\n").map(line => JSON.parse(line));
    const done = events.at(-1);
    assert.equal(done.type, "done", body);
    assert.ok(done.turn.ok && done.saved, body);
    assert.deepEqual(events.filter(row => row.event?.type === "text").map(row => row.event.text), [reply]);
    threadId ??= done.thread.id;
    assert.equal(done.thread.id, threadId);
    assert.equal(done.turn.handoffId, checkpoint);
    checkpoint = done.turn.postHandoffId;
    assert.ok(checkpoint);
    assert.equal(done.turn.sessionId, sessions[agent]);
    assert.equal(Boolean(done.turn.rejoined), i >= cycle.length);

    const requests = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(requests.length, i + 1);
    const sent = requests.at(-1);
    assert.equal(sent.agent, agent);
    assert.equal(sent.resume, i >= cycle.length ? sessions[agent] : undefined);
    assert.ok(sent.prompt.includes(prompt));
    if (i) assert.ok(sent.prompt.includes(steps[i - 1].reply), sent.prompt);
    assert.doesNotMatch(sent.prompt, /Discard this historical response/);
  }
  await stop();
  await start();
  const view = await (await fetch(ui.url + "/api/thread?id=" + threadId, { headers })).json();
  assert.deepEqual(view.thread.turns.map(turn => turn.agent), steps.map(step => step.agent));
  assert.deepEqual(view.messages.map(m => m.replies), steps.map(step => [step.reply]));
  assert.deepEqual(view.messages.map(m => m.prompt), steps.map(step => step.prompt));

  // The full preview needs the current reply even when there are no open tasks.
  writeFileSync(join(root, "README.md"), "Private rollout");
  const packet = writeHandoff(root, join(root, ".snout"), {
    sourceHarness: "grok",
    changedFiles: ["README.md"],
    objective: "Review the invited participant check. Two distinct maintainers must approve each participant. Pricing stays deferred. " +
      "Explain one failed approval and suggest a small fix in two sentences. Use only the supplied information. No commands or edits.",
    hardConstraints: ["Keep the earlier scope decision intact.", "Keep it to three sentences.",
      "Use distinct maintainer identities when checking recorded approvals. Never share a private rollout outside the invited group."],
    agentSteps: [
      "grok: Give one concise acceptance test for the final grant rule, covering both the time boundary and duplicate identities. → " +
        "An invited participant qualifies only while two approvals from different maintainer IDs are each strictly under 48 hours old.",
      "gemini: Check that the time boundary is enforced.",
      "codex: Preserve the decision about pricing.",
    ],
  });
  const preview = await fetch(ui.url + "/api/handoffs/render", {
    method: "POST", headers, body: JSON.stringify({ target: "codex", id: packet.id }),
  });
  assert.equal(preview.status, 200);
  const full = await preview.json();
  assert.match(full.prompt, /Pricing stays deferred/);
  assert.match(full.prompt, /strictly under 48 hours old/);
  assert.ok(full.tokensEst <= adaptiveHandoffBudget(packet));

  // A manual-only provider can contribute to the conversation without training Auto's effort choices.
  const outcomes = () => readRouteOutcomes(root, join(root, ".snout"));
  const eligible = ["codex", "claude", "antigravity"];
  const saved = outcomes();
  assert.deepEqual(saved.map(row => row.harness), [...eligible, ...eligible]);
  const prompt = "Find the definition of total";
  const route = () => routeInProject(root, prompt, undefined, undefined, eligible);
  const before = route();
  const sent = readFileSync(trace, "utf8");
  reply = "signed-out";
  for (const agent of ["gemini", "grok"]) {
    const response = await fetch(ui.url + "/api/threads/turn", {
      method: "POST", headers, body: JSON.stringify({ agent, prompt }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const done = JSON.parse(body.trim().split("\n").at(-1));
    assert.equal(done.type, "done", body);
    assert.equal(done.turn.ok, false);
    assert.match(done.turn.error, /sign in|sign-in|auth/i);
  }
  assert.equal(readFileSync(trace, "utf8"), sent, "a rejected sign-in sends no prompt");
  assert.deepEqual(outcomes(), saved);
  assert.deepEqual(route(), before);
});
