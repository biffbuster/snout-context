import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSendInvocation, listHandoffs, sendTask, writeHandoff } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const LIB = new URL("../dist/lib.mjs", import.meta.url).href;
const TASK = 'Check "quoted text" & | %PATH% ^ ! ; $(echo nope)\nKeep trailing spaces  ';
const SECRET = "fixture-secret-value-5291";
const WIN = process.platform === "win32";

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const parent = mkdtempSync(join(temp, "snout-send-"));
  const root = join(parent, "project"), bin = join(parent, "fake path"), home = join(parent, "home");
  for (const dir of [root, bin, home]) mkdirSync(dir);
  t.after(() => {
    const actual = realpathSync(parent);
    assert.match(relative(temp, actual), /^snout-send-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true });
  });
  const recorded = join(home, "argv.json");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:path$|snout_|claude_|codex_|git_)/i.test(key)));
  Object.assign(env, { PATH: bin, HOME: home, USERPROFILE: home, APPDATA: home, SNOUT_HOME: home, SNOUT_CONFIG_DIR: home,
    SEND_TEST_ARGS: recorded, SEND_TEST_LIB: LIB, SNOUT_IMPORT: "off" });
  const put = (file, content, mode) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { mode });
    return file;
  };
  const note = (args, opts) => writeHandoff(root, join(root, ".snout"), args, opts);
  const handoffs = () => listHandoffs(join(root, ".snout"));
  const fake = (name, body = "") => {
    const script = [
      'const { writeFileSync } = require("node:fs");',
      "writeFileSync(process.env.SEND_TEST_ARGS, JSON.stringify(process.argv.slice(2)));",
      body,
    ].join("\n");
    if (!WIN) return put(join(bin, name), "#!" + process.execPath + "\n" + script, 0o755);
    const file = put(join(bin, "node_modules", "send-fixture", name + ".cjs"), script);
    put(join(bin, name + ".cmd"), '@ECHO off\r\nEXIT /B 99\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\send-fixture\\' + name + '.cjs" %*\r\n');
    return file;
  };
  const invoke = (args, overrides = {}, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, CLI, ...args], {
    cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 15_000, windowsHide: true, shell: false,
  });
  const run = (args, overrides, nodeArgs) => invoke(["send", ...args], overrides, nodeArgs);
  const json = (args, expected = 0, overrides, nodeArgs) => {
    const out = run([...args, "--json"], overrides, nodeArgs);
    assert.equal(out.status, expected, out.stderr || out.stdout || String(out.error));
    return JSON.parse(out.stdout);
  };
  return { parent, root, home, bin, recorded, put, note, handoffs, fake, invoke, run, json };
}

test("Windows send isolates the npm Codex launcher without changing other executables or permissions", {skip: !WIN}, t => {
  const f = fixture(t);
  const marker = { CODEX_WINDOWS_REGISTERED_CORE: "desktop-only-marker" };
  const script = 'require("node:fs").writeFileSync(process.env.SEND_TEST_ARGS, JSON.stringify([process.env.CODEX_WINDOWS_REGISTERED_CORE ?? null,...process.argv.slice(2)]));';
  const task = "Explain @openai/codex/bin/codex.js";
  f.fake("codex", script);
  f.json(["codex", task, "--no-handoff"], 0, marker);
  assert.deepEqual(JSON.parse(readFileSync(f.recorded, "utf8")), ["desktop-only-marker", "exec", task]);
  f.put(join(f.bin,"node_modules","@openai","codex","bin","codex.js"), script);
  f.put(join(f.bin,"codex.cmd"), '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  f.json(["codex", task, "--no-handoff"], 0, marker);
  assert.deepEqual(JSON.parse(readFileSync(f.recorded, "utf8")), [null, "exec", task]);
});

test("auto routes only to runnable CLIs, uses explicit profiles and leaves no project state on dry runs", (t) => {
  const f = fixture(t);
  f.put(join(f.root, "CLAUDE.md"), "workspace marker without a runnable CLI");
  f.fake("cursor");
  f.fake("code");
  const script = f.fake("gemini");
  const config = join(f.home, "config.json");
  f.put(config, JSON.stringify({ routeProfiles: { cursor: { fast: "editor-model" }, gemini: { fast: "vendor/model-2" } } }));
  const args = ["auto", "Fix a typo", "--from", "vscode", "--dry-run"];
  const first = f.json(args);
  assert.equal(first.target, "gemini");
  assert.equal(first.routed, true);
  assert.equal(first.model, "vendor/model-2");
  assert.deepEqual(first.command.args, [...(WIN ? [script] : []), "-m", "vendor/model-2", "-p", "Fix a typo"]);
  assert.equal(first.dryRun, true);
  assert.equal(first.exitCode, null);
  assert.equal(first.postHandoffId, null);
  assert.equal(f.json([...args, "--model", "explicit.3"]).model, "explicit.3");
  for (const gemini of [{}, { fast: "fast" }, { fast: "Deep" }, { fast: "--unsafe" }]) {
    f.put(config, JSON.stringify({ routeProfiles: { gemini } }));
    const plain = f.json(args);
    assert.equal(plain.model, null);
    assert.deepEqual(plain.command.args.slice(-2), ["-p", "Fix a typo"]);
    assert.ok(!plain.command.args.includes("-m"));
  }
  assert.equal(existsSync(f.recorded), false);
  assert.equal(existsSync(join(f.root, ".snout")), false);
});

test("explicit adapters produce exact argv and use no permission overrides", (t) => {
  const f = fixture(t);
  const expected = {
    claude: ["--model", "model-1", "-p", TASK],
    codex: ["exec", "-m", "model-1", TASK],
    agy: ["-p", TASK],
    gemini: ["-m", "model-1", "-p", TASK],
  };
  for (const [target, args] of Object.entries(expected)) {
    const file = f.fake(target);
    const result = f.json([target, TASK, "--model", "model-1", "--dry-run"]);
    assert.equal(result.target, target === "agy" ? "antigravity" : target);
    assert.equal(result.model, target === "agy" ? null : "model-1");
    assert.equal(result.routed, false);
    assert.equal(result.usedHandoffId, null);
    assert.equal(result.handoffTokensEst, 0);
    assert.deepEqual(result.command, { file: WIN ? process.execPath : file, args: [...(WIN ? [file] : []), ...args] });
  }
  const fallback = fixture(t);
  const file = fallback.fake("antigravity");
  assert.deepEqual(fallback.json(["agy", TASK, "--dry-run"]).command.args, [...(WIN ? [file] : []), "-p", TASK]);
  assert.deepEqual(buildSendInvocation("agy", TASK, undefined, (name) => name === "agy" ? { file: process.execPath, args: [] } : undefined).args, ["-p", TASK]);
  assert.equal(existsSync(f.recorded), false);
});

test("dry-run handoffs stay bounded, check linked Git and file drift without spawning, and honor explicit IDs", (t) => {
  const f = fixture(t);
  f.fake("codex");
  f.put(join(f.root, "retry.ts"), "export const retries = 2;\n");
  const original = f.note({ objective: "Earlier retry decision", sourceHarness: "claude", branch: "topic",
    baseCommit: "111111111111", changedFiles: ["retry.ts"], openTasks: Array.from({ length: 12 }, (_, i) => "Step " + i + " detail ".repeat(120)) });
  const record = join(f.root, ".snout", "handoffs", original.id + ".json");
  f.put(record, JSON.stringify({ ...original, objective: "Earlier retry decision password=" + SECRET }));
  const other = f.note({ objective: "Unrelated work", branch: "other", baseCommit: "222222222222" });
  f.put(join(f.root, "retry.ts"), "export const retries = 3;\n");
  f.put(join(f.root, ".git"), "gitdir: ../git-meta/worktrees/project\n");
  f.put(join(f.parent, "git-meta", "worktrees", "project", "HEAD"), "ref: refs/heads/topic\n");
  f.put(join(f.parent, "git-meta", "worktrees", "project", "commondir"), "../..\n");
  f.put(join(f.parent, "git-meta", "packed-refs"), "2".repeat(40) + " refs/heads/topic\n");
  const attempted = join(f.home, "spawn-attempted");
  const guard = f.put(join(f.home, "deny-child.mjs"), [
    'import cp from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { writeFileSync } from "node:fs";',
    'for (const key of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) cp[key] = () => {',
    '  writeFileSync(process.env.SEND_ATTEMPT, key); throw new Error("unexpected child process");',
    '}; syncBuiltinESMExports();',
  ].join("\n"));
  const args = ["codex", TASK, "--dry-run"];
  const result = f.json(args, 0, { SEND_ATTEMPT: attempted }, ["--import", pathToFileURL(guard).href]);
  assert.equal(existsSync(attempted), false);
  assert.equal(result.usedHandoffId, original.id);
  assert.deepEqual(result.driftedFiles, [{ path: "retry.ts", reason: "modified" }]);
  assert.ok(result.handoffTokensEst > 0 && result.handoffTokensEst <= 450, result.handoffTokensEst);
  assert.ok(result.promptTokensEst > result.handoffTokensEst);
  const prompt = result.command.args.at(-1);
  assert.match(prompt, /Earlier retry decision password=\[redacted\]/);
  assert.match(prompt, /1 file drifted.*HEAD moved to 222222222222/);
  assert.ok(prompt.endsWith("\n\nTask:\n" + TASK));
  assert.ok(!prompt.includes(SECRET));
  assert.equal(f.json([...args, "--id", other.id]).usedHandoffId, other.id);
  assert.equal(f.json([...args, "--no-handoff"]).command.args.at(-1), TASK);
  assert.equal(f.handoffs().length, 2);
});

test("handoff preview and Codex receive the explicitly selected older checkpoint", async (t) => {
  const f = fixture(t);
  f.fake("codex");
  const file = join(f.root, "retry.ts");
  f.put(file, "export const retries = 2;");
  const older = f.note({ objective: "Investigate the retry policy", sourceHarness: "claude", changedFiles: ["retry.ts"],
    decisions: [{ text: "Cap retries at two.", files: ["retry.ts"] }] });
  await new Promise((done) => setTimeout(done, 10));
  const newer = f.note({ objective: "Investigate timeouts", sourceHarness: "claude",
    decisions: ["Use a one-second timeout."] });
  const preview = (flags, expected = 0) => {
    const out = f.invoke(["handoff", "to", "codex", ...flags, "--json"]);
    assert.equal(out.status, expected, out.stderr || out.stdout);
    return JSON.parse(out.stdout);
  };
  assert.equal(preview([]).packet.id, newer.id);
  const selected = preview(["--id", older.id, "--from", "claude"]);
  assert.equal(selected.packet.id, older.id);
  assert.match(selected.prompt, /Cap retries at two/);
  assert.doesNotMatch(selected.prompt, /one-second timeout/);
  assert.match(preview(["--id", "ho_missing"], 1).error, /Checkpoint no longer exists/);
  assert.match(preview(["--id", "../wrong"], 1).error, /Invalid handoff id/);
  assert.match(preview(["--id"], 1).error, /Expected a value/);
  assert.match(preview(["--id", older.id, "--objective", "Another task"], 1).error, /Choose either/);
  assert.match(preview(["--id", older.id, "--id", newer.id], 1).error, /only one handoff id/);
  assert.match(preview(["--id", older.id, "--from", "gemini"], 1).error, /another harness/);
  assert.equal(f.handoffs().length, 2);
  const printed = f.invoke(["handoff", "to", "codex", "--id", older.id, "--print"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout.trimEnd(), selected.prompt);
  f.put(file, "export const retries = 3;");
  const drifted = preview(["--id", older.id]);
  assert.ok(drifted.prompt.startsWith(selected.prompt));
  assert.match(drifted.prompt, /Drift warning:.*retry\.ts/);
  const result = f.json(["codex", TASK, "--id", older.id]);
  assert.equal(result.usedHandoffId, older.id);
  assert.deepEqual(JSON.parse(readFileSync(f.recorded, "utf8")), ["exec", drifted.prompt + "\n\nTask:\n" + TASK]);
});

test("a fake CLI receives the exact multiline task and Windows shim text is never executed", (t) => {
  const f = fixture(t);
  f.fake("codex", 'process.stdout.write("native stdout\\n"); process.stderr.write("native stderr\\n");');
  const result = f.json(["codex", TASK]);
  assert.deepEqual(JSON.parse(readFileSync(f.recorded, "utf8")), ["exec", TASK]);
  assert.equal(result.stdout, "native stdout\n");
  assert.equal(result.stderr, "native stderr\n");
  assert.equal(result.exitCode, 0);
  assert.equal(result.usedHandoffId, null);
  const [saved] = f.handoffs();
  assert.equal(saved.id, result.postHandoffId);
  assert.equal(saved.sourceHarness, "codex");
  assert.equal(saved.testStatus, undefined);
});

test("failed children keep their exit code and do not save a success checkpoint", (t) => {
  const f = fixture(t);
  f.fake("claude", 'process.stderr.write("child error\\n"); process.exitCode = 23;');
  const args = ["claude", "Investigate the failed call"];
  const json = f.json(args, 23);
  assert.equal(json.exitCode, 23);
  assert.equal(json.stderr, "child error\n");
  assert.equal(json.postHandoffId, null);
  const human = f.run(args);
  assert.equal(human.status, 23);
  assert.equal(human.stdout, "");
  assert.equal(human.stderr, "child error\n");
  assert.deepEqual(readdirSync(join(f.root, ".snout")), ["route-outcomes.jsonl"]);
  const receipts = readFileSync(join(f.root, ".snout/route-outcomes.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(receipts.length, 2);
  assert.ok(receipts.every((row) => row.exitCode === 23 && row.passed === false));
});

test("JSON capture is bounded and scrubs both output and displayed execution metadata", (t) => {
  const f = fixture(t);
  f.fake("gemini", 'process.stdout.write(("line\\n").repeat(5000)); process.stderr.write(process.argv.at(-1));');
  const task = "Use password=" + SECRET;
  const result = f.json(["gemini", task]);
  assert.equal(result.outputTruncated, true);
  assert.ok(Buffer.byteLength(result.stdout) <= 16 * 1024 && result.stdout.startsWith("line\n"));
  assert.equal(result.stderr, "Use password=[redacted]");
  assert.equal(result.command.args.at(-1), "Use password=[redacted]");
  assert.equal(JSON.parse(readFileSync(f.recorded, "utf8")).at(-1), task);
  assert.equal(f.handoffs()[0].objective, "Use password=[redacted]");
});

test("a successful child preserves a newer hook checkpoint, including an updated session ID", (t) => {
  const f = fixture(t);
  const prior = f.note({ objective: "Before the child", sourceHarness: "codex" }, { sessionId: "fake-session" });
  f.fake("codex", [
    "void import(process.env.SEND_TEST_LIB).then(({ writeHandoff }) => {",
    '  writeHandoff(process.cwd(), ".snout", { objective: "Saved by child hook", sourceHarness: "codex" }, { sessionId: "fake-session" });',
    "});",
  ].join("\n"));
  const result = f.json(["codex", "Continue", "--no-handoff", "--model", "model.1"]);
  assert.equal(result.usedHandoffId, null);
  assert.equal(result.postHandoffId, prior.id);
  const saved = f.handoffs();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].objective, "Saved by child hook");
});

test("the injectable runner writes a fallback from live git changes without claiming a test passed", async (t) => {
  const f = fixture(t);
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: f.root, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr || String(r.error));
  };
  git("init", "-q");
  f.put(join(f.root, "retry.ts"), "export const retries = 3;\n");
  git("add", "retry.ts");
  const result = await sendTask(f.root, { target: "codex", task: "Continue retry work", model: "vendor/model-2" }, {
    resolveBin: () => ({ file: process.execPath, args: [] }),
    async runner(invocation, cwd, capture) {
      assert.equal(cwd, f.root);
      assert.equal(capture, false);
      assert.deepEqual(invocation.args, ["exec", "-m", "vendor/model-2", "Continue retry work"]);
      return { exitCode: 0 };
    },
  });
  const [saved] = f.handoffs();
  assert.equal(result.postHandoffId, saved.id);
  assert.equal(saved.sourceModel, "vendor/model-2");
  assert.deepEqual(saved.changedFiles.map((entry) => entry.path), ["retry.ts"]);
  assert.match(saved.changedFiles[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(saved.testStatus, undefined);
});

test("invalid arguments or unsupported PATH entries fail before launching any CLI", (t) => {
  const f = fixture(t);
  f.fake("codex");
  const failures = [
    [["cursor", "Task"], /Choose claude/],
    [["codex", "Task", "--model", "-wrong"], /Invalid model/],
    [["codex", "Task", "--model", "invalid\n"], /Invalid model/],
    [["codex", "Task", "--model", "model&flag"], /Invalid model/],
    [["codex", "--approval-mode"], /cannot start with a dash/],
    [["codex", "Task", "--id", "../outside"], /Invalid handoff id/],
    [["codex", "Task", "--id", "ho_missing"], /No handoff found/],
    [["codex", "Task", "--id", "ho_missing", "--no-handoff"], /either --id or --no-handoff/],
    [["codex", "Task", "--from", "unknown"], /Unsupported source/],
    [["codex", "Task", "--extra"], /Unknown send option/],
    [["gemini", "Task", "--dry-run"], /No usable gemini CLI/],
  ];
  for (const [args, error] of failures) assert.match(f.json(args, 1).error, error);
  assert.equal(existsSync(f.recorded), false);
  assert.equal(existsSync(join(f.root, ".snout")), false);
  const missing = fixture(t);
  missing.fake("cursor");
  missing.fake("code");
  missing.put(join(missing.bin, WIN ? "claude.cmd" : "claude"), "Unsupported launcher", 0o644);
  assert.match(missing.json(["auto", "Task", "--dry-run"], 1).error, /claude, codex, agy \(or antigravity\), or gemini/);
});

test("linked .snout state and linked handoff directories cannot escape the project", (t) => {
  for (const path of [".snout", ".snout/handoffs"]) {
    const f = fixture(t);
    f.fake("claude");
    const link = join(f.root, path);
    mkdirSync(dirname(link), { recursive: true });
    const outside = join(f.parent, "external");
    mkdirSync(outside);
    symlinkSync(outside, link, WIN ? "junction" : "dir");
    assert.match(f.json(["claude", "Task", "--dry-run"], 1).error, /outside the project/);
    assert.match(f.json(["claude", "Task", "--no-handoff"], 1).error, /outside the project/);
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(existsSync(f.recorded), false, basename(link));
  }
});
