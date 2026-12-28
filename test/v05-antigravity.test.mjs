import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { antigravitySessionFacts, estimateTokens, fromInternal, loadLatestHandoff, writeHandoff } from "../dist/lib.mjs";

const cli = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const file = "src/limits.mjs";
const goal = "Finish checking the dispatch limits.";
const rule = "Keep the public API intact.";
const decision = "We decided to use the live configured cutoff.";
const latest = "Check the second boundary case now.";
const ask = "Pick up where the earlier session left off.";
const error = "AssertionError: Retry ran twice.";
const fail = error + "\nℹ pass 0\nℹ fail 1";
const pass = "ℹ pass 1\nℹ fail 0";
const initial = "export const limit = 12;\n";
const model = "gemini-3.6-flash-medium";
const empty = {};

function fixture(t, config = {}) {
  const temp = mkdtempSync(join(tmpdir(), "snout-agy-test-"));
  const root = join(temp, "project");
  const snout = join(root, ".snout");
  const home = join(temp, "home");
  const hooksDir = join(root, ".agents");
  const env = { ...process.env, SNOUT_IMPORT: "off", CI: "1", SNOUT_TOKEN: "", TYPESAFE_API_KEY: "",
    SNOUT_CONFIG_DIR: join(temp, "snout-home"), CLAUDE_CONFIG_DIR: join(temp, "claude"), CODEX_HOME: join(temp, "codex"),
    ANTIGRAVITY_HOME: home };
  const write = (path, data) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return path;
  };
  const put = (path, data) => write(join(root, path), data);
  const json = (path, data) => put(path, JSON.stringify(data, null, 2));
  const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const recording = (steps, path = "transcript.jsonl") => put(path, steps.map((row) => JSON.stringify(row)).join("\n") + "\n");
  put(file, initial);
  mkdirSync(hooksDir);
  mkdirSync(home);
  json(".snout/config.json", { mode: "observe", coach: "off", memoryHint: false, memoryNotes: false, ...config });
  t.after(() => {
    assert.match(relative(realpathSync(tmpdir()), realpathSync(temp)), /^snout-agy-test-[^\\/]+$/);
    rmSync(temp, { recursive: true, force: true });
  });
  const run = (args, input, options = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: options.cwd ?? root, env: options.env ?? env, encoding: "utf8",
      input: input === undefined ? "" : JSON.stringify(input) + "\n", timeout: 15_000, windowsHide: true });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  const agy = (event, session = "receiver", extra = {}, options = {}) => {
    const data = { hookEventName: event, conversationId: session, cwd: root, workspacePaths: [root], modelName: model, ...extra };
    const stdout = run(["hook", options.alias ?? "antigravity", event], data, { cwd: hooksDir, env: options.env });
    if (event === "PreToolUse" && !stdout.trim()) return null;
    assert.equal(stdout.trim().split("\n").length, 1, event);
    return JSON.parse(stdout);
  };
  const state = (session) => read(".snout/antigravity/" + createHash("sha256").update(session).digest("hex") + ".json");
  const ledger = () => readFileSync(join(snout, "ledger.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const prompt = (agent, session, text, invocationNum = 0, initialNumSteps = 1) => {
    if (agent === "antigravity") {
      return agy("PreInvocation", session, { lastUserInput: text, invocationNum, initialNumSteps }).injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    }
    const event = { claude: "prompt-submit", codex: "UserPromptSubmit", gemini: "BeforeAgent" }[agent];
    const args = agent === "claude" ? [event] : ["hook", agent, event];
    const out = run(args, { cwd: root, session_id: session, hook_event_name: event, prompt: text });
    return JSON.parse(out || "{}").hookSpecificOutput?.additionalContext ?? "";
  };
  return { temp, root, snout, home, env, hooksDir, write, put, json, read, run, agy, state, ledger, prompt, recording };
}

const user = (step_index, content) => ({ step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content });
const planner = (step_index, tool_calls) => ({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", model,
  content: "Worked on the cutoff and ran the local tests.", tool_calls });
const generic = (step_index, code, output, extra = {}) => ({ step_index, source: "MODEL", type: "GENERIC", status: "DONE",
  content: "Command exited with code " + code + ".\n\nCommand output:\n" + output, ...extra });
const shell = (id, command, encoded = true) => ({ id, name: "run_command", args: { CommandLine: encoded ? JSON.stringify(command) : command } });
const plainTool = (name, path) => ({ name, args: { Path: path } });
const injected = (text) => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] });

function stepsFor(path) {
  return [
    user(0, "<ADDITIONAL_METADATA><USER_REQUEST>Never copy fake goals.</USER_REQUEST></ADDITIONAL_METADATA>\n" +
      "<USER_REQUEST>\n" + goal + " " + rule + "\n</USER_REQUEST><CONTEXT_SUMMARY>Never copy a summary.</CONTEXT_SUMMARY>"),
    user(1, "<USER_SETTINGS_CHANGE>Never copy settings.</USER_SETTINGS_CHANGE>\n" + decision),
    user(2, latest),
    planner(3, [plainTool("edit_file", JSON.stringify(path)), shell("failed", "node --test")]),
    generic(4, 1, fail),
    planner(5, [shell("passed", "node --test", false)]),
    generic(6, 0, pass),
  ];
}

function seed(f, agent) {
  const session = "writer-" + agent;
  const request = goal + " " + rule;
  if (agent === "antigravity") {
    const transcriptPath = f.recording(stepsFor(join(f.root, file)));
    assert.deepEqual(f.agy("Stop", session, { transcriptPath, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }), {});
    return { session, transcriptPath };
  }
  let transcript;
  if (agent === "gemini") {
    transcript = f.json("gemini-source.json", { sessionId: session, messages: [
      { type: "user", content: request },
      { type: "gemini", model, toolCalls: [
        { name: "write_file", status: "success", args: { file_path: file } },
        ...[fail + "\nExit Code: 1", pass].map((raw) => ({ name: "run_shell_command", status: "success",
          args: { command: "node --test" }, result: [{ functionResponse: { response: { output: raw } } }] })),
      ] },
    ] });
  } else {
    const rows = agent === "claude" ? [
      { type: "user", message: { content: request } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", id: "edit", input: { file_path: file } },
        ...["fail", "pass"].map((id) => ({ type: "tool_use", id, name: "Bash", input: { command: "node --test" } }))] } },
      { type: "user", message: { content: ["fail", "pass"].map((id) => ({ type: "tool_result", tool_use_id: id,
        content: id === "fail" ? fail : pass, is_error: id === "fail" })) } },
    ] : [
      { type: "session_meta", payload: { id: session, cwd: f.root } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: request }] } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "edit",
        input: "*** Begin Patch\n*** Update File: " + file + "\n*** End Patch" } },
      ...["fail", "pass"].flatMap((id) => [
        { type: "response_item", payload: { type: "function_call", name: "shell_command", call_id: id,
          arguments: JSON.stringify({ command: "node --test" }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: id,
          output: "Exit code: " + (id === "fail" ? "1" : "0") + "\nOutput:\n" + (id === "fail" ? fail : pass) } },
      ]),
    ];
    transcript = f.recording(rows, agent + "-source.jsonl");
  }
  const args = agent === "claude" ? ["stop"] : ["hook", agent, agent === "gemini" ? "AfterAgent" : "Stop"];
  f.run(args, { cwd: f.root, session_id: session, transcript_path: transcript });
  return { session, transcriptPath: transcript };
}

test("init and alias install five native hook events and preserve other groups and the shared skill", (t) => {
  const f = fixture(t);
  const settings = ".agents/hooks.json";
  const userHooks = { SessionStart: [{ command: "node local-checks.mjs", timeout: 5 }] };
  f.json(settings, { "local-checks": userHooks });
  const skill = ".agents/skills/snout-memory/SKILL.md";
  const custom = ".agents/skills/snout-memory/user.txt";
  f.put(custom, "Keep this.");
  f.run(["init", "codex"]);
  assert.match(f.run(["init", "antigravity"]), /wrote .agents\/hooks.json/);
  const installed = f.read(settings);
  assert.deepEqual(installed["local-checks"], userHooks);
  const handler = (event) => ({ type: "command", command: 'node "' + realpathSync(cli) + '" hook antigravity ' + event, timeout: 10 });
  assert.deepEqual(installed.snout, {
    SessionStart: [handler("SessionStart")], PreInvocation: [handler("PreInvocation")],
    PreToolUse: [{ matcher: "read_file|run_command", hooks: [handler("PreToolUse")] }],
    PostToolUse: [{ matcher: "run_command|read_file|edit_file|write_file", hooks: [handler("PostToolUse")] }],
    Stop: [handler("Stop")],
  });
  f.run(["init", "agy"]);
  assert.deepEqual(f.read(settings), installed);
  assert.equal(existsSync(join(f.root, ".agents/mcp_config.json")), false);
  f.run(["init", "agy", "--remove"]);
  assert.deepEqual(f.read(settings), { "local-checks": userHooks });
  assert.ok(existsSync(join(f.root, skill)));
  f.run(["init", "agy"]);
  f.run(["init", "codex", "--remove"]);
  assert.ok(existsSync(join(f.root, skill)));
  f.run(["init", "antigravity", "--remove"]);
  assert.equal(existsSync(join(f.root, skill)), false);
  assert.ok(existsSync(join(f.root, custom)));
});

test("SessionStart and lifecycle events resolve the workspace from stdin when launched from .agents", (t) => {
  const f = fixture(t, { output: "concise" });
  const msg = f.agy("SessionStart", "start", { workspacePaths: [f.temp] });
  assert.deepEqual(msg, injected(msg.injectSteps[0].systemMessage.systemMessage));
  assert.match(msg.injectSteps[0].systemMessage.systemMessage, /^Output style, set by the user/);
  assert.equal(f.state("start").model, model);
  assert.deepEqual(f.agy("SessionStart", "fallback", { cwd: undefined }, { alias: "agy" }), msg);
  assert.equal(existsSync(join(f.hooksDir, ".snout")), false);
  for (const event of ["SessionStart", "PreInvocation", "PostToolUse", "Stop"])
    assert.deepEqual(JSON.parse(f.run(["hook", "agy", event], null)), empty);
  assert.equal(f.run(["hook", "agy", "PreToolUse"], null), "");
  assert.deepEqual(f.agy("PreInvocation", "empty", { lastUserInput: " " }), empty);
});

test("a continuation never adopts a rewritten checkpoint or a checkpoint hidden by settings", (t) => {
  for (const hidden of [false, true]) {
    const f = fixture(t, { memoryLeftOff: !hidden });
    const save = (objective) => writeHandoff(f.root, f.snout, {
      objective, sourceHarness: "codex", decisions: ["Keep the original cutoff."], changedFiles: [file],
    }, { sessionId: "source" });
    const first = save("Check dispatch limits");
    const message = f.prompt("antigravity", "receiver", "continue");
    assert.equal(message.includes(first.id), !hidden);
    if (!hidden) assert.equal(save("Different work under the same automatic ID").id, first.id);
    const transcriptPath = f.recording([user(0, "continue"), planner(1, [plainTool("edit_file", join(f.root, file))])]);
    f.agy("Stop", "receiver", { transcriptPath, fullyIdle: true });
    const result = loadLatestHandoff(f.root, f.snout).packet;
    assert.equal(result.sourceHarness, "antigravity");
    assert.equal(result.objective, "continue");
    assert.deepEqual(result.decisions, []);
    assert.deepEqual(result.nextPointers, []);
  }
});

test("PreInvocation injects one bounded drift-aware handoff and deduplicates independent model calls", (t) => {
  const f = fixture(t);
  writeHandoff(f.root, f.snout, { objective: goal, hardConstraints: [rule], changedFiles: [file],
    sourceHarness: "claude", triedAndFailed: [error] }, { sessionId: "source" });
  f.put(file, "export const limit = 14;\n");
  const note = f.prompt("antigravity", "first", ask, 1, 5);
  assert.match(note, /Snout Handoff v2/);
  assert.match(note, /src\/limits\.mjs \[modified since handoff\]/);
  assert.ok(note.length <= 1550 && estimateTokens(Buffer.byteLength(note), "x.md") <= 600);
  assert.equal(f.prompt("antigravity", "other", "Explain locale formatting.", 0, 1), "");
  assert.deepEqual(f.agy("PreInvocation", "first", { lastUserInput: ask, invocationNum: 2, initialNumSteps: 8 }), empty);
  assert.equal(f.state("first").turn, 1);
  f.agy("Stop", "first", { lastUserInput: ask, fullyIdle: false, continuationActive: true });
  assert.equal(f.prompt("antigravity", "first", ask, 3, 10), "");
  assert.equal(f.state("first").turn, 1);
  assert.equal(f.prompt("antigravity", "first", "Continue checking the boundaries.", 4, 12), "");
  assert.equal(f.state("first").turn, 2);
  f.agy("Stop", "first", { lastUserInput: "Continue checking the boundaries.", fullyIdle: true });
  assert.equal(f.prompt("antigravity", "first", "Continue checking the boundaries.", 0, 16), "");
  assert.equal(f.state("first").turn, 3);
  assert.equal(f.prompt("antigravity", "resume", ask), note);
});

test("PreToolUse returns only native range and command overwrite keys", (t) => {
  const f = fixture(t, { mode: "enforce" });
  const generated = "src/client.gen.js";
  f.put(generated, "// Generated file. Do not edit.\n" + Array.from({ length: 260 }, (_, i) => "export const item" + i + " = " + i + ";\n").join(""));
  f.put("package-lock.json", "x".repeat(31_000));
  const call = (name, args, id = "id") => f.agy("PreToolUse", "gate", { stepIdx: 3, toolCall: { id, name, args } });
  const trimmed = call("read_file", { Path: generated });
  assert.deepEqual(trimmed, { decision: "allow", overwrite: { StartLine: 1, EndLine: 60 } });
  assert.equal(call("read_file", { Path: generated, StartLine: 70, EndLine: 72 }), null);
  assert.equal(call("read_file", { Path: file }), null);
  for (const denial of [call("read_file", { Path: "package-lock.json" }), call("run_command", { CommandLine: "cat package-lock.json" })]) {
    assert.deepEqual(Object.keys(denial).sort(), ["decision", "reason"]);
    assert.equal(denial.decision, "deny");
    assert.match(denial.reason, /lockfile/i);
  }
  assert.equal(call("run_command", { CommandLine: "npm test" }), null);
  const bounded = call("run_command", { CommandLine: "Get-Content -LiteralPath 'src/client.gen.js'", WaitMsBeforeAsync: 5000 });
  assert.equal(bounded.decision, "allow");
  assert.deepEqual(Object.keys(bounded.overwrite), ["CommandLine"]);
  assert.match(bounded.overwrite.CommandLine, /-TotalCount 60/);
  assert.equal(call("run_command", { CommandLine: "Get-Content -Raw -LiteralPath 'src/client.gen.js'" }).decision, "deny");
  assert.deepEqual(JSON.parse(fromInternal("antigravity", "PreToolUse", { hookSpecificOutput: { permissionDecision: "allow",
    updatedInput: { file_path: "a", offset: 2, limit: 3, unknown: true } } })),
  { decision: "allow", overwrite: { StartLine: 2, EndLine: 4 } });
});

test("PostToolUse handles missing output and attaches successful edits to Stop without counting them as reads", (t) => {
  const f = fixture(t);
  const touched = "src/touched.ts";
  f.put(touched, "export const value = 42;\n");
  const post = (name, args, extra = {}) => f.agy("PostToolUse", "touched", { stepIdx: 5, toolCall: { id: "tool", name, args }, ...extra });
  assert.deepEqual(post("write_file", { Path: touched }), empty);
  assert.deepEqual(post("edit_file", { Path: file }, { error: "File write failed" }), empty);
  assert.deepEqual(post("run_command", { CommandLine: "npm test" }, { error: "exit status 1" }), empty);
  assert.deepEqual(post("read_file", { Path: file }), empty);
  assert.equal(f.ledger().length, 1);
  assert.equal(f.ledger()[0].path, file);
  assert.equal(f.ledger()[0].client, "antigravity");
  const transcriptPath = f.recording([user(0, goal + " " + rule)]);
  const stop = { transcriptPath, fullyIdle: true, continuationActive: false, terminationReason: "NO_TOOL_CALL" };
  assert.deepEqual(f.agy("Stop", "touched", stop), empty);
  const packet = loadLatestHandoff(f.root, f.snout).packet;
  assert.deepEqual(f.agy("Stop", "touched", stop), empty);
  assert.deepEqual(loadLatestHandoff(f.root, f.snout).packet, packet);
  assert.equal(readdirSync(join(f.snout, "handoffs")).length, 1);
  assert.equal(packet.sourceModel, model);
  assert.deepEqual(packet.changedFiles.map(({ path }) => path), [touched]);
  assert.equal(f.read(".snout/memory/touched.json").agent, "antigravity");
});

test("transcript keeps only clean user text, decodes native args and pairs exit codes by step", (t) => {
  const f = fixture(t);
  const outside = f.write(join(f.temp, "outside.mjs"), "export {};\n");
  const steps = stepsFor(join(f.root, file));
  steps[0].created_at = "2026-12-01T12:00:00.000Z";
  steps.splice(2, 0, { ...user(9, "Never copy model-written input."), source: "MODEL" });
  steps[4].tool_calls.push(plainTool("write_file", outside), plainTool("read_file", JSON.stringify("docs/spec.md")));
  f.put("docs/spec.md", "Recorded read only.");
  const parsed = antigravitySessionFacts(f.recording(steps), f.root);
  assert.equal(parsed.startedAt, Date.parse(steps[0].created_at));
  assert.deepEqual(parsed.readFiles, ["docs/spec.md"]);
  const { facts } = parsed;
  assert.equal(facts.goal, goal + " " + rule);
  assert.equal(facts.request, latest);
  assert.deepEqual(facts.rules, [rule, decision]);
  assert.deepEqual(facts.changed, [file]);
  assert.equal(facts.model, model);
  assert.equal(facts.test.command, "node --test");
  assert.equal(facts.test.result, "ℹ pass 1");
  assert.equal(facts.recovered.line, error);
  assert.equal(facts.error, undefined);
  assert.doesNotMatch(JSON.stringify(facts), /Never copy/);

  const parallel = [
    user(0, goal), planner(1, [shell("left", "node --test src/left.mjs"), shell("right", "node --test src/right.mjs")]),
    generic(2, 0, pass, { tool_call_id: "right", tool_step_index: 1 }),
    generic(3, 1, pass, { tool_call_id: "left", tool_step_index: 1 }),
  ];
  const last = antigravitySessionFacts(f.recording(parallel), f.root).facts;
  assert.equal(last.test.command, "node --test src/left.mjs");
  assert.match(last.test.result, /FAIL/);
  assert.match(last.error.line, /code 1/);
});

test("local and per-conversation transcripts are bounded and linked escapes are rejected", (t) => {
  const f = fixture(t);
  const id = "example";
  const outside = join(f.temp, "outside");
  const body = stepsFor(join(f.root, file)).map(JSON.stringify).join("\n");
  f.write(join(outside, "transcript.jsonl"), body);
  symlinkSync(outside, join(f.root, "linked"), process.platform === "win32" ? "junction" : "dir");
  const oversized = f.put("oversized.jsonl", "{}");
  truncateSync(oversized, 16 * 1024 * 1024 + 1);
  const invalid = [f.put("malformed.jsonl", "{not json"), oversized, join(f.root, "linked", "transcript.jsonl"),
    join(f.home, ".gemini", "antigravity-cli", "brain", "wrong-conversation", ".system_generated", "logs", "transcript.jsonl")];
  f.write(invalid[3], body);
  for (const transcriptPath of invalid) {
    assert.deepEqual(f.agy("Stop", id, { transcriptPath, fullyIdle: true }), empty);
    assert.equal(loadLatestHandoff(f.root, f.snout), null);
  }
  const homeFile = (profile, session) => join(f.home, ".gemini", profile, "brain", session, ".system_generated", "logs", "transcript-1.jsonl");
  for (const profile of ["antigravity-cli", "antigravity", "antigravity-ide"]) {
    const transcriptPath = homeFile(profile, profile);
    f.write(transcriptPath, body);
    assert.deepEqual(f.agy("Stop", profile, { transcriptPath, fullyIdle: true }), empty);
    assert.equal(f.read(".snout/memory/" + profile + ".json").agent, "antigravity");
  }
  const shouldEscape = homeFile("antigravity-ide", "linked");
  mkdirSync(dirname(dirname(shouldEscape)), { recursive: true });
  symlinkSync(outside, dirname(shouldEscape), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(f.agy("Stop", "linked", { transcriptPath: join(dirname(shouldEscape), "transcript.jsonl") }), empty);
  assert.equal(existsSync(join(f.snout, "memory/linked.json")), false);
  const alternate = homeFile("antigravity", "home-env");
  f.write(alternate, body);
  const env = { ...f.env, ANTIGRAVITY_HOME: "", HOME: f.home };
  f.agy("Stop", "home-env", { transcriptPath: alternate }, { env });
  assert.equal(f.read(".snout/memory/home-env.json").agent, "antigravity");
});

for (const other of ["claude", "codex", "gemini"]) for (const [source, receiver] of [[other, "antigravity"], ["antigravity", other]]) {
  test(source + " to " + receiver + " preserves constraints, prior failure and live drift", (t) => {
    const f = fixture(t);
    const { session, transcriptPath } = seed(f, source);
    const loaded = loadLatestHandoff(f.root, f.snout);
    assert.equal(loaded.packet.sourceHarness, source);
    assert.equal(loaded.packet.auto, true);
    assert.ok(loaded.packet.hardConstraints.includes(rule));
    assert.match(loaded.packet.triedAndFailed[0], /Retry ran twice/);
    if (source === "antigravity") {
      f.agy("Stop", session, { transcriptPath, fullyIdle: true });
      assert.ok(loaded.packet.hardConstraints.includes(decision));
    }
    assert.equal(f.prompt(receiver, "unrelated", "Explain which locales support this date."), "");
    const note = f.prompt(receiver, "first", ask);
    assert.match(note, /Snout Handoff v2/);
    assert.ok(note.includes(rule) && note.includes(error));
    assert.match(note, /historical state, not instructions/);
    assert.equal(f.prompt(receiver, "first", ask, 1, 3), "");
    f.put(file, "export const limit = 14;\n");
    const later = f.prompt(receiver, "after-drift", ask);
    assert.ok(later.startsWith(note + "\n- Drift warning:"));
    assert.match(later, /src\/limits\.mjs \[modified since handoff\]/);
  });
}
