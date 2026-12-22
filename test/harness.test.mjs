import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  assert.throws(() => buildTurnInvocation({ agent: "gemini", prompt: "x" }, resolveBin), /Choose Claude, Codex, or Antigravity/);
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
