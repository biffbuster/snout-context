import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { closeDocIndex, estimateTokens, searchDocSections, writeHandoff } from "../dist/lib.mjs";
import { codexPlanEntries, grade, install, observations } from "../eval/case-study.mjs";

const cli = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const ask = "Pick up where the earlier session left off.";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "snout-cpst-test-"));
  const root = join(dir, "project");
  const snout = join(root, ".snout");
  mkdirSync(snout, { recursive: true });
  const put = (path, text) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const json = (path, value) => put(path, JSON.stringify(value));
  const config = (extra = {}) => json(".snout/config.json", { mode: "observe", fastHooks: false, memoryNotes: false, ...extra });
  const run = (args, msg) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: "utf8", input: JSON.stringify(msg) + "\n", timeout: 20_000,
      env: { ...process.env, SNOUT_IMPORT: "off", SNOUT_CONFIG_DIR: join(dir, "snout"),
        CLAUDE_CONFIG_DIR: join(dir, "claude"), CODEX_HOME: join(dir, "codex") },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout || "{}");
  };
  const prompt = (agent, session, prompt) => {
    const args = agent === "codex" ? ["hook", "codex", "UserPromptSubmit"] : ["prompt-submit"];
    return run(args, { cwd: root, session_id: session, hook_event_name: "UserPromptSubmit", prompt })
      .hookSpecificOutput?.additionalContext ?? "";
  };
  config();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { root, snout, put, json, config, run, prompt };
}

test("the full MCP catalog is at least 50% smaller with the same contracts", (t) => {
  const { root, run } = fixture(t);
  const names = ["snout_read", "snout_memory_index", "snout_memory_search", "snout_memory_fetch",
    "snout_memory_propose", "snout_memory_save", "snout_classify", "snout_audit_context",
    "snout_code_search", "snout_doc_search", "snout_context_query", "snout_handoff_write", "snout_handoff_read"];
  const req = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const tools = run(["mcp", root, "--tools", names.join(",")], req).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), names);
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= Math.floor(10167 / 2));
  const contracts = JSON.stringify(tools, (name, value) => name === "description" ? undefined : value);
  // Fingerprint of the exact published contracts at the merge base (descriptions omitted).
  assert.equal(createHash("sha256").update(contracts).digest("hex"),
    "00669ca14850817da63061c0aef8f4d0b954159ae7b231f283754fc700ded550");
  assert.deepEqual(run(["mcp", root], req).result.tools.map((tool) => tool.name),
    [names[0], ...names.slice(2, 8)]);
});

for (const agent of ["claude", "codex"]) {
  test(`${agent} delivers one bounded first-prompt handoff with stable prefix and live drift`, (t) => {
    const { root, snout, put, prompt } = fixture(t);
    const path = "src/limits.mjs";
    put(path, "export const limit = 12;\n");
    writeHandoff(root, snout, {
      objective: "Finish checking the dispatch limits.",
      sourceHarness: agent === "codex" ? "claude" : "codex",
      hardConstraints: ["Keep the public API intact."],
      openTasks: ["Read the configured cutoff."],
      triedAndFailed: ["A hardcoded limit failed the remote test."],
      changedFiles: [path],
      decisions: [{ text: "Use the live cutoff.", files: [path] }],
    }, { sessionId: "source" });
    assert.equal(prompt(agent, "unrelated", "Explain the date parser before you finish."), "");
    assert.equal(prompt(agent, "source", ask), "");
    const before = prompt(agent, "receiver", ask);
    assert.match(before, /^Snout memory: where the last session.*Snout Handoff v2/);
    assert.match(before, /Keep the public API intact\./);
    assert.match(before, /A hardcoded limit failed the remote test\./);
    assert.equal(prompt(agent, "receiver", ask), "");
    put(path, "export const limit = 14;\n");
    const after = prompt(agent, "after-drift", "Fix the cutoff in src/limits.mjs.");
    assert.ok(after.startsWith(before + "\n- Drift warning:"));
    assert.match(after, /src\/limits\.mjs \[modified since handoff\]/);
    assert.ok(estimateTokens(Buffer.byteLength(after), "x.md") <= 600);
    assert.ok(after.length <= 1550);
  });
}

test("a newer legacy card wins and ineligible packets stay silent", (t) => {
  const { root, snout, put, json, config, prompt } = fixture(t);
  put("src/billing.mjs", "export const retry = 3;\n");
  const git = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const old = writeHandoff(root, snout, { objective: "Expired state", branch: "main", openTasks: ["Earlier task"] });
  json(`.snout/handoffs/${old.id}.json`, { ...old, createdAt: new Date(Date.now() - 8 * 86400_000).toISOString() });
  writeHandoff(root, snout, { objective: "Other-branch work", branch: "other", openTasks: ["Other branch task"] });
  assert.equal(prompt("claude", "first", ask), "");
  const packet = writeHandoff(root, snout, { objective: "Older handoff", branch: "main", openTasks: ["Earlier handoff task"] });
  json(`.snout/handoffs/${packet.id}.json`, { ...packet, createdAt: new Date(Date.now() - 60_000).toISOString() });
  const now = new Date().toISOString();
  json(".snout/memory/legacy.json", { v: 1, id: "legacy", session: "legacy", agent: "claude", branch: "main",
    changed: ["src/billing.mjs"], open: ["Finish billing tests"], rules: [], commits: [], started: now, updated: now, task: "Finish billing changes" });
  const fallback = prompt("claude", "fallback", ask);
  assert.match(fallback, /^Snout memory: where the last session/);
  assert.match(fallback, /Finish billing tests/);
  config({ memoryBudget: 0 });
  assert.equal(prompt("claude", "no-budget", ask), "");
});

test("the grader accepts a cited span containing the answer", (t) => {
  const { root, put, json } = fixture(t);
  const lines = Array.from({ length: 200 }, () => "Review operations evidence.");
  lines[174] = "## Export deadline";
  lines[175] = "Complete the request within 72 hours.";
  put("docs/runbook.md", lines.join("\n") + "\n");
  const task = { fixture: {}, expected: { value: "72" } };
  const check = (source, expected) => {
    json("answer.json", { value: "72", source });
    assert.equal(grade(root, task), expected, source);
  };
  check("docs/runbook.md:175-176", true);
  check("docs/runbook.md:176", true);
  check("docs/runbook.md:152-176", true);
  check("docs/runbook.md:151-176", false);
  check("docs/runbook.md:175", false);
  check("docs/runbook.md:175-201", false);
  check("docs/runbook.md:176-175", false);
  check("docs/archive.md:176", false);
});

test("the Codex case study approves only the five exposed fixture tools", (t) => {
  const { root } = fixture(t);
  const { mcpFile } = install(root, root, process.env, "codex", "snout-full");
  const tools = ["snout_read", "snout_code_search", "snout_doc_search", "snout_context_query", "snout_handoff_read"];
  const config = readFileSync(join(root, ".codex", "config.toml"), "utf8");
  const [server, ...toolConfig] = config.trimEnd().split("\n\n");
  assert.match(server, /\nrequired = true$/);
  assert.doesNotMatch(server, /approval_mode/);
  assert.deepEqual(toolConfig, tools.map((tool) => `[mcp_servers.snout.tools.${tool}]\napproval_mode = "approve"`));
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.snout.args.slice(-2), ["--tools", tools.join(",")]);
});

test("the Codex hooks arm keeps the hooks and skill with an empty MCP registry", (t) => {
  const hooks = fixture(t);
  const full = fixture(t);
  const { mcpFile } = install(hooks.root, hooks.root, process.env, "codex", "snout-hooks");
  install(full.root, full.root, process.env, "codex", "snout-full");
  assert.equal(readFileSync(join(hooks.root, ".codex", "config.toml"), "utf8"), "[mcp_servers]\n");
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")), { mcpServers: {} });
  for (const path of [".codex/hooks.json", ".agents/skills/snout-memory/SKILL.md"]) {
    const installed = readFileSync(join(hooks.root, path), "utf8");
    assert.ok(installed.length > 0);
    assert.equal(installed, readFileSync(join(full.root, path), "utf8"));
  }
  assert.throws(() => install(hooks.root, hooks.root, process.env, "claude", "snout-hooks"), /only for Codex/);
});

test("Codex plan reconciles and prices each request below the long-context tier", async (t) => {
  const { root, put } = fixture(t);
  const threadId = "00000000-0000-4000-8000-000000000123";
  const turnId = "fixture-turn";
  const model = "gpt-6.2-sol";
  const timestamp = "2026-11-01T12:00:00.000Z";
  const usage = [
    { input_tokens: 150000, cached_input_tokens: 100000, cache_write_input_tokens: 0, output_tokens: 1001, reasoning_output_tokens: 400, total_tokens: 151001 },
    { input_tokens: 140000, cached_input_tokens: 130000, cache_write_input_tokens: 0, output_tokens: 751, reasoning_output_tokens: 301, total_tokens: 140751 },
  ];
  const total = Object.fromEntries(Object.keys(usage[0]).map((key) => [key, usage[0][key] + usage[1][key]]));
  const encode = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const event = (type, payload) => ({ timestamp, type, payload });
  const rollout = [
    event("session_meta", { id: threadId, cwd: root }),
    event("turn_context", { turn_id: turnId, model }),
    ...usage.map((receipt, index) => event("token_usage_record", {
      thread_id: threadId, turn_id: turnId, response_id: `fixture-response-${index}`,
      usage: receipt, turn_token_usage: index === 0 ? receipt : total,
    })),
    event("event_msg", { type: "task_complete", turn_id: turnId }),
  ];
  const home = join(root, "codex-home");
  const emit = (turn) => put("events.jsonl", encode([{ type: "thread.started", thread_id: threadId }, turn]));
  const completed = { type: "turn.completed", usage: total };
  const entries = () => codexPlanEntries(emit(completed), home, { waitMs: 0 });
  const relativeRollout = `codex-home/sessions/2026/11/01/rollout-2026-11-01T12-00-00-${threadId}.jsonl`;
  await assert.rejects(entries, /Missing matching Codex rollout/);
  put(relativeRollout, encode(rollout.slice(0, -1)));
  await assert.rejects(entries, /rollout did not finish/);
  put(relativeRollout, encode(rollout));
  const priced = await entries();
  assert.equal(priced.error, undefined);
  assert.deepEqual(priced.entries.map((entry) => [entry.model, entry.input, entry.cacheRead, entry.output, entry.reasoning]),
    [[model, 50000, 100000, 601, 400], [model, 10000, 130000, 450, 301]]);
  assert.ok(Math.abs(priced.entries.reduce((sum, entry) => sum + entry.costUsd, 0) - 0.16052) < 1e-12);
  const modelMismatch = await codexPlanEntries(emit(completed), home, { waitMs: 0, expectedModel: "gpt-6.1-sol" });
  assert.deepEqual(modelMismatch.entries, priced.entries);
  assert.match(modelMismatch.error, /model differs from the requested model/);

  const mismatch = { ...completed, usage: { ...total, cached_input_tokens: total.cached_input_tokens - 1 } };
  await assert.rejects(codexPlanEntries(emit(mismatch), home, { waitMs: 0 }), /usage mismatch for cached_input_tokens/);
  put(relativeRollout, encode([...rollout.slice(0, -1), event("event_msg", { type: "turn_aborted", turn_id: turnId })]));
  const failed = await codexPlanEntries(emit({ type: "turn.failed" }), home, { waitMs: 0 });
  assert.deepEqual(failed.entries, priced.entries);
  assert.match(failed.error, /did not emit turn.completed/);

  const legacy = usage.map((last, i) => event("event_msg", { type: "token_count",
    info: { last_token_usage: last, total_token_usage: i === 0 ? last : total } }));
  put(relativeRollout, encode([...rollout.slice(0, 2), legacy[0], ...legacy, rollout.at(-1)]));
  assert.deepEqual(await entries(), priced);

  put(relativeRollout.replace("/01/", "/02/"), encode(rollout));
  await assert.rejects(entries, /Ambiguous matching Codex rollout/);
});

test("trial telemetry counts only Snout MCP calls within the total", (t) => {
  const { put } = fixture(t);
  const log = (rows) => put("events.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const claude = log([{ type: "assistant", message: { content: [
    { id: "a", type: "tool_use", name: "mcp__snout__snout_doc_search" },
    { id: "a", type: "tool_use", name: "mcp__snout__snout_doc_search" },
    { id: "b", type: "tool_use", name: "Read" },
  ] } }]);
  assert.deepEqual(observations("claude", claude), { toolCalls: 2, snoutToolCalls: 1 });
});

test("Codex counts Snout outcomes and reports an approval-policy denial as a trial error", (t) => {
  const { put } = fixture(t);
  const log = (rows) => put("events.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const tool = { id: "item_3", type: "mcp_tool_call", server: "snout", tool: "snout_doc_search",
    arguments: { query: "lunar relay calibration identifier", limit: 1 } };
  const started = { type: "item.started", item: { ...tool, result: null, error: null, status: "in_progress" } };
  const complete = (fields) => ({ type: "item.completed", item: { ...tool, ...fields } });
  const found = complete({ result: { content: [{ type: "text", text: "VIOLET-SATURN-3817" }] },
    error: null, status: "completed" });
  const message = "MCP tool call requires approval, but approval policy is never";
  const denied = { result: null, error: { message }, status: "failed" };
  const other = complete({ ...denied, id: "item_4", server: "other", tool: "search" });
  const failed = complete({ ...denied, id: "item_5", error: { message: "Search timed out" } });
  const counts = { toolCalls: 3, snoutToolCalls: 2, snoutToolSuccesses: 1, snoutToolFailures: 1 };
  assert.deepEqual(observations("codex", log([started, found, found, other, failed])), counts);
  assert.deepEqual(observations("codex", log([started, found, other, failed, complete({ ...denied, id: "item_6" })])),
    { ...counts, toolCalls: 4, snoutToolCalls: 3, snoutToolFailures: 2, error: message });
});

test("doc search handles plurals, 75% quorum fallback, child-section preference, and silence", (t) => {
  const { root, put } = fixture(t);
  const cfg = join(dirname(root), "snout-doc-cfg");
  put("docs/billing-policy.md", [
    "# finance operational guide",
    "General finance operations overview.",
    "",
    "## Refund approval",
    "Refunds above 450 dollars require written Finance approval.",
  ].join("\n") + "\n");
  put("docs/compliance-eu.md", [
    "# privacy operational guide",
    "General privacy operations overview.",
    "",
    "## Customer export deadlines",
    "European customer exports must be completed within 72 hours.",
  ].join("\n") + "\n");

  const checkAll = (label) => {
    const plural = searchDocSections(root, "customer export deadline hours", { configDir: cfg });
    assert.equal(plural[0]?.path, "docs/compliance-eu.md", `${label}: plural path`);
    assert.deepEqual([plural[0]?.startLine, plural[0]?.endLine], [4, 5], `${label}: plural range`);

    const quorum = searchDocSections(root, "refund approval threshold dollars", { configDir: cfg });
    assert.equal(quorum[0]?.path, "docs/billing-policy.md", `${label}: quorum path`);
    assert.deepEqual([quorum[0]?.startLine, quorum[0]?.endLine], [4, 5], `${label}: quorum range`);

    const child = searchDocSections(root, "written Finance approval refunds", { configDir: cfg });
    assert.equal(child[0]?.path, "docs/billing-policy.md", `${label}: child path`);
    assert.deepEqual([child[0]?.startLine, child[0]?.endLine], [4, 5], `${label}: child beats H1 parent`);

    assert.equal(searchDocSections(root, "refund approval Zorbinia", { configDir: cfg }).length, 0, `${label}: unknown entity`);
    assert.equal(searchDocSections(root, "refund approval orbital greenhouse target", { configDir: cfg }).length, 0, `${label}: weak match`);
  };

  try {
    checkAll("fts");
    const prev = process.env.SNOUT_INDEX;
    process.env.SNOUT_INDEX = "off";
    try {
      checkAll("fallback");
    } finally {
      if (prev === undefined) delete process.env.SNOUT_INDEX;
      else process.env.SNOUT_INDEX = prev;
    }
  } finally {
    closeDocIndex(root, cfg);
  }
});
