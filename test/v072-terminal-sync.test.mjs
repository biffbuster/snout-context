import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { utimesSync, appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { closeDocIndex, parseAntigravityUsage, writeHandoff, startUiServer } from "../dist/lib.mjs";

const claudeSlug = (dir) => resolve(dir).replace(/[^A-Za-z0-9]/g, "-");

const FAKE_AGENT = String.raw`
const [agent, ...args] = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (agent === "claude") {
  out({ type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555", model: "claude-haiku-5-5" });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Handled on Claude to preserve Codex quota." }] } });
  out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 } });
} else {
  out({ type: "thread.started", thread_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
  out({ type: "item.completed", item: { type: "agent_message", text: "Continued from terminal: " + (args.at(-1) || "").slice(0, 120) } });
  out({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 40 } });
}
`;

function fixture(t, { withClaude = false, withNeon = false } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snout-term-sync-"));
  const root = join(base, "repo"), other = join(base, "other-repo"), config = join(base, "cfg");
  const termRoots = { claude: join(base, "claude"), codex: join(base, "codex"), antigravity: join(base, "agy") };
  for (const d of [root, other, config, termRoots.claude, termRoots.codex, termRoots.antigravity]) mkdirSync(d, { recursive: true });
  spawnSync("git", ["init", "-q", root], { windowsHide: true });
  writeFileSync(join(root, "app.ts"), "export const ok = true;\n");
  const fake = join(base, "fake-agent.cjs");
  writeFileSync(fake, FAKE_AGENT);
  let ui;
  t.after(async () => {
    if (ui?.server.listening) await new Promise((done) => ui.server.close(done));
    closeDocIndex(root, config);
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const start = async () => {
    ui = await startUiServer(root, {
      port: 0,
      configDir: config,
      spendRoots: { claude: termRoots.claude, codex: termRoots.codex },
      terminalRoots: termRoots,
      resolveSendBin: (name) => name === "agy" && withNeon ? { file: process.execPath, args: [join(base,"neon.cjs")] } : (name === "codex" || (withClaude && name === "claude") ? { file: process.execPath, args: [fake, name] } : undefined),
    });
    const html = await (await fetch(ui.url + "/")).text();
    const token = /name="snout-token" content="([a-f0-9]{48})"/.exec(html)[1];
    const headers = { "X-Snout-Token": token, "Content-Type": "application/json" };
    return {
      ui, token, headers,
      get: async (path) => (await fetch(ui.url + "/api/" + path, { headers })).json(),
      raw: (path, opts = {}) => fetch(ui.url + "/api/" + path, { headers, ...opts }),
    };
  };
  return { base, root, other, termRoots, start };
}

test("terminal sync discovers Claude, Codex, and Antigravity sessions scoped to the project, scrubs secrets, and counts Antigravity spend", async (t) => {
  const f = fixture(t);
  const now = new Date().toISOString();

  // 1. Claude Code session in project
  const claudeDir = join(f.termRoots.claude, claudeSlug(f.root));
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "s1.jsonl"), [
    { type: "user", timestamp: now, message: { role: "user", content: "Inspect retry bug in app.ts (ignore sk-secret1234567890abcdef)" } },
    { type: "assistant", timestamp: now, message: { model: "claude-sonnet-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50 },
      content: [{ type: "tool_use", name: "Read", input: { file_path: join(f.root, "app.ts") } }, { type: "text", text: "Found retry issue in app.ts." }] } },
  ].map(JSON.stringify).join("\n") + "\n");

  // 2. Codex CLI session in project + unrelated session in other repo
  const codexDay = join(f.termRoots.codex, "2026", "12", "17");
  mkdirSync(codexDay, { recursive: true });
  writeFileSync(join(codexDay, "rollout-match.jsonl"), [
    { type: "session_meta", timestamp: now, payload: { cwd: f.root } },
    { type: "turn_context", timestamp: now, payload: { cwd: f.root, model: "gpt-6-astra" } },
    { type: "response_item", timestamp: now, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix timeout handling in app.ts" }] } },
    { type: "response_item", timestamp: now, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Patched timeout state guard." }] } },
  ].map(JSON.stringify).join("\n") + "\n");
  writeFileSync(join(codexDay, "rollout-other.jsonl"), [
    { type: "session_meta", timestamp: now, payload: { cwd: f.other } },
    { type: "response_item", timestamp: now, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Secret unrelated repo task" }] } },
  ].map(JSON.stringify).join("\n") + "\n");

  // 3. Antigravity CLI session referencing project
  const agyDir = join(f.termRoots.antigravity, "conv-1", ".system_generated", "logs");
  mkdirSync(agyDir, { recursive: true });
  const agyFile = join(agyDir, "transcript.jsonl");
  writeFileSync(agyFile, [
    { type: "USER_INPUT", created_at: now, content: `<USER_REQUEST>Review ${f.root} app.ts</USER_REQUEST>` },
    { type: "PLANNER_RESPONSE", created_at: now, model: "gemini-4-neon-medium", input_tokens: 9000, cache_read_tokens: 1000, output_tokens: 450,
      tool_calls: Array.from({ length: 75 }, () => ({ name: "read_file", args: { Path: join(f.root, "app.ts") } })),
      content: "Verified app.ts export is clean." },
  ].map(JSON.stringify).join("\n") + "\n");

  const s = await f.start();
  const { sessions } = await s.get("terminal/sessions");
  assert.equal(sessions.length, 3);
  assert.deepEqual(new Set(sessions.map((x) => x.agent)), new Set(["claude", "codex", "antigravity"]));
  const rawJson = JSON.stringify(sessions);
  assert.doesNotMatch(rawJson, /sk-secret1234567890abcdef/, "secrets scrubbed");
  assert.doesNotMatch(rawJson, /Secret unrelated repo task/, "unrelated repo excluded");
  assert.doesNotMatch(rawJson, new RegExp(f.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "absolute local path never leaked");

  // Antigravity terminal tokens appear in /api/overview spend.byClient
  const ov = await s.get("overview");
  assert.ok(ov.spend.byClient.some((c) => c.key === "antigravity" && c.tokens >= 10450), "antigravity CLI usage counted in overview");

  // Real-time stream receives snapshot and live update when transcript appends
  const agySummary = sessions.find((x) => x.agent === "antigravity");
  const controller = new AbortController();
  const res = await s.raw("terminal/live?key=" + encodeURIComponent(agySummary.key), { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buf = "";
  const readLine = async () => {
    while (!buf.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Stream ended early");
      buf += decoder.decode(value, { stream: true });
    }
    const at = buf.indexOf("\n");
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    return JSON.parse(line);
  };
  const first = await readLine();
  assert.equal(first.type, "snapshot");
  assert.ok(first.session.events.some((e) => e.text.includes("Verified app.ts export is clean.")));
  assert.ok(first.session.events.some(e => e.role === "user" && e.text.includes("Review")));
  assert.ok(first.session.events.length <= 60);

  // Append a new live terminal reply and verify real-time update arrives
  appendFileSync(agyFile, JSON.stringify({
    type: "PLANNER_RESPONSE", created_at: new Date().toISOString(), model: "gemini-4-neon-medium",
    input_tokens: 500, cache_read_tokens: 0, output_tokens: 60, content: "Live terminal follow-up confirmed.",
  }) + "\n");
  const update = await readLine();
  assert.equal(update.type, "update");
  assert.ok(update.session.events.some((e) => e.text.includes("Live terminal follow-up confirmed.")));
  controller.abort();

  // One-click "Continue in Snout" attaches terminal brief cleanly on a new thread
  assert.equal((await s.raw("threads/turn", { method: "POST", body: JSON.stringify({ prompt: "Bad key", agent: "codex", terminalKey: "../etc" }) })).status, 400);
  const turnRes = await s.raw("threads/turn", { method: "POST", body: JSON.stringify({ prompt: "Implement follow-up", agent: "codex", terminalKey: agySummary.key }) });
  assert.equal(turnRes.status, 200);
  const turnLines = (await turnRes.text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(turnLines.at(-1).turn.ok, true);
  assert.ok(turnLines.some((l) => l.event?.text?.includes("Continued from terminal")));
});

test("native Neon requires a project checkpoint, idle status and matching provider identity", async t => {
  const id="77777777-2222-3333-4444-555555555555";
  const f=fixture(t,{withNeon:true});
  const neon=join(f.base,"neon.cjs");
  const script = (state,reported) => writeFileSync(neon,`
    const args=process.argv.slice(2);
    if (args[0]==="conversations") {
      console.log("ID  SIZE  MODIFIED  STATUS  TITLE");
      console.log("${id}  1 MB  2026-12-17 10:12  ${state}  Private title");
    } else {
      if(!args.includes("--conversation") || args[args.indexOf("--conversation")+1]!=="${id}" ||
          args[args.indexOf("--mode")+1]!=="plan") process.exit(2);
      console.log(JSON.stringify({event:"init",conversation_id:"${reported}",init:{model:"test"}}));
      console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"Only the requested session"}}));
    }`);
  const dir=join(f.termRoots.antigravity,id,".system_generated","logs");
  mkdirSync(dir,{recursive:true});
  const file=join(dir,"transcript.jsonl");
  writeFileSync(file,JSON.stringify({type:"USER_INPUT",content:"Check "+f.root})+"\n");
  utimesSync(file,1,1);
  const s=await f.start();
  const [entry]=(await s.get("terminal/sessions")).sessions;
  const view=async()=> (await s.get("terminal/session?key="+entry.key)).session;
  assert.equal((await view()).canResume,false,"a path mention alone never authorizes a join");
  writeHandoff(f.root,join(f.root,".snout"),{objective:"Check receipts",sourceHarness:"antigravity"},{sessionId:id});
  const session=await view();
  assert.ok(session.canResume);
  const send=()=>s.raw("threads/turn",{method:"POST",body:JSON.stringify({prompt:"Review next steps",agent:"antigravity",
    terminalKey:entry.key,resumeOriginal:true,terminalVersion:session.version})});
  script("active",id);
  assert.equal((await send()).status,409);
  script("idle","77777777-2222-3333-4444-555555555556");
  const wrong=await (await send()).text();
  assert.doesNotMatch(wrong,/Only the requested session/);
  assert.match(wrong,/did not confirm/);
  script("idle",id);
  const response=await send();
  assert.equal(response.status,200);
  const result=JSON.parse((await response.text()).trim().split("\n").at(-1));
  assert.ok(result.turn.ok && result.turn.rejoined);
  assert.equal(result.turn.sessionId,id);
  // Print-mode transcripts may omit cwd. A matching saved turn still belongs in this checkout.
  writeFileSync(file,JSON.stringify({type:"USER_INPUT",content:
    "Resume in antigravity. Use the following project checkpoint as evidence.\nSnout Handoff v2\n\nTask:\nCheck receipts"})+"\n");
  const foreign=join(f.termRoots.antigravity,id.replace("7777","9999"),".system_generated","logs");
  mkdirSync(foreign,{recursive:true});
  writeFileSync(join(foreign,"transcript.jsonl"),JSON.stringify({type:"USER_INPUT",content:"Check receipts"})+"\n");
  const linked=await view();
  assert.equal(linked.linkedThread,result.thread.id);
  assert.equal(linked.title,"Check receipts");
  assert.doesNotMatch(linked.handoffBrief,/Snout Handoff/);
  assert.deepEqual((await s.get("terminal/sessions")).sessions.map(t=>t.key),[entry.key]);
});

test("opening a long session recovers the request across a large tool result and many replies", async (t) => {
  const f = fixture(t);
  const message = (role, text) => ({ type: "response_item", payload: { type: "message", role, content: [{ text }] } });
  writeFileSync(join(f.termRoots.codex, "long.jsonl"), [
    { type: "session_meta", payload: { cwd: f.root } },
    message("user", "Check cents before launch " + f.root),
    { type: "response_item", payload: { type: "function_call_output", output: "x".repeat(1500000) } },
    ...Array.from({ length: 80 }, (_, i) => message("assistant", "Checking " + i)),
  ].map(JSON.stringify).join("\n") + "\n");
  const s = await f.start();
  const { sessions } = await s.get("terminal/sessions");
  const { session } = await s.get("terminal/session?key=" + sessions[0].key);
  assert.equal(session.events.length, 60);
  assert.equal(session.events[0].role, "user");
  assert.match(session.handoffBrief, /Check cents before launch/);
  assert.ok(!session.handoffBrief.includes(f.root));
  assert.equal(session.events.at(-1).text, "Checking 79");
});

test("readProviderQuotas reads local Codex limits, resets expired windows, and auto-routes away from low-quota providers", async (t) => {
  const f = fixture(t, { withClaude: true });
  const nowSec = Math.floor(Date.now() / 1000);
  const codexDay = join(f.termRoots.codex, "2026", "12", "18");
  mkdirSync(codexDay, { recursive: true });
  writeFileSync(join(codexDay, "rollout-quota.jsonl"), [
    { type: "session_meta", timestamp: new Date().toISOString(), payload: { cwd: f.other } },
    {
      type: "event_msg",
      timestamp: new Date().toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "plus",
          primary: { used_percent: 90, window_minutes: 300, resets_at: nowSec - 60 },
          secondary: { used_percent: 88, window_minutes: 10080, resets_at: nowSec + 86400 },
        },
      },
    },
  ].map(JSON.stringify).join("\n") + "\n");

  const s = await f.start();
  const ov = await s.get("overview");
  assert.equal(ov.quotas.codex.planType, "plus");
  assert.equal(ov.quotas.codex.primary.remainingPct, 100, "expired 5h window resets to 100%");
  assert.equal(ov.quotas.codex.primary.resetPassed, true);
  assert.equal(ov.quotas.codex.secondary.remainingPct, 12, "active weekly window reports 12% remaining");

  // Start on Codex so routeInProject would prefer Codex, then Auto-route preserves Codex reserve by shifting to Claude
  const firstRes = await s.raw("threads/turn", { method: "POST", body: JSON.stringify({ prompt: "Inspect app.ts", agent: "codex" }) });
  const firstDone = (await firstRes.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  const res = await s.raw("threads/turn", { method: "POST", body: JSON.stringify({ prompt: "Implement a small fix in app.ts", agent: "auto", threadId: firstDone.thread.id }) });
  assert.equal(res.status, 200);
  const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "route");
  assert.equal(lines[0].agent, "claude");
  assert.match(lines[0].quotaReason || "", /Codex 7d limit is at 12% left/);
  assert.equal(lines.at(-1).turn.ok, true);
});

test("terminal sync reads Antigravity Desktop + CLI brain dirs, Codex archived sessions, and parses agy usage quotas", async (t) => {
  const f = fixture(t);
  const agyDesktopDir = join(f.root, "..", "agy-desktop");
  const codexArchiveDir = join(f.root, "..", "codex-archived");
  const now = new Date().toISOString();

  // Desktop Antigravity app transcript in separate brain root
  const deskConv = join(agyDesktopDir, "desk-2222", ".system_generated", "logs");
  mkdirSync(deskConv, { recursive: true });
  writeFileSync(join(deskConv, "transcript.jsonl"), [
    { type: "USER_INPUT", created_at: now, content: `<USER_REQUEST>\nAudit ${f.root}\\app.ts in desktop app\n</USER_REQUEST>` },
    { type: "PLANNER_RESPONSE", created_at: now, model: "gemini-4-neon-high", input_tokens: 4000, cache_read_tokens: 1000, output_tokens: 200, content: "Desktop audit ready." },
  ].map(JSON.stringify).join("\n") + "\n");

  // Archived Codex Desktop session in archived_sessions root
  mkdirSync(codexArchiveDir, { recursive: true });
  writeFileSync(join(codexArchiveDir, "rollout-archived.jsonl"), [
    { type: "session_meta", timestamp: now, payload: { cwd: f.root } },
    { type: "turn_context", timestamp: now, payload: { cwd: f.root, model: "gpt-6.1-sol" } },
    { type: "response_item", timestamp: now, payload: { type: "message", role: "user", content: [{ text: "Archived Codex Desktop task" }] } },
    { type: "response_item", timestamp: now, payload: { type: "message", role: "assistant", content: [{ text: "Archived Codex reply." }] } },
  ].map(JSON.stringify).join("\n") + "\n");

  f.termRoots.antigravity = [f.termRoots.antigravity, agyDesktopDir];
  f.termRoots.codex = [f.termRoots.codex, codexArchiveDir];
  const s = await f.start();
  const list = await s.get("terminal/sessions");
  assert.ok(list.sessions.some((x) => x.agent === "antigravity" && x.title.includes("desktop app")), "discovers Antigravity Desktop App transcript");
  assert.ok(list.sessions.some((x) => x.agent === "codex" && x.title.includes("Archived Codex Desktop")), "discovers archived Codex Desktop transcript");

  const ov = await s.get("overview");
  assert.ok(ov.spend.byClient.some((c) => c.key === "antigravity" && c.tokens >= 5200), "counts Antigravity Desktop App spend");

  // Parse live `agy usage` TSV output cleanly
  const sampleUsage = [
    "Gemini Models\tWeekly Limit Remaining\t23%\t2099-12-22T01:57:14Z",
    "Gemini Models\tFive Hour Limit Remaining\t95%\t2099-12-21T01:49:56Z",
    "Claude and GPT models\tWeekly Limit Remaining\t44%\t2099-12-25T23:42:04Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
  ].join("\n");
  const parsed = parseAntigravityUsage(sampleUsage, Date.parse("2026-12-20T15:00:00Z"));
  assert.equal(parsed.agent, "antigravity");
  assert.equal(parsed.primary.remainingPct, 95);
  assert.equal(parsed.secondary.remainingPct, 23);
  assert.equal(parsed.extraWindows.length, 2);
  assert.equal(parsed.extraWindows[0].label, "Claude/GPT Weekly");
  assert.equal(parsed.extraWindows[0].window.remainingPct, 44);
});
