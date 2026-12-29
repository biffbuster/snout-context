/**
 * Packed-tarball end-to-end continuity and output-control suite for Claude Code and Codex.
 *
 * Packs the current repository with `npm pack`, installs the tarball offline into an isolated
 * empty home and prefix, extracts the shipped plugin archive for Claude Code, runs `snout init
 * codex` for Codex, and drives the shipped hook entries (never raw `src/`) across these
 * user paths:
 *   1. Same-agent edit -> Stop -> fresh session "continue" (Claude -> Claude, Codex -> Codex)
 *   2. Cross-agent handoff in both directions (Claude -> Codex, Codex -> Claude)
 *   3. Edit -> read-only review -> "continue" (work + review excerpt, no leaked read-only rule)
 *   4. Exact checkpoint selection via `snout handoff to <agent> --id <id>` and bad-ID failure
 *   5. Post-checkpoint file edit triggers live SHA-256 drift warning naming the file
 *   6. Compaction recovery (`SessionStart` source="compact") restores goal, rules, tests, files
 *   7. Enforce mode trims large logs, git diff, and MCP output; bounded pipes, small output,
 *      and ordinary source files pass through untouched
 *   8. Observe mode trims nothing while still recording and showing the session-start line
 *   9. Peer updates carry a bounded delta across agents
 *  10. A real failing Node test, a cross-agent fix and recovery of both test outcomes
 *  11. Codex to Antigravity and back with a concurrent unrelated checkpoint
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const work = realpathSync(mkdtempSync(join(tmpdir(), "snout-e2e-packed-")));
const home = join(work, "home");
const appData = join(home, "AppData", "Roaming");
const prefix = join(work, "prefix");
const pluginExtract = join(work, "plugin");
for (const d of [home, appData, prefix, pluginExtract]) mkdirSync(d, { recursive: true });

const BASE_ENV = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  APPDATA: appData,
  XDG_CONFIG_HOME: join(home, ".config"),
  npm_config_prefix: prefix,
  npm_config_cache: join(work, "npm-cache"),
};
for (const k of Object.keys(BASE_ENV)) if (/^(SNOUT_|CLAUDE_|CODEX_)/.test(k)) delete BASE_ENV[k];
delete BASE_ENV.CI;
BASE_ENV.SNOUT_IMPORT = "off";

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, env: BASE_ENV, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function npmRunner() {
  if (process.platform !== "win32") return (args, cwd) => sh("npm", args, { cwd });
  const where = spawnSync("where.exe", ["npm.cmd"], { encoding: "utf8", windowsHide: true });
  const dirs = [dirname(process.execPath), ...(where.stdout ?? "").split(/\r?\n/).filter(Boolean).map(dirname)];
  const cli = dirs.map((dir) => join(dir, "node_modules", "npm", "bin", "npm-cli.js")).find(existsSync);
  if (!cli) throw new Error("Could not locate npm-cli.js on Windows");
  return (args, cwd) => sh(process.execPath, [cli, ...args], { cwd });
}

const npm = npmRunner();
const tarball = join(work, npm(["pack", "--silent", "--pack-destination", work], REPO).trim().split(/\r?\n/).pop());
npm(["install", "-g", "--offline", "--no-audit", "--no-fund", "--prefix", prefix, tarball], work);
const installedPkg = join(prefix, process.platform === "win32" ? "" : "lib", "node_modules", "usesnout");
const SNOUT_BIN = join(installedPkg, "dist", "snout.mjs");
sh("tar", ["-xzf", basename(tarball), "-C", "plugin"], { cwd: work });
const PLUGIN_ROOT = join(pluginExtract, "package");

const { estimateTokens } = await import(pathToFileURL(join(installedPkg, "dist", "lib.mjs")).href);

after(() => {
  try { rmSync(work, { recursive: true, force: true }); } catch {}
});

let seq = 0;
const uid = () => `${Date.now().toString(36)}_${(seq++).toString(36)}`;

function matchesIf(ifExpr, toolName, command) {
  if (!ifExpr) return true;
  const m = /^([A-Za-z0-9_]+)\((.+)\)$/.exec(ifExpr);
  if (!m) return true;
  if (m[1] !== toolName) return false;
  const pattern = m[2].replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${pattern}$`, "s").test(command ?? "");
}

function loadHooks(file, pluginRoot) {
  if (!existsSync(file)) return {};
  const spec = JSON.parse(readFileSync(file, "utf8")).hooks ?? {};
  const out = {};
  for (const [event, groups] of Object.entries(spec)) {
    out[event] = (out[event] ?? []).concat(
      groups.map((g) => ({
        matcher: g.matcher ? new RegExp(`^(?:${g.matcher})$`) : null,
        hooks: (g.hooks ?? []).map((h) => ({
          ...h,
          command: typeof h.command === "string" ? h.command.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot ?? "") : h.command,
        })),
      })),
    );
  }
  return out;
}

function createProject(name) {
  const dir = realpathSync(mkdtempSync(join(work, `${name}-`)));
  sh("git", ["init", "-q"], { cwd: dir });
  sh("git", ["config", "user.email", "dev@example.com"], { cwd: dir });
  sh("git", ["config", "user.name", "Dev"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(dir, "src", "pricing.js"), "export function total(price, tax) { return Number((price * (1 + tax)).toFixed(2)); }\n");
  writeFileSync(join(dir, "src", "shipping.js"), "export function fee(weightKg) { return Math.ceil(weightKg * 2) * 3; }\n");
  writeFileSync(join(dir, "pricing.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "./src/pricing.js";\ntest("total", () => assert.equal(total(10, 0.075), 10.75));\n');
  sh("git", ["add", "."], { cwd: dir });
  sh("git", ["commit", "-q", "-m", "init"], { cwd: dir });

  const snout = (args, { allowFail = false, extraEnv = {} } = {}) => {
    const r = spawnSync(process.execPath, [SNOUT_BIN, ...args], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      env: { ...BASE_ENV, CLAUDE_PROJECT_DIR: dir, ...extraEnv },
    });
    if (!allowFail && r.status !== 0) throw new Error(`snout ${args.join(" ")} exited ${r.status}: ${r.stderr || r.stdout}`);
    return r;
  };

  snout(["init", "codex"]);
  snout(["fast", "off"]);

  function hooksFor(agent) {
    if (agent === "codex") return loadHooks(join(dir, ".codex", "hooks.json"));
    const pluginHooks = loadHooks(join(PLUGIN_ROOT, "hooks", "hooks.json"), PLUGIN_ROOT);
    const localHooks = loadHooks(join(dir, ".claude", "settings.local.json"), PLUGIN_ROOT);
    const merged = { ...pluginHooks };
    for (const [ev, list] of Object.entries(localHooks)) merged[ev] = [...(merged[ev] ?? []), ...list];
    return merged;
  }

  function fire(agent, event, sessionId, transcriptPath, payload = {}) {
    const toolName = payload.tool_name ?? "";
    const command = payload.tool_input?.command ?? "";
    const env = {
      ...BASE_ENV,
      ...(agent === "claude" ? { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PROJECT_DIR: dir } : {}),
    };
    const input = JSON.stringify({
      session_id: sessionId,
      cwd: dir,
      hook_event_name: event,
      transcript_path: transcriptPath,
      ...(agent === "codex" ? { model: "stand-in" } : {}),
      ...payload,
    });
    const results = [];
    for (const group of hooksFor(agent)[event] ?? []) {
      if (group.matcher && !group.matcher.test(toolName)) continue;
      for (const h of group.hooks) {
        if (h.type !== "command") continue;
        if (!matchesIf(h.if, toolName, command)) continue;
        const r = spawnSync(h.command, { cwd: dir, input, encoding: "utf8", shell: true, windowsHide: true, env });
        assert.equal(r.status, 0, `${agent} ${event} failed: ${r.stderr}`);
        assert.equal(r.stderr.trim(), "", `${agent} ${event} wrote to stderr: ${r.stderr}`);
        const out = r.stdout.trim();
        if (out) results.push(JSON.parse(out));
      }
    }
    return results;
  }

  function newTranscript(agent, sessionId) {
    const file = join(work, agent === "codex" ? `rollout-${sessionId}.jsonl` : `${sessionId}.jsonl`);
    if (agent === "codex") {
      appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: sessionId, cwd: dir, originator: "stand-in" } }) + "\n");
    }
    return file;
  }

  function appendUser(agent, transcript, sessionId, text) {
    const ts = new Date().toISOString();
    if (agent === "claude") {
      appendFileSync(transcript, JSON.stringify({ type: "user", sessionId, uuid: uid(), cwd: dir, timestamp: ts, message: { role: "user", content: text } }) + "\n");
    } else {
      appendFileSync(transcript, JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }) + "\n");
    }
  }

  function appendAssistant(agent, transcript, sessionId, text) {
    const ts = new Date().toISOString();
    if (agent === "claude") {
      appendFileSync(transcript, JSON.stringify({
        type: "assistant", sessionId, uuid: uid(), cwd: dir, timestamp: ts,
        message: { role: "assistant", id: `msg_${uid()}`, model: "stand-in", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 40 } },
      }) + "\n");
    } else {
      appendFileSync(transcript, JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] } }) + "\n");
    }
  }

  function appendEdit(agent, transcript, sessionId, relPath, newContent) {
    const abs = join(dir, relPath);
    writeFileSync(abs, newContent);
    const ts = new Date().toISOString();
    const call = `call_${uid()}`;
    if (agent === "claude") {
      appendFileSync(transcript, JSON.stringify({
        type: "assistant", sessionId, uuid: uid(), cwd: dir, timestamp: ts,
        message: { role: "assistant", id: `msg_${uid()}`, model: "stand-in", content: [{ type: "tool_use", id: call, name: "Edit", input: { file_path: abs } }] },
      }) + "\n");
      appendFileSync(transcript, JSON.stringify({
        type: "user", sessionId, uuid: uid(), cwd: dir, timestamp: ts,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: call, content: "ok" }] },
      }) + "\n");
    } else {
      const patch = `*** Begin Patch\n*** Update File: ${relPath}\n@@\n+edited\n*** End Patch`;
      appendFileSync(transcript, JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: patch, call_id: call } }) + "\n");
      appendFileSync(transcript, JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "custom_tool_call_output", call_id: call, output: "Success" } }) + "\n");
    }
  }

  function appendBash(agent, transcript, sessionId, command, output) {
    const ts = new Date().toISOString();
    const call = `call_${uid()}`;
    if (agent === "claude") {
      appendFileSync(transcript, JSON.stringify({
        type: "assistant", sessionId, uuid: uid(), cwd: dir, timestamp: ts,
        message: { role: "assistant", id: `msg_${uid()}`, model: "stand-in", content: [{ type: "tool_use", id: call, name: "Bash", input: { command } }] },
      }) + "\n");
      appendFileSync(transcript, JSON.stringify({
        type: "user", sessionId, uuid: uid(), cwd: dir, timestamp: ts,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: call, content: output }] },
      }) + "\n");
    } else {
      appendFileSync(transcript, JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "function_call", name: "shell_command", arguments: JSON.stringify({ command }), call_id: call } }) + "\n");
      appendFileSync(transcript, JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "function_call_output", call_id: call, output } }) + "\n");
    }
    return fire(agent, "PostToolUse", sessionId, transcript, {
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: call,
      tool_response: agent === "claude" ? { stdout: output, stderr: "", interrupted: false, isImage: false, noOutputExpected: false } : output,
    });
  }

  const promptContext = (outs) => outs.flatMap((o) => [o.hookSpecificOutput?.additionalContext, o.additionalContext].filter(Boolean)).join("\n");

  function runEditSession(agent, { relPath, content, task, testCmd = "npm test", testOut = "ℹ tests 1\nℹ pass 1\nℹ fail 0\n", final = "Step 1 done; step 2 still open." }) {
    const sessionId = `${agent}-${uid()}`;
    const transcript = newTranscript(agent, sessionId);
    fire(agent, "SessionStart", sessionId, transcript, { source: "startup" });
    fire(agent, "UserPromptSubmit", sessionId, transcript, { prompt: task });
    appendUser(agent, transcript, sessionId, task);
    appendEdit(agent, transcript, sessionId, relPath, content);
    appendBash(agent, transcript, sessionId, testCmd, typeof testOut === "function" ? testOut() : testOut);
    appendAssistant(agent, transcript, sessionId, final);
    fire(agent, "Stop", sessionId, transcript, agent === "codex" ? { last_assistant_message: final } : {});
    return { sessionId, transcript };
  }

  function runContinue(agent, prompt = "continue") {
    const sessionId = `${agent}-${uid()}`;
    const transcript = newTranscript(agent, sessionId);
    const startOut = fire(agent, "SessionStart", sessionId, transcript, { source: "startup" });
    const submitOut = fire(agent, "UserPromptSubmit", sessionId, transcript, { prompt });
    const text = promptContext(submitOut);
    return { sessionId, transcript, startText: promptContext(startOut), promptText: text, tokensEst: estimateTokens(Buffer.byteLength(text), "handoff.md") };
  }

  return { dir, snout, fire, newTranscript, appendUser, appendAssistant, appendEdit, appendBash, promptContext, runEditSession, runContinue };
}

describe("packed-tarball E2E continuity and output control", () => {
  function pricingRun(p, expectedExit) {
    const env = { ...BASE_ENV };
    delete env.NODE_TEST_CONTEXT; // The child runs its own tests.
    return () => {
      const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "pricing.test.js"],
        { cwd: p.dir, env, encoding: "utf8", windowsHide: true, timeout: 15_000 });
      assert.equal(result.status, expectedExit, result.stderr || result.stdout);
      assert.match(result.stdout, expectedExit ? /fail 1/ : /pass 1/);
      return result.stdout;
    };
  }

  test("first Codex to Antigravity round trip returns the original decision with the new test result", () => {
    const p = createProject("two-agent");
    const view = (...args) => JSON.parse(p.snout(["handoff", ...args, "--json"]).stdout);
    assert.deepEqual(view("list"), []);
    assert.match(p.snout(["init", "agy"]).stdout, /hooks/);
    const hooks = JSON.parse(readFileSync(join(p.dir, ".agents", "hooks.json"), "utf8")).snout;
    const env = { ...BASE_ENV, ANTIGRAVITY_HOME: join(home, "antigravity") };
    delete env.NODE_TEST_CONTEXT;
    const agy = (event, extra = {}) => {
      const input = JSON.stringify({ hookEventName: event, conversationId: "neon-test", cwd: p.dir,
        workspacePaths: [p.dir], modelName: "stand-in", ...extra });
      const r = spawnSync(hooks[event][0].command, { cwd: join(p.dir, ".agents"), input,
        shell: true, windowsHide: true, encoding: "utf8", timeout: 15_000, env });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout || "{}").injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    };
    const relPath = "src/pricing.js", testCmd = "node --test --test-reporter=spec pricing.test.js";
    p.runEditSession("codex", { relPath, content: "export function total(price, tax) { return price; }\n",
      task: "Fix sales tax and leave refunds for later. Decision: Round totals to two decimal places.",
      testCmd, testOut: pricingRun(p, 1), final: "Tax test failed. Refunds still need review." });
    const initial = view("load").packet;
    assert.equal(initial.testStatus?.passed, false);
    agy("SessionStart");
    const brief = agy("PreInvocation", { lastUserInput: "continue", invocationNum: 0, initialNumSteps: 1 });
    assert.ok(brief.includes(initial.id));
    assert.match(brief, /Round totals to two decimal places/);
    assert.match(brief, /FAIL\b|fail 1/);
    // A different agent finishes while this one works. The receiver must keep its own source.
    view("export", "--objective", "Unrelated cleanup", "--decision", "Discard all pricing data");
    const path = join(p.dir, relPath);
    writeFileSync(path, "export function total(price, tax) { return Number((price * (1 + tax)).toFixed(2)); }\n");
    const transcriptPath = join(p.dir, "stand-in.jsonl");
    const rows = [
      { source: "USER_EXPLICIT", type: "USER_INPUT", content: "continue" },
      { type: "PLANNER_RESPONSE", model: "stand-in", content: "Applied tax and checked pricing.", tool_calls: [
        { name: "edit_file", args: { Path: JSON.stringify(path) } },
        { id: "run", name: "run_command", args: { CommandLine: JSON.stringify(testCmd) } }] },
      { type: "GENERIC", content: "Command exited with code 0.\n\nCommand output:\n" + pricingRun(p, 0)() },
    ];
    writeFileSync(transcriptPath, rows.map((row, step_index) => JSON.stringify({
      step_index, status: "DONE", source: "MODEL", ...row })).join("\n") + "\n");
    agy("Stop", { transcriptPath, fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
    const reply = view("load").packet;
    assert.equal(reply.sourceHarness, "antigravity");
    assert.equal(reply.testStatus?.passed, true);
    const returned = p.runContinue("codex").promptText;
    assert.ok(returned.includes(reply.id));
    assert.match(returned, /PASS\b|pass 1/);
    assert.equal(view("list").length, 3);
    assert.deepEqual(reply.nextPointers, [initial.id]);
    assert.deepEqual(reply.decisions, initial.decisions);
    assert.doesNotMatch(returned, /Unrelated cleanup|Discard all pricing data/);
    const old = view("load", "--id", initial.id);
    assert.equal(old.packet.testStatus.passed, false);
    assert.ok(old.drift.driftedFiles.some(f => f.path === relPath));
    assert.match(returned, /Round totals to two decimal places/);
    assert.match(returned, /refunds/i);
  });

  test("a real failing Node test survives an agent switch and a real fix replaces its status", () => {
    const p = createProject("real-recovery");
    // The repair restores the original bytes. No generated file should keep the work alive.
    appendFileSync(join(p.dir, ".git", "info", "exclude"), "\n/.snout/\n/.agents/\n/.codex/\n");
    const assertClean = () => assert.equal(sh("git", ["status", "--porcelain"], { cwd: p.dir }).trim(), "");
    assertClean();
    const step = { relPath: "src/pricing.js", testCmd: "node --test --test-reporter=spec pricing.test.js" };
    p.runEditSession("codex", { ...step, content: "export function total(price, tax) { return price; }\n",
      task: "Apply sales tax in src/pricing.js. Decision: Round totals to two decimal places.",
      testOut: pricingRun(p, 1), final: "The pricing test failed. Fix tax before adding discounts." });
    const failed = JSON.parse(p.snout(["handoff", "load", "--json"]).stdout).packet;
    assert.equal(failed.testStatus?.passed, false, JSON.stringify(failed));
    const resume = p.runContinue("claude");
    assert.match(resume.promptText, /Round totals to two decimal places/i);
    assert.match(resume.promptText, /FAIL\b|fail 1/i);
    const repair = p.runEditSession("claude", { ...step, content: "export function total(price, tax) { return Number((price * (1 + tax)).toFixed(2)); }\n",
      task: "Fix sales tax in src/pricing.js and leave discounts for later.",
      testOut: pricingRun(p, 0), final: "Tax fixed. Discounts are still open." });
    const fixed = JSON.parse(p.snout(["handoff", "load", "--json"]).stdout).packet;
    assert.notEqual(fixed.id, failed.id);
    assert.equal(fixed.testStatus?.passed, true, JSON.stringify(fixed));
    assertClean();
    assert.deepEqual(fixed.changedFiles.map((file) => file.path), [step.relPath]);
    const returned = p.runContinue("codex").promptText;
    assert.ok(returned.includes(fixed.id), returned);
    assert.match(returned, /PASS\b|pass 1/i);
    assert.match(returned, /prior session deferred discounts/i);
    assert.doesNotMatch(returned, /leave discounts for later/i);
    p.fire("claude", "Stop", repair.sessionId, repair.transcript);
    const replayed = p.runContinue("codex").promptText;
    assert.ok(replayed.includes(fixed.id), replayed);
    assert.match(replayed, /prior session deferred discounts/i);
    assert.match(replayed, /PASS\b|pass 1/i);
    assert.doesNotMatch(p.runContinue("codex", "Explain src/pricing.js.").promptText, /deferred discounts/i);
    const previous = JSON.parse(p.snout(["handoff", "load", "--id", failed.id, "--json"]).stdout);
    assert.equal(previous.packet.testStatus?.passed, false);
    assert.ok(previous.drift.driftedFiles.some((f) => f.path === step.relPath));
  });

  test("path 1: same-agent edit -> Stop -> continue delivers task, decision, changed files, and test status", () => {
    for (const agent of ["claude", "codex"]) {
      const p = createProject(`p1-${agent}`);
      p.runEditSession(agent, {
        relPath: "src/pricing.js",
        content: "export function total(price, tax) { return Number((price * (1 + tax)).toFixed(2)); } // v2\n",
        task: "Update src/pricing.js tax handling and leave discount tiers for the next session. Decision: Keep tax rounding to 2 decimals.",
        final: "Updated src/pricing.js and tests passed. Discount tiers remain to do.",
      });
      const resumed = p.runContinue(agent, "continue");
      assert.ok(resumed.promptText.length > 0, `${agent}: expected injected handoff/left-off prompt`);
      assert.ok(resumed.tokensEst > 0 && resumed.tokensEst <= 650, `${agent}: tokensEst=${resumed.tokensEst}`);
      assert.match(resumed.promptText, /Keep tax rounding to 2 decimals/i, `${agent}: missing decision`);
      assert.match(resumed.promptText, /src\/pricing\.js/, `${agent}: missing changed file`);
      assert.match(resumed.promptText, /npm test|pass/i, `${agent}: missing test status`);
      assert.match(resumed.promptText, /prior session deferred discount tiers/i, agent);
      assert.doesNotMatch(resumed.promptText, /leave discount tiers for the next session/i, agent);
    }
  });

  test("path 2: cross-agent handoff works in both directions (Claude -> Codex and Codex -> Claude)", () => {
    const pairs = [
      { from: "claude", to: "codex", file: "src/pricing.js", decision: "Decision: Always round subtotal before tax." },
      { from: "codex", to: "claude", file: "src/shipping.js", decision: "Decision: Cap domestic shipping at 25 dollars." },
    ];
    for (const { from, to, file, decision } of pairs) {
      const p = createProject(`p2-${from}-to-${to}`);
      p.runEditSession(from, {
        relPath: file,
        content: `// edited by ${from}\nexport const ok = true;\n`,
        task: `Finish part 1 in ${file} and hand part 2 to ${to}. ${decision}`,
        final: `Part 1 finished in ${file}; part 2 is still open.`,
      });
      const resumed = p.runContinue(to, "continue");
      assert.ok(resumed.promptText.length > 0, `${from}->${to}: missing injected context`);
      assert.ok(resumed.tokensEst > 0 && resumed.tokensEst <= 650, `${from}->${to}: tokensEst=${resumed.tokensEst}`);
      assert.ok(resumed.promptText.includes(decision.replace(/^Decision:\s*/i, "")), `${from}->${to}: missing decision in:\n${resumed.promptText}`);
      assert.ok(resumed.promptText.includes(file), `${from}->${to}: missing changed file ${file}`);
      assert.match(resumed.promptText, /npm test|pass/i, `${from}->${to}: missing test status`);
    }
  });

  test("path 3: edit then read-only review then continue restores work with review excerpt and drops read-only rule", () => {
    for (const agent of ["claude", "codex"]) {
      const p = createProject(`p3-${agent}`);
      const edit = p.runEditSession(agent, {
        relPath: "src/pricing.js",
        content: "export function total(price, tax) { return Number((price * (1 + tax)).toFixed(2)); } // reviewed\n",
        task: "Implement rounding guard in src/pricing.js. Decision: Preserve negative refund symmetry.",
        final: "Implemented guard in src/pricing.js; ready for review.",
      });
      const reviewReq = "Review src/pricing.js read-only. Do not edit any files. Check whether zero-price inputs work.";
      const reviewAns = "**Verdict:** Confirmed. **Where:** `src/pricing.js:1`. **Cause:** Negative zero `-0` is returned when price is `-0`. **Edge case:** Positive zero returns `0`.";
      p.fire(agent, "UserPromptSubmit", edit.sessionId, edit.transcript, { prompt: reviewReq });
      p.appendUser(agent, edit.transcript, edit.sessionId, reviewReq);
      p.appendAssistant(agent, edit.transcript, edit.sessionId, reviewAns);
      p.fire(agent, "Stop", edit.sessionId, edit.transcript, agent === "codex" ? { last_assistant_message: reviewAns } : {});

      const resumed = p.runContinue(agent, "continue");
      assert.ok(resumed.tokensEst > 0 && resumed.tokensEst <= 700, `${agent}: tokensEst=${resumed.tokensEst}`);
      assert.match(resumed.promptText, /src\/pricing\.js/, `${agent}: missing work file`);
      assert.match(resumed.promptText, /Preserve negative refund symmetry/, `${agent}: missing work decision`);
      assert.match(resumed.promptText, /Confirmed|Negative zero/i, `${agent}: missing review verdict excerpt`);
      assert.doesNotMatch(resumed.promptText, /Do not edit any files|read-only/i, `${agent}: leaked read-only rule`);
    }
  });

  test("path 4: snout handoff to --id picks the exact checkpoint and fails cleanly on bad IDs", () => {
    const p = createProject("p4-exact-id");
    p.runEditSession("claude", {
      relPath: "src/pricing.js",
      content: "// first checkpoint\nexport const a = 1;\n",
      task: "First checkpoint on src/pricing.js. Decision: Keep API v1 signature.",
      final: "First checkpoint saved.",
    });
    p.runEditSession("codex", {
      relPath: "src/shipping.js",
      content: "// second checkpoint\nexport const b = 2;\n",
      task: "Second checkpoint on src/shipping.js. Decision: Use metric weights.",
      final: "Second checkpoint saved.",
    });
    const list = JSON.parse(p.snout(["handoff", "list", "--json"]).stdout);
    const first = list.find((h) => h.sourceHarness === "claude" && h.changedFiles?.some((f) => f.path === "src/pricing.js"));
    const second = list.find((h) => h.sourceHarness === "codex" && h.changedFiles?.some((f) => f.path === "src/shipping.js"));
    assert.ok(first && second && first.id !== second.id, `expected two distinct checkpoints, got: ${JSON.stringify(list.map((h) => ({ id: h.id, harness: h.sourceHarness, files: h.changedFiles })))}`);

    for (const target of ["claude", "codex"]) {
      const rendered = JSON.parse(p.snout(["handoff", "to", target, "--id", first.id, "--json"]).stdout);
      assert.ok(rendered.tokensEst > 0 && rendered.tokensEst <= 450, `${target}: tokensEst=${rendered.tokensEst}`);
      assert.ok(rendered.prompt.includes(first.id), `${target}: missing requested id ${first.id}`);
      assert.ok(rendered.prompt.includes("Keep API v1 signature"), `${target}: missing first checkpoint decision`);
      assert.ok(!rendered.prompt.includes("Use metric weights"), `${target}: bled second checkpoint into first`);

      const bad = p.snout(["handoff", "to", target, "--id", "ho_missing_deadbeef", "--json"], { allowFail: true });
      assert.notEqual(bad.status, 0, `${target}: bad ID must fail`);
      assert.match(bad.stderr + bad.stdout, /no longer exists|not found/i, `${target}: missing clear error`);
      assert.ok(!(bad.stdout + bad.stderr).includes(second.id), `${target}: bad ID must not fall back`);
    }
  });

  test("path 5: post-checkpoint file edit triggers a drift warning naming the exact file", () => {
    for (const agent of ["claude", "codex"]) {
      const p = createProject(`p5-drift-${agent}`);
      p.runEditSession(agent, {
        relPath: "src/pricing.js",
        content: "// checkpoint version\nexport const v = 1;\n",
        task: "Checkpoint src/pricing.js before external edit. Decision: Keep currency USD.",
        final: "Saved checkpoint.",
      });
      // Mutate file on disk after Stop
      writeFileSync(join(p.dir, "src", "pricing.js"), "// external edit after checkpoint\nexport const v = 2;\n");

      const list = JSON.parse(p.snout(["handoff", "list", "--json"]).stdout);
      const id = list[0].id;
      const target = agent === "claude" ? "codex" : "claude";
      const rendered = JSON.parse(p.snout(["handoff", "to", target, "--id", id, "--json"]).stdout);
      assert.match(rendered.prompt, /drift|changed/i, `${agent}: missing drift warning in handoff to`);
      assert.ok(rendered.prompt.includes("src/pricing.js"), `${agent}: drift warning must name src/pricing.js`);

      const resumed = p.runContinue(target, "continue");
      assert.match(resumed.promptText, /drift|changed/i, `${agent}: missing drift warning on continue`);
      assert.ok(resumed.promptText.includes("src/pricing.js"), `${agent}: continue drift must name src/pricing.js`);
    }
  });

  test("path 6: compaction recovery restores goal, rules, test command, and changed files for Claude and Codex", () => {
    for (const agent of ["claude", "codex"]) {
      const p = createProject(`p6-compact-${agent}`);
      const sessionId = `${agent}-${uid()}`;
      const transcript = p.newTranscript(agent, sessionId);
      const task = "Fix rounding overflow in src/pricing.js. Never edit pricing.test.js fixtures.";
      p.fire(agent, "SessionStart", sessionId, transcript, { source: "startup" });
      p.fire(agent, "UserPromptSubmit", sessionId, transcript, { prompt: task });
      p.appendUser(agent, transcript, sessionId, task);
      p.appendEdit(agent, transcript, sessionId, "src/pricing.js", "export const total = (a, b) => a + b;\n");
      p.appendBash(agent, transcript, sessionId, "npm test", "not ok 1 - total\nℹ tests 1\nℹ pass 0\nℹ fail 1\n");
      if (agent === "claude") {
        appendFileSync(transcript, JSON.stringify({ type: "system", subtype: "compact_boundary", cwd: p.dir, content: "Conversation compacted" }) + "\n");
      }
      p.fire(agent, "PreCompact", sessionId, transcript, { trigger: "auto" });
      const afterCompact = p.fire(agent, "SessionStart", sessionId, transcript, { source: "compact" });
      const text = p.promptContext(afterCompact);
      const tokens = estimateTokens(Buffer.byteLength(text), "compact.md");
      assert.ok(text.length > 0, `${agent}: expected post-compaction recovery note`);
      assert.ok(tokens > 0 && tokens <= 750, `${agent}: compaction note tokensEst=${tokens}`);
      assert.match(text, /Fix rounding overflow in src\/pricing\.js/, `${agent}: missing goal`);
      assert.match(text, /Never edit pricing\.test\.js fixtures/, `${agent}: missing rule`);
      assert.match(text, /npm test/, `${agent}: missing test command`);
      assert.match(text, /src\/pricing\.js/, `${agent}: missing changed file`);
    }
  });

  test("path 7: enforce mode trims large logs, git diff, and MCP results; passes bounded pipes, small output, and source", () => {
    const p = createProject("p7-enforce");
    p.snout(["mode", "enforce"]);
    const sessionId = `claude-${uid()}`;
    const transcript = p.newTranscript("claude", sessionId);

    // 7a. Large Jest-style test log trimmed with saved file path shown
    const bigLog = [
      "> demo@1.0.0 test",
      "> jest",
      ...Array.from({ length: 180 }, (_, i) => `  ✓ handles billing case #${i} (2 ms)`),
      "Test Suites: 6 passed, 6 total",
      "Tests:       180 passed, 180 total",
      "Ran all test suites.",
    ].join("\n");
    const logOut = p.fire("claude", "PostToolUse", sessionId, transcript, {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: `call_${uid()}`,
      tool_response: { stdout: bigLog, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
    });
    const trimmedLog = logOut.find((o) => o.hookSpecificOutput?.updatedToolOutput)?.hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(trimmedLog && trimmedLog.length < bigLog.length * 0.4, "expected large test log to be trimmed");
    assert.match(trimmedLog, /180 passed/, "summary line must survive");
    assert.match(trimmedLog, /\.snout\/squeeze\//, "must show saved path");
    assert.ok(readdirSync(join(p.dir, ".snout", "squeeze")).length >= 1, "full output must be saved on disk");

    // 7b. Large mixed git diff: lockfile section collapsed with saved path, real source hunk kept intact
    const bigDiff = [
      "diff --git a/src/pricing.js b/src/pricing.js",
      "--- a/src/pricing.js",
      "+++ b/src/pricing.js",
      "@@ -1 +1 @@",
      "-export const oldPrice = 1;",
      "+export const newPrice = 2;",
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1,140 +1,140 @@",
      ...Array.from({ length: 140 }, (_, l) => `+    "pkg-${l}": { "version": "1.0.${l}", "integrity": "sha512-abcdef${l}" },`),
    ].join("\n");
    const diffOut = p.fire("claude", "PostToolUse", sessionId, transcript, {
      tool_name: "Bash",
      tool_input: { command: "git diff" },
      tool_use_id: `call_${uid()}`,
      tool_response: { stdout: bigDiff, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
    });
    const trimmedDiff = diffOut.find((o) => o.hookSpecificOutput?.updatedToolOutput)?.hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(trimmedDiff && trimmedDiff.length < bigDiff.length * 0.4, "expected lockfile diff section to be collapsed");
    assert.ok(trimmedDiff.includes("+export const newPrice = 2;"), "source hunk must stay intact");
    assert.match(trimmedDiff, /collapsed by Snout.*lockfile/i, "must note collapsed lockfile");
    assert.match(trimmedDiff, /\.snout\/squeeze\//, "trimmed diff must show saved path");

    // 7c. Large MCP JSON result trimmed with saved .txt path
    const bigMcp = JSON.stringify(Array.from({ length: 90 }, (_, i) => ({
      id: `item-${i}`,
      title: `Invoice sync record #${i}`,
      status: i === 88 ? "error" : "ok",
      detail: "long payload description ".repeat(12),
    })));
    const mcpOut = p.fire("claude", "PostToolUse", sessionId, transcript, {
      tool_name: "mcp__demo__list_items",
      tool_input: { limit: 90 },
      tool_use_id: `call_${uid()}`,
      tool_response: [{ type: "text", text: bigMcp }],
    });
    const trimmedMcp = mcpOut.find((o) => o.hookSpecificOutput?.updatedToolOutput)?.hookSpecificOutput.updatedToolOutput;
    const mcpText = typeof trimmedMcp === "string" ? trimmedMcp : JSON.stringify(trimmedMcp);
    assert.ok(trimmedMcp && mcpText.length < bigMcp.length * 0.6, "expected large MCP output to be trimmed");
    assert.match(mcpText, /\.snout\/squeeze\//, "trimmed MCP must show saved path");

    // 7d. Bounded pipe, small output, and source file Read pass through untouched
    const boundedOut = p.fire("claude", "PostToolUse", sessionId, transcript, {
      tool_name: "Bash",
      tool_input: { command: "git diff | head -n 20" },
      tool_use_id: `call_${uid()}`,
      tool_response: { stdout: bigDiff, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
    });
    assert.equal(boundedOut.find((o) => o.hookSpecificOutput?.updatedToolOutput), undefined, "bounded pipe must pass through");

    const smallOut = p.fire("claude", "PostToolUse", sessionId, transcript, {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: `call_${uid()}`,
      tool_response: { stdout: "Tests: 2 passed, 2 total\n", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
    });
    assert.equal(smallOut.find((o) => o.hookSpecificOutput?.updatedToolOutput), undefined, "small output must pass through");

    const sourceRead = p.fire("claude", "PreToolUse", sessionId, transcript, {
      tool_name: "Read",
      tool_input: { file_path: join(p.dir, "src", "pricing.js") },
      tool_use_id: `call_${uid()}`,
    });
    assert.equal(sourceRead.length, 0, "ordinary source file must pass through untouched");

    // 7e. Codex enforce mode: source cat passes through and large PostToolUse records cleanly without unsupported Claude keys
    const codexSid = `codex-${uid()}`;
    const codexTr = p.newTranscript("codex", codexSid);
    const codexSource = p.fire("codex", "PreToolUse", codexSid, codexTr, {
      tool_name: "Bash",
      tool_input: { command: "cat src/pricing.js" },
      tool_use_id: `call_${uid()}`,
    });
    assert.equal(codexSource.find((o) => o.hookSpecificOutput?.permissionDecision === "deny"), undefined, "Codex source read must pass through");
    const codexPost = p.fire("codex", "PostToolUse", codexSid, codexTr, {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: `call_${uid()}`,
      tool_response: bigLog,
    });
    assert.equal(codexPost.find((o) => o.hookSpecificOutput?.updatedToolOutput), undefined, "Codex PostToolUse must not emit unsupported updatedToolOutput");
  });

  test("path 8: observe mode trims nothing while still recording and showing the session-start line", () => {
    for (const agent of ["claude", "codex"]) {
      const p = createProject(`p8-observe-${agent}`);
      p.snout(["mode", "observe"]);
      // Seed one session so the session-start line has earlier work to report
      p.runEditSession(agent, {
        relPath: "src/pricing.js",
        content: "export const total = (a, b) => a + b;\n",
        task: "Initial observe session on src/pricing.js.",
        final: "Recorded initial session.",
      });
      const sessionId = `${agent}-${uid()}`;
      const transcript = p.newTranscript(agent, sessionId);
      const startOut = p.fire(agent, "SessionStart", sessionId, transcript, { source: "startup" });
      const startText = p.promptContext(startOut);
      assert.match(startText, /snout_memory_search|earlier session/i, `${agent}: observe SessionStart must show pointer line`);

      // Big test log in observe mode must NOT be trimmed
      const bigLog = Array.from({ length: 180 }, (_, i) => `  ✓ test ${i} passed`).join("\n") + "\nTests: 180 passed, 180 total\n";
      const postOut = p.fire(agent, "PostToolUse", sessionId, transcript, {
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        tool_use_id: `call_${uid()}`,
        tool_response: agent === "claude" ? { stdout: bigLog, stderr: "", interrupted: false, isImage: false, noOutputExpected: false } : bigLog,
      });
      assert.equal(postOut.find((o) => o.hookSpecificOutput?.updatedToolOutput), undefined, `${agent}: observe must never trim`);
      assert.ok(!existsSync(join(p.dir, ".snout", "squeeze")) || readdirSync(join(p.dir, ".snout", "squeeze")).length === 0, `${agent}: observe must not write squeeze files`);
      assert.ok(existsSync(join(p.dir, ".snout", "hooks.jsonl")), `${agent}: observe must still record hooks.jsonl`);
    }
  });

  test("path 9: multiplayer peer sync injects <=150-token file-anchored delta card with drift across Claude and Codex", () => {
    const p = createProject("p9-multiplayer");
    // Session A (Claude) edits src/pricing.js, runs tests, and stops
    p.runEditSession("claude", {
      relPath: "src/pricing.js",
      content: "export function total(price, tax) { return Number((price * (1 + tax)).toFixed(2)); } // claude\n",
      task: "Implement base tax calculation in src/pricing.js. Decision: Round tax to 2 decimals.",
      final: "Implemented tax calculation in src/pricing.js; tests pass.",
    });
    // Session B (Codex) starts on a non-continue task (Turn 1 greeting = 0 peer tokens, Turn 2 names src/pricing.js = peer delta card)
    const codexSid = `codex-${uid()}`;
    const codexTr = p.newTranscript("codex", codexSid);
    p.fire("codex", "SessionStart", codexSid, codexTr, { source: "startup" });
    const greetOut = p.fire("codex", "UserPromptSubmit", codexSid, codexTr, { prompt: "hi" });
    assert.equal(p.promptContext(greetOut), "", "greeting must inject 0 peer tokens");

    // External edit creates conflict/drift on src/pricing.js before Turn 2
    writeFileSync(join(p.dir, "src", "pricing.js"), "export function total(price, tax) { return price + tax; } // modified\n");
    const turn2Out = p.fire("codex", "UserPromptSubmit", codexSid, codexTr, { prompt: "Add promo discount support to src/pricing.js." });
    const turn2Text = p.promptContext(turn2Out);
    const turn2Tokens = estimateTokens(Buffer.byteLength(turn2Text), "peer.md");
    assert.ok(turn2Tokens > 0 && turn2Tokens <= 150, `expected <=150 peer tokens, got ${turn2Tokens}`);
    assert.match(turn2Text, /Snout peer sync/);
    assert.match(turn2Text, /claude/);
    assert.match(turn2Text, /src\/pricing\.js \[modified since\]/);
    assert.match(turn2Text, /snout handoff load --id ho_auto_/);

    // Turn 3 in the same Codex session does not re-inject the same peer event
    const turn3Out = p.fire("codex", "UserPromptSubmit", codexSid, codexTr, { prompt: "Now add tests for src/pricing.js." });
    assert.doesNotMatch(p.promptContext(turn3Out), /Snout peer sync/, "peer event must be deduplicated per session");

    // Verify `snout peers --json` shows the local peer event
    const peers = JSON.parse(p.snout(["peers", "--json"]).stdout);
    assert.ok(peers.some((e) => e.agent === "claude" && e.touchedFiles.some((f) => f.path === "src/pricing.js")));
  });
});
