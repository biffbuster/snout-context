import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildTurnInvocation, REDACTED, runTurn } from "../dist/lib.mjs";

const SESSION = "a1111111-b222-4333-8444-c55555555555";
const OTHER = "f9999999-e888-4777-a666-d55555555555";
const PROMPT = "Review the first line.\nThen summarize it.";

// Runs under node -e. Keep a wire trace so an early child failure cannot pass a refusal test.
function peer({ agent, scenario, sessionId, other }) {
  const { appendFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const chunk = (text, session = sessionId, sessionUpdate = "agent_message_chunk") =>
    send({ method: "session/update", params: { sessionId: session, update: { sessionUpdate, content: { type: "text", text } } } });
  const secret = "ghp_" + "x".repeat(30);
  let promptId;
  setTimeout(() => process.exit(2), 5000).unref();
  createInterface({ input: process.stdin }).on("line", (line) => {
    appendFileSync("trace.jsonl", line + "\n");
    const { method, id } = JSON.parse(line);
    if (method === "initialize") {
      send({ id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: scenario !== "no-load" } } });
    } else if (method === "session/new" || method === "session/load") {
      if (scenario === "auth") return send({ id, error: { code: -32000, message: "Authentication required " + secret } });
      if (scenario === "malformed-error") return send({ id, error: { code: 400, message: { toString: secret } } });
      if (scenario === "array-result") return send({ id, result: [] });
      const result = {};
      if (method === "session/new") result.sessionId = scenario === "index" ? "12345678" : sessionId;
      else {
        chunk("old reply", scenario === "foreign-replay" ? other : sessionId);
        if (scenario === "null-id") result.sessionId = null;
        if (scenario === "wrong-id") result.sessionId = other;
      }
      if (agent === "gemini") {
        const mode = scenario === "fallback" ? "default" : "plan";
        result.modes = { currentModeId: mode, availableModes: [{ id: mode, name: mode }] };
      }
      send({ id, result });
    } else if (method === "session/prompt") {
      promptId = id;
      if (scenario === "wait") return;
      if (scenario === "cancelled" || scenario === "max_tokens") {
        chunk("Incomplete reply.");
        return send({ id, result: { stopReason: scenario,
          usage: { inputTokens: 32, cachedReadTokens: 8, outputTokens: 16, totalTokens: 48 } } });
      }
      if (scenario === "permission") return send({ method: "session/request_permission", id: 101, params: {
        sessionId, toolCall: { toolCallId: "edit", title: "Edit file", kind: "edit" },
        options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
      } });
      if (scenario === "mismatch") chunk("foreign reply", other);
      else {
        chunk("hidden reasoning", sessionId, "agent_thought_chunk");
        chunk("Reviewed " + secret.slice(0, 15));
        chunk(secret.slice(15) + " safely.");
      }
      send({ id, result: { stopReason: "end_turn" } });
    } else if (id === 101) {
      chunk("Denied.");
      send({ id: promptId, result: { stopReason: "end_turn" } });
    } else if (method === "session/cancel") {
      send({ id: promptId, result: { stopReason: "cancelled" } });
    } else {
      send({ id, error: { code: -32601, message: "Unexpected method" } });
    }
  });
}

async function turn(t, agent, scenario, resume) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "snout-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `(${peer})(${JSON.stringify({ agent, scenario, sessionId: SESSION, other: OTHER })})`;
  const events = [], controller = new AbortController();
  const summary = await runTurn(dir, { agent, prompt: PROMPT, resume }, {
    resolveBin: () => ({ file: process.execPath, args: ["-e", script, "--"] }),
    signal: controller.signal,
    onSpawn() { if (scenario === "listener") throw new Error("Detached listener"); },
    onEvent(event) {
      events.push(event);
      if (scenario === "wait" && event.type === "session") setImmediate(() => controller.abort());
    },
  });
  const trace = readFileSync(join(dir, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.doesNotMatch(JSON.stringify({ summary, events }), /old reply|foreign reply|hidden reasoning|ghp_|x{12}/);
  return { dir, summary, events, trace, methods: trace.map(row => row.method) };
}

for (const agent of ["gemini", "grok"]) {
  test(`${agent} ACP rejects edit and model overrides and keeps the prompt off argv`, () => {
    const resolveBin = () => ({ file: process.execPath, args: [] });
    const invoke = (flags) => buildTurnInvocation({ agent, prompt: PROMPT, ...flags }, resolveBin);
    const { args } = invoke();
    assert.ok(!args.includes(PROMPT));
    if (agent === "gemini") {
      assert.ok(args.includes("--acp"));
      assert.throws(() => invoke({ resume: "12345678" }), /session id/);
      assert.equal(args[args.indexOf("--approval-mode") + 1], "plan");
    } else assert.deepEqual(args.slice(-2), ["agent", "stdio"]);
    assert.throws(() => invoke({ write: true }));
    assert.throws(() => invoke({ model: "other-model" }));
    assert.throws(() => invoke({ resume: "latest" }));
  });

  for (const method of ["session/new", "session/load"]) {
    test(`${agent} ACP ${method} finishes before the prompt and only the current scrubbed reply is emitted`, async (t) => {
      const resume = method === "session/load" ? SESSION : undefined;
      const { dir, summary, events, trace, methods } = await turn(t, agent, "normal", resume);
      assert.deepEqual(methods, ["initialize", method, "session/prompt"]);
      assert.equal(trace[0].params.protocolVersion, 1);
      assert.equal(trace[1].params.cwd, dir);
      assert.deepEqual(trace[1].params.mcpServers, []);
      assert.equal(trace[1].params.sessionId, resume);
      assert.equal(trace[2].params.sessionId, SESSION);
      assert.deepEqual(trace[2].params.prompt, [{ type: "text", text: PROMPT }]);
      assert.equal(summary.ok, true, summary.error);
      assert.equal(summary.sessionId, SESSION);
      assert.equal(summary.reply, `Reviewed ${REDACTED} safely.`);
      assert.deepEqual(events.filter(e => e.type === "text").map(e => e.text), [summary.reply]);
    });
  }

  test(`${agent} ACP never opens a substitute session when load is unavailable`, async (t) => {
    const { summary, methods } = await turn(t, agent, "no-load", SESSION);
    assert.equal(summary.ok, false);
    assert.deepEqual(methods, ["initialize"]);
  });

  for (const scenario of ["array-result", "malformed-error", "null-id", "wrong-id", "foreign-replay"]) {
    test(`${agent} ACP stops before sending a prompt on ${scenario} during load`, async (t) => {
      const { summary, methods, events } = await turn(t, agent, scenario, SESSION);
      assert.equal(summary.ok, false);
      assert.equal(summary.sessionId, undefined);
      assert.deepEqual(methods, ["initialize", "session/load"]);
      assert.deepEqual(events.map(event => event.type), ["result"]);
    });
  }

  for (const scenario of ["max_tokens", "cancelled"]) {
    test(`${agent} ACP keeps token usage and discards partial text after ${scenario}`, async (t) => {
      const { summary, methods, events } = await turn(t, agent, scenario);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);
      assert.equal(summary.ok, false);
      assert.equal(summary.exitCode, scenario === "cancelled" ? 130 : 1);
      assert.equal(summary.reply, "");
      assert.deepEqual(summary.tokens, { input: 24, cacheRead: 8, cacheWrite: 0, output: 16 });
      assert.deepEqual(events.map(event => event.type), ["session", "result"]);
      assert.deepEqual(events.at(-1).tokens, summary.tokens);
    });
  }

  test(`${agent} ACP refuses an auth error without sending credentials or a prompt`, async (t) => {
    const { summary, methods } = await turn(t, agent, "auth");
    assert.equal(summary.ok, false);
    assert.ok(summary.error);
    assert.deepEqual(methods, ["initialize", "session/new"]);
  });

  test(`${agent} ACP discards messages for another session`, async (t) => {
    const { summary, methods } = await turn(t, agent, "mismatch", SESSION);
    assert.ok(methods.includes("session/prompt"));
    assert.equal(summary.reply, "");
    assert.notEqual(summary.sessionId, OTHER);
  });

  test(`${agent} ACP denies a permission request even when only approval is offered`, async (t) => {
    const { summary, trace } = await turn(t, agent, "permission");
    assert.deepEqual(trace.find(row => row.id === 101)?.result, { outcome: { outcome: "cancelled" } });
    assert.equal(summary.reply, "Denied.");
  });

  test(`${agent} ACP can be cancelled after opening a session`, async (t) => {
    const { summary, methods } = await turn(t, agent, "wait");
    assert.ok(methods.includes("session/new"));
    assert.equal(summary.ok, false);
    assert.equal(summary.exitCode, 130);
  });
}

test("An exception in the process listener does not strand the agent", async (t) => {
  const { summary } = await turn(t, "grok", "listener");
  assert.equal(summary.ok, true, summary.error);
});

test("Gemini ACP does not accept a history index as a stable conversation", async (t) => {
  const { summary, methods } = await turn(t, "gemini", "index");
  assert.equal(summary.ok, false);
  assert.deepEqual(methods, ["initialize", "session/new"]);
});

test("Gemini ACP stops before prompting when plan mode silently falls back to default", async (t) => {
  const { summary, methods } = await turn(t, "gemini", "fallback");
  assert.equal(summary.ok, false);
  assert.deepEqual(methods, ["initialize", "session/new"]);
});
