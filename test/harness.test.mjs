import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildTurnInvocation, listThreads, loadThread, parseClaudeLine, parseCodexLine, parseAntigravityLine, writeHandoff, readRouteOutcomes, runThreadTurn, runTurn, threadTotals } from "../dist/lib.mjs";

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
  const usage = { input_tokens: 2673, cache_read_tokens: 11360, output_tokens: 220 };
  out({ event: "init", conversation_id: "cccccccc-2222-3333-4444-555555555555" });
  for (const [step_index, state, text_delta] of [[1,"ACTIVE","hello "],[2,"ACTIVE","second "],[1,"DONE","world"],[2,"DONE","block"]])
    out({ event: "step_update", step_update: { step_index, state, text_delta, step_type: "agent_response", ...(state === "DONE" ? {usage} : {}) } });
  out({ event: "result", result: { status: "SUCCESS", response: "duplicate", usage } });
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
    ["codex", "exec", "resume", "--json", "-m", "gpt-6.1-sol", id, "fix it"]);
  assert.throws(() => buildTurnInvocation({ agent: "claude", prompt: "--dangerously-skip-permissions" }, resolveBin), /dash/);
  assert.throws(() => buildTurnInvocation({ agent: "codex", prompt: "x", resume: "--last" }, resolveBin), /session id/);
  assert.throws(() => buildTurnInvocation({ agent: "codex", prompt: "x", model: "a b" }, resolveBin), /model/);
  assert.throws(() => buildTurnInvocation({ agent: "gemini", prompt: "x" }, resolveBin), /claude, codex or antigravity/);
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
  assert.ok(failed.turn.postHandoffId, "failed turns leave their error for the next agent");

  delete process.env.FAKE_FAIL;
  const back = await runThreadTurn(root, { threadId: id, agent: "claude", prompt: "Take it from here" }, { resolveBin, projectOnly: true });
  assert.equal(back.turn.handoffId, failed.turn.postHandoffId, "after a failed turn its error checkpoint carries over");
  const opening = calls()[5].args.at(-1);
  assert.ok(!calls()[5].args.includes("--resume"), "returning to Claude after Codex starts fresh with the handoff");
  for (const step of ["Fix the flaky one", "Cover the empty filter case", "Write the tests"]) {
    assert.ok(opening.includes(step), `the handoff carries the earlier step: ${step}`);
  }
  assert.ok(!opening.includes(SECRET));
  assert.ok(opening.includes("model overloaded"), "the next agent sees the failed turn error");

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
test("Antigravity parses verified events, usage and bounded scrubbed tool details", () => {
  const parse = (o) => parseAntigravityLine(JSON.stringify(o));
  assert.deepEqual(parse({event:"init",conversation_id:"cccccccc-2222-3333-4444-555555555555"}), [{type:"session",sessionId:"cccccccc-2222-3333-4444-555555555555"}]);
  const step = {step_type:"tool",tool_name:"read_file",tool_info:{parameters:{Path:SECRET+"\n"+"x".repeat(200)}}};
  assert.deepEqual(parse({event:"step_update",step_update:{...step,state:"DONE"}}), []);
  const tool = parse({event:"step_update",step_update:{...step,state:"ACTIVE"}})[0];
  assert.equal(tool.name,"read_file"); assert.ok(tool.detail.length <= 160); assert.ok(!tool.detail.includes(SECRET));
  const usage = {input_tokens:2673,cache_read_tokens:11360,output_tokens:220};
  assert.deepEqual(parse({event:"step_update",step_update:{step_type:"agent_response",state:"DONE",usage}}), [{type:"usage",tokens:{input:2673,cacheRead:11360,cacheWrite:0,output:220},contextTokens:14033}]);
  assert.equal(parse({event:"result",result:{status:"FAILED",error:SECRET}})[0].ok,false);
  assert.ok(!parse({event:"result",result:{status:"FAILED",error:SECRET}})[0].error.includes(SECRET));
  for (const junk of ["not json","[]","null"]) assert.deepEqual(parseAntigravityLine(junk),[]);
});

test("Antigravity invocation preserves -p adjacency, omits plan mode and resolves agy first", () => {
  const names=[]; const resolve=(name)=>{names.push(name);return {file:process.execPath,args:[]}};
  const request={agent:"antigravity",prompt:"hello",model:"gemini-4-neon-low"};
  assert.deepEqual(buildTurnInvocation(request,resolve).args,["--output-format","stream-json","--model","gemini-4-neon-low","-p","hello"]);
  assert.deepEqual(names,["agy"]);
  assert.deepEqual(buildTurnInvocation({...request,write:true,resume:"abcdefgh-1234"},resolve).args,["--output-format","stream-json","--model","gemini-4-neon-low","--mode","accept-edits","--resume","abcdefgh-1234","-p","hello"]);
  assert.ok(buildTurnInvocation(request,n=>n === "antigravity" ? {file:process.execPath,args:[]} : undefined));
});

test("Antigravity buffers interleaved deltas per step and all agent pairs switch with checkpoints", async (t) => {
  const {root,resolveBin,calls}=fixture(t), events=[];
  const summary=await runTurn(root,{agent:"antigravity",prompt:"hello"},{resolveBin,onEvent:e=>events.push(e)});
  assert.equal(summary.ok,true); assert.deepEqual(events.filter(e=>e.type==="text").map(e=>e.text),["hello world","second block"]);
  assert.equal(summary.contextTokens,14033); assert.equal(summary.tokens.input,2673);
  for (const from of ["claude","codex","antigravity"]) for (const to of ["claude","codex","antigravity"]) {
    const first=await runThreadTurn(root,{agent:from,prompt:"Keep the constraints"},{resolveBin,projectOnly:true});
    const next=await runThreadTurn(root,{threadId:first.thread.id,agent:to,prompt:"Continue"},{resolveBin,projectOnly:true});
    assert.equal(next.turn.ok,true);
    if(from===to) assert.ok(calls().at(-1).args.includes(from==="codex" ? "resume" : "--resume"));
    else { assert.equal(next.turn.handoffId,first.turn.postHandoffId); assert.ok(next.turn.handoffTokensEst>0); }
  }
  const controller=new AbortController();controller.abort();
  assert.equal((await runTurn(root,{agent:"antigravity",prompt:"x"},{signal:controller.signal,resolveBin:()=>{throw Error("must not resolve")}})).exitCode,130);
});

test("a new thread picks the exact checkpoint, preserves constraints and refuses invalid pickup", async(t)=>{
  const {root,resolveBin,calls}=fixture(t), snout=join(root,".snout");
  const packet=writeHandoff(root,snout,{sourceHarness:"antigravity",sourceModel:"gemini-4-neon-high",objective:"Exact selected objective",hardConstraints:["Never change the schema"],decisions:["Use compact state"],changedFiles:["a.txt"],testStatus:{command:"npm test",result:"one failing test",passed:false}});
  writeHandoff(root,snout,{objective:"Wrong latest checkpoint"});
  writeFileSync(join(root,"a.txt"),"drift\n");
  const result=await runThreadTurn(root,{agent:"claude",prompt:"Pick up",handoffId:packet.id},{resolveBin,projectOnly:true});
  assert.equal(result.turn.handoffId,packet.id); assert.ok(result.turn.handoffTokensEst>0);
  const prompt=calls().at(-1).args.at(-1);
  for(const value of ["Exact selected objective","Never change the schema","one failing test","modified"]) assert.ok(prompt.includes(value),value);
  const next=JSON.parse(readFileSync(join(snout,"handoffs",result.turn.postHandoffId+".json"),"utf8"));
  assert.deepEqual(next.hardConstraints,packet.hardConstraints); assert.deepEqual(next.testStatus,packet.testStatus);
  for(const handoffId of ["../escape","ho_missing123"]) await assert.rejects(runThreadTurn(root,{agent:"codex",prompt:"x",handoffId},{resolveBin,projectOnly:true}),/handoff/);
  await assert.rejects(runThreadTurn(root,{agent:"codex",prompt:"x",handoffId:packet.id,threadId:result.thread.id},{resolveBin,projectOnly:true}),/combined/);
});
