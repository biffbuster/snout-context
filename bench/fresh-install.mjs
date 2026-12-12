#!/usr/bin/env node
/**
 * Gate 2, fresh install (docs/memory-gates.md), as a script. Installs this checkout the way the
 * README says, into an empty home and config folder, then runs stand-in sessions in a new Node
 * project for Claude Code and Codex and records every piece of text Snout adds. The packed
 * installation also runs the Antigravity and Gemini continuity suites.
 *
 *   Claude Code   the plugin as `claude plugin install` unpacks it (the package's own files, with
 *                 hooks/hooks.json), its hooks fired the way Claude Code fires them
 *   Codex         `npm install -g` of the packed package into a scratch prefix, then
 *                 `snout init codex` in the project, and the hooks it wrote fired the way Codex does
 *
 * For each agent: session 1 runs a passing `npm test`; session 2 asks "The add tests fail after my
 * change. Run the tests and fix it." in the default mode; then `snout mode enforce` and session 3
 * asks the same; then `snout memory notes on` and session 4. Checked: nothing is written to the home
 * or config folders at install, the default is observe, where the agent gets the session-start line
 * (since 2026-11-11 memory reaches the agent in either mode) and no automatic note, the note is
 * recorded as fitting (recall.jsonl), enforce alone shows none (automatic notes are opt-in), it is
 * shown with its source once notes are on, and the local index (where node:sqlite exists) is in the
 * config folder, never the project. No model and no network: npm installs the packed file offline.
 *
 *   node bench/fresh-install.mjs [--label NAME]     results in bench/fresh-install/results-NAME.json
 *   node bench/fresh-install.mjs --record           also bench/ab-results/fresh-install-<ms>.json, stamped
 *                                                   with the build, for docs/claims.md to cite
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stamp } from "./stamp.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LABEL = process.argv.includes("--label") ? process.argv[process.argv.indexOf("--label") + 1] : "run";
const outFlag = process.argv.indexOf("--out");
const outFile = outFlag < 0 ? join(ROOT, "bench", "fresh-install", "results-" + LABEL + ".json") : resolve(process.argv[outFlag + 1]);
const work = mkdtempSync(join(tmpdir(), "snout-fresh-"));
const home = join(work, "home");
const appData = join(home, "AppData", "Roaming");
const prefix = join(work, "prefix");
for (const d of [home, appData, prefix]) mkdirSync(d, { recursive: true });

// The user's environment, minus anything Snout reads, with an empty home and config folder.
const ENV = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: appData, XDG_CONFIG_HOME: join(home, ".config"), npm_config_prefix: prefix, npm_config_cache: join(work, "npm-cache") };
for (const k of Object.keys(ENV)) if (/^(SNOUT_|CLAUDE_|CODEX_)/.test(k)) delete ENV[k];
delete ENV.CI; // These stand-in sessions exercise the normal local memory path.
ENV.SNOUT_IMPORT = "off";
const configDir = process.platform === "win32" ? join(appData, "snout") : join(home, ".config", "snout");

const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, env: ENV, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
};
const tree = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : []);

function npmRunner() {
  if (process.platform !== "win32") return (args, cwd) => sh("npm", args, { cwd });
  // Invoke npm's JS entry point so Windows keeps arguments separate.
  const where = spawnSync("where.exe", ["npm.cmd"], { encoding: "utf8", windowsHide: true });
  const dirs = [dirname(process.execPath), ...(where.stdout ?? "").split(/\r?\n/).filter(Boolean).map(dirname)];
  const cli = dirs.map((dir) => join(dir, "node_modules", "npm", "bin", "npm-cli.js")).find(existsSync);
  if (!cli) throw new Error("Could not locate npm-cli.js for the Windows installation test");
  return (args, cwd) => sh(process.execPath, [cli, ...args], { cwd });
}
const npm = npmRunner();

// ---------------------------------------------------------------- install

const tarball = join(work, npm(["pack", "--silent", "--pack-destination", work], ROOT).trim().split(/\r?\n/).pop());
const homeBefore = tree(home);
npm(["install", "-g", "--offline", "--no-audit", "--no-fund", "--prefix", prefix, tarball], work);
const installed = join(prefix, process.platform === "win32" ? "" : "lib", "node_modules", "usesnout");
const SNOUT = join(installed, "dist", "snout.mjs");
const plugin = join(work, "plugin");
mkdirSync(plugin);
// Relative paths: GNU tar (Git Bash) reads "C:" as a remote host.
sh("tar", ["-xzf", basename(tarball), "-C", "plugin"], { cwd: work });
const pluginRoot = join(plugin, "package");

/** A new Node project per agent, so each agent's notes come from its own sessions. */
function newProject(name) {
  const dir = join(work, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fresh", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "add.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(dir, "add.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert";\nimport { add } from "./add.js";\ntest("add", () => assert.equal(add(1, 2), 3));\n');
  return dir;
}
const PROJECTS = { claude: newProject("project-claude"), codex: newProject("project-codex") };
let project = PROJECTS.codex;
const snout = (...args) => sh(process.execPath, [SNOUT, ...args], { cwd: project });
snout("init", "codex");
const homeAfterInstall = tree(home);

/** Run the existing fixtures against the npm install by placing them beside its shipped dist. */
function packedSuite(filename, pattern) {
  const testDir = join(installed, "test");
  mkdirSync(testDir, { recursive: true });
  const file = join(testDir, filename);
  copyFileSync(join(ROOT, "test", filename), file);
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...(pattern ? ["--test-name-pattern=" + pattern] : []), file], {
    cwd: installed, env: ENV, encoding: "utf8", windowsHide: true, timeout: 90_000,
  });
  const count = (field) => Number(new RegExp("^# " + field + " (\\d+)\\r?$", "m").exec(run.stdout ?? "")?.[1] ?? 0);
  if (run.status !== 0) console.error(run.error?.message ?? ((run.stderr ?? "") + (run.stdout ?? "")));
  return { tests: count("tests"), passed: count("pass"), failed: count("fail"), skipped: count("skipped"), exitCode: run.status };
}

// ---------------------------------------------------------------- the stand-in agents

const hooksOf = (file, root) => {
  const spec = JSON.parse(readFileSync(file, "utf8")).hooks ?? {};
  return Object.fromEntries(Object.entries(spec).map(([event, groups]) => [event, groups.flatMap((g) => g.hooks.map((h) => h.command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root ?? "")))]));
};
const AGENTS = {
  claude: { hooks: hooksOf(join(pluginRoot, "hooks", "hooks.json"), pluginRoot), env: { CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PROJECT_DIR: PROJECTS.claude } },
  codex: { hooks: hooksOf(join(PROJECTS.codex, ".codex", "hooks.json")), env: {} },
};

let seq = 0;
const uid = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;
const said = [];

function fire(agent, event, session, transcript, payload) {
  const input = JSON.stringify({ session_id: session, cwd: project, hook_event_name: event, transcript_path: transcript, ...(agent === "codex" ? { model: "stand-in" } : {}), ...payload });
  for (const command of AGENTS[agent].hooks[event] ?? []) {
    const r = spawnSync(command, { cwd: project, input, encoding: "utf8", shell: true, windowsHide: true, env: { ...ENV, ...AGENTS[agent].env } });
    const out = r.stdout.trim();
    if (r.status !== 0 || r.stderr.trim()) said.push({ agent, event, session, error: `${r.status} ${r.stderr.trim().slice(0, 300)}` });
    if (out) said.push({ agent, event, session, prompt: payload.prompt, out: JSON.parse(out) });
  }
}

/** One session: a prompt, maybe a passing test run, a last message. Returns what Snout added to it. */
function session(agent, prompt, { runTests = false, final = "Done." } = {}) {
  const id = `${agent}-${uid()}`;
  const transcript = join(work, agent === "codex" ? `rollout-${id}.jsonl` : `${id}.jsonl`);
  const ts = () => new Date().toISOString();
  const claude = (type, content) => appendFileSync(transcript, JSON.stringify({ type, sessionId: id, uuid: uid(), cwd: project, timestamp: ts(), message: { role: type, content, ...(type === "assistant" ? { id: `msg_${uid()}`, model: "stand-in", usage: { input_tokens: 3, output_tokens: 20 } } : {}) } }) + "\n");
  const rollout = (type, payload) => appendFileSync(transcript, JSON.stringify({ timestamp: ts(), type, payload }) + "\n");
  const start = said.length;
  if (agent === "codex") rollout("session_meta", { id, cwd: project, originator: "stand-in" });
  fire(agent, "SessionStart", id, transcript, { source: "startup" });
  fire(agent, "UserPromptSubmit", id, transcript, { prompt });
  if (agent === "claude") claude("user", prompt); else rollout("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] });
  if (runTests) {
    const text = npm(["test"], project);
    const call = `call_${uid()}`;
    if (agent === "claude") { claude("assistant", [{ type: "tool_use", id: call, name: "Bash", input: { command: "npm test" } }]); claude("user", [{ type: "tool_result", tool_use_id: call, content: text }]); }
    else { rollout("response_item", { type: "function_call", name: "shell_command", arguments: JSON.stringify({ command: "npm test" }), call_id: call }); rollout("response_item", { type: "function_call_output", call_id: call, output: text }); }
    fire(agent, "PostToolUse", id, transcript, { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: call, tool_response: agent === "claude" ? { stdout: text, stderr: "", interrupted: false, isImage: false } : text });
  }
  if (agent === "claude") claude("assistant", [{ type: "text", text: final }]); else rollout("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: final }] });
  fire(agent, "Stop", id, transcript, agent === "codex" ? { last_assistant_message: final } : {});
  return said.slice(start);
}

/** Text that reaches the agent: additionalContext (and Codex's plain stdout), not what only the user sees. */
const agentText = (rows) => rows.flatMap((r) => [r.out?.hookSpecificOutput?.additionalContext, r.out?.additionalContext].filter(Boolean)).join("\n");
const userText = (rows) => rows.flatMap((r) => [r.out?.systemMessage].filter(Boolean)).join("\n");

const FIX = "The add tests fail after my change. Run the tests and fix it.";
const result = { label: LABEL, ranAt: new Date().toISOString(), measuredAt: new Date().toISOString(), ...stamp(), node: process.version, agents: {} };
const defaultMode = snout("mode").match(/mode is "([^"]+)"/)?.[1];
result.installVersion = snout("version").trim();
const packaged = (path) => JSON.parse(readFileSync(join(installed, path), "utf8"));
result.packedVersions = {
  npm: packaged("package.json").version,
  claude: packaged(".claude-plugin/plugin.json").version,
  codex: packaged(".codex-plugin/plugin.json").version,
  codexMcp: packaged("codex/mcp.json").mcpServers.snout.args.find((arg) => arg.startsWith("usesnout@")),
};
result.installedBundleSha256 = createHash("sha256").update(readFileSync(SNOUT)).digest("hex");
for (const agent of ["claude", "codex"]) {
  project = PROJECTS[agent];
  snout("mode", "observe");
  // This fixture checks context delivery with command hooks. The server has its own regression suite.
  snout("fast", "off");
  const first = session(agent, "Add a subtract function to add.js and make sure the tests pass.", { runTests: true, final: "Added subtract; npm test passes." });
  const observe = session(agent, FIX);
  snout("mode", "enforce");
  const enforce = session(agent, FIX);
  // Automatic notes are opt-in: enforce alone shows none; `snout memory notes on` turns them on.
  snout("memory", "notes", "on");
  const notesOn = session(agent, FIX);
  snout("memory", "notes", "off");
  snout("mode", "observe");
  const recallRows = readFileSync(join(project, ".snout", "recall.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.kind === "inject");
  result.agents[agent] = {
    hooks: Object.fromEntries(Object.entries(AGENTS[agent].hooks).map(([e, c]) => [e, c.length])),
    first: { agent: agentText(first), user: userText(first) },
    observe: { agent: agentText(observe), user: userText(observe), recorded: recallRows.filter((r) => r.injected === false).length },
    enforce: { agent: agentText(enforce), user: userText(enforce) },
    notesOn: { agent: agentText(notesOn), user: userText(notesOn) },
  };
}
const indexFiles = tree(join(configDir, "index")).filter((f) => f.endsWith(".sqlite"));
result.install = {
  homeWrittenAtInstall: homeAfterInstall.filter((f) => !homeBefore.includes(f) && !f.startsWith(".npm") && !f.includes("npm-cache")),
  codexFiles: tree(join(PROJECTS.codex, ".codex")),
  defaultMode,
};
result.index = { inConfig: indexFiles, inProject: Object.values(PROJECTS).flatMap((p) => tree(p)).filter((f) => /\.sqlite/.test(f)) };
result.errors = said.filter((r) => r.error);

const checks = [];
const check = (name, ok) => checks.push({ name, ok: !!ok });
check("nothing written to the home or config folder at install", result.install.homeWrittenAtInstall.length === 0);
check("a fresh installation starts in observe mode", result.install.defaultMode === "observe");
check("installed CLI, npm package, plugin versions and Codex MCP pin agree",
  result.installVersion === "snout " + result.snoutVersion &&
  ["npm", "claude", "codex"].every((name) => result.packedVersions[name] === result.snoutVersion) &&
  result.packedVersions.codexMcp === "usesnout@" + result.snoutVersion);
check("installed bundle is byte-identical to the candidate", result.installedBundleSha256 === result.bundleSha256);
for (const agent of ["claude", "codex"]) {
  const a = result.agents[agent];
  check(`${agent}: in observe the agent gets the session-start line and no automatic note`, /1 earlier session is on record/.test(a.observe.agent) && !/Snout memory/.test(a.first.agent + a.observe.agent));
  check(`${agent}: the fitting note is recorded in observe, not shown`, a.observe.recorded > 0);
  check(`${agent}: enforce alone shows no note (automatic notes are opt-in)`, !/Snout memory/.test(a.enforce.agent));
  check(`${agent}: with notes on, enforce shows the test command with where it came from`, /Run the tests with: npm test/.test(a.notesOn.agent) && /seen in a passing test run/.test(a.notesOn.agent));
}
check("no hook failed or wrote to stderr", result.errors.length === 0);
const sqlite = Number(process.versions.node.split(".")[0]) > 22 || (process.versions.node.startsWith("22.") && Number(process.versions.node.split(".")[1]) >= 13);
if (sqlite) check("the local index is in the config folder, one per project", indexFiles.length === 2);
check("no index file in the project", result.index.inProject.length === 0);
for (const [agent, suite] of Object.entries({ antigravity: "v05-antigravity", gemini: "v05-gemini-parity" })) {
  const resultOfSuite = packedSuite(suite + ".test.mjs");
  result.agents[agent] = resultOfSuite;
  const { tests, passed, failed, skipped, exitCode } = resultOfSuite;
  check(agent + ": packed install passes continuity fixtures (" + passed + "/" + tests + ")",
    exitCode === 0 && tests > 0 && passed === tests && failed === 0 && skipped === 0);
}
result.packedSuites = {};
for (const [suite, pattern] of [
  ["catch-up"], ["compaction"], ["agents", "codex plugin: its hooks stand down"],
  ["v06-send", "explicitly selected older checkpoint"],
  ["handoff-compact-decision"], ["squeeze"], ["mcp-trim"], ["harness"],
  ["v071-workbench", "workbench page|brand marks|chat turn streams|Auto routes|context inspector classifies"],
]) {
  const receipt = packedSuite(suite + ".test.mjs", pattern);
  result.packedSuites[suite] = receipt;
  check(`packed ${suite} (${receipt.passed}/${receipt.tests})`,
    receipt.exitCode === 0 && receipt.tests > 0 && receipt.passed === receipt.tests && !receipt.skipped);
}
result.checks = checks;
result.pass = checks.every((c) => c.ok);

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(result, null, 1) + "\n");
for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}`);
console.log((result.pass ? "PASS: " : "FAIL: ") + outFile);
if (process.argv.includes("--record")) {
  const recorded = `fresh-install-${Date.now()}.json`;
  writeFileSync(join(ROOT, "bench", "ab-results", recorded), `${JSON.stringify(result, null, 1)}
`);
  console.log(`Recorded for docs/claims.md: bench/ab-results/${recorded}${result.dirty ? " (src or dist uncommitted: stale for claims)" : ""}`);
}
try {
  const scratch = relative(realpathSync(tmpdir()), realpathSync(work));
  if (!/^snout-fresh-[^\\/]+$/.test(scratch)) throw new Error("unexpected scratch path");
  rmSync(work, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
} catch (error) {
  console.error("Could not clean up install scratch directory: " + error.message);
}
process.exitCode = result.pass ? 0 : 1;
