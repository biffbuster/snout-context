// Compacting earlier (`snout compact`) and the facts given back after each compaction (afterCompaction).
// On its 1M-context models Claude Code compacts at about 967K tokens; replays of long real sessions
// (2026-11-18) put compacting at 300k near a quarter lower cost, if the agent keeps what it knew. The
// note is that part: in the long-session run of 2026-10-09 the agent forgot how tests ran after compacting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterCompaction, claudeSlug, clearCompactPoint, compactPoint, parseCompactAt, setCompactPoint } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

const facts = (over = {}) => ({ rules: [], slow: [], missing: [], changed: [], todos: [], ...over });

test("the note keeps the exact facts a summary paraphrases, and the session's own stop", () => {
  const text = afterCompaction(facts({
    goal: "Fix the rounding bug in app/price.py. Stop after the first failing case is fixed.",
    request: "Now check the tax path too.",
    rules: ["Never edit tests/fixtures.", "Run only tests/test_price.py, the full suite takes 20 minutes."],
    test: { command: "python -m pytest tests/test_price.py", result: "1 failed, 3 passed" },
    error: { line: "AssertionError: 10.0 != 10.01", command: "python -m pytest tests/test_price.py" },
    changed: ["app/price.py", "app/tax.py"],
    todos: ["Handle negative prices"],
  }), { session: "s-1" });
  assert.match(text, /exact facts from this session before the compaction/);
  assert.match(text, /The task, as first asked: "Fix the rounding bug in app\/price\.py\. Stop after the first failing case is fixed\."/, "the same session's stop still applies, so it stays");
  assert.match(text, /Latest request: "Now check the tax path too\."/);
  assert.match(text, /- "Never edit tests\/fixtures\."/);
  assert.match(text, /Tests run here with: `python -m pytest tests\/test_price\.py` \(last result: 1 failed, 3 passed\)/);
  assert.match(text, /Unresolved: AssertionError: 10\.0 != 10\.01/);
  assert.match(text, /Files changed this session, newest first: app\/price\.py, app\/tax\.py/);
  assert.match(text, /To-dos still open: "Handle negative prices"/);
  assert.match(text, /snout_memory_fetch session:s-1$/);
});

test("the note is empty when the transcript holds only the request, which the summary already has", () => {
  assert.equal(afterCompaction(facts({ goal: "Explain the build." })), "");
  assert.equal(afterCompaction(facts()), "");
});

test("the note stays under its cap, and what the next step needs is cut last", () => {
  const long = "word ".repeat(400);
  const text = afterCompaction(facts({
    goal: long,
    request: `Then ${long}`,
    rules: Array.from({ length: 12 }, (_, i) => `Always keep rule ${i} ${"x".repeat(200)}`),
    test: { command: "npm test", result: "2 failed" },
    error: { line: "TypeError: boom", command: "npm test" },
    changed: Array.from({ length: 30 }, (_, i) => `src/file${i}.ts`),
    missing: [{ name: "jq", evidence: "jq: command not found" }],
    slow: ["npm run e2e"],
  }), { session: "s-2" });
  assert.ok(text.length <= 2400, `${text.length} chars`);
  assert.match(text, /Tests run here with: `npm test`/);
  assert.match(text, /Unresolved: TypeError: boom/);
  assert.match(text, /rule 11/, "the newest instructions are kept");
  assert.doesNotMatch(text, /rule 3 /, "only the last eight instructions");
  assert.match(text, /snout_memory_fetch session:s-2$/);
});

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snout-compact-")));
  const cfg = mkdtempSync(join(tmpdir(), "snout-compact-cfg-"));
  const home = mkdtempSync(join(tmpdir(), "snout-compact-claude-"));
  const codex = mkdtempSync(join(tmpdir(), "snout-compact-codex-"));
  spawnSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, ".snout"));
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "app", "price.py"), "x = 1\n");
  const env = { ...process.env, SNOUT_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: home, CODEX_HOME: codex, CLAUDE_PROJECT_DIR: root, SNOUT_MODE: "observe", SNOUT_IMPORT: "off" };
  delete env.CI;
  delete env.SNOUT_TOKEN;
  delete env.SNOUT_MEMORY_COMPACT;
  delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const cli = (args, input, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", input: input === undefined ? "" : JSON.stringify({ cwd: root, ...input }), env: { ...env, ...extra } });
  const run = (args, input, extra) => {
    const r = cli(args, input, extra);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
  /** A Claude Code session that edited a file and ran the tests, then compacted. */
  const transcript = (session) => {
    const dir = join(home, "projects", claudeSlug(root));
    mkdirSync(dir, { recursive: true });
    const t = join(dir, `${session}.jsonl`);
    const rows = [
      { type: "user", cwd: root, timestamp: new Date().toISOString(), message: { content: "Fix the rounding bug in app/price.py. Never edit tests/fixtures." } },
      { type: "assistant", cwd: root, message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: join(root, "app", "price.py") } }] } },
      { type: "user", cwd: root, message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] } },
      { type: "assistant", cwd: root, message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "python -m pytest tests/test_price.py" } }] } },
      { type: "user", cwd: root, message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "FAILED tests/test_price.py::test_round - AssertionError\n1 failed, 3 passed in 0.12s" }] } },
      { type: "system", subtype: "compact_boundary", cwd: root, content: "Conversation compacted" },
    ];
    writeFileSync(t, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
    return t;
  };
  return { root, cfg, home, codex, env, cli, run, transcript };
}

test("after a Claude Code compaction, session start gives the session's facts back, in observe mode too", () => {
  const p = project();
  const t = p.transcript("c-1");
  const out = p.run(["session-start"], { session_id: "c-1", source: "compact", transcript_path: t });
  const note = out.hookSpecificOutput?.additionalContext ?? "";
  assert.match(note, /exact facts from this session before the compaction/);
  assert.match(note, /python -m pytest tests\/test_price\.py/);
  assert.match(note, /app\/price\.py/);
  assert.match(note, /Never edit tests\/fixtures/);
  assert.match(note, /snout_memory_fetch session:c-1/, "its record was written, so the pointer opens it");
  assert.match(out.systemMessage ?? "", /facts from before the compaction given back/);
  const log = readFileSync(join(p.root, ".snout", "recall.jsonl"), "utf8");
  assert.match(log, /"kind":"after-compact"/);
});

test("no note on a normal start, or when the note is turned off", () => {
  const p = project();
  const t = p.transcript("c-2");
  const start = p.run(["session-start"], { session_id: "c-2", source: "startup", transcript_path: t });
  assert.doesNotMatch(start.hookSpecificOutput?.additionalContext ?? "", /before the compaction/);
  const off = p.run(["session-start"], { session_id: "c-2", source: "compact", transcript_path: t }, { SNOUT_MEMORY_COMPACT: "0" });
  assert.doesNotMatch(off.hookSpecificOutput?.additionalContext ?? "", /before the compaction/);
  assert.match(p.cli(["compact", "note", "off"]).stdout, /No note after a compaction/);
  const cfg = JSON.parse(readFileSync(join(p.root, ".snout", "config.json"), "utf8"));
  assert.equal(cfg.memoryCompact, false);
});

test("after a Codex compaction, its SessionStart gets the same facts", () => {
  const p = project();
  const session = "0b9e2a8c-1f2d-4c3b-9a7e-5d6c7b8a9f02";
  const dir = join(p.codex, "sessions", "2026", "11", "18");
  mkdirSync(dir, { recursive: true });
  const t = join(dir, `rollout-2026-11-18T09-00-00-${session}.jsonl`);
  const rows = [
    { type: "session_meta", timestamp: new Date().toISOString(), payload: { id: session, cwd: p.root } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the rounding bug in app/price.py. Never edit tests/fixtures." }] } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p0", input: "*** Begin Patch\n*** Update File: app/price.py\n*** End Patch" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "p0", output: "ok" } },
  ];
  writeFileSync(t, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const out = p.run(["hook", "codex", "SessionStart"], { session_id: session, hook_event_name: "SessionStart", source: "compact", transcript_path: t, model: "gpt" });
  const note = out.hookSpecificOutput?.additionalContext ?? "";
  assert.equal(out.hookSpecificOutput?.hookEventName, "SessionStart");
  assert.match(note, /before the compaction/);
  assert.match(note, /app\/price\.py/);
  assert.match(note, /Never edit tests\/fixtures/);
});

test("sizes read the way Claude Code's /autocompact reads them", () => {
  assert.equal(parseCompactAt("300k"), 300_000);
  assert.equal(parseCompactAt("1M"), 1_000_000);
  assert.equal(parseCompactAt("250000"), 250_000);
  assert.equal(parseCompactAt("200"), 200_000, "a bare 100-1000 is thousands");
  assert.equal(parseCompactAt("lots"), undefined);
});

test("snout compact on writes Claude Code's window 33k above the point, keeps the rest of the file, and off removes only its own", () => {
  const p = project();
  const file = join(p.root, ".claude", "settings.local.json");
  mkdirSync(join(p.root, ".claude"));
  writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }));
  const on = p.cli(["compact", "on"]);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /compacts this project's sessions at about 300k tokens \(autoCompactWindow 333000/);
  let s = JSON.parse(readFileSync(file, "utf8"));
  // Claude Code compacts about 33k below its window (a 100k window compacted at 67-68k).
  assert.equal(s.autoCompactWindow, 333_000);
  assert.deepEqual(s.permissions, { allow: ["Bash(npm test)"] });
  assert.equal(JSON.parse(readFileSync(join(p.root, ".snout", "config.json"), "utf8")).compactAt, 300_000);
  assert.ok(!existsSync(join(p.root, ".codex", "config.toml")), "no Codex config in a project without Snout's Codex hooks");
  // A new size replaces Snout's own value.
  p.cli(["compact", "250k"]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).autoCompactWindow, 283_000);
  assert.match(p.cli(["compact"]).stdout, /about 250k tokens \(autoCompactWindow 283k\) \(set by Snout\)/);
  // The earliest Claude Code allows: its smallest window, 100k, compacts at about 67k.
  assert.match(p.cli(["compact", "50k"]).stdout, /no earlier than 67k tokens/);
  p.cli(["compact", "67k"]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).autoCompactWindow, 100_000);
  const off = p.cli(["compact", "off"]);
  assert.match(off.stdout, /Removed the compaction point Snout set/);
  s = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(s.autoCompactWindow, undefined);
  assert.deepEqual(s.permissions, { allow: ["Bash(npm test)"] });
});

test("a compaction point the user set is never replaced or removed", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snout-compact-own-")));
  mkdirSync(join(root, ".claude"));
  const file = join(root, ".claude", "settings.local.json");
  writeFileSync(file, JSON.stringify({ autoCompactWindow: 500_000 }));
  assert.equal(setCompactPoint(root, 300_000).claude, "kept");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).autoCompactWindow, 500_000);
  assert.equal(clearCompactPoint(root, 300_000), false);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).autoCompactWindow, 500_000);
  assert.deepEqual(compactPoint(root, 300_000).claude, { value: 500_000, point: 467_000, mine: false, file });
  assert.equal(compactPoint(root, 467_000).claude.mine, true, "Snout's own point is the window less the reserve");
  assert.equal(compactPoint(root, undefined, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" }).env, "200000");
});

test("with Snout's Codex hooks in the project, Codex's limit is written above the first table and removed by its marker", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snout-compact-codex-")));
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "node snout.mjs hook codex PreToolUse" }] }] } }));
  const toml = join(root, ".codex", "config.toml");
  writeFileSync(toml, 'model = "gpt-5"\n\n[mcp_servers.snout]\ncommand = "node"\n');
  assert.equal(setCompactPoint(root, 300_000).codex, "written");
  const text = readFileSync(toml, "utf8");
  assert.match(text, /^model_auto_compact_token_limit = 300000 # set by snout compact\nmodel = "gpt-5"/);
  assert.match(text, /\[mcp_servers\.snout\]\ncommand = "node"/);
  assert.equal(compactPoint(root, 300_000).codex.value, 300_000);
  assert.equal(setCompactPoint(root, 250_000, 300_000).codex, "written");
  assert.match(readFileSync(toml, "utf8"), /^model_auto_compact_token_limit = 250000 # set by snout compact\n/);
  assert.equal(clearCompactPoint(root, 250_000), true);
  assert.equal(readFileSync(toml, "utf8"), 'model = "gpt-5"\n\n[mcp_servers.snout]\ncommand = "node"\n');
  // The user's own limit stays.
  writeFileSync(toml, "model_auto_compact_token_limit = 400000\n");
  assert.equal(setCompactPoint(root, 300_000).codex, "kept");
  clearCompactPoint(root, 300_000); // removes the Claude Code value it wrote alongside
  assert.equal(readFileSync(toml, "utf8"), "model_auto_compact_token_limit = 400000\n");
});

test("commands run through Claude Code's PowerShell tool count for the test command, errors and missing tools", async () => {
  const { sessionFacts } = await import("../dist/lib.mjs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snout-compact-ps-")));
  const t = join(root, "s.jsonl");
  const rows = [
    { type: "user", cwd: root, message: { content: "Fix the build." } },
    { type: "assistant", cwd: root, message: { content: [{ type: "tool_use", id: "p1", name: "PowerShell", input: { command: "python3 --version" } }] } },
    { type: "user", cwd: root, message: { content: [{ type: "tool_result", tool_use_id: "p1", content: "python3 : The term 'python3' is not recognized as the name of a cmdlet, function, script file, or operable program." }] } },
    { type: "assistant", cwd: root, message: { content: [{ type: "tool_use", id: "p2", name: "PowerShell", input: { command: "npm test" } }] } },
    { type: "user", cwd: root, message: { content: [{ type: "tool_result", tool_use_id: "p2", content: "ℹ tests 12\nℹ pass 11\nℹ fail 1" }] } },
    { type: "assistant", cwd: root, message: { content: [{ type: "tool_use", id: "p3", name: "PowerShell", input: { command: "Get-Content src\app.ts" } }] } },
    { type: "user", cwd: root, message: { content: [{ type: "tool_result", tool_use_id: "p3", content: "throw new TypeError('x')\nTypeError: x" }] } },
  ];
  writeFileSync(t, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const f = sessionFacts(t, root);
  assert.equal(f.test?.command, "npm test");
  assert.match(f.test?.result ?? "", /fail 1/);
  assert.ok(f.missing.some((m) => m.name === "python3"), JSON.stringify(f.missing));
  assert.equal(f.error, undefined, "a file printed with Get-Content is not an error the command hit");
});
