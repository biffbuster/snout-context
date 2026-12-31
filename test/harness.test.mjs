import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addObservation, writeHandoff, buildTurnInvocation, closeIndex, handoffMarkdownPath, listThreads, loadThread, memoryMarkdownPath, parseAntigravityLine, parseClaudeLine, parseCodexLine, readRouteOutcomes, runThreadTurn, runTurn, storesFor, syncMemoryMarkdown, threadTotals } from "../dist/lib.mjs";

const SECRET = "ghp_" + "a".repeat(30);

// Prints each CLI's real line format. FAKE_LOG records argv; FAKE_FAIL makes the turn fail.
const FAKE = String.raw`
import { appendFileSync } from "node:fs";
const [agent, ...args] = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ agent, args }) + "\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const fail = process.env.FAKE_FAIL === agent;
if (agent === "claude") {
  const at = args.indexOf("--resume");
  const id = at >= 0 ? args[at + 1] : "11111111-2222-3333-4444-555555555555";
  out({ type: "system", subtype: "init", session_id: id, model: "claude-opus-5-5" });
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/a.ts" } }],
    usage: { input_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 1000, output_tokens: 50 } } });
  // A partial line split across writes must still parse.
  const reply = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done " + process.env.FAKE_SECRET }] } });
  process.stdout.write(reply.slice(0, 20)); setTimeout(() => {
    process.stdout.write(reply.slice(20) + "\nnot json\n");
    out({ type: "result", subtype: fail ? "error_during_execution" : "success", is_error: fail, total_cost_usd: 0.0123,
      usage: { input_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 1000, output_tokens: 90 } });
    process.exitCode = fail ? 1 : 0;
  }, 20);
} else if (agent === "agy" || agent === "antigravity") {
  const at = args.indexOf("--conversation");
  const id = at >= 0 ? args[at + 1] : "22222222-3333-4444-5555-666666666666";
  out({ event: "init", conversation_id: id, init: { model: "gemini-4-neon-medium" } });
  out({ event: "result", result: { status: fail ? "ERROR" : "SUCCESS", response: "antigravity done",
    ...(fail ? { error: "failed" } : {}), usage: { input_tokens: 1200, cache_read_tokens: 4000, output_tokens: 120 } } });
  process.exitCode = fail ? 1 : 0;
} else {
  out({ type: "thread.started", thread_id: args.includes("resume") ? args.at(-2) : "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
  out({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
  out({ type: "item.completed", item: { type: "file_change", changes: [{ path: "src/b.ts", kind: "update" }] } });
  out({ type: "item.completed", item: { type: "agent_message", text: "codex done" } });
  // Like the real CLI, a resumed session reports its running total, not the turn.
  const n = args.includes("resume") ? 2 : 1;
  if (fail) { out({ type: "turn.failed", error: { message: "model overloaded" } }); process.exitCode = 1; }
  else out({ type: "turn.completed", usage: { input_tokens: 24000 * n, cached_input_tokens: 18000 * n, output_tokens: 600 * n } });
}
`;

function fixture(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "snout-harness-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  spawnSync("git", ["init", "-q", root], { windowsHide: true });
  writeFileSync(join(root, "a.txt"), "x\n");
  const fake = join(parent, "fake-agent.mjs"), log = join(parent, "argv.jsonl");
  writeFileSync(fake, FAKE);
  writeFileSync(log, "");
  process.env.FAKE_LOG = log;
  process.env.FAKE_SECRET = SECRET;
  delete process.env.FAKE_FAIL;
  const resolveBin = (name) => ({ file: process.execPath, args: [fake, name] });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { root, resolveBin, calls };
}

test("Claude stream-json lines become session, tool, usage, text and result events", () => {
  assert.deepEqual(parseClaudeLine(JSON.stringify({ type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555", model: "claude-opus-5-5" })),
    [{ type: "session", sessionId: "11111111-2222-3333-4444-555555555555", model: "claude-opus-5-5" }]);
  const events = parseClaudeLine(JSON.stringify({ type: "assistant", message: { content: [
    { type: "text", text: `token ${SECRET}` }, { type: "tool_use", name: "Bash", input: { command: "npm test\nrm -rf /" } }],
  usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 7, output_tokens: 9 } } }));
  assert.equal(events[0].type, "text");
  assert.ok(!events[0].text.includes(SECRET), "credentials are scrubbed from streamed text");
  assert.equal(events[1].name, "Bash");
  assert.ok(!events[1].detail.includes("\n"), "a tool detail is one line");
  assert.deepEqual(events[2], { type: "usage", tokens: { input: 3, cacheRead: 100, cacheWrite: 7, output: 9 }, contextTokens: 110 });
  const [failed] = parseClaudeLine(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }));
  assert.equal(failed.ok, false);
  assert.match(failed.error, /max_turns/);
  for (const junk of ["", "not json", "[]", "null", JSON.stringify({ type: "system", subtype: "init", session_id: "../../etc" })]) {
    assert.deepEqual(parseClaudeLine(junk), []);
  }
});

test("Codex exec --json lines split cached input out and report failures", () => {
  assert.deepEqual(parseCodexLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 24000, cached_input_tokens: 18000, output_tokens: 600 } })), [
    { type: "usage", tokens: { input: 6000, cacheRead: 18000, cacheWrite: 0, output: 600 } },
    { type: "result", ok: true, tokens: { input: 6000, cacheRead: 18000, cacheWrite: 0, output: 600 } }]);
  assert.deepEqual(parseCodexLine(JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts" }, { path: "b.ts" }] } })),
    [{ type: "tool", name: "edit", detail: "a.ts, b.ts" }]);
  assert.deepEqual(parseCodexLine(JSON.stringify({ type: "turn.failed", error: { message: "quota" } })), [{ type: "result", ok: false, error: "quota" }]);
  assert.deepEqual(parseCodexLine(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "hidden" } })), []);
});

test("turn invocations resume, pick models and refuse unsafe input", () => {
  const resolveBin = (name) => ({ file: process.execPath, args: [name] });
  const id = "11111111-2222-3333-4444-555555555555";
  assert.deepEqual(buildTurnInvocation({ agent: "claude", prompt: "fix it", model: "claude-opus-5-5", resume: id, write: true }, resolveBin).args,
    ["claude", "-p", "--output-format", "stream-json", "--verbose", "--model", "claude-opus-5-5", "--permission-mode", "acceptEdits", "--resume", id, "fix it"]);
  assert.deepEqual(buildTurnInvocation({ agent: "codex", prompt: "fix it", model: "gpt-6.1-sol", resume: id }, resolveBin).args,
    ["codex", "exec", "resume", "--json", "-m", "gpt-6.1-sol", "-c", 'sandbox_mode="read-only"', id, "fix it"]);
  assert.ok(buildTurnInvocation({ agent: "codex", prompt: "review" }, resolveBin).args.includes('sandbox_mode="read-only"'));
  assert.ok(buildTurnInvocation({ agent: "codex", prompt: "fix it", write: true }, resolveBin).args.includes('sandbox_mode="workspace-write"'));
  assert.deepEqual(buildTurnInvocation({ agent: "antigravity", prompt: "Review it", model: "gemini-3-pro-preview", resume: id }, resolveBin).args,
    ["agy", "--output-format", "stream-json", "--sandbox", "--disable-slash-commands", "--mode", "plan",
      "--model", "gemini-3-pro-preview", "--conversation", id, "--print", "Review it"]);
  assert.throws(() => buildTurnInvocation({ agent: "claude", prompt: "--dangerously-skip-permissions" }, resolveBin), /dash/);
  assert.throws(() => buildTurnInvocation({ agent: "codex", prompt: "x", resume: "--last" }, resolveBin), /session id/);
  assert.throws(() => buildTurnInvocation({ agent: "codex", prompt: "x", model: "a b" }, resolveBin), /model/);
  assert.throws(() => buildTurnInvocation({ agent: "unknown", prompt: "x" }, resolveBin), /Choose an available coding agent/);
});

test("Antigravity reports the final scrubbed reply, tools, and provider token counters", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  assert.deepEqual(parseAntigravityLine(JSON.stringify({ event: "init", conversation_id: id, init: { model: "gemini-test" } })),
    [{ type: "session", sessionId: id, model: "gemini-test" }]);
  assert.deepEqual(parseAntigravityLine(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "DONE", tool_name: "view_file" } })),
    [{ type: "tool", name: "view_file" }]);
  assert.deepEqual(parseAntigravityLine(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: SECRET } })), []);
  const events = parseAntigravityLine(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: `reviewed ${SECRET}`,
    usage: { input_tokens: 278, cache_read_tokens: 30214, output_tokens: 4, thinking_tokens: 1 } } }));
  assert.equal(events[0].type, "text");
  assert.ok(!events[0].text.includes(SECRET));
  assert.deepEqual(events[1], { type: "result", ok: true, tokens: { input: 278, cacheRead: 0, cacheWrite: 0, output: 4 } });
  assert.deepEqual(parseAntigravityLine(JSON.stringify({ event: "result", result: { status: "ERROR", error: "sign in required" } })),
    [{ type: "result", ok: false, error: "sign in required" }]);
});

test("a thread resumes the same agent, hands off on a switch, and records every outcome", async (t) => {
  const { root, resolveBin, calls } = fixture(t);
  const seen = [];
  const first = await runThreadTurn(root, { agent: "claude", prompt: "Add CSV export to the timesheet view" }, { resolveBin, onEvent: (e) => seen.push(e.type), projectOnly: true });
  assert.equal(first.turn.ok, true);
  assert.equal(first.turn.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(first.turn.costUsd, 0.0123, "Claude's own cost is used");
  assert.equal(first.turn.contextTokens, 21005);
  assert.equal(first.turn.handoffId, undefined, "the first turn opens with no handoff");
  assert.ok(first.turn.postHandoffId, "a successful turn leaves a checkpoint");
  assert.ok(!first.reply.includes(SECRET));
  assert.deepEqual([...new Set(seen)], ["session", "tool", "usage", "text", "result"]);
  const id = first.thread.id;

  const second = await runThreadTurn(root, { threadId: id, agent: "claude", prompt: "Also add the client name column" }, { resolveBin, projectOnly: true });
  assert.equal(second.turn.handoffId, undefined, "same agent resumes; no handoff");
  assert.deepEqual(calls()[1].args.slice(-3), ["--resume", "11111111-2222-3333-4444-555555555555", "Also add the client name column"]);

  const third = await runThreadTurn(root, { threadId: id, agent: "codex", prompt: "Write the tests", model: "gpt-6.1-sol" }, { resolveBin, projectOnly: true });
  const codexCall = calls()[2].args;
  assert.ok(!codexCall.includes("resume"), "a switch starts a fresh session");
  assert.match(codexCall.at(-1), /^Resume in codex\./);
  assert.match(codexCall.at(-1), /Task:\nWrite the tests$/);
  assert.equal(third.turn.handoffId, second.turn.postHandoffId);
  assert.ok(third.turn.handoffTokensEst > 0);
  assert.deepEqual(third.turn.tokens, { input: 6000, cacheRead: 18000, cacheWrite: 0, output: 600 });
  assert.ok(Math.abs(third.turn.costUsd - 0.0198) < 1e-9, "Codex turns are priced from tokens");

  const resumed = await runThreadTurn(root, { threadId: id, agent: "codex", prompt: "Cover the empty filter case", model: "gpt-6.1-sol" }, { resolveBin, projectOnly: true });
  assert.deepEqual(calls()[3].args.slice(0, 3), ["exec", "resume", "--json"]);
  assert.deepEqual(resumed.turn.tokens, third.turn.tokens, "a resumed Codex turn counts only its own tokens");
  assert.ok(Math.abs(resumed.turn.costUsd - 0.0198) < 1e-9);

  process.env.FAKE_FAIL = "codex";
  const failed = await runThreadTurn(root, { threadId: id, agent: "codex", prompt: "Fix the flaky one" }, { resolveBin, projectOnly: true });
  assert.equal(failed.turn.ok, false);
  assert.equal(failed.turn.error, "model overloaded");
  assert.equal(failed.turn.postHandoffId, undefined);

  delete process.env.FAKE_FAIL;
  const back = await runThreadTurn(root, { threadId: id, agent: "claude", prompt: "Take it from here" }, { resolveBin, projectOnly: true });
  assert.equal(back.turn.handoffId, resumed.turn.postHandoffId, "after a failed turn the last checkpoint carries over");
  const opening = calls()[5].args.at(-1);
  assert.ok(!calls()[5].args.includes("--resume"), "returning to Claude after Codex starts fresh with the handoff");
  for (const step of ["Cover the empty filter case", "Write the tests", "Also add the client name column"]) {
    assert.ok(opening.includes(step), `the handoff carries the earlier step: ${step}`);
  }
  assert.ok(!opening.includes(SECRET));

  const outcomes = readRouteOutcomes(root, join(root, ".snout"));
  assert.deepEqual(outcomes.map((o) => [o.harness, o.passed]), [["claude", true], ["claude", true], ["codex", true], ["codex", true], ["codex", false], ["claude", true]]);

  const saved = loadThread(join(root, ".snout"), id);
  assert.equal(saved.turns.length, 6);
  assert.equal(saved.title, "Add CSV export to the timesheet view");
  const file = readFileSync(join(root, ".snout", "threads", `${id}.json`), "utf8");
  assert.ok(!file.includes("client name column") && !file.includes("codex done"), "prompts and replies stay in the agents' transcripts");
  const totals = threadTotals(saved);
  assert.deepEqual(totals.agents, ["claude", "codex"]);
  assert.equal(totals.handoffs, 2);
  assert.equal(totals.ok, true);
  assert.deepEqual(listThreads(join(root, ".snout")).map((th) => th.id), [id]);
});

test("unknown thread ids and empty prompts are refused before any agent runs", async (t) => {
  const { root, resolveBin, calls } = fixture(t);
  await assert.rejects(runThreadTurn(root, { threadId: "th_missing12345", agent: "claude", prompt: "x" }, { resolveBin, projectOnly: true }), /No thread/);
  await assert.rejects(runThreadTurn(root, { threadId: "../../x", agent: "claude", prompt: "x" }, { resolveBin, projectOnly: true }), /Invalid thread id/);
  await assert.rejects(runThreadTurn(root, { agent: "claude", prompt: "  " }, { resolveBin, projectOnly: true }), /nonempty/);
  assert.deepEqual(calls(), []);
});

test("a pre-aborted signal cancels runTurn immediately without spawning the agent", async (t) => {
  const { root, resolveBin, calls } = fixture(t);
  const controller = new AbortController();
  controller.abort();
  const res = await runTurn(root, { agent: "claude", prompt: "hello" }, { resolveBin, signal: controller.signal });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 130);
  assert.equal(res.error, "Turn cancelled.");
  assert.deepEqual(calls(), []);
});

test("Workbench preserves the deferred topic without handing off a stop instruction", async t => {
  const { root, resolveBin, calls } = fixture(t);
  const first = await runThreadTurn(root,{agent:"codex",prompt:"Fix billing. Leave refunds for later. Stop here for now."},{resolveBin,projectOnly:true});
  const second = await runThreadTurn(root,{threadId:first.thread.id,agent:"claude",prompt:"Continue."},{resolveBin,projectOnly:true});
  assert.ok(first.turn.ok && second.turn.ok);
  const handoff = calls()[1].args.at(-1);
  assert.match(handoff,/prior session deferred refunds/i);
  assert.doesNotMatch(handoff,/leave refunds for later|stop here for now/i);
});

test("a streamed Codex result is provisional until close, including on cancellation", {timeout: 30000}, async t => {
  const { root, resolveBin, calls } = fixture(t);
  const cli = resolveBin("codex").args[0];
  const gate = join(root, "release-provider");
  const options = { resolveBin, projectOnly: true, rejoin: true };
  const trusted = await runThreadTurn(root, {agent:"claude", prompt:"Decision: Keep integer cents."}, options);
  const threadId = trusted.thread.id;
  const request = { threadId, agent:"codex", prompt:"Check the invoice total." };
  for (const [i, mode] of ["failure", "late-event", "cancel", "success"].entries()) {
    const release = gate + i;
    // The child emits its text and success event, then waits for an explicit
    // release. No assumptions about spawn time or scheduler speed.
    writeFileSync(cli, FAKE + `
      import { existsSync } from "node:fs";
      const until = Date.now() + 10000;
      while (!existsSync(${JSON.stringify(release)})) {
        if (Date.now() >= until) throw Error("Unreleased provider");
        await new Promise(r => setTimeout(r, 10));
      }
      if ("${mode}" === "failure") process.exitCode = 9;
      if ("${mode}" === "late-event") out({type:"turn.failed",error:{message:"late failure"}});
    `);
    const controller = new AbortController();
    let notify, reply;
    const signaled = new Promise(resolve => { notify = resolve; });
    const pending = runThreadTurn(root, request, {...options, signal: controller.signal,
      onEvent(event) {
        if (event.type === "text") reply = event.text;
        if (event.type === "result") notify(true);
      },
    });
    try {
      assert.equal(await Promise.race([signaled, pending.then(() => false)]), true);
      assert.equal(reply, "codex done");
      const stored = loadThread(join(root, ".snout"), threadId);
      assert.ok(stored.pending);
      assert.equal(stored.turns.findLast(turn => turn.ok).postHandoffId, trusted.turn.postHandoffId);
      assert.equal(stored.pending.receipt.postHandoffId, undefined);
      await assert.rejects(runThreadTurn(root, request, options), /already running/);
    } finally {
      if (mode === "cancel") controller.abort();
      else writeFileSync(release, "");
    }
    const done = await pending;
    assert.equal(done.turn.ok, mode === "success");
    assert.equal(Boolean(done.turn.postHandoffId), mode === "success");
    assert.equal(done.turn.handoffId, trusted.turn.postHandoffId);
    assert.equal(done.reply, reply);
    if (mode === "cancel") assert.equal(done.turn.exitCode, 130);
    assert.equal(calls().length, 2 + i);
  }
});

test("an unavailable Codex shell keeps the last trusted checkpoint and does not replay the request", async t => {
  const { root, resolveBin, calls } = fixture(t);
  const seen = [];
  const options = { resolveBin, projectOnly: true, rejoin: true, onCodexItem: item => seen.push(item.type) };
  const first = await runThreadTurn(root, { agent: "claude", prompt: "Check pricing. Decision: Keep integer cents." }, options);
  const threadId = first.thread.id;
  const cli = resolveBin("codex").args[0];
  const normal = readFileSync(cli, "utf8");
  const tool = 'out({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });';
  assert.ok(normal.includes(tool));
  const denied = tool.replace("exit_code: 0", "exit_code: -1");
  const blockedCli = normal.replace(tool, denied).replace(/^  out\(.*type: "file_change".*$/m, "")
    .replace("codex done", "Known unit cents. Live data unavailable.");
  writeFileSync(cli, blockedCli);
  const bad = await runThreadTurn(root, { threadId, agent: "codex", prompt: "Verify the current unit." }, options);
  assert.equal(bad.turn.ok, false);
  assert.equal(bad.turn.postHandoffId, undefined);
  assert.equal(bad.turn.sessionId, undefined);
  assert.equal(bad.turn.handoffId, first.turn.postHandoffId);
  assert.match(bad.turn.error, /Shell unavailable.*Live files are unverified/);
  assert.match(bad.reply, /Known unit cents/);
  assert.equal(calls().length, 2);
  assert.ok(seen.includes("command_execution"));
  writeFileSync(cli, normal);
  const next = await runThreadTurn(root, { threadId, agent: "codex", prompt: "Read access restored. Continue." }, options);
  assert.equal(next.turn.ok, true);
  assert.equal(next.turn.handoffId, first.turn.postHandoffId);
  assert.match(calls()[2].args.at(-1), /Keep integer cents/);
  assert.doesNotMatch(calls()[2].args.at(-1), /Verify the current unit/);
  assert.equal(calls().length, 3);
});

test("an executed command or a normal failed test is distinct from a shell that never launched", async t => {
  for (const exit of [0, 1]) {
    const { root, resolveBin, calls } = fixture(t);
    const cli = resolveBin("codex").args[0];
    const normal = readFileSync(cli, "utf8");
    const command = normal.split("\n").find(s => s.includes('type: "command_execution"'));
    writeFileSync(cli, normal.replace(command, command.replace("exit_code: 0", "exit_code: -1") + "\n" +
      command.replace("exit_code: 0", "exit_code: "+exit)));
    const result = await runThreadTurn(root, {agent:"codex",prompt:"Report the test outcome."}, { resolveBin, projectOnly: true });
    assert.equal(result.turn.ok, true);
    assert.ok(result.turn.postHandoffId);
    assert.equal(calls().length, 1);
  }
});

test("Codex must recover a failed checkpoint read on the same file before advancing", async t => {
  const { root, resolveBin, calls } = fixture(t);
  const dir = join(root, ".snout");
  writeFileSync(join(root, "other.txt"), "unrelated\n");
  const options = { resolveBin, projectOnly: true };
  const first = await runThreadTurn(root, { agent: "claude", prompt: "Verify the live price." }, {
    ...options,
    onEvent(event) {
      if (event.type === "session") writeHandoff(root, dir, {
        sourceHarness: "claude", objective: "Verify the price", changedFiles: ["a.txt"],
      }, { sessionId: event.sessionId });
    },
  });
  const threadId = first.thread.id;
  const cli = resolveBin("codex").args[0];
  const normal = readFileSync(cli, "utf8").replace(/^  out\(.*type: "file_change".*$/m, "");
  const read = (command, exit_code, aggregated_output) =>
    "out(" + JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, exit_code, aggregated_output } }) + ");";
  const partial = read('pwsh.exe -NoProfile -Command "Get-Content -LiteralPath \'a.txt\'; rg absent other.txt"', 1, "x\n");
  const run = async commands => {
    writeFileSync(cli, normal.replace(/^  out\(.*type: "command_execution".*$/m, commands.join("\n")));
    return runThreadTurn(root, { threadId, agent: "codex", prompt: "Read the current price." }, options);
  };
  const failed = await run([
    partial,
    read("Get-Content other.txt", 0, "unrelated"),
    read("echo 'Get-Content a.txt'", 0, "Get-Content a.txt"),
    read("Get-Content a.txt; echo done", 0, "done"),
    read("Get-Content a.txt", 0, ""),
    read("cat a.txt other.txt", 0, "unrelated"),
    read("cat --help a.txt", 0, "Usage"),
  ]);
  assert.equal(failed.turn.ok, false);
  assert.equal(failed.turn.postHandoffId, undefined);
  assert.equal(failed.turn.sessionId, undefined);
  assert.match(failed.turn.error, /checkpoint file read failed/i);
  assert.equal(failed.reply, "codex done");
  assert.equal(calls().length, 2);
  const ranged = await run([
    read('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Content a.txt | Select-Object -First 1"', 1, "partial"),
  ]);
  assert.equal(ranged.turn.ok, false);
  assert.match(ranged.turn.error, /checkpoint file read failed/i);
  const recovered = await run([
    partial,
    read("Get-Content -Raw ./a.txt", 0, "x\n"),
    read("Get-Content other.txt", 1, "denied"),
    read("rg absent a.txt", 1, ""),
    read("npm test", 1, "test failed"),
  ]);
  assert.equal(recovered.turn.handoffId, first.turn.postHandoffId);
  assert.ok(recovered.turn.ok && recovered.turn.postHandoffId);
  assert.equal(calls().length, 4);
});

test("a selected checkpoint file pointer is protected without treating attachments as paths", async t => {
  const { root, resolveBin } = fixture(t);
  const packet = writeHandoff(root, join(root, ".snout"), {
    sourceHarness: "claude", objective: "Check the price", nextPointers: ["Investigated a.txt"],
  });
  const cli = resolveBin("codex").args[0];
  writeFileSync(cli, readFileSync(cli, "utf8").replace('command: "npm test", exit_code: 0',
    'command: "/bin/bash -lc \'cat a.txt\'", exit_code: 1'));
  const options = { resolveBin, projectOnly: true, attachment: "Investigated a.txt" };
  const request = { agent: "codex", prompt: "Check pricing." };
  const result = await runThreadTurn(root, request, {
    ...options, sourceCheckpoint: { handoffId: packet.id, handoffTokensEst: 10 },
  });
  assert.equal(result.turn.ok, false);
  assert.match(result.turn.error, /checkpoint file read failed/i);
  const plain = await runThreadTurn(root, request, options);
  assert.ok(plain.turn.ok && plain.turn.postHandoffId);
});

test("failed Codex reads need the cited lines unless the citation is ambiguous or stale", async t => {
  const { root, resolveBin } = fixture(t);
  const dir = join(root, ".snout"), file = join(root, "a.txt");
  writeFileSync(file, "one\ntwo\nthree\nfour\nfive\nsix\n");
  const cli = resolveBin("codex").args[0];
  const normal = readFileSync(cli, "utf8").replace(/^  out\(.*type: "file_change".*$/m, "");
  const run = async (source, command, success, changed = false, target = "a.txt") => {
    const packet = writeHandoff(root, dir, { sourceHarness: "claude", objective: "Inspect prices.", ...source });
    if (changed) writeFileSync(file, "three\nfour\n");
    const read = (command, exit_code) => "out(" + JSON.stringify({ type: "item.completed",
      item: { type: "command_execution", command, exit_code, aggregated_output: "text\n" } }) + ");";
    const commands = [read("Get-Content " + target, 1), read(command, 0)].join("\n");
    writeFileSync(cli, normal.replace(/^  out\(.*type: "command_execution".*$/m, commands));
    const result = await runThreadTurn(root, {agent:"codex",prompt:"Verify the price."}, {
      resolveBin, projectOnly:true, attachment:"Review source.",
      sourceCheckpoint: { handoffId:packet.id, handoffTokensEst:10 },
    });
    assert.equal(result.turn.ok, success, command);
    assert.equal(Boolean(result.turn.postHandoffId), success);
    if (!success) assert.match(result.turn.error, /checkpoint file read failed/i);
  };
  const pointer = { nextPointers:["Investigated a.txt:3-4"] };
  const finding = { evidence: { verdict:"Verify the price.", locations:["a.txt:3-4"] } };
  const derived = {nextPointers:["Investigated rates.py"]};
  writeFileSync(join(root, "rates.py"), "# heading\n# terms\ndef prices():\n    return 4\n");
  await run(derived, "head -n 1 rates.py", false, false, "rates.py");
  await run(derived, "sed -n '2,4p' rates.py", true, false, "rates.py");
  // Reading the import alone is insufficient even when it's in the suggested window.
  writeFileSync(join(root, "rates.py"), "from rates_db import Quote\n\ndef prices():\n    return Quote()\n");
  await run(derived, "head -n 1 rates.py", false, false, "rates.py");
  await run(derived, "sed -n '1,4p' rates.py", true, false, "rates.py");
  await run(pointer, "Get-Content a.txt -TotalCount 2", false);
  await run(finding, "sed -n '5,6p' a.txt", false);
  await run(pointer, "sed -n '2,3p' a.txt", true);
  await run(finding, "Get-Content a.txt | Select-Object -Skip 3 -First 2", true);
  await run(pointer, "cat a.txt", true);
  await run({ ...finding, nextPointers:["a.txt:5-6"] }, "head -n 2 a.txt", true);
  await run({ ...pointer, changedFiles:["a.txt"] }, "head -n 2 a.txt", true, true);
});

test("native return omits only the receiver's known steps and preserves the saved checkpoint", async t => {
  const { root, resolveBin, calls } = fixture(t);
  const opts = { resolveBin, projectOnly: true, rejoin: true };
  const first = await runThreadTurn(root, { agent: "codex", prompt: "Check billing. Decision: Keep integer cents." }, opts);
  const threadId = first.thread.id;
  await runThreadTurn(root, { threadId, agent: "claude", prompt: "Verify tax rounding." }, opts);
  const last = await runThreadTurn(root, { threadId, agent: "antigravity", prompt: "Review totals. Leave refunds for later." }, opts);
  const file = join(root, ".snout", "handoffs", last.turn.postHandoffId + ".json");
  const stored = readFileSync(file, "utf8");
  assert.match(stored, /codex done/);
  const back = await runThreadTurn(root, { threadId, agent: "codex", prompt: "Continue." }, opts);
  const prompt = calls().at(-1).args.at(-1);
  assert.ok(back.turn.ok && back.turn.rejoined);
  assert.equal(back.turn.sessionId, first.turn.sessionId);
  assert.equal(back.turn.handoffId, last.turn.postHandoffId);
  assert.doesNotMatch(prompt, /codex done/);
  for (const text of ["Keep integer cents.", "deferred refunds", "Verify tax rounding.", "antigravity done"]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.equal(readFileSync(file, "utf8"), stored);
  const saved = JSON.parse(readFileSync(join(root, ".snout", "handoffs", back.turn.postHandoffId + ".json"), "utf8"));
  for (const step of JSON.parse(stored).agentSteps) assert.ok(saved.agentSteps.includes(step));
});

test("legacy receipts and changed prior checkpoints retain the full rejoin context", async t => {
  for (const variant of ["previous", "latest", "changed"]) {
    const { root, resolveBin, calls } = fixture(t);
    const opts = { resolveBin, projectOnly: true, rejoin: true };
    const first = await runThreadTurn(root, { agent: "codex", prompt: "Check billing." }, opts);
    const threadId = first.thread.id;
    await runThreadTurn(root, { threadId, agent: "antigravity", prompt: "Verify totals." }, opts);
    const dir = join(root, ".snout");
    if (variant === "changed") {
      const file = join(dir, "handoffs", first.turn.postHandoffId + ".json");
      const packet = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...packet, objective: "Changed since receipt." }));
    } else {
      const thread = loadThread(dir, threadId);
      delete thread.turns[variant === "previous" ? 0 : 1].checkpointDigest;
      writeFileSync(join(dir, "threads", threadId + ".json"), JSON.stringify(thread));
    }
    const back = await runThreadTurn(root, { threadId, agent: "codex", prompt: "Continue." }, opts);
    assert.equal(back.turn.rejoined, true);
    const prompt = calls().at(-1).args.at(-1);
    assert.match(prompt, /codex done/);
    assert.match(prompt, /antigravity done/);
    assert.doesNotMatch(prompt, /Changed since receipt/);
  }
});

test("a later deferral survives a long Workbench message when returning to the initial agent", async t => {
  const { root, resolveBin, calls } = fixture(t);
  const options = {resolveBin,projectOnly:true,rejoin:true};
  const {thread} = await runThreadTurn(root,{agent:"codex",prompt:"Check billing."},options);
  const threadId = thread.id;
  const follow = "Check the price calculation, quantity, coupons and adjustments against all available invoice examples in the test suite before reporting the outcome. Leave refunds for later.";
  await runThreadTurn(root,{threadId,agent:"claude",prompt:follow},options);
  await runThreadTurn(root,{threadId,agent:"codex",prompt:"Continue."},options);
  const prompt = calls()[2].args.at(-1);
  assert.match(prompt,/prior session deferred refunds/i);
  assert.doesNotMatch(prompt,/leave refunds for later/i);
});

test("cross-agent workbench handoff preserves multi-sentence user decisions and schemas within 600 tokens and strips stop phrasing", async (t) => {
  const { root, resolveBin, calls } = fixture(t);
  const opening = [
    "Billing exports drop trailing cents on split invoices in src/split.js.",
    "Plan: (1) fix splitEvenly in src/split.js so every cent is paid out with extra cents to the first names; (2) add `poolByHours(totalCents, staff)` in src/pool.js where staff is a list of `{ name, hours, role }` and role is \"front\" or \"kitchen\".",
    "Two decisions from the owner for step 2: kitchen hours count half because the kitchen has its own pool; leftover cents go to whoever worked the most hours.",
    "Fix step 1 and run the tests. Stop after step 1.",
  ].join(" ");
  const first = await runThreadTurn(root, { agent: "antigravity", prompt: opening }, { resolveBin, projectOnly: true });
  assert.equal(first.turn.ok, true);
  assert.ok(first.turn.postHandoffId, "antigravity turn writes a checkpoint");

  const second = await runThreadTurn(root, { threadId: first.thread.id, agent: "codex", prompt: "Pick up where we left off." }, { resolveBin, projectOnly: true });
  assert.equal(second.turn.ok, true);
  assert.ok(second.turn.handoffTokensEst > 0 && second.turn.handoffTokensEst <= 600, `handoffTokensEst=${second.turn.handoffTokensEst}`);
  const codexPrompt = calls()[1].args.at(-1);
  assert.match(codexPrompt, /kitchen hours count half/i, "first decision survives compact handoff");
  assert.match(codexPrompt, /whoever worked the most hours/i, "second decision survives compact handoff");
  assert.match(codexPrompt, /poolByHours\(totalCents, staff\)/, "step 2 function signature survives compact handoff");
  assert.match(codexPrompt, /name, hours, role/, "step 2 object schema survives compact handoff");
  assert.doesNotMatch(codexPrompt, /Stop after step 1\./i, "stop phrasing is stripped from handoff");

  // Human-readable Markdown handoff mirror (.snout/HANDOFF.md) is written cleanly with YAML frontmatter and zero SHA clutter
  const md = readFileSync(handoffMarkdownPath(join(root, ".snout")), "utf8");
  assert.match(md, /^---\nid: "ho_/);
  assert.match(md, /# Latest Handoff/);
  assert.match(md, /kitchen hours count half/i);
  assert.doesNotMatch(md, /sha256/i);
  assert.ok(!md.includes(SECRET));

  // Human-readable shared project memory mirror (.snout/MEMORY.md) keeps active shared decisions + file links and excludes private/proposed entries
  const snoutDir = join(root, ".snout");
  const s = storesFor(root, snoutDir, join(root, ".cfg"));
  try {
    addObservation(s, "user:tester", { kind: "decision", scope: "shared", status: "active", via: "manual", text: "Always keep tip payouts in integer cents.", files: ["src/pool.js"] });
    addObservation(s, "user:tester", { kind: "fact", scope: "private", status: "active", via: "manual", text: "Private note should never appear in shared MEMORY.md" });
    addObservation(s, "user:tester", { kind: "decision", scope: "shared", status: "proposed", via: "lesson", text: "Unapproved proposal must stay out of MEMORY.md" });
    const memPath = syncMemoryMarkdown(snoutDir, s);
    assert.equal(memPath, memoryMarkdownPath(snoutDir));
    const memMd = readFileSync(memPath, "utf8");
    assert.match(memMd, /# Project Memory/);
    assert.match(memMd, /Always keep tip payouts in integer cents\. — `src\/pool\.js`/);
    assert.doesNotMatch(memMd, /Private note should never appear/);
    assert.doesNotMatch(memMd, /Unapproved proposal must stay out/);
  } finally {
    closeIndex(s.indexFile);
  }
});

test("codex shell-based edits without file_change events still record a verified work receipt while empty shell runs stay blocked", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snout-codex-shell-edit-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 }));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true }).status, 0);
  assert.equal(spawnSync("git", ["config", "user.name", "Test"], { cwd: root, windowsHide: true }).status, 0);
  assert.equal(spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: root, windowsHide: true }).status, 0);
  writeFileSync(join(root, "app.go"), "package main\nfunc main() {}\n");
  assert.equal(spawnSync("git", ["add", "app.go"], { cwd: root, windowsHide: true }).status, 0);
  assert.equal(spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: root, windowsHide: true }).status, 0);

  const fake = join(root, "..", `codex-shell-edit-${Date.now()}.cjs`);
  t.after(() => rmSync(fake, { force: true }));
  writeFileSync(fake, [
    'const args = process.argv.slice(2);',
    'const prompt = args.at(-1) || "";',
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "11111111-2222-3333-4444-555555555555" }));',
    'if (prompt.includes("edit-via-shell")) {',
    '  require("fs").writeFileSync("app.go", "package main\\nfunc main() { println(1) }\\n");',
    '  console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "pwsh -Command edit", exit_code: 0, aggregated_output: "" } }));',
    '} else {',
    '  console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0, aggregated_output: "" } }));',
    '}',
    'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));',
    'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }));',
  ].join("\n"));
  const resolveBin = (name) => name === "codex" ? { file: process.execPath, args: [fake] } : undefined;

  const empty = await runThreadTurn(root, { agent: "codex", prompt: "noop", write: true }, { resolveBin, projectOnly: true });
  assert.equal(empty.turn.ok, false);
  assert.equal(empty.turn.work?.state, "blocked");

  const edited = await runThreadTurn(root, { agent: "codex", prompt: "edit-via-shell", write: true }, { resolveBin, projectOnly: true });
  assert.equal(edited.turn.ok, true);
  assert.equal(edited.turn.work?.state, "changed");
  assert.deepEqual(edited.turn.work?.patch?.files, ["app.go"]);
});

test("an interrupted switch never lends a provisional provider ID to the manual retry", async t => {
  const {root,resolveBin,calls} = fixture(t);
  const options = {resolveBin,projectOnly:true,rejoin:true};
  const a = await runThreadTurn(root,{agent:"codex",prompt:"Diagnose payment retries"},options);
  const threadId = a.thread.id;
  const request = {threadId,agent:"antigravity",prompt:"Verify the guards"};
  const controller = new AbortController();
  const stopped = await runThreadTurn(root,request,{...options,signal:controller.signal,
    onEvent:e=>{ if (e.type==="session") controller.abort(); }});
  assert.equal(stopped.turn.interrupted,true);
  assert.equal(stopped.turn.ok,false);
  assert.equal(stopped.turn.sessionId,undefined);
  assert.equal(stopped.turn.postHandoffId,undefined);
  const retry = await runThreadTurn(root,request,options);
  assert.equal(retry.turn.handoffId,a.turn.postHandoffId);
  assert.ok(!calls()[2].args.includes("--conversation"));
  assert.match(calls()[2].args.at(-1),/Diagnose payment retries/);
  const failed = await runThreadTurn(root,{threadId,agent:"codex",prompt:"Return"},
    {...options,signal:AbortSignal.abort()});
  assert.equal(failed.turn.ok,false);
  assert.equal(failed.turn.handoffId,retry.turn.postHandoffId);
  const result = await runThreadTurn(root,{threadId,agent:"codex",prompt:"Return"},options);
  assert.equal(result.turn.sessionId,a.turn.sessionId);
  assert.equal(result.turn.rejoined,true);
  assert.equal(result.turn.handoffId,retry.turn.postHandoffId);
  assert.match(calls().at(-1).args.at(-1),/antigravity done/);
});

test("missing, malformed, edited or misattributed checkpoints stop dispatch, including first switches", async t => {
  const {root,resolveBin,calls} = fixture(t);
  const options = {resolveBin,projectOnly:true};
  const a = await runThreadTurn(root,{agent:"codex",prompt:"Keep paid terminal"},options);
  const file = join(root,".snout","handoffs",a.turn.postHandoffId+".json");
  const packet = JSON.parse(readFileSync(file,"utf8"));
  const req = {threadId:a.thread.id,agent:"antigravity",prompt:"Review"};
  assert.match(a.turn.checkpointDigest,/^[a-f0-9]{64}$/);
  for (const changed of [undefined,"{",JSON.stringify({...packet,id:"ho_invalid_id"}),
    JSON.stringify({...packet,sourceHarness:"claude"}),JSON.stringify({...packet,objective:"Start over"})]) {
    if (changed===undefined) rmSync(file); else writeFileSync(file,changed);
    await assert.rejects(runThreadTurn(root,req,options),/checkpoint is unavailable or changed/);
    assert.equal(calls().length,1);
  }
  writeFileSync(file,JSON.stringify(packet));
  assert.equal((await runThreadTurn(root,req,options)).turn.handoffId,packet.id);
});

test("a stopped Snout process leaves a recoverable draft and no automatic dispatch or duplicate request", async t => {
  const {root,resolveBin,calls} = fixture(t);
  const options = {resolveBin,projectOnly:true,rejoin:true};
  const a = await runThreadTurn(root,{agent:"codex",prompt:"Trace checkout"},options);
  const threadId = a.thread.id, dir = join(root,".snout");
  const req = {threadId,agent:"antigravity",prompt:"PRIVATE_REVIEW_REQUEST"};
  const requestId = "recovery-attempt-0001";
  const script = 'import {runThreadTurn} from '+JSON.stringify(new URL("../dist/lib.mjs",import.meta.url).href)+
    '; await runThreadTurn(process.cwd(),'+JSON.stringify(req)+
    ',{requestId:"'+requestId+'",attachment:"PRIVATE_ATTACHMENT",projectOnly:true,onSnapshot(){process.exit(75)}})';
  const crash = spawnSync(process.execPath,["--input-type=module","-e",script],{cwd:root,windowsHide:true,encoding:"utf8"});
  assert.equal(crash.status,75,crash.stderr);
  const raw = readFileSync(join(dir,"threads",threadId+".json"),"utf8");
  assert.doesNotMatch(raw,/PRIVATE_ATTACHMENT|PRIVATE_REVIEW_REQUEST/);
  const saved = loadThread(dir,threadId);
  assert.equal(saved.pending,undefined);
  assert.equal(saved.turns.length,2);
  assert.deepEqual(saved.turns[0],a.turn);
  assert.equal(saved.turns[1].interrupted,true);
  assert.equal(saved.turns[1].handoffId,a.turn.postHandoffId);
  assert.equal(saved.turns[1].postHandoffId,undefined);
  await assert.rejects(runThreadTurn(root,req,{...options,requestId}),/already has a receipt/);
  assert.equal(calls().length,1);
  const retry = await runThreadTurn(root,req,options);
  assert.equal(retry.turn.handoffId,a.turn.postHandoffId);
  assert.equal(retry.thread.turns.length,3);
  assert.equal(calls().length,2);
});

test("an empty Antigravity success keeps the last usable checkpoint and usage without retrying", async t => {
  const {root, resolveBin, calls} = fixture(t);
  const first = await runThreadTurn(root,{agent:"codex",prompt:"Check cart"},{resolveBin,projectOnly:true});
  const threadId=first.thread.id;
  const result={status:"SUCCESS",response:"  ",usage:{input_tokens:120,output_tokens:6}};
  const mock=join(root,"..","empty.cjs");
  writeFileSync(mock,"console.log("+JSON.stringify(JSON.stringify({event:"result",result}))+");");
  const failed=await runThreadTurn(root,{threadId,agent:"antigravity",prompt:"Check my work"},{
    resolveBin:()=>({file:process.execPath,args:[mock]}),projectOnly:true,
  });
  assert.equal(failed.turn.ok,false);
  assert.equal(failed.turn.tokens.output,6);
  assert.equal(failed.turn.postHandoffId,undefined);
  assert.match(failed.turn.error,/no reply/i);
  assert.equal(failed.thread.turns.length,2);
  const retry=await runThreadTurn(root,{threadId,agent:"antigravity",prompt:"Review from memory"},{resolveBin,projectOnly:true});
  assert.equal(retry.turn.handoffId,first.turn.postHandoffId);
  assert.equal(calls().length,2);
});

test("a crashed host waits for the writer and freezes recovery at first open",async t=>{
  const {root,resolveBin,calls}=fixture(t);
  const dir=join(root,".snout"), opts={resolveBin,projectOnly:true};
  const git=(...args)=>spawnSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8"});
  assert.equal(git("add","--","a.txt").status,0);
  const index=git("ls-files","--stage").stdout;
  writeFileSync(join(root,"private-draft.txt"),"local work\n");
  const first=await runThreadTurn(root,{agent:"codex",prompt:"Inspect checkout"},opts);
  const threadId=first.thread.id,file=join(dir,"threads",threadId+".json");
  const req={threadId,agent:"codex",prompt:"Fresh instruction",write:true};
  const script='import {runThreadTurn} from '+JSON.stringify(new URL("../dist/lib.mjs",import.meta.url).href)+
    '; await runThreadTurn(process.cwd(),'+JSON.stringify(req)+
    ',{projectOnly:true,resolveBin:()=>({file:process.execPath,args:["-e","process.exit(0)","--"]}),onSpawn(){process.exit(77)}})';
  const crash=spawnSync(process.execPath,["--input-type=module","-e",script],{cwd:root,windowsHide:true,encoding:"utf8"});
  assert.equal(crash.status,77,crash.stderr);
  const saved=readFileSync(file,"utf8"), pending=JSON.parse(saved);
  const childPid=pending.pending.writerPid;
  assert.ok(childPid);
  assert.doesNotMatch(saved,/private-draft|local work|Fresh instruction/);
  pending.pending.writerPid=process.pid;
  writeFileSync(file,JSON.stringify(pending));
  await assert.rejects(runThreadTurn(root,req,opts),/already running/);
  for (const end=Date.now()+3000; Date.now()<end; ) {
    try { process.kill(childPid,0); } catch { break; }
    await new Promise(r=>setTimeout(r,15));
  }
  writeFileSync(join(root,"a.txt"),"x\npartial\n");
  writeFileSync(file,saved);
  const read=await runThreadTurn(root,{...req,write:false,prompt:"Inspect only"},opts);
  const stopped=read.thread.turns[1];
  assert.equal(stopped.interrupted,true);
  assert.deepEqual(stopped.writeRecovery.patch.files,["a.txt"]);
  assert.equal(stopped.postHandoffId,undefined);
  assert.equal(loadThread(dir,threadId).pending,undefined);
  writeFileSync(join(root,"a.txt"),"later manual change\n");
  await assert.rejects(runThreadTurn(root,req,opts),/changed since/);
  assert.equal(calls().length,2);
  assert.equal(readFileSync(join(root,"private-draft.txt"),"utf8"),"local work\n");
  assert.equal(git("ls-files","--stage").stdout,index);
});

test("a second sender cannot start while the first turn is pending", async t => {
  const {root,resolveBin,calls} = fixture(t);
  const options = {resolveBin,projectOnly:true};
  const a = await runThreadTurn(root,{agent:"codex",prompt:"Find checkout"},options);
  const req = {threadId:a.thread.id,agent:"antigravity",prompt:"Review"};
  const started = runThreadTurn(root,req,options);
  await assert.rejects(runThreadTurn(root,req,options),/already running/);
  assert.equal((await started).turn.ok,true);
  assert.equal(calls().length,2);
});

test("a checkpoint written concurrently by a different session cannot replace this thread's evidence", async t => {
  const {root,resolveBin} = fixture(t);
  const {writeHandoff} = await import("../dist/lib.mjs");
  const dir=join(root,".snout");
  let other;
  const a = await runThreadTurn(root,{agent:"codex",prompt:"Inspect checkout"},{resolveBin,projectOnly:true,
    onEvent:e=>{
      if(e.type==="session") other=writeHandoff(root,dir,{sourceHarness:"codex",objective:"Separate task"},{sessionId:"another-session"});
    }});
  assert.ok(other && a.turn.postHandoffId);
  assert.notEqual(a.turn.postHandoffId,other.id);
  const packet = JSON.parse(readFileSync(join(dir,"handoffs",a.turn.postHandoffId+".json"),"utf8"));
  assert.equal(packet.objective,"Inspect checkout");
});

test("multi-turn handoff preserves opening ticket diagnosis and follow-up review ID without mid-word clipping or pasted code noise", async (t) => {
  const { root } = fixture(t);
  const fake = join(root, "..", `handoff-ids-${Date.now()}.cjs`);
  t.after(() => rmSync(fake, { force: true }));
  const seenPrompts = [];
  const seenLog = join(root, "..", `seen-${Date.now()}.jsonl`);
  t.after(() => rmSync(seenLog, { force: true }));
  writeFileSync(fake, [
    'const [agent, logFile, ...args] = process.argv.slice(2);',
    'const prompt = args.at(-1) || "";',
    'require("fs").appendFileSync(logFile, JSON.stringify({ agent, prompt }) + "\\n");',
    'if (agent === "codex") {',
    '  console.log(JSON.stringify({ type: "thread.started", thread_id: "11111111-2222-3333-4444-555555555555" }));',
    '  const reply = prompt.includes("CLOUD-68")',
    '    ? "Verified CLOUD-68 and LIME-38 guards."',
    '    : "LIME-38: Timeout Pay Timeout Pay Success Timeout. Final Timeout wrongly resets paid state back to retryable.";',
    '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }));',
    '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }));',
    '} else {',
    '  console.log(JSON.stringify({ event: "init", conversation_id: "22222222-2222-3333-4444-555555555555", init: { model: "gemini-4-neon" } }));',
    '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "CLOUD-68 LIME-38 current=retryable expected=paid submissions=2 keys=1" } }));',
    '}',
  ].join("\n"));
  const resolveBin = (name) => name === "codex" || name === "agy"
    ? { file: process.execPath, args: [fake, name === "agy" ? "antigravity" : "codex", seenLog] }
    : undefined;

  const t1 = await runThreadTurn(root, {
    agent: "codex",
    prompt: "Checkout LIME-38. Trace: Timeout Pay Timeout Pay Success Timeout. Identify the risk in the current code. Start your reply with the ticket and trace, then give a brief diagnosis in under 30 words.",
  }, { resolveBin, projectOnly: true });
  const t2 = await runThreadTurn(root, {
    threadId: t1.thread.id,
    agent: "antigravity",
    prompt: [
      "Review CLOUD-68. Verify the diagnosis and return the exact status counts.",
      "No tools, file access, edits or delegation.",
      "Current checkout.cjs:",
      "'use strict';",
      "module.exports = { checkout, pay, timeout, success };",
    ].join("\n"),
  }, { resolveBin, projectOnly: true });
  await runThreadTurn(root, {
    threadId: t1.thread.id,
    agent: "codex",
    prompt: "Continue the original checkout and return both codes.",
  }, { resolveBin, projectOnly: true, rejoin: true });

  for (const line of readFileSync(seenLog, "utf8").trim().split("\n")) seenPrompts.push(JSON.parse(line));
  assert.equal(seenPrompts.length, 3);
  // Turn 2 (reviewer) receives the full turn-1 diagnosis, not just sentence 1
  assert.match(seenPrompts[1].prompt, /LIME-38/);
  assert.match(seenPrompts[1].prompt, /resets paid state back to retryable/);
  // Turn 3 (returning agent) receives clean review ID + verdict with zero mid-word ellipsis or pasted code noise
  assert.match(seenPrompts[2].prompt, /CLOUD-68/);
  assert.match(seenPrompts[2].prompt, /LIME-38/);
  assert.match(seenPrompts[2].prompt, /current=retryable expected=paid/);
  assert.doesNotMatch(seenPrompts[2].prompt, /use strict|module\.exports/);
  assert.doesNotMatch(seenPrompts[2].prompt, /[A-Za-z]…[A-Za-z]/, "no mid-word head…tail slicing in handoff decisions");
  assert.ok(t2.turn.postHandoffId);
});

test("session hooks survive concurrent work and review checkpoints from another session", async t => {
  const {root,resolveBin}=fixture(t), dir=join(root,".snout");
  let threadId, expected;
  for (const review of [false,true]) {
    const result=await runThreadTurn(root,{agent:"codex",prompt:"Check the totals",threadId},{
      projectOnly:true,resolveBin,onEvent(event) {
        if (event.type!=="session") return;
        const input={sourceHarness:"codex",objective:"Verify the checkout total"};
        const hook=writeHandoff(root,dir,input,{sessionId:event.sessionId,review});
        const other=writeHandoff(root,dir,input,{sessionId:"other-session",review});
        // Make the ordering deterministic even on a coarse clock.
        other.createdAt=new Date(Date.parse(hook.createdAt)+1).toISOString();
        writeFileSync(join(dir,"handoffs",other.id+".json"),JSON.stringify(other));
        expected=hook.id;
      }
    });
    assert.ok(expected && result.turn.ok);
    assert.equal(result.turn.postHandoffId,expected);
    assert.equal(expected.endsWith("_review"),review);
    threadId=result.thread.id;
  }
  const unchanged=await runThreadTurn(root,{agent:"codex",prompt:"Continue",threadId},{projectOnly:true,resolveBin});
  assert.ok(unchanged.turn.ok);
  assert.doesNotMatch(unchanged.turn.postHandoffId,/^ho_auto_/);
});

test("a native Claude checkpoint keeps its new edit ahead of dirty Codex work and preserves hook hashes", async t => {
  const {root,resolveBin}=fixture(t), dir=join(root,".snout");
  mkdirSync(join(root,"src"));
  const first=await runThreadTurn(root,{agent:"codex",prompt:"Add the total",write:true},{
    projectOnly:true,resolveBin,onEvent(event) {
      if (event.type==="session") writeFileSync(join(root,"src","b.ts"),"export const total = 5;\n");
    }
  });
  assert.equal(first.turn.ok,true);
  assert.deepEqual(first.turn.work?.patch?.files,["src/b.ts"]);
  const previous=process.platform==="win32" && existsSync(join(root,"SRC","b.ts")) ? "SRC/b.ts" : "src/b.ts";
  let hook;
  const next=await runThreadTurn(root,{threadId:first.thread.id,agent:"claude",prompt:"Add a label",write:true},{
    projectOnly:true,resolveBin,onEvent(event) {
      if (event.type!=="session") return;
      writeFileSync(join(root,"src","z.ts"),'export const label = "Total";\n');
      hook=writeHandoff(root,dir,{sourceHarness:"claude",objective:"Add a label",
        changedFiles:["src/z.ts",previous]},{sessionId:event.sessionId});
      // Changes after the hook must remain detectable when Workbench copies the packet.
      for (const file of hook.changedFiles) writeFileSync(join(root,file.path),"later change\n");
    }
  });
  assert.ok(hook && next.turn.ok);
  assert.deepEqual(hook.changedFiles.map(f=>f.path),["src/z.ts",previous]);
  const saved=JSON.parse(readFileSync(join(dir,"handoffs",next.turn.postHandoffId+".json"),"utf8"));
  assert.deepEqual(saved.changedFiles,hook.changedFiles);
});

test("a desktop pickup keeps the complete threshold when a short result fits beside the opening task", async t => {
  const {root,resolveBin}=fixture(t);
  const prompt="From the reviewed handoff give the desktop pickup code, policy ID, review ID, deferred topic, outcome window and failure threshold. Keep the report read only and preserve the return tag.";
  const reply="The project policy remains local. The latest review is unverified. Pricing stays deferred. The recent outcome window covers ten outcomes per task shape. Escalation requires 2 unrecovered failures at the same tier.";
  const [stub]=resolveBin("codex").args;
  writeFileSync(stub,FAKE.replace("codex done",reply));
  const result=await runThreadTurn(root,{agent:"codex",prompt},{projectOnly:true,resolveBin});
  assert.ok(result.turn.ok);
  const packet=JSON.parse(readFileSync(join(root,".snout","handoffs",result.turn.postHandoffId+".json"),"utf8"));
  assert.equal(packet.objective,prompt);
  assert.equal(packet.agentSteps[0],"codex: "+reply);
});

test("a Workbench desktop checkpoint survives the same session's next Stop hook", async t => {
  const {root,resolveBin}=fixture(t), dir=join(root,".snout");
  const result=await runThreadTurn(root,{agent:"codex",prompt:"Check the totals"},{
    projectOnly:true,resolveBin,requestId:"desktop-review",onEvent(event) {
      if (event.type==="session") writeHandoff(root,dir,{sourceHarness:"codex",objective:"Verify the checkout total"},{sessionId:event.sessionId});
    }
  });
  const {sessionId,postHandoffId}=result.turn;
  assert.ok(result.turn.ok && sessionId);
  assert.match(postHandoffId,/^ho_\d{14}_[a-f0-9]{6}$/);
  writeHandoff(root,dir,{sourceHarness:"codex",objective:"Next turn"},{sessionId});
  const saved=JSON.parse(readFileSync(join(dir,"handoffs",postHandoffId+".json"),"utf8"));
  assert.equal(saved.objective,"Verify the checkout total");
});

test("a hook at the expected path must still match the agent, session and turn", async t => {
  const {root,resolveBin}=fixture(t), dir=join(root,".snout");
  for (const overrides of [{sourceHarness:"claude"},{sessionId:"wrong"},{createdAt:"2099-01-01T00:00:00.000Z"}]) {
    let written=false;
    const result=await runThreadTurn(root,{agent:"codex",prompt:"Inspect totals"},{
      projectOnly:true,resolveBin,onEvent(event) {
        if (event.type!=="session") return;
        const hook=writeHandoff(root,dir,{sourceHarness:"codex",objective:"Ignore me"},{sessionId:event.sessionId});
        writeFileSync(join(dir,"handoffs",hook.id+".json"),JSON.stringify({...hook,...overrides}));
        written=true;
      }
    });
    assert.ok(written && result.turn.ok);
    assert.doesNotMatch(result.turn.postHandoffId,/^ho_auto_/);
  }
});
