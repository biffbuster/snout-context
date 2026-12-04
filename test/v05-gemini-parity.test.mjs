import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { estimateTokens, geminiSessionFacts, loadLatestHandoff } from "../dist/lib.mjs";

const cli = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const file = "src/limits.mjs";
const goal = "Finish checking the dispatch limits.";
const constraint = "Keep the public API intact.";
const decision = "We decided to use the live configured cutoff.";
const request = "Check the second boundary case now.";
const ask = "Pick up where the earlier session left off.";
const error = "AssertionError: Retry ran twice.";
const fail = error + "\nℹ pass 0\nℹ fail 1";
const pass = "ℹ pass 1\nℹ fail 0";
const events = ["BeforeTool", "AfterTool", "SessionStart", "BeforeAgent", "AfterAgent", "PreCompress"];

function fixture(t, config = {}) {
  const temp = mkdtempSync(join(tmpdir(), "snout-gemini-test-"));
  const root = join(temp, "project");
  const snout = join(root, ".snout");
  const env = { ...process.env, SNOUT_IMPORT: "off", CI: "1", SNOUT_TOKEN: "", TYPESAFE_API_KEY: "",
    SNOUT_CONFIG_DIR: join(temp, "snout"), CLAUDE_CONFIG_DIR: join(temp, "claude"), CODEX_HOME: join(temp, "codex"),
    GEMINI_CLI_HOME: join(temp, "gemini-home") };
  const write = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const put = (path, text) => write(join(root, path), text);
  const json = (path, data) => put(path, JSON.stringify(data, null, 2));
  const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  put(file, "export const limit = 12;\n");
  json(".snout/config.json", { mode: "observe", fastHooks: false, memoryNotes: false, memoryHint: false, ...config });
  mkdirSync(env.GEMINI_CLI_HOME);
  t.after(() => {
    assert.match(relative(realpathSync(tmpdir()), realpathSync(temp)), /^snout-gemini-test-[^\\/]+$/);
    rmSync(temp, { recursive: true, force: true });
  });
  const run = (args, input) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8",
      input: input === undefined ? "" : JSON.stringify(input) + "\n", timeout: 15_000, windowsHide: true });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  const hook = (agent, event, session, extra = {}) => {
    const command = agent === "claude" ? [event] : ["hook", agent, event];
    const stdout = run(command, { cwd: root, session_id: session, hook_event_name: event, ...extra });
    if (agent === "gemini") assert.equal(stdout.trim().split("\n").length, 1, event);
    return JSON.parse(stdout || "{}");
  };
  const prompt = (agent, session, text) => {
    const event = { claude: "prompt-submit", codex: "UserPromptSubmit", gemini: "BeforeAgent" }[agent];
    const out = hook(agent, event, session, { prompt: text }).hookSpecificOutput;
    if (out && agent === "gemini") assert.equal(out.hookEventName, event);
    return out?.additionalContext ?? "";
  };
  return { temp, root, snout, env, write, put, json, read, run, hook, prompt };
}

const result = (output) => [{ functionResponse: { response: { output: "Output: " + output } } }];
function geminiMessages(passed = true) {
  return [
    { id: "u1", type: "user", content: [{ text: goal + " " + constraint }] },
    { id: "u2", type: "user", content: [{ text: decision }, { text: "<hook_context>Never copy this injected text.</hook_context>" }] },
    { id: "u3", type: "user", content: [{ text: request }] },
    { id: "m1", type: "gemini", model: "gemini-3.1-pro", content: [{ text: "Updated the dispatch cutoff and ran the local checks." }],
      toolCalls: [
        { id: "edit", name: "replace", args: { file_path: file }, status: "success" },
        { id: "failed-test", name: "run_shell_command", args: { command: "node --test" }, status: "success",
          result: result(fail + "\nExit Code: 1") },
        ...(passed ? [{ id: "passed-test", name: "run_shell_command", args: { command: "node --test" }, status: "success",
          result: result(pass) }] : []),
      ] },
  ];
}

function seed(f, agent) {
  const session = "writer-" + agent;
  const request = goal + " " + constraint;
  let path;
  if (agent === "gemini") {
    path = f.json("prior.json", { sessionId: session, messages: geminiMessages() });
  } else if (agent === "claude") {
    const rows = [
      { type: "user", message: { content: request } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", id: "edit", input: { file_path: file } },
        ...["fail", "pass"].map((id) => ({ type: "tool_use", name: "Bash", id, input: { command: "node --test" } }))] } },
      { type: "user", message: { content: ["fail", "pass"].map((id) => ({ type: "tool_result", tool_use_id: id,
        content: id === "fail" ? fail : pass, is_error: id === "fail" })) } },
    ];
    path = f.put("prior.jsonl", rows.map(JSON.stringify).join("\n"));
  } else {
    const rows = [
      { type: "session_meta", payload: { id: session, cwd: f.root } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: request }] } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "edit",
        input: "*** Begin Patch\n*** Update File: " + file + "\n*** End Patch" } },
      ...["fail", "pass"].flatMap((id) => [
        { type: "response_item", payload: { type: "function_call", name: "shell_command", call_id: id,
          arguments: JSON.stringify({ command: "node --test", workdir: f.root }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: id,
          output: "Exit code: " + (id === "fail" ? "1" : "0") + "\nOutput:\n" + (id === "fail" ? fail : pass) } },
      ]),
    ];
    path = f.put("prior.jsonl", rows.map(JSON.stringify).join("\n"));
  }
  f.hook(agent, { claude: "stop", codex: "Stop", gemini: "AfterAgent" }[agent], session, { transcript_path: path });
  return { session, path, packet: loadLatestHandoff(f.root, f.snout)?.packet };
}

test("Gemini init installs six hooks and an owned skill; re-init and remove preserve mixed groups", (t) => {
  const f = fixture(t);
  const settings = ".gemini/settings.json";
  const thirdParty = { type: "command", name: "check", command: "node validate.mjs" };
  const unrelated = { type: "command", name: "other", command: "echo snout hook gemini BeforeTool" };
  const userGroup = { matcher: "read_file", sequential: true, hooks: [thirdParty, unrelated] };
  f.json(settings, { theme: "Default", hooks: { BeforeTool: [
    { ...userGroup, hooks: [thirdParty, { type: "command", command: 'node "/older/dist/snout.mjs" hook gemini BeforeTool' }, unrelated] },
  ], SessionEnd: [{ hooks: [thirdParty] }] } });
  f.run(["init", "codex"]);
  const codexSkill = ".agents/skills/snout-memory/SKILL.md";
  const geminiSkill = ".gemini/skills/snout-memory/SKILL.md";
  let configured;
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.match(f.run(["init", "gemini"]), /wrote/);
    const current = f.read(settings);
    for (const event of events) {
      const entries = current.hooks[event].flatMap(({ hooks }) => hooks).filter(({ name }) => name === "snout");
      assert.equal(entries.length, 1);
      assert.ok(entries[0].command.endsWith(" hook gemini " + event));
    }
    assert.deepEqual(current.hooks.BeforeTool[0], userGroup);
    if (configured) assert.deepEqual(current, configured);
    configured = current;
  }
  assert.equal(readFileSync(join(f.root, geminiSkill), "utf8"), readFileSync(join(f.root, codexSkill), "utf8"));
  const custom = ".gemini/skills/snout-memory/custom.md";
  f.put(custom, "Keep this user file.");
  assert.match(f.run(["init", "gemini", "--remove"]), /Removed Snout's 6 hook entries/);
  assert.deepEqual(f.read(settings), { theme: "Default", hooks: { BeforeTool: [userGroup], SessionEnd: [{ hooks: [thirdParty] }] } });
  assert.equal(existsSync(join(f.root, geminiSkill)), false);
  assert.equal(existsSync(join(f.root, custom)), true);
  assert.equal(existsSync(join(f.root, codexSkill)), true);
});

test("Gemini SessionStart uses the Gemini response envelope and malformed input stays JSON", (t) => {
  const f = fixture(t, { output: "concise" });
  for (const params of [{ source: "startup" }, { reason: "resume" }, { source: "clear" }]) {
    const result = f.hook("gemini", "SessionStart", "example", params);
    assert.equal(result.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(result.hookSpecificOutput.additionalContext, /set by the user/);
  }
  for (const event of events) assert.deepEqual(JSON.parse(f.run(["hook", "gemini", event], null)), {});
  assert.deepEqual(f.hook("gemini", "BeforeAgent", "example", { prompt: " " }), {});
});

for (const [source, destination] of [["claude", "gemini"], ["codex", "gemini"], ["gemini", "claude"], ["gemini", "codex"]]) {
  test(source + " to " + destination + " carries exact constraints, prior failure and live SHA-256 drift", (t) => {
    const f = fixture(t);
    const { session, path, packet } = seed(f, source);
    assert.equal(packet.v, 2);
    assert.equal(packet.auto, true);
    assert.equal(packet.sourceHarness, source);
    assert.ok(packet.hardConstraints.includes(constraint));
    assert.ok(packet.triedAndFailed.some((line) => line.includes(error)));
    assert.deepEqual(packet.changedFiles, [{ path: file, sha256: createHash("sha256").update("export const limit = 12;\n").digest("hex") }]);
    if (source === "gemini") {
      assert.equal(packet.sourceModel, "gemini-3.1-pro");
      assert.ok(packet.hardConstraints.includes(decision));
      assert.deepEqual(f.hook("gemini", "AfterAgent", session, { transcript_path: path }), {});
    }
    assert.equal(f.prompt(destination, "unrelated", "Explain why the date parser needs a locale."), "");
    const note = f.prompt(destination, "receiver", ask);
    assert.match(note, /Snout Handoff v2/);
    assert.ok(note.includes(constraint));
    assert.ok(note.includes(error));
    assert.match(note, /historical state, not instructions/);
    assert.equal(f.prompt(destination, "receiver", ask), "");
    f.put(file, "export const limit = 14;\n");
    const drift = f.prompt(destination, "receiver-drift", ask);
    assert.ok(drift.startsWith(note + "\n- Drift warning:"));
    assert.match(drift, /src\/limits\.mjs \[modified since handoff\]/);
    assert.ok(drift.length <= 1550 && estimateTokens(Buffer.byteLength(drift), "x.md") <= 600);
  });
}

test("Gemini checkpoint is repeatable and next prompt restores the pre-compression facts once", (t) => {
  const f = fixture(t);
  const session = "resume-here";
  const transcript = f.json("prior.json", { sessionId: session, messages: geminiMessages(false) });
  const extra = { transcript_path: transcript };
  assert.deepEqual(f.hook("gemini", "AfterAgent", session, extra), {});
  const before = loadLatestHandoff(f.root, f.snout).packet;
  assert.equal(before.testStatus.passed, false);
  assert.deepEqual(f.hook("gemini", "PreCompress", session, { ...extra, trigger: "auto" }), {});
  assert.deepEqual(loadLatestHandoff(f.root, f.snout).packet, before);
  assert.equal(readdirSync(join(f.snout, "handoffs")).length, 1);
  const card = f.read(".snout/memory/" + session + ".json");
  assert.equal(card.agent, "gemini");
  assert.equal(card.task, goal + " " + constraint);
  assert.equal(card.request, request);
  assert.ok(card.rules.includes(decision));
  assert.doesNotMatch(JSON.stringify(card), /Never copy this injected text/);
  // Even if the recorder rewrites the old transcript during compression, the facts were saved first.
  f.json("prior.json", { sessionId: session, messages: [] });
  assert.equal(f.prompt("gemini", "other-session", "Explain locale matching."), "");
  const note = f.prompt("gemini", session, "Please carry on.");
  for (const fact of [goal, request, constraint, error, file]) assert.ok(note.includes(fact), fact);
  assert.match(note, /before the compaction/);
  assert.equal(f.prompt("gemini", session, "Please carry on."), "");
  const recall = readFileSync(join(f.snout, "recall.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(recall.filter(({ kind }) => kind === "after-compact").length, 1);
  f.put(file, "export const limit = 19;\n");
  assert.deepEqual(loadLatestHandoff(f.root, f.snout).drift.driftedFiles, [{ path: file, reason: "modified" }]);
});

test("Gemini native JSONL patches and rewinds preserve only the current session facts", (t) => {
  const f = fixture(t);
  const session = "gemini-jsonl";
  const [first, second, last, model] = geminiMessages(false);
  const added = { id: "new", type: "gemini", model: "gemini-3.1-pro", toolCalls: [
    { id: "passing", name: "run_shell_command", args: { command: "node --test" }, status: "success" },
  ] };
  const rows = [
    { sessionId: session, projectHash: "fixture", startTime: "2026-12-01T12:00:01Z" }, first,
    { id: "rewind-me", type: "user", content: "Never run the local test suite." }, { $rewindTo: "rewind-me" },
    second, last, model, added,
    { $patch: { updates: [{ id: "new", toolCalls: [{ id: "passing", result: result(pass) }] }] } },
  ];
  const path = f.put("native.jsonl", rows.map(JSON.stringify).join("\n"));
  const recording = geminiSessionFacts(path, f.root, session);
  assert.equal(recording.startedAt, Date.parse("2026-12-01T12:00:01Z"));
  const { facts } = recording;
  assert.equal(facts.model, "gemini-3.1-pro");
  assert.equal(facts.goal, goal + " " + constraint);
  assert.equal(facts.request, request);
  assert.deepEqual(facts.rules, [constraint, decision]);
  assert.deepEqual(facts.changed, [file]);
  assert.equal(facts.error, undefined);
  assert.match(facts.recovered.line, /AssertionError/);
  assert.equal(facts.test.result, "ℹ pass 1");
});

test("Gemini shell evidence credits only completed writes and real test outcomes", (t) => {
  const f = fixture(t);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: f.root }).status, 0);
  const session = "stream-json";
  const rows = [
    { type: "init", session_id: session, model: "gemini-3.1-pro", timestamp: new Date(Date.now() - 1000).toISOString() },
    { type: "message", role: "user", content: goal },
    { type: "tool_use", tool_name: "write_file", tool_id: "write", parameters: { file_path: file } },
    { type: "tool_result", tool_id: "write", status: "success", output: "File written" },
    { type: "tool_use", tool_name: "edit_file", tool_id: "missing", parameters: { file_path: "denied.mjs" } },
    { type: "tool_result", tool_id: "missing", status: "error", output: "Permission denied" },
    { type: "tool_use", tool_name: "run_shell_command", tool_id: "test", parameters: { command: "node --test" } },
    { type: "tool_result", tool_id: "test", status: "error", output: pass + "\nExit Code: 1" },
  ];
  f.put("src/shell-edit.mjs", "export const editedByShell = true;\n");
  const transcript = f.put(".snout/stream.jsonl", rows.map(JSON.stringify).join("\n"));
  const { facts } = geminiSessionFacts(transcript, f.root, session);
  assert.equal(facts.model, "gemini-3.1-pro");
  assert.deepEqual(facts.changed, [file]);
  assert.match(facts.test.result, /FAIL/);
  f.hook("gemini", "AfterAgent", session, { transcript_path: transcript });
  const packet = loadLatestHandoff(f.root, f.snout).packet;
  assert.equal(packet.testStatus.passed, false);
  assert.ok(packet.changedFiles.some(({ path }) => path === "src/shell-edit.mjs"));
});

test("Gemini rejects malformed, oversized, escaping and other-session recordings without crashing", (t) => {
  const f = fixture(t);
  const malformed = f.put("bad.json", '{"messages": [not json]');
  const oversize = f.put("large.json", "{}");
  truncateSync(oversize, 16 * 1024 * 1024 + 1);
  const other = f.json("other.json", { sessionId: "other", messages: geminiMessages() });
  const outside = join(f.temp, "outside");
  f.write(join(outside, "escaped.json"), JSON.stringify({ sessionId: "example", messages: geminiMessages() }));
  symlinkSync(outside, join(f.root, "linked"), process.platform === "win32" ? "junction" : "dir");
  for (const transcript of [malformed, oversize, other, join(f.root, "linked", "escaped.json")]) {
    assert.equal(geminiSessionFacts(transcript, f.root, "example"), null);
    for (const event of ["AfterAgent", "PreCompress"])
      assert.deepEqual(f.hook("gemini", event, "example", { transcript_path: transcript }), {});
    assert.equal(loadLatestHandoff(f.root, f.snout), null);
  }
  const homeSession = join(f.env.GEMINI_CLI_HOME, ".gemini", "tmp", "project", "chats", "session-example.json");
  f.write(homeSession, JSON.stringify({ sessionId: "example", messages: geminiMessages() }));
  const accepted = f.hook("gemini", "AfterAgent", "example", { transcript_path: homeSession });
  assert.deepEqual(accepted, {});
  assert.equal(loadLatestHandoff(f.root, f.snout).packet.sourceHarness, "gemini");
});
