import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildSendInvocation, closeIndex, detectRepoProfile, estimateTokens, lessons, loadRepoProfile, proposeSessionLesson,
  renderRepoProfile, routeTask, saveRepoProfile, sessionFacts, storesFor, updateRepoProfileFromFacts, userPrincipal, writeHandoff,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const PASS = { command: "npm test", result: "7 passed" };
const facts = (extra = {}) => ({ rules: [], missing: [], slow: [], changed: [], todos: [], ...extra });
function fixture(t) {
  const temp = realpathSync(tmpdir());
  const parent = mkdtempSync(join(temp, "snout-v07-"));
  const root = join(parent, "project"), home = join(parent, "home"), bin = join(parent, "bin");
  for (const dir of [root, home, bin]) mkdirSync(dir);
  t.after(() => {
    closeIndex(storesFor(root, join(root, ".snout"), home).indexFile);
    const actual = realpathSync(parent);
    assert.match(relative(temp, actual), /^snout-v07-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:path$|SNOUT_|CODEX_|CLAUDE_|GIT_|CI$)/i.test(key)));
  Object.assign(env, { PATH: bin, HOME: home, USERPROFILE: home, APPDATA: home, SNOUT_HOME: home, SNOUT_CONFIG_DIR: home, SNOUT_IMPORT: "off" });
  const put = (path, text) => { const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file; };
  const run = (args, input, expected = 0) => {
    const child = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", input: input ? JSON.stringify(input) : "", timeout: 15_000, windowsHide: true });
    assert.equal(child.status, expected, child.stderr || child.error?.message || child.stdout);
    return child.stdout.trim();
  };
  const json = (args, input, expected) => JSON.parse(run(args, input, expected) || "{}");
  const snout = join(root, ".snout");
  const profile = (extra) => updateRepoProfileFromFacts(root, snout, facts(extra));
  return { root, home, bin, snout, env, put, run, json, profile };
}
function claudeRows(commands, request = "Implement the parser and verify the tests.") {
  const rows = [{ type: "user", message: { content: request } }];
  for (const [i, [command, output, exitCode = 0]] of commands.entries()) {
    rows.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "c" + i, name: "Bash", input: { command } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c" + i, content: output, exitCode, is_error: exitCode !== 0 }] } });
  }
  return rows.map(JSON.stringify).join("\n");
}

test("profile baseline detects manifests and lock metadata without inventing verified commands", (t) => {
  const f = fixture(t);
  f.put("package.json", JSON.stringify({ name: "bounded-app", scripts: { test: "invented script", build: "build" }, devDependencies: { typescript: "5" }, main: "src/index.ts" }));
  const lock = f.put("pnpm-lock.yaml", "");
  truncateSync(lock, 32 * 1024 * 1024);
  f.put("src/index.ts", "export const answer = 42;\n");
  const p = detectRepoProfile(f.root);
  assert.equal(p.v, 1);
  assert.equal(p.project, "bounded-app");
  assert.equal(p.packageManager, "pnpm");
  assert.deepEqual(p.toolchain, ["node", "typescript"]);
  assert.deepEqual(p.verifiedCommands, []);
  assert.equal(p.entrypoints.find((e) => e.path === "src/index.ts").sha256, createHash("sha256").update("export const answer = 42;\n").digest("hex"));
  assert.equal(existsSync(f.snout), false);
});

for (const [manifest, content, lock, tool, manager] of [
  ["pyproject.toml", '[project]\nname = "python-app"', "uv.lock", "python", "uv"],
  ["Cargo.toml", '[package]\nname = "rust-app"', "Cargo.lock", "rust", "cargo"],
  ["go.mod", "module example.local/app\ngo 1.23", "go.sum", "go", undefined],
]) test(`profile detects ${tool} deterministically`, (t) => {
  const f = fixture(t); f.put(manifest, content); f.put(lock, "");
  const p = detectRepoProfile(f.root);
  assert.deepEqual(p.toolchain, [tool]); assert.equal(p.packageManager, manager); assert.deepEqual(p.verifiedCommands, []);
});

test("profile merges only passing evidence, hashes changed files, caps and deduplicates facts", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) f.put(`src/f${i}.ts`, `export const n = ${i};`);
  const p = f.profile({ sourceSession: "source", test: PASS, changed: Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`),
    rules: ["Never fabricate test results.", "Always use imaginary runner."], said: ["Never fabricate test results."] });
  assert.equal(p.verifiedCommands[0].command, "npm test"); assert.equal(p.verifiedCommands[0].exitCode, 0);
  assert.equal(p.verifiedCommands[0].sourceSession, "source"); assert.ok(p.verifiedCommands[0].verifiedAt);
  assert.equal(p.entrypoints.length, 6); assert.ok(p.entrypoints.every((e) => /^[a-f0-9]{64}$/.test(e.sha256)));
  assert.deepEqual(p.gotchas, ["Never fabricate test results."]);
  const disk = readFileSync(join(f.snout, "profile.json"), "utf8");
  assert.deepEqual(f.profile({ sourceSession: "source", test: PASS }), p);
  assert.equal(readFileSync(join(f.snout, "profile.json"), "utf8"), disk);
  f.profile({ test: { command: "npm test invented", result: "2 failed, 7 passed" }, verifiedCommands: [{ command: "npm run build", kind: "build", exitCode: 1 }] });
  assert.equal(loadRepoProfile(f.root, f.snout).verifiedCommands.length, 1);
  const merged = f.profile({ verifiedCommands: [{ command: "npm run build", kind: "build", exitCode: 0 }] });
  assert.equal(merged.verifiedCommands.length, 2);
  assert.equal(loadRepoProfile(f.root, f.snout).verifiedCommands[0].kind, "build");
});

test("profile rendering stays stable, bounds Unicode facts to 300 tokens and detects live drift", (t) => {
  const f = fixture(t);
  f.put("src/index.ts", "export const n = 1;");
  const p = f.profile({ test: PASS, changed: ["src/index.ts"], pins: Array.from({ length: 9 }, (_, i) => `${i}: Keep verified constraint ${"界".repeat(150)}`) });
  assert.equal(p.gotchas.length, 5); assert.ok(p.gotchas.every((g) => g.length <= 140));
  const before = renderRepoProfile(p, f.root);
  assert.equal(renderRepoProfile({ ...p, updatedAt: new Date().toISOString() }, f.root), before);
  assert.ok(estimateTokens(Buffer.byteLength(before), "profile.md") <= 300);
  f.put("src/index.ts", "export const n = 2;");
  const after = renderRepoProfile(p, f.root);
  assert.match(after, /Drift: src\/index.ts \[modified\]/);
  assert.ok(after.startsWith(before + "\nDrift:"));
  rmSync(join(f.root, "src/index.ts"));
  assert.match(renderRepoProfile(p, f.root), /missing\/unavailable/);
  assert.equal(renderRepoProfile(null, f.root), "");
  assert.equal(renderRepoProfile(detectRepoProfile(f.root), f.root), "");
});

test("all six drifted entrypoints remain visible inside the profile token cap", (t) => {
  const f = fixture(t);
  const changed = Array.from({ length: 6 }, (_, i) => `src/${i}-${"界".repeat(45)}.ts`);
  for (const path of changed) f.put(path, "export const n = 1;");
  const p = f.profile({ changed, test: PASS });
  for (const path of changed) f.put(path, "export const n = 2;");
  const out = renderRepoProfile(p, f.root);
  assert.equal((out.match(/\[modified\]/g) ?? []).length, 6);
  assert.ok(estimateTokens(Buffer.byteLength(out), "profile.md") <= 300);
});

test("profile persistence scrubs secrets and refuses secret, binary and escaping file references", (t) => {
  const f = fixture(t);
  f.put(".env", "TOKEN=private-fixture-value"); f.put("src/binary.ts", Buffer.from([1, 0, 255]));
  f.put("image.png", Buffer.from([1, 2, 3])); f.put("src/code.ts", "export const code = 1;");
  const p = f.profile({ changed: [".env", "src/binary.ts", "image.png", "../outside.ts", "src/code.ts"],
    pins: ["Keep api_key=fixture-secret-value-12345 private.\nNever echo it."] });
  assert.deepEqual(p.entrypoints.map((e) => e.path), ["src/code.ts"]);
  const disk = readFileSync(join(f.snout, "profile.json"), "utf8");
  assert.ok(!disk.includes("fixture-secret-value")); assert.match(disk, /redacted/);
  assert.ok(!renderRepoProfile(p, f.root).includes("fixture-secret-value"));
  const forged = { ...p, entrypoints: [".env", "image.png", "src/binary.ts"].map((path) => ({ path, sha256: "0".repeat(64) })) };
  assert.deepEqual(saveRepoProfile(f.root, f.snout, forged).entrypoints, []);
  assert.doesNotMatch(renderRepoProfile(forged, f.root), /\.env|image.png|binary.ts/);
  f.put(".snout/profile.json", "malformed"); assert.equal(loadRepoProfile(f.root, f.snout), null);
  f.put(".snout/profile.json", JSON.stringify({ v: 99 })); assert.equal(loadRepoProfile(f.root, f.snout), null);
});

test("profile rejects symlink escapes at both the store and profile.json boundary", (t) => {
  const f = fixture(t), outside = join(f.home, "outside"); mkdirSync(outside);
  const p = detectRepoProfile(f.root);
  symlinkSync(outside, f.snout, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => saveRepoProfile(f.root, f.snout, p), /outside/);
  assert.throws(() => loadRepoProfile(f.root, f.snout), /outside/);
  unlinkSync(f.snout); mkdirSync(f.snout);
  const external = join(outside, "profile.json"); writeFileSync(external, JSON.stringify(p));
  try { symlinkSync(external, join(f.snout, "profile.json"), "file"); }
  catch (err) {
    if (!["EPERM", "EACCES"].includes(err.code)) throw err;
    // Directory links require no Windows symlink privilege and still exercise the exact filename boundary.
    symlinkSync(outside, join(f.snout, "profile.json"), "junction");
  }
  assert.throws(() => saveRepoProfile(f.root, f.snout, p), /outside/);
  assert.throws(() => loadRepoProfile(f.root, f.snout), /outside/);
  assert.deepEqual(JSON.parse(readFileSync(external, "utf8")), p);
});

test("profile CLI show is read-only; refresh, explicit pins and clear work as JSON", (t) => {
  const f = fixture(t);
  f.put("package.json", '{"name":"profile-cli","scripts":{"test":"node --test"}}');
  assert.equal(f.json(["profile", "show", "--json"]).project, "profile-cli"); assert.equal(existsSync(f.snout), false);
  assert.equal(f.json(["profile", "refresh", "--json"]).v, 1);
  assert.deepEqual(f.json(["profile", "pin", "Keep schema migrations reversible.", "--json"]).gotchas, ["Keep schema migrations reversible."]);
  assert.equal(f.json(["profile", "pin", "npm test", "--json"]).verifiedCommands[0].command, "npm test");
  assert.equal(f.json(["profile", "show", "--json"]).verifiedCommands.length, 1);
  assert.deepEqual(f.json(["profile", "clear", "--json"]), { cleared: true }); assert.equal(existsSync(join(f.snout, "profile.json")), false);
  assert.match(f.json(["profile", "pin", "--json"], undefined, 1).error, /Usage/);
  assert.match(f.run(["help", "--all"]), /snout profile/);
});

test("profile replacement stays atomic when the destination remains locked", (t) => {
  const f = fixture(t);
  const lib = new URL("../dist/lib.mjs", import.meta.url).href;
  const script = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    import assert from 'node:assert/strict';
    const { detectRepoProfile, saveRepoProfile } = await import(${JSON.stringify(lib)});
    const root = ${JSON.stringify(f.root)}, snout = ${JSON.stringify(f.snout)};
    const p = detectRepoProfile(root); saveRepoProfile(root, snout, p);
    const file = snout + '/profile.json', before = fs.readFileSync(file, 'utf8');
    const original = fs.renameSync;
    fs.renameSync = () => { const err = new Error('fixture lock'); err.code = 'EBUSY'; throw err; };
    syncBuiltinESMExports();
    try { assert.throws(() => saveRepoProfile(root, snout, { ...p, gotchas: ['Keep this pending.'] }), /fixture lock/); }
    finally { fs.renameSync = original; syncBuiltinESMExports(); }
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.ok(fs.readdirSync(snout).every(name => !name.startsWith('.tmp-')));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: f.root, env: f.env, encoding: "utf8", timeout: 15_000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Stop captures changed entrypoints and attributable hard constraints without a test run", (t) => {
  const f = fixture(t);
  f.put(".snout/config.json", JSON.stringify({ mode: "enforce", fastHooks: false }));
  f.put("src/parser.ts", "export const parsed = true;");
  const rule = "Never rewrite published schema migrations.";
  const path = f.put("changed.jsonl", [
    { type: "user", message: { content: `Implement the parser. ${rule}` } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "edit", name: "Edit", input: { file_path: join(f.root, "src/parser.ts") } }] } },
  ].map(JSON.stringify).join("\n"));
  f.run(["stop"], { cwd: f.root, session_id: "changed", transcript_path: path });
  const p = loadRepoProfile(f.root, f.snout);
  assert.deepEqual(p.entrypoints.map((entry) => entry.path), ["src/parser.ts"]);
  assert.deepEqual(p.verifiedCommands, []); assert.deepEqual(p.gotchas, [rule]);
  const proposed = lessons(storesFor(f.root, f.snout, f.home));
  assert.equal(proposed.length, 1); assert.equal(proposed[0].lesson.basis, "decision"); assert.equal(proposed[0].lesson.check, "verified");
});

test("Ruff checks on test files contribute only verified lint evidence", (t) => {
  const f = fixture(t);
  const runs = [
    ["cargo check", "finished", 0],
    ["ruff check tests/test_api.py", "All checks passed!", 0],
    ["python -m ruff check tests/test.py", "1 passed", 0],
    ["python3 -m ruff check tests/test_broken.py", "1 error", 1],
    ["ruff check src | cat", "All checks passed!", 0],
    ["ruff --version", "ruff 0.8.4", 0],
    ["ruff check --exit-zero src", "1 error", 0],
    ["ruff check -e src", "1 error", 0],
    ["ruff check --fix-only tests/test_api.py", "", 0],
    ["ruff check --diff src", "", 0],
    ["ruff check '--exit-zero' src", "1 error", 0],
    ["uv run ruff check --diff tests/test_api.py", "1 passed", 0],
    ["py -m ruff check --fix-only tests/test_api.py", "1 passed", 0],
    ["python -m ruff check --help", "usage", 0],
    ["ruff format tests/test_api.py", "1 file reformatted", 0],
    ["python -m ruff check tests/test_misc.py && echo done", "1 passed", 0],
  ];
  const parsed = sessionFacts(f.put("lint.jsonl", claudeRows(runs)), f.root);
  assert.equal(parsed.test, undefined);
  assert.deepEqual(parsed.verifiedCommands, [
    { command: runs[2][0], kind: "lint", exitCode: 0 },
    { command: runs[1][0], kind: "lint", exitCode: 0 },
    { command: runs[0][0], kind: "typecheck", exitCode: 0 },
  ]);
  const profile = f.profile(parsed);
  assert.equal(profile.verifiedCommands.length, 3);
  assert.match(renderRepoProfile(profile, f.root), /Verified lint: `python -m ruff check tests\/test\.py`/);
});

test("tool results require success evidence; manifests, prose and failing exits never verify a run", (t) => {
  const f = fixture(t);
  const path = f.put("runs.jsonl", claudeRows([["npm test", "7 passed", 1], ["npm run build", "compiled", 0], ["npm run lint", "lint clean", 2]]));
  const parsed = sessionFacts(path, f.root);
  assert.deepEqual(parsed.verifiedCommands, [{ command: "npm run build", kind: "build", exitCode: 0 }]);
  assert.match(parsed.test.result, /FAIL/);
  assert.deepEqual(f.profile(parsed).verifiedCommands.map((c) => c.command), ["npm run build"]);
  const pinned = f.profile({ pins: ["Always use npm test for validation."] });
  assert.ok(pinned.gotchas.includes("Always use npm test for validation."));
  assert.equal(pinned.verifiedCommands.length, 1);
});

for (const agent of ["claude", "codex", "gemini", "antigravity"]) test(`${agent} Stop refreshes profile and proposes one deduplicated recovery lesson`, (t) => {
  const f = fixture(t), session = "source-" + agent;
  f.put(".snout/config.json", JSON.stringify({ mode: "enforce", fastHooks: false }));
  const commands = [["npm test", "Error: parser mismatch\n1 failed", 1], ["npm test", "7 passed", 0], ["npm run build", "compiled", 0]];
  let transcript;
  if (agent === "claude") transcript = claudeRows(commands);
  if (agent === "codex") transcript = [
    { type: "session_meta", payload: { cwd: f.root } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Implement the parser and verify the tests." }] } },
    ...commands.flatMap(([command, output, code], i) => [
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c" + i, arguments: JSON.stringify({ cmd: command }) } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c" + i, output: { output, exit_code: code } } },
    ]),
  ].map(JSON.stringify).join("\n");
  if (agent === "gemini") transcript = JSON.stringify({ sessionId: session, messages: [
    { type: "user", content: "Implement the parser and verify the tests." },
    { type: "gemini", toolCalls: commands.map(([command, output, exitCode], i) => ({ id: "c" + i, name: "run_shell_command", args: { command }, status: "success", result: { output, exitCode } })) },
  ] });
  if (agent === "antigravity") transcript = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Implement the parser and verify the tests." },
    ...commands.flatMap(([command, output, code], i) => [
      { step_index: i * 2 + 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "c" + i, name: "run_command", args: { CommandLine: command } }] },
      { step_index: i * 2 + 2, type: "GENERIC", content: `Command exited with code ${code}.\n\nCommand output:\n${output}` },
    ]),
  ].map(JSON.stringify).join("\n");
  const path = f.put(agent === "gemini" ? "record.json" : "record.jsonl", transcript);
  const args = agent === "claude" ? ["stop"] : ["hook", agent, agent === "gemini" ? "AfterAgent" : "Stop"];
  const input = agent === "antigravity" ? { cwd: f.root, conversationId: session, transcriptPath: path, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }
    : { cwd: f.root, session_id: session, transcript_path: path };
  f.run(args, input);
  const p = loadRepoProfile(f.root, f.snout);
  assert.ok(p, "Stop automatically persists a profile");
  assert.ok(p.verifiedCommands.some((c) => c.command === "npm test"));
  assert.ok(p.verifiedCommands.some((c) => c.command === "npm run build"));
  const s = storesFor(f.root, f.snout, f.home);
  const proposals = lessons(s);
  assert.equal(proposals.length, 1); assert.equal(proposals[0].status, "proposed"); assert.equal(proposals[0].lesson.check, "verified");
  assert.equal(proposals[0].source.evidence, "npm test"); assert.match(proposals[0].text, /failed.*passed/);
  f.run(args, input); assert.equal(lessons(s).length, 1); assert.deepEqual(loadRepoProfile(f.root, f.snout), p);
  proposeSessionLesson(s, null, facts({ test: PASS, recovered: { command: "npm test", line: "Error: parser mismatch" } }), "another", agent);
  assert.equal(lessons(s).length, 1);
});

for (const agent of ["claude", "codex"]) test(`${agent} greetings add zero tokens while a fresh coding task carries verified commands`, (t) => {
  const f = fixture(t);
  f.put(".snout/config.json", JSON.stringify({ mode: "enforce", fastHooks: false }));
  f.profile({ test: PASS, pins: ["Keep migrations reversible."] });
  const prompt = (session, text) => {
    const out = f.json(agent === "claude" ? ["prompt-submit"] : ["hook", "codex", "UserPromptSubmit"], { cwd: f.root, session_id: session, prompt: text });
    return out.hookSpecificOutput?.additionalContext ?? "";
  };
  const helloAddedTokens = estimateTokens(Buffer.byteLength(prompt("hello", "hi")), "x.md");
  assert.equal(helloAddedTokens, 0);
  const carried = prompt("fresh", "Implement the parser in src/parser.ts.");
  assert.match(carried, /Verified test: `npm test`/); assert.match(carried, /Keep migrations reversible/);
  assert.ok(estimateTokens(Buffer.byteLength(carried), "x.md") < 450);
  assert.equal(prompt("fresh", "Continue implementing the parser."), "");
  writeHandoff(f.root, f.snout, { objective: "Implement the parser.", sourceHarness: "claude", hardConstraints: ["Keep migrations reversible."], openTasks: ["Verify parser"], testStatus: { ...PASS, passed: true } });
  const resume = prompt("resume", "Continue where we left off.");
  assert.equal((resume.match(/npm test/g) ?? []).length, 1);
  assert.match(resume, /npm test/);
});

test("automatic decisions require the user's exact evidence and never approve themselves", (t) => {
  const f = fixture(t), s = storesFor(f.root, f.snout, f.home);
  const rule = "Never rewrite published migrations.";
  assert.equal(proposeSessionLesson(s, null, facts({ rules: [rule] }), "unbacked", "codex"), null);
  const p = proposeSessionLesson(s, userPrincipal(f.root), facts({ rules: [rule], said: [rule] }), "backed", "codex");
  assert.equal(p.lesson.basis, "decision"); assert.equal(p.status, "proposed");
  assert.equal(lessons(s).length, 1);
});

test("Auto routes structural work by scope even when a scan comes first", () => {
  const available = ["claude", "codex"];
  const route = task => routeTask({ task, available });
  const billing = route("Refactor the cross-service billing flow");
  for (const task of [
    "Refactor the cross-service inventory flow",
    "Refactor inventory across services",
    "Bulk scan then cross-service refactor",
    "List all packages and perform a multi-file refactor",
    "List all files, then refactor across multiple files",
    "Scan the repo and migrate the helpers across packages",
  ]) assert.deepEqual(route(task), billing, task);
  assert.equal(route("Enumerate helpers, then refactor this one").tier, "balanced");
});

test("Auto keeps genuine inventories cheap without treating a topic or filename as a scan", () => {
  for (const task of [
    "Inventory the files in this project",
    "Please inventory dependencies",
    "Make an inventory of public APIs",
    "List all refactoring candidates across services",
    "Scan the repo for cross-service refactor candidates",
    "List all files matching *.refactor.ts",
    "Scan the repo for inventory tests",
  ]) {
    const result = routeTask({ task });
    assert.equal(result.shape, "bulk-scan", task);
    assert.equal(result.tier, "fast", task);
  }
  for (const [task, shape] of [
    ["Implement the inventory search tool", "general"],
    ["Update src/inventory/stock.ts to validate quantities", "general"],
    ["Compare inventory tracking options", "research"],
    ["What is the inventory limit?", "lookup"],
  ]) assert.equal(routeTask({ task }).shape, shape, task);
});

test("router v2 selects cost tiers, promotes long refactors and preserves custom providers", () => {
  for (const [task, shape, tier, cost] of [
    ["What is the configured timeout?", "lookup", "fast", "low"], ["Find the line/value for PORT", "lookup", "fast", "low"],
    ["How many retries are configured?", "lookup", "fast", "low"], ["How long is the session timeout?", "lookup", "fast", "low"],
    ["Read config/app.json and report the port", "lookup", "fast", "low"],
    ["What is the port in config.json and fix the timeout bug?", "general", "balanced", "medium"],
    ["Check config for the API port", "lookup", "fast", "low"], ["Where is basketTotal defined?", "lookup", "fast", "low"],
    ["Fix a typo", "quick-edit", "fast", "low"], ["List all source files", "bulk-scan", "fast", "low"],
    ["Debug an intermittent crash", "deep-debug", "deep", "high"], ["Design a system for sync", "architecture", "deep", "high"],
    ["Refactor this helper", "refactor", "balanced", "medium"], ["Review the API", "audit-review", "balanced", "medium"],
    ["Research storage options", "research", "balanced", "medium"], ["Refactor across multiple files", "refactor", "deep", "high"],
    ["Refactor the cross-service billing flow", "refactor", "deep", "high"],
  ]) {
    const r = routeTask({ task }); assert.equal(r.shape, shape, task); assert.equal(r.tier, tier, task); assert.equal(r.estimatedTierCost, cost);
    if (tier === "fast") assert.match(r.savingsNote, /pricing/);
  }
  assert.equal(routeTask({ task: "Resume the handoff and check drift" }).handoffRecommended, true);
  const legacy = { shape: "general", tier: "balanced", profile: { harness: null, model: "custom" }, rationale: "custom", contextRisk: "low", handoffRecommended: false, compactionHint: "bounded" };
  assert.equal(routeTask({ task: "Any task" }, { route: () => legacy }), legacy);
});

test("send codex --write opts into workspace-write only; defaults and non-Codex targets stay explicit", (t) => {
  const f = fixture(t);
  if (process.platform === "win32") {
    const path = join(f.bin, "node_modules", "fixture", "codex.cjs"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "throw new Error('dry run must not execute');");
    writeFileSync(join(f.bin, "codex.cmd"), '@ECHO off\r\n"%dp0%\\node_modules\\fixture\\codex.cjs" %*\r\n');
  } else writeFileSync(join(f.bin, "codex"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  const plan = f.json(["send", "codex", "--write", "Implement the parser", "--dry-run", "--json"]);
  const i = plan.command.args.indexOf("exec"); assert.deepEqual(plan.command.args.slice(i, i + 3), ["exec", "-s", "workspace-write"]);
  assert.ok(plan.command.args.every((arg) => !arg.startsWith("--dangerously-bypass-")));
  const plain = f.json(["send", "codex", "Implement the parser", "--dry-run", "--json"]);
  assert.ok(!plain.command.args.includes("-s")); assert.equal(existsSync(f.snout), false);
  const resolver = () => ({ file: process.execPath, args: [] });
  assert.throws(() => buildSendInvocation("claude", "Implement parser", undefined, resolver, true), /only for codex/);
  assert.deepEqual(readdirSync(f.root), []);
});
