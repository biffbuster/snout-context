import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { estimateTokens, writeHandoff } from "../dist/lib.mjs";
import { grade, observations } from "../eval/case-study.mjs";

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

test("trial telemetry counts only Snout MCP calls within the total", (t) => {
  const { put } = fixture(t);
  const log = (rows) => put("events.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const claude = log([{ type: "assistant", message: { content: [
    { id: "a", type: "tool_use", name: "mcp__snout__snout_doc_search" },
    { id: "a", type: "tool_use", name: "mcp__snout__snout_doc_search" },
    { id: "b", type: "tool_use", name: "Read" },
  ] } }]);
  assert.deepEqual(observations("claude", claude), { toolCalls: 2, snoutToolCalls: 1 });
  const codex = log([
    { type: "item.completed", item: { id: "a", type: "mcp_tool_call", server: "snout" } },
    { type: "item.completed", item: { id: "b", type: "mcp_tool_call", server: "other" } },
  ]);
  assert.deepEqual(observations("codex", codex), { toolCalls: 2, snoutToolCalls: 1 });
});
