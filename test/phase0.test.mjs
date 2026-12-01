// Phase 0 regression tests: pricing/replay math, security boundaries, mode/hook invariants, and retrieval fixes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveFiles,
  bm25Search,
  CARD_KIND,
  codexRequests,
  compactionWhatIf,
  COMPACTION_COSTS,
  historyTerms,
  indexEnabled,
  indexFileFor,
  renderReport,
  renderStatusline,
  shareMemory,
  summarizeSpend,
  testCommand,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const today = new Date().toISOString().slice(0, 10);

test("P0.1: summarizeSpend honors configDir prices.json overrides, and codexRequests keeps turn-local model on fallback", () => {
  const cfgDir = mkdtempSync(join(tmpdir(), "snout-p0-cfg-"));
  writeFileSync(join(cfgDir, "prices.json"), JSON.stringify({
    "custom-model-x": { input: 12, cacheWrite5m: 15, cacheWrite1h: 24, cacheRead: 1.2, output: 60 },
  }));
  const s = summarizeSpend([{
    day: today, client: "claude", model: "custom-model-x", requests: 1,
    input: 1000, cacheWrite: 0, cacheRead: 0, output: 100, costUsd: 0.018,
  }], "", new Date(), cfgDir);
  assert.equal(s.inputRate, 12, "user prices.json override must feed inputRate");

  const rollout = [
    { type: "session_meta", payload: { cwd: "/repo" } },
    { type: "turn_context", payload: { model: "gpt-6-sol" } },
    { type: "event_msg", timestamp: `${today}T01:00:00Z`, payload: { type: "token_count", info: { total_token_usage: { total_tokens: 100 }, last_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20 } } } },
    { type: "turn_context", payload: { model: "gpt-6.1-sol" } },
    { type: "event_msg", timestamp: `${today}T01:01:00Z`, payload: { type: "token_count", info: { total_token_usage: { total_tokens: 250 }, last_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 } } } },
  ].map((o) => JSON.stringify(o)).join("\n");
  const { reqs } = codexRequests(rollout);
  assert.deepEqual(reqs.map((r) => r.model), ["gpt-6-sol", "gpt-6.1-sol"]);
});

test("P0.1: statusline excludes overridden/reversal rows and never labels advise as saved; report prints no ~~", () => {
  const row = (over = {}) => ({
    ts: "t", session: "s", turn: 1, tool: "Read", path: "a.lock", tier: 0, rule: "lockfile",
    value: 0, confidence: 1, decision: "deny", mode: "enforce", reason: "r",
    bytes: 1000, tokensAvoidedEst: 400, tokensReadEst: 0, jevInputTokens: 0,
    latencyMs: 5, model: null, reversedByUser: false, ...over,
  });
  const rows = [
    row({ path: "a.lock", decision: "deny", tokensAvoidedEst: 400 }),
    row({ path: "b.lock", decision: "ask", tokensAvoidedEst: 600 }),
    row({ path: "b.lock", rule: "reversal", value: 3, decision: "allow", tokensAvoidedEst: 0, reversedByUser: true }),
  ];
  assert.match(renderStatusline(rows, "advise"), /flagged/, "advise must say flagged, not saved");
  assert.doesNotMatch(renderStatusline(rows, "advise"), /saved/);
  assert.match(renderStatusline(rows, "enforce"), /40% withheld · ~400 tok/, "enforce subtracts overridden b.lock");
  const rep = renderReport(rows, [], "enforce", { gateInstalled: true });
  assert.doesNotMatch(rep, /~~/, "report must not double-prefix tilde");
});

test("P0.1: compactionWhatIf keeps final streamed output_tokens (not first chunk) and uses Sonnet 5.5 0.05x cacheRead", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-p0-replay-"));
  const file = join(dir, "streamed.jsonl");
  const lines = [
    // First streamed chunk has 2 output tokens; final chunk has 1000 output tokens.
    { type: "assistant", requestId: "r1", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 10_000, output_tokens: 2 } } },
    { type: "assistant", requestId: "r1", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 10_000, output_tokens: 1000 } } },
  ];
  writeFileSync(file, lines.map((o) => JSON.stringify(o)).join("\n") + "\n");
  const res = compactionWhatIf(file, Infinity, COMPACTION_COSTS.usual);
  // Expected relative cost: 100*1 + 10000*0.05 + 1000*5 = 100 + 500 + 5000 = 5600
  assert.equal(res.baseCost, 5600);
});

test("P0.2: symlink containment blocks outside targets and secret aliases in snout_read and archiveFiles", () => {
  const outer = mkdtempSync(join(tmpdir(), "snout-p0-outer-"));
  const root = mkdtempSync(join(tmpdir(), "snout-p0-proj-"));
  writeFileSync(join(outer, "secret-outside.txt"), "OUTSIDE_SECRET=1\n");
  writeFileSync(join(root, ".env"), "API_KEY=topsecret\n");
  let linked = true;
  try {
    symlinkSync(join(outer, "secret-outside.txt"), join(root, "escape.txt"));
    symlinkSync(join(root, ".env"), join(root, "notes.txt"));
  } catch {
    linked = false; // Windows without symlink privileges
  }
  if (!linked) return;

  assert.throws(() => archiveFiles(root, ["escape.txt"]), /not a file/);

  const reqs = [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "snout_read", arguments: { path: "escape.txt" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "snout_read", arguments: { path: "notes.txt" } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = spawnSync(process.execPath, [CLI, "mcp", root], { input: reqs, encoding: "utf8", timeout: 15_000 });
  assert.equal(r.status, 0, r.stderr);
  const replies = Object.fromEntries(r.stdout.trim().split("\n").map((l) => JSON.parse(l)).map((x) => [x.id, x]));
  assert.equal(replies[1].result.isError, true);
  assert.match(replies[1].result.content[0].text, /inside the project/);
  assert.equal(replies[2].result.isError, true);
  assert.match(replies[2].result.content[0].text, /secret/);
});

test("P0.3: concise output is NOT clobbered when SessionStart also emits memoryHint", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-p0-concise-"));
  mkdirSync(join(dir, ".snout"), { recursive: true });
  writeFileSync(join(dir, ".snout", "config.json"), JSON.stringify({ mode: "observe", output: "concise" }));
  const transcript = join(dir, "s1.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "Fix the payment retry loop." } }) + "\n");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, SNOUT_CONFIG_DIR: join(dir, "cfg"), SNOUT_IMPORT: "off" };
  spawnSync(process.execPath, [CLI, "stop"], { cwd: dir, input: JSON.stringify({ session_id: "s1", cwd: dir, transcript_path: transcript }), encoding: "utf8", env });
  const out = JSON.parse(spawnSync(process.execPath, [CLI, "session-start"], { cwd: dir, input: JSON.stringify({ session_id: "s2", cwd: dir, source: "startup" }), encoding: "utf8", env }).stdout);
  const ctx = out.hookSpecificOutput?.additionalContext ?? "";
  assert.match(ctx, /be concise/, "CONCISE_INSTRUCTION must be preserved");
  assert.match(ctx, /earlier session is on record/, "memoryHint must also be preserved");
});

test("P0.3: advise mode does not rewrite squeeze/MCP output or block repeat Reads; MCP repeat keeps object shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-p0-advise-"));
  mkdirSync(join(dir, ".snout"), { recursive: true });
  writeFileSync(join(dir, "src.ts"), "export const x = 1;\n".repeat(400));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, SNOUT_CONFIG_DIR: join(dir, "cfg"), SNOUT_IMPORT: "off" };

  // In advise mode: squeeze and MCP trim stay silent, and repeat Read is not rewritten.
  writeFileSync(join(dir, ".snout", "config.json"), JSON.stringify({ mode: "advise" }));
  const tap = Array.from({ length: 300 }, (_, i) => `ok ${i + 1} - case ${i} passes`).join("\n") + "\n# tests 300\n# pass 300\n# fail 0\n";
  const sqOut = spawnSync(process.execPath, [CLI, "squeeze"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "s1", cwd: dir, tool_name: "Bash", tool_use_id: "b1", tool_input: { command: "node --test" }, tool_response: { stdout: tap, stderr: "" } }),
  }).stdout.trim();
  assert.deepEqual(sqOut ? JSON.parse(sqOut) : {}, {}, "advise mode must not rewrite Bash output");

  // Record a read, then repeat it in advise mode: must not rewrite.
  spawnSync(process.execPath, [CLI, "post-tool"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "s1", cwd: dir, tool_name: "Read", tool_use_id: "r1", tool_input: { file_path: join(dir, "src.ts") }, tool_response: { file: { numLines: 400 } } }),
  });
  const repOut = spawnSync(process.execPath, [CLI, "pre-tool"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "s1", cwd: dir, tool_name: "Read", tool_use_id: "r2", tool_input: { file_path: join(dir, "src.ts"), offset: 1, limit: 100 } }),
  }).stdout.trim();
  assert.deepEqual(repOut ? JSON.parse(repOut) : {}, {}, "advise mode must not rewrite repeat Read");

  // In enforce mode: MCP repeat output preserves { content: [...] } wrapper object shape.
  writeFileSync(join(dir, ".snout", "config.json"), JSON.stringify({ mode: "enforce" }));
  const payload = { content: [{ type: "text", text: "item ".repeat(300) }], isError: false };
  spawnSync(process.execPath, [CLI, "squeeze"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "s2", cwd: dir, tool_name: "mcp__demo__list", tool_use_id: "m1", tool_input: {}, tool_response: payload }),
  });
  const m2 = JSON.parse(spawnSync(process.execPath, [CLI, "squeeze"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "s2", cwd: dir, tool_name: "mcp__demo__list", tool_use_id: "m2", tool_input: {}, tool_response: payload }),
  }).stdout);
  assert.equal(typeof m2.hookSpecificOutput?.updatedToolOutput, "object");
  assert.equal(Array.isArray(m2.hookSpecificOutput?.updatedToolOutput), false, "must preserve object wrapper");
  assert.equal(m2.hookSpecificOutput?.updatedToolOutput?.isError, false);
  assert.ok(Array.isArray(m2.hookSpecificOutput?.updatedToolOutput?.content));
});

test("P0.3: SessionStart with source=compact clears repeat-read state so post-compaction reads are not blocked", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-p0-compact-reads-"));
  mkdirSync(join(dir, ".snout"), { recursive: true });
  writeFileSync(join(dir, ".snout", "config.json"), JSON.stringify({ mode: "enforce" }));
  writeFileSync(join(dir, "src.ts"), "export const x = 1;\n".repeat(400));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, SNOUT_CONFIG_DIR: join(dir, "cfg"), SNOUT_IMPORT: "off" };
  spawnSync(process.execPath, [CLI, "post-tool"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "c1", cwd: dir, tool_name: "Read", tool_use_id: "r1", tool_input: { file_path: join(dir, "src.ts") }, tool_response: { file: { numLines: 400 } } }),
  });
  // Before compact: narrower repeat window is caught and rewritten to limit: 1.
  const before = JSON.parse(spawnSync(process.execPath, [CLI, "pre-tool"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "c1", cwd: dir, tool_name: "Read", tool_use_id: "r2", tool_input: { file_path: join(dir, "src.ts"), offset: 1, limit: 50 } }),
  }).stdout);
  assert.equal(before.hookSpecificOutput?.updatedInput?.limit, 1, "repeat read caught before compaction");
  spawnSync(process.execPath, [CLI, "session-start"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "c1", cwd: dir, source: "compact" }),
  });
  // After compact: same read must pass through untouched.
  const after = spawnSync(process.execPath, [CLI, "pre-tool"], {
    cwd: dir, encoding: "utf8", env,
    input: JSON.stringify({ session_id: "c1", cwd: dir, tool_name: "Read", tool_use_id: "r3", tool_input: { file_path: join(dir, "src.ts"), offset: 1, limit: 50 } }),
  }).stdout.trim();
  assert.equal(after, "", "reads must be cleared on compact SessionStart");
});

test("P1: SQLite bm25Search ranks matches scoped to dir", (t) => {
  if (!indexEnabled()) return t.skip("node:sqlite requires Node >= 22.13");
  const dir = mkdtempSync(join(tmpdir(), "snout-p1-bm25-"));
  const cardsA = join(dir, "a");
  const cardsB = join(dir, "b");
  mkdirSync(cardsA, { recursive: true });
  mkdirSync(cardsB, { recursive: true });
  const card = (id, task) => ({ v: 1, id, session: id, agent: "claude", started: "2026-11-01T00:00:00Z", updated: "2026-11-01T00:00:00Z", task, changed: [], rules: [], commits: [] });
  writeFileSync(join(cardsA, "c1.json"), JSON.stringify(card("c1", "Fix invoice tax rounding in billing")));
  writeFileSync(join(cardsA, "c2.json"), JSON.stringify(card("c2", "Fix invoice tax invoice rounding invoice")));
  writeFileSync(join(cardsB, "c3.json"), JSON.stringify(card("c3", "invoice tax rounding in another repo")));
  const idx = indexFileFor(join(dir, "cfg"), dir);
  const hits = bm25Search(idx, cardsA, CARD_KIND, ["invoice", "rounding"], 5);
  assert.ok(Array.isArray(hits) && hits.length === 2, "must scope strictly to dir A");
  assert.ok(hits.every((h) => h.record.id !== "c3"));
  assert.ok(hits[0].rank <= hits[1].rank, "SQLite bm25 orders strongest match first");
});

test("P0.4: historyTerms keeps engineering terms and digit-leading tokens; NOT_RUNNER is case-insensitive; shareMemory gitignore regex works", () => {
  const t = historyTerms("fix 404 test error in 1a2b3c4 with 2fa");
  assert.ok(t.includes("fix"));
  assert.ok(t.includes("404"));
  assert.ok(t.includes("test"));
  assert.ok(t.includes("error"));
  assert.ok(t.includes("1a2b3c4"));
  assert.ok(t.includes("2fa"));

  assert.equal(testCommand("Select-String pytest src/app.ts", "/repo"), undefined, "case-insensitive PowerShell NOT_RUNNER");
  assert.equal(testCommand("Get-Content vitest.config.ts", "/repo"), undefined);

  const dir = mkdtempSync(join(tmpdir(), "snout-p0-share-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), "xsnouts\n.snout/   \n");
  const res = shareMemory(dir, join(dir, ".snout"));
  assert.equal(res.ok, true, res.reason);
  const gi = readFileSync(join(dir, ".gitignore"), "utf8");
  assert.match(gi, /^xsnouts$/m, "unrelated entry xsnouts must remain untouched");
  assert.match(gi, /^!\.snout\/memory\/$/m, ".snout/ with trailing spaces must be updated");
});
