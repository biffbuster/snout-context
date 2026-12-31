import assert from "node:assert/strict";
import cp from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { claudeSlug, startUiServer, updateRepoProfileFromFacts, writeHandoff } from "../dist/lib.mjs";

const marker = '<img src=x onerror="alert(1)">';
const secret = "hub-test-credential-728192";
const agents = ["claude", "codex", "cursor", "gemini", "antigravity", "vscode"];
const linkDir = (target, path) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
const unlinkDir = (path) => process.platform === "win32" ? rmdirSync(path) : unlinkSync(path);
function snapshot(dir) {
  if (!existsSync(dir)) return null;
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map((entry) => [entry.name,
    entry.isDirectory() ? snapshot(join(dir, entry.name)) : readFileSync(join(dir, entry.name), "hex")]));
}
function exchange(origin, path, { token, headers = {}, body } = {}) {
  return new Promise((done, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(origin + path, { agent: false, method: data === undefined ? "GET" : "POST", timeout: 8000,
      headers: { ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }),
        ...(token ? { "X-Snout-Token": token } : {}), ...headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body,
        json: res.headers["content-type"]?.includes("application/json") ? JSON.parse(body) : undefined }));
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("Hub request timed out"))); req.end(data);
  });
}
function fixture(t) {
  const temp = realpathSync(tmpdir()), base = mkdtempSync(join(temp, "snout-hub-"));
  const root = join(base, "workspace"), config = join(base, "config"), snout = join(root, ".snout"), connections = [], runs = [];
  mkdirSync(root);
  let ui;
  t.after(async () => {
    if (ui?.server.listening) await new Promise((done) => ui.server.close(done));
    const actual = realpathSync(base);
    assert.match(relative(temp, actual), /^snout-hub-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const file = (path, text) => put(join(root, path), text);
  const json = (path, value) => file(path, JSON.stringify(value));
  const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const start = async (options = {}) => {
    ui = await startUiServer(root, { port: 0, configDir: config,
      spendRoots: { claude: join(base, "claude"), codex: join(base, "codex") },
      connectHarness: (agent, cwd) => { connections.push({ agent, cwd }); return { connected: true, summary: "Connected locally." }; },
      resolveSendBin: () => ({ file: process.execPath, args: [] }),
      sendRunner: async (invocation, cwd) => { runs.push({ invocation, cwd }); return { exitCode: 0, stdout: "done", stderr: "" }; }, ...options });
    const html = await exchange(ui.url, "/");
    const token = /name="snout-token" content="([a-f0-9]{48})"/.exec(html.body)?.[1]; assert.ok(token);
    return { ...ui, token, html, call: (path, options = {}) => exchange(ui.url, "/api/" + path, { token, ...options }),
      asset: (path) => exchange(ui.url, path) };
  };
  return { base, root, config, snout, connections, runs, put, file, json, read, start };
}
async function success(ui, path, body) {
  const result = await ui.call(path, body === undefined ? {} : { body });
  assert.equal(result.status, 200, result.body); return result.json;
}

test("hub reads and setup writes retain Host, Origin, token, duplicate-header and CSP gates", async (t) => {
  const f = fixture(t), ui = await f.start();
  assert.equal(ui.server.address().address, "127.0.0.1");
  const csp = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
  for (const [path, body] of [["sessions"], ["onboarding"], ["onboarding/connect", { confirmed: true }], ["beta/invite", { code: "ABCD-1234" }]]) {
    for (const gate of [{ token: null }, { token: "0".repeat(48) }, { headers: { "X-Snout-Token": [ui.token, ui.token] } },
      { headers: { Host: "foreign.test:" + ui.port } }, { headers: { Origin: "null" } },
      { headers: { Origin: "http://localhost:" + ui.port } }]) {
      const result = await ui.call(path, { body, ...gate });
      assert.equal(result.status, 403, path); assert.equal(result.headers["content-security-policy"], csp);
      assert.equal(result.headers["cache-control"], "no-store");
    }
  }
  assert.equal(existsSync(f.snout), false); assert.equal(f.connections.length, 0);
  for (const path of ["sessions", "onboarding"]) {
    assert.equal((await ui.call(path, { headers: { Origin: ui.url } })).status, 200);
    assert.equal((await ui.call(path, { headers: { Host: "localhost:" + ui.port, Origin: "http://localhost:" + ui.port } })).status, 200);
  }
  assert.equal(existsSync(f.snout), false);
});

test("hub and onboarding GETs keep absent stores absent and never spawn a process", async (t) => {
  const f = fixture(t); f.file("AGENTS.md", "Use local tests.");
  const ui = await f.start(), before = snapshot(f.root);
  let processes = 0;
  for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    t.mock.method(cp, key, () => { processes++; throw new Error("Read attempted a process"); });
  }
  syncBuiltinESMExports();
  try {
    const sessions = await success(ui, "sessions"), setup = await success(ui, "onboarding");
    assert.deepEqual(sessions, { sessions: [], recentActivity: [], routeOutcomes: {}, activeCount: 0, settledCount: 0 });
    assert.equal(setup.needsSetup, true); assert.equal(setup.projectName, "workspace"); assert.equal(setup.mode, "observe");
    assert.deepEqual(setup.harnesses.map((h) => h.agent), agents);
    assert.equal(setup.harnesses.find((h) => h.agent === "codex").detected, true);
    for (const h of setup.harnesses) { assert.equal(typeof h.onPath, "boolean"); assert.ok(Array.isArray(h.workspace)); assert.equal(h.configured, false); }
    assert.deepEqual(setup.presets.map((p) => p.id), ["smart-auto", "max-savings", "always-frontier"]);
    assert.deepEqual(setup.beta, { status: "local" });
    assert.equal(existsSync(f.snout), false); assert.equal(existsSync(f.config), false);
    assert.deepEqual(snapshot(f.root), before); assert.equal(processes, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("sessions classify file, branch and commit drift ahead of open tasks, summarize activity and scrub secrets", async (t) => {
  const f = fixture(t);
  for (const args of [["init", "-q", "-b", "topic"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.test", "commit", "--allow-empty", "-qm", "start"]]) {
    const result = cp.spawnSync("git", args, { cwd: f.root, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr);
  }
  f.file("src/index.ts", "export const n = 1;");
  const active = writeHandoff(f.root, f.snout, { objective: "Active " + marker + " password=" + secret, sourceHarness: "codex", openTasks: ["Finish validation"], hardConstraints: ["Keep exports"], triedAndFailed: ["Old parser"], testStatus: { command: "npm test", result: "passed", passed: true } });
  const settled = writeHandoff(f.root, f.snout, { objective: "Settled", sourceHarness: "gemini" });
  const modified = writeHandoff(f.root, f.snout, { objective: "Changed", sourceHarness: "claude", changedFiles: ["src/index.ts"], openTasks: ["Continue"] });
  const branch = writeHandoff(f.root, f.snout, { objective: "Branch moved", branch: "old-branch" });
  const commit = writeHandoff(f.root, f.snout, { objective: "Commit moved", baseCommit: "f".repeat(40) });
  const stored = JSON.parse(readFileSync(join(f.snout, "handoffs", active.id + ".json"), "utf8"));
  f.file(".snout/handoffs/" + active.id + ".json", JSON.stringify({ ...stored, objective: "Active " + marker + " password=" + secret }));
  f.file("src/index.ts", "export const n = 2;");
  const rows = Array.from({ length: 12 }, (_, i) => ({ session: "session-" + i, turn: i, ts: new Date(Date.UTC(2026, 10, 1, i)).toISOString(),
    client: "codex", model: "model-fast", tool: "Read", path: "C:/sensitive/private.ts", decision: "deny", mode: "enforce", tokensAvoidedEst: 100 + i, tokensReadEst: 0 }));
  rows.push({ ...rows[11], turn: 30, ts: new Date(Date.UTC(2026, 10, 1, 13)).toISOString(), model: "password=" + secret, tokensAvoidedEst: 200 });
  rows.push({ ...rows[11], turn: 31, ts: new Date(Date.UTC(2026, 10, 1, 14)).toISOString(), model: "password=" + secret, tokensAvoidedEst: 900, observedOnly: true });
  f.file(".snout/ledger.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  f.file(".snout/route-outcomes.jsonl", JSON.stringify({ v: 1, ts: new Date().toISOString(), shape: "quick-edit", tier: "fast", harness: "codex", passed: false, exitCode: 1, durationMs: 20, promptTokensEst: 30 }) + "\n");
  const ui = await f.start(), before = snapshot(f.snout), result = await success(ui, "sessions");
  const byId = Object.fromEntries(result.sessions.map((s) => [s.id, s]));
  assert.equal(byId[active.id].status, "active"); assert.ok(byId[active.id].objective.includes(marker));
  assert.equal(byId[settled.id].status, "settled");
  for (const packet of [modified, branch, commit]) assert.equal(byId[packet.id].status, "attention");
  assert.equal(byId[modified.id].drift.driftedFiles[0].path, "src/index.ts");
  assert.equal(byId[branch.id].drift.branchChanged, true); assert.equal(byId[commit.id].drift.commitChanged, true);
  assert.equal(result.activeCount, 4); assert.equal(result.settledCount, 1);
  assert.deepEqual(byId[active.id].hardConstraints, ["Keep exports"]); assert.deepEqual(byId[active.id].triedAndFailed, ["Old parser"]);
  assert.equal(byId[active.id].testStatus.passed, true); assert.ok(byId[active.id].tokensEst > 0 && byId[active.id].tokensEst <= 450);
  assert.equal(byId[active.id].updatedAt, active.createdAt);
  assert.equal(result.recentActivity.length, 10);
  assert.deepEqual(result.recentActivity[0], { sessionId: "session-11", client: "codex", model: "password=[redacted]", reads: 3, withheldTokens: 311, lastSeen: rows.at(-1).ts });
  assert.equal(result.routeOutcomes["quick-edit"].failures, 1);
  assert.ok(!JSON.stringify(result).includes(secret)); assert.doesNotMatch(JSON.stringify(result), /sensitive|private\.ts/);
  assert.deepEqual(snapshot(f.snout), before);
});

test("sessions limit checkpoints to 20 and onboarding detects saved config or profile without writes", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 23; i++) writeHandoff(f.root, f.snout, { objective: "Task " + i });
  const ui = await f.start();
  assert.equal((await success(ui, "sessions")).sessions.length, 20);
  assert.equal((await success(ui, "onboarding")).needsSetup, true);
  f.json(".snout/profile.json", {}); assert.equal((await success(ui, "onboarding")).needsSetup, false);
  unlinkSync(join(f.snout, "profile.json")); f.json(".snout/config.json", { mode: "enforce", extra: true });
  const before = snapshot(f.snout), setup = await success(ui, "onboarding");
  assert.equal(setup.needsSetup, false); assert.equal(setup.mode, "enforce"); assert.deepEqual(snapshot(f.snout), before);
});

test("onboarding reads all six local connection markers and ignores linked outside harness settings", async (t) => {
  const f = fixture(t);
  for (const [path, value] of [[".mcp.json", { mcpServers: { snout: {} } }], [".codex/hooks.json", { hooks: { Stop: [{ command: "snout hook codex Stop" }] } }],
    [".cursor/mcp.json", { mcpServers: { snout: {} } }], [".gemini/settings.json", { mcpServers: { snout: {} } }],
    [".agents/hooks.json", { snout: {} }], [".vscode/mcp.json", { servers: { snout: {} } }]]) f.json(path, value);
  const ui = await f.start(), before = snapshot(f.root);
  assert.ok((await success(ui, "onboarding")).harnesses.every((h) => h.configured));
  assert.deepEqual(snapshot(f.root), before);
  rmSync(join(f.root, ".cursor"), { recursive: true });
  const outside = join(f.base, "outside"); f.put(join(outside, "mcp.json"), JSON.stringify({ mcpServers: { snout: { password: secret } } }));
  linkDir(outside, join(f.root, ".cursor"));
  const result = await success(ui, "onboarding");
  assert.equal(result.harnesses.find((h) => h.agent === "cursor").configured, false); assert.ok(!JSON.stringify(result).includes(secret));
  f.json(".vscode/mcp.json", { note: "Snout is optional", servers: { local: { command: "local-tool" } } });
  assert.equal((await success(ui, "onboarding")).harnesses.find((h) => h.agent === "vscode").configured, false);
});

test("connect requires literal confirmation and strictly validates agents, presets, modes and refresh before writing", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const confirmed of [undefined, false, "true", 1, null]) assert.equal((await ui.call("onboarding/connect", { body: { confirmed } })).status, 400);
  for (const bad of [{ agents: "codex" }, { agents: null }, { agents: ["codex", "unknown"] }, { agents: ["agy"] }, { agents: ["Codex"] },
    { agents: [null] }, { agents: Array(7).fill("codex") }, { preset: "cheap" }, { preset: null }, { preset: 1 },
    { mode: "advise" }, { mode: "ENFORCE" }, { mode: null }, { refreshProfile: "false" }]) {
    assert.equal((await ui.call("onboarding/connect", { body: { confirmed: true, ...bad } })).status, 400, JSON.stringify(bad));
  }
  assert.equal(f.connections.length, 0); assert.equal(existsSync(f.snout), false);
});

test("connect uses the injected connector, deduplicates choices, preserves config and refreshes the living profile", async (t) => {
  const f = fixture(t);
  f.json("package.json", { name: "fixture", packageManager: "npm@10", main: "src/index.ts", devDependencies: { typescript: "5" } });
  f.file("src/index.ts", "export const n = 1;");
  updateRepoProfileFromFacts(f.root, f.snout, { pins: ["Keep exports stable."], verifiedCommands: [{ command: "npm test", kind: "test", exitCode: 0 }] });
  f.file("src/index.ts", "export const n = 2;");
  const original = { mode: "observe", fastHooks: false, custom: { keep: true }, alwaysDeny: ["private/**"], redact: ["*.secret"], routeProfiles: { gemini: { deep: "my-deep" } } };
  f.json(".snout/config.json", original);
  const ui = await f.start(), result = await success(ui, "onboarding/connect", { agents: ["codex", "claude", "codex"], preset: "smart-auto", mode: "enforce", confirmed: true });
  assert.deepEqual(f.connections, [{ agent: "codex", cwd: f.root }, { agent: "claude", cwd: f.root }]);
  assert.deepEqual(result.connected.map((c) => c.connected), [true, true]); assert.equal(result.mode, "enforce");
  assert.deepEqual(f.read(".snout/config.json"), { ...original, mode: "enforce", routeProfiles: result.routeProfiles });
  assert.deepEqual(result.routeProfiles.codex, { fast: "gpt-6.1-terra", balanced: "gpt-6.2-sol", deep: "gpt-6-astra" });
  if (!result.onboarding.harnesses.find((h) => h.agent === "gemini").detected) assert.deepEqual(result.routeProfiles.gemini, original.routeProfiles.gemini);
  assert.equal(result.profileSummary.verifiedCommandsCount, 1); assert.equal(result.profileSummary.gotchasCount, 1); assert.equal(result.profileSummary.driftedCount, 0);
  assert.equal(f.read(".snout/profile.json").entrypoints.find((f) => f.path === "src/index.ts").sha256, createHash("sha256").update("export const n = 2;").digest("hex"));
  assert.equal(result.onboarding.needsSetup, false); assert.equal(existsSync(join(f.root, ".codex")), false, "injection bypasses real harness setup");
  assert.equal(existsSync(f.config), false, "never touches user configuration");
});

test("setup presets apply across detected relay harnesses, allow mode overrides and optionally skip profile writes", async (t) => {
  const f = fixture(t); f.file("CLAUDE.md", "Local rules"); f.file("GEMINI.md", "Local rules");
  const ui = await f.start();
  const smart = await success(ui, "onboarding/connect", { agents: [], preset: "smart-auto", refreshProfile: false, confirmed: true });
  assert.deepEqual(smart.routeProfiles.claude, { fast: "haiku", balanced: "sonnet", deep: "opus" });
  assert.ok(smart.routeProfiles.gemini.fast); assert.equal(existsSync(join(f.snout, "profile.json")), false);
  const savings = await success(ui, "onboarding/connect", { agents: ["codex"], preset: "max-savings", confirmed: true });
  assert.equal(savings.mode, "enforce");
  for (const models of Object.values(savings.routeProfiles)) assert.equal(new Set(Object.values(models)).size, 1);
  const frontier = await success(ui, "onboarding/connect", { agents: ["codex"], preset: "always-frontier", mode: "observe", confirmed: true });
  assert.equal(frontier.mode, "observe"); assert.equal(frontier.routeProfiles.claude.fast, "sonnet"); assert.equal(frontier.routeProfiles.claude.deep, "opus");
  const detected = await success(ui, "onboarding/connect", { refreshProfile: false, confirmed: true });
  assert.ok(detected.connected.some((c) => c.agent === "claude")); assert.ok(detected.connected.some((c) => c.agent === "gemini"));
});

test("connect and invite refuse malformed config byte-for-byte before connectors, profile or config writes", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const existing of ["{broken\n", "[]", "null", "false", '"settings"']) {
    f.file(".snout/config.json", existing);
    const before = snapshot(f.snout);
    for (const [path, body] of [["onboarding/connect", { agents: ["codex"], confirmed: true }], ["beta/invite", { code: "ABCD-1234" }]]) {
      assert.equal((await ui.call(path, { body })).status, 400); assert.deepEqual(snapshot(f.snout), before);
    }
    assert.equal(readFileSync(join(f.snout, "config.json"), "utf8"), existing);
  }
  assert.equal(f.connections.length, 0); assert.equal(existsSync(join(f.snout, "profile.json")), false);
});

test("every hub endpoint refuses escaped stores and write endpoints refuse escaped config and profile destinations", async (t) => {
  const f = fixture(t), outside = join(f.base, "outside"); f.put(join(outside, "config.json"), '{"custom":true}');
  const ui = await f.start(), before = snapshot(outside);
  linkDir(outside, f.snout);
  const routes = [["sessions"], ["onboarding"], ["onboarding/connect", { agents: ["codex"], confirmed: true }], ["beta/invite", { code: "ABCD-1234" }]];
  for (const [path, body] of routes) assert.equal((await ui.call(path, { body })).status, 400, path);
  unlinkDir(f.snout); mkdirSync(f.snout);
  for (const name of ["config.json", "profile.json"]) {
    linkDir(outside, join(f.snout, name));
    assert.equal((await ui.call("onboarding/connect", { body: { agents: ["codex"], confirmed: true } })).status, 400);
    if (name === "config.json") assert.equal((await ui.call("beta/invite", { body: { code: "ABCD-1234" } })).status, 400);
    unlinkDir(join(f.snout, name));
  }
  assert.equal(f.connections.length, 0); assert.deepEqual(snapshot(outside), before);
});

test("default connectors write only workspace hooks and MCP settings, preserve unrelated settings and are idempotent", async (t) => {
  const f = fixture(t); f.json(".cursor/mcp.json", { extra: true, mcpServers: { local: { command: "local-tool" } } });
  f.file(".codex/config.toml", 'model = "my-model"\n');
  const ui = await f.start({ connectHarness: undefined });
  const body = { agents, mode: "enforce", confirmed: true };
  const first = await success(ui, "onboarding/connect", body);
  assert.ok(first.connected.every((c) => c.connected));
  assert.ok(first.onboarding.harnesses.every((h) => h.configured));
  assert.ok(f.read(".claude/settings.local.json").hooks.PreToolUse.length);
  assert.ok(f.read(".codex/hooks.json").hooks.SessionStart.length);
  assert.ok(f.read(".agents/hooks.json").snout.SessionStart.length);
  assert.ok(f.read(".gemini/settings.json").mcpServers.snout);
  assert.ok(f.read(".vscode/mcp.json").servers.snout);
  assert.equal(f.read(".cursor/mcp.json").extra, true); assert.equal(f.read(".cursor/mcp.json").mcpServers.local.command, "local-tool");
  assert.match(readFileSync(join(f.root, ".codex/config.toml"), "utf8"), /model = "my-model"/);
  const before = snapshot(f.root); await success(ui, "onboarding/connect", body);
  assert.deepEqual(snapshot(f.root), before);
  assert.equal(existsSync(f.config), false);
  assert.doesNotMatch(JSON.stringify(before), /dangerously-/);
});

test("default connector preflights all destinations before any changes on malformed or linked harness settings", async (t) => {
  const f = fixture(t), ui = await f.start({ connectHarness: undefined });
  const outside = join(f.base, "outside"); f.put(join(outside, "settings.json"), '{"custom":true}');
  linkDir(outside, join(f.root, ".gemini"));
  assert.equal((await ui.call("onboarding/connect", { body: { agents: ["codex", "gemini"], confirmed: true } })).status, 400);
  assert.equal(existsSync(f.snout), false); assert.equal(existsSync(join(f.root, ".codex")), false);
  assert.equal(readFileSync(join(outside, "settings.json"), "utf8"), '{"custom":true}');
  unlinkDir(join(f.root, ".gemini"));
  for (const text of ["{broken", "[]", '{"hooks":"broken"}']) {
    f.file(".gemini/settings.json", text);
    assert.equal((await ui.call("onboarding/connect", { body: { agents: ["codex", "gemini"], confirmed: true } })).status, 400);
    assert.equal(readFileSync(join(f.root, ".gemini/settings.json"), "utf8"), text);
    assert.equal(existsSync(f.snout), false); assert.equal(existsSync(join(f.root, ".codex")), false);
  }
});

test("invite format errors never persist state or block local reads and local setup", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const code of [undefined, null, 1, "", " ", "ABCD", "ABC-1234", "ABCDEFGHI-1234", "ABCD-123456789", "ABCD-1234 ", "ABCD-1234\n", "ABCD-12!4", marker]) {
    const result = await ui.call("beta/invite", { body: { code } }); assert.equal(result.status, 400);
    assert.match(result.json.error, /continue with local setup/);
  }
  assert.equal(existsSync(f.snout), false);
  assert.equal((await success(ui, "sessions")).activeCount, 0); assert.equal((await success(ui, "onboarding")).beta.status, "local");
  const local = await success(ui, "onboarding/connect", { agents: [], confirmed: true }); assert.equal(local.onboarding.needsSetup, false);
});

test("invites store only a normalized truncated SHA-256 hash, preserve config and never expose invite metadata", async (t) => {
  const f = fixture(t), original = { mode: "observe", routeProfiles: { codex: { fast: "local-fast" } }, custom: { keep: true } };
  f.json(".snout/config.json", original);
  const ui = await f.start(), code = "aBcD1-xYz987";
  const result = await success(ui, "beta/invite", { code });
  assert.deepEqual(result, { accepted: true, status: "invite-recorded", message: "Private beta code recorded locally. Local workspace is ready now; team sync unlocks in the beta rollout." });
  const config = f.read(".snout/config.json"), cohort = config.betaCohort;
  assert.deepEqual(config, { ...original, betaCohort: cohort });
  assert.deepEqual(Object.keys(cohort).sort(), ["codeHash", "recordedAt", "status"]);
  assert.equal(cohort.codeHash, createHash("sha256").update(code.toUpperCase()).digest("hex").slice(0, 16));
  assert.ok(Number.isFinite(Date.parse(cohort.recordedAt)));
  assert.ok(!readFileSync(join(f.snout, "config.json"), "utf8").toLowerCase().includes(code.toLowerCase()));
  const onboarding = await success(ui, "onboarding");
  assert.deepEqual(onboarding.beta, { status: "invite-recorded", recordedAt: cohort.recordedAt });
  assert.ok(!JSON.stringify(onboarding).includes(cohort.codeHash));
  await success(ui, "sessions"); await success(ui, "onboarding/connect", { agents: [], confirmed: true });
  assert.deepEqual(f.read(".snout/config.json").betaCohort, cohort);
});

test("injected connector summaries are scrubbed and failed connections remain reviewable without exposing local paths", async (t) => {
  const f = fixture(t), ui = await f.start({ connectHarness: () => ({ connected: false, summary: "Review C:/private/settings.json password=" + secret }) });
  const result = await success(ui, "onboarding/connect", { agents: ["codex"], confirmed: true });
  assert.equal(result.connected[0].connected, false); assert.match(result.connected[0].summary, /\[local path\].*\[redacted\]/);
  assert.ok(!JSON.stringify(result).includes(secret)); assert.equal(result.onboarding.needsSetup, false);
});

// Minimal DOM fixture: no markup parser exists, so stored strings can only become text.
function client(ui, { svg = false } = {}) {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; this.attributes = {}; this.dataset = {}; this.value = ""; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; this._text = ""; }
    set textContent(text) { this._text = String(text); this.children = []; }
    get textContent() { return (this._text || "") + this.children.map((n) => n.textContent).join(""); }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(type, fn) { (this.events[type] ??= []).push(fn); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    get options() { return this.children; }
    async emit(type) { for (const fn of this.events[type] ?? []) await fn({ preventDefault() {}, currentTarget: this }); }
  }
  const ids = Object.fromEntries(["content", "dialog", "status", "heading", "project", "refresh", "session-rail", "setup", "theme"].map((id) => [id, new Element("div")]));
  const root = new Element("html"), saved = new Map(), sent = [], svgCalls = [], copied = [];
  const nav = ["overview", "handoffs", "memory", "audit"].map((tab) => { const b = new Element("button"); b.dataset.tab = tab; return b; });
  const context = createContext({ Node: Element, URLSearchParams, setTimeout, clearTimeout,
    navigator: { clipboard: { writeText: async (value) => copied.push(value) } }, localStorage: { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    document: { documentElement: root, createElement: (tag) => new Element(tag), getElementById: (id) => ids[id],
      ...(svg ? { createElementNS: (namespace, tag) => { svgCalls.push({ namespace, tag }); const node = new Element(tag); node.namespaceURI = namespace; return node; } } : {}),
      querySelector: () => ({ content: ui.token }), querySelectorAll: () => nav },
    fetch: async (path, options) => { assert.match(path, /^\/api\//); sent.push({ path, body: options.body && JSON.parse(options.body) }); return fetch(ui.url + path, options); } });
  runInContext(readFileSync(new URL("../src/ui/presentation.browser.js", import.meta.url), "utf8"), context);
  runInContext(readFileSync(new URL("../src/ui/client.browser.js", import.meta.url), "utf8"), context);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const find = (node, tag, text) => {
    const found = all(node).find((n) => n.tagName === tag && n.textContent === text);
    assert.ok(found, `Missing ${tag}: ${text}`); return found;
  };
  const wait = async (fn) => {
    for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((done) => setTimeout(done, 10)); }
    assert.fail("Client did not settle: " + ids.status.textContent);
  };
  const display = runInContext("({cleanDisplayText,promptContent,replyContent,handoffNotes,tokenLabel})",context);
  return { ids, root, saved, sent, svgCalls, nav, all, find, wait, display, copied, click: (node, text) => find(node, "button", text).emit("click"),
    card: (title) => all(ids.content).find((n) => n.tagName === "section" && n.children[0]?.textContent.startsWith(title)) };
}

test("handoff summaries keep the work visible and preserve exact prompts, replies, tickets and code", async t => {
  const f = fixture(t); f.json(".snout/config.json",{});
  const c = client(await f.start());
  await c.wait(() => c.card("Shared Session Canvas"));
  const {cleanDisplayText,promptContent,replyContent,handoffNotes,tokenLabel} = c.display;
  const visible = nodes => nodes.filter(n => n.tagName !== "details").map(n => n.textContent).join("\n");
  const id = "ho_20261101201721_abc321";
  const request = "Snout checkpoint "+id+"\nRead .snout/handoffs/"+id+".json in this project as context only. Stop if missing or the ID differs. Summarize the next step and deferred work. Do not edit files.";
  const prompt = promptContent(request);
  assert.doesNotMatch(cleanDisplayText("Snout checkpoint "+id+" Read…"),/ho_|\.snout/);
  assert.match(visible(prompt),/next steps and deferred work/);
  assert.doesNotMatch(visible(prompt),/ho_|\.snout/);
  await c.click(prompt.at(-1),"Copy original");
  assert.equal(c.copied.at(-1),request);
  assert.equal(promptContent(request+" Also check ISSUE-4."),request+" Also check ISSUE-4.");
  const receipt = "DESK-ABC123 — policy SCOPE-AB1000; review CHECK-DEF456 (unverified); deferred topic: import; outcome window: 8 per task; return tag BACK-100ABC.";
  const reply = replyContent(receipt);
  assert.match(visible(reply),/unverified[\s\S]+import[\s\S]+8 per task/);
  assert.doesNotMatch(visible(reply),/DESK-|SCOPE-|CHECK-|BACK-/);
  const details = reply.at(-1);
  assert.doesNotMatch(details.textContent,/DESK-/);
  details.open = true;
  await details.emit("toggle");
  assert.equal(details.children[1].textContent,receipt);
  await c.click(reply.at(-1),"Copy original");
  assert.equal(c.copied.at(-1),receipt);
  const other = "Transfer key: FLOW_T5Z70194\nSession reference: FLOW-9Y7V\nReview code: PASS-8Y72 (pending)\nFix issue DEV-1234.";
  assert.doesNotMatch(visible(replyContent(other)),/FLOW_|FLOW-|PASS-/);
  assert.match(visible(replyContent(other)),/Review · pending[\s\S]+DEV-1234/);
  const report = "### Next step\n- **Desktop pickup code:** `DESK-ABC123`\n- **Review ID:** `CHECK-DEF456` *(still marked **unverified**)*\n- Inspect `src/parser.ts:62` for BUG-39.\n### Deferred\n- **Import**";
  const formatted = visible(replyContent(report));
  assert.doesNotMatch(formatted,/###|\*\*|DESK-|CHECK-/);
  assert.match(formatted,/unverified[\s\S]+src\/parser.ts:62[\s\S]+BUG-39[\s\S]+Import/);
  const ticket = "Fix DESK-ABC123 with CHECK-123456. The test case includes $25.";
  assert.equal(visible(replyContent(ticket)),ticket);
  const block = replyContent("```txt\n"+receipt+"\n```");
  await c.click(block[0],"Copy");
  assert.equal(c.copied.at(-1),receipt);
  const notes = handoffNotes({openTasks:["Deferred topic: import","Run integration tests"],decisions:["Decision: Keep IDs."],blockers:["Missing key"]});
  assert.equal(notes.map(n=>n.label).join(","),"Blocked,Deferred,Next,Decision");
  assert.equal(tokenLabel({input:100,output:70,cacheRead:50,cacheWrite:20}),"240 tokens");
  assert.equal(tokenLabel({}),"Usage unavailable");
});

test("provider badges render only local SVG geometry and retain safe monograms without namespace support", async (t) => {
  const f = fixture(t); f.json(".snout/config.json", {});
  for (const agent of agents) writeHandoff(f.root, f.snout, { objective: "Continue with " + agent, sourceHarness: agent });
  f.put(join(f.base, "claude", claudeSlug(f.root), "usage.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), cwd: f.root,
    message: { id: "local", model: "claude-haiku-4-5", usage: { input_tokens: 1200, output_tokens: 100 } } }) + "\n");
  const ui = await f.start();
  for (const svg of [true, false]) {
    const c = client(ui, { svg }); await c.wait(() => c.card("Shared Session Canvas"));
    const logos = (node) => c.all(node).filter((n) => (n.attributes.class || n.className || "").split(" ").includes("ai-logo"));
    const canvas = c.card("Shared Session Canvas"), picker = c.all(canvas).find((n) => n.attributes["aria-label"] === "Quick relay target AI");
    for (const agent of [...agents, "auto"]) assert.ok(logos(c.ids.content).some((n) => (n.attributes.class || n.className).includes("ai-logo-" + agent)), agent);
    for (const row of c.all(c.ids["session-rail"]).filter((n) => n.tagName === "button")) assert.equal(logos(row).length, 1);
    for (const choice of picker.children) assert.equal(logos(choice).length, 1);
    assert.equal(logos(c.card("Connected harnesses & mode")).length, 6);
    assert.equal(logos(c.card("Tokens by model")).length, 1);
    const details = c.all(c.ids.content).find((n) => n.className === "card workspace-details");
    assert.ok(details); assert.equal(details.tagName, "details"); assert.ok(!details.open);
    assert.equal(details.children[0].textContent, "Workspace details, connected AIs & token usage");
    assert.ok(c.card("Tokens by model").textContent.includes((1300).toLocaleString()));
    assert.doesNotMatch(details.textContent,/\$|prices|cost|spend|unpriced/i);
    assert.deepEqual(details.children[1].children.map((n) => n.children[0].textContent), ["Context Saved", "Tokens used", "Shared Handoffs", "Context Health"]);
    assert.equal(c.ids.content.children[0], canvas);
    const factsRow = c.ids.content.children[1];
    assert.equal(factsRow.className, "grid two"); assert.deepEqual(factsRow.children.map((n) => n.children[0].textContent), ["Living Repo Profile", "Context Findings"]);
    await c.ids.setup.emit("click"); await c.wait(() => c.ids.dialog.open);
    await c.click(c.ids.dialog, "Continue with local setup");
    assert.equal(logos(c.ids.dialog).length, 6);
    const nodes = [...c.all(c.ids.content), ...c.all(c.ids["session-rail"]), ...c.all(c.ids.dialog)];
    assert.ok(!nodes.some((n) => ["script", "image", "use", "foreignObject"].includes(n.tagName)));
    // Images are only the bundled provider marks, served same-origin; everything else stays drawn geometry.
    const branded = { "ai-logo-claude": "/brand/claude.png", "ai-logo-codex": "/brand/openai.png", "ai-logo-antigravity": "/brand/antigravity.png" };
    for (const img of nodes.filter((n) => n.tagName === "img")) {
      const kind = (img.className || "").split(" ").find((k) => Object.hasOwn(branded, k));
      assert.ok(kind, "only provider marks are images"); assert.equal(img.src, branded[kind]); assert.equal(img.alt, ""); assert.equal(img.attributes["aria-hidden"], "true");
    }
    for (const node of nodes) for (const value of [...Object.values(node.attributes), node.src ?? ""]) assert.doesNotMatch(String(value), /https?:\/\/|url\(/i);
    for (const logo of nodes.filter((n) => n.tagName !== "img" && (n.attributes.class || n.className || "").split(" ").includes("ai-logo"))) {
      assert.equal(logo.tagName, svg ? "svg" : "span"); assert.equal(logo.attributes["aria-hidden"], "true");
      if (svg) { assert.equal(logo.attributes.viewBox, "0 0 24 24"); assert.ok(logo.children.length); assert.ok(c.all(logo).every((n) => ["svg", "path", "circle", "polygon"].includes(n.tagName))); }
      else assert.match(logo.textContent, /^[A-Z]{1,2}$/);
    }
    if (svg) {
      assert.ok(c.svgCalls.length); assert.ok(c.svgCalls.every((call) => call.namespace === "http://www.w3.org/2000/svg" && ["svg", "path", "circle", "polygon"].includes(call.tag)));
      const drawn = [...agents, "auto"].filter((agent) => !["claude", "codex", "antigravity"].includes(agent));
      const signatures = drawn.map((agent) => JSON.stringify(logos(c.ids.content).find((n) => n.attributes.class === "ai-logo ai-logo-" + agent).children.map((n) => n.attributes)));
      assert.equal(new Set(signatures).size, drawn.length);
    } else assert.equal(c.svgCalls.length, 0);
  }
  const source = readFileSync(new URL("../src/ui/client.browser.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML|\beval\s*\(|https?:\/\//);
  const css = readFileSync(new URL("../src/ui/style.css", import.meta.url), "utf8");
  for (const tint of ["#e07b53", "#10b981", "#60a5fa", "#e653ba", "#cbd5e1", "#38bdf8"]) assert.ok(css.includes(tint), tint);
});

test("session thread shows chronological cross-AI checkpoints, exact drift and confirmed user and AI relay turns", async (t) => {
  const f = fixture(t);
  for (const args of [["init", "-q", "-b", "topic"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.test", "commit", "--allow-empty", "-qm", "start"]]) {
    const result = cp.spawnSync("git", args, { cwd: f.root, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr);
  }
  f.file("src/index.ts", "export const n = 1;");
  f.json(".snout/config.json", { routeProfiles: { codex: { fast: "gpt-6.1-terra" } } });
  updateRepoProfileFromFacts(f.root, f.snout, { pins: ["Keep exports stable."], verifiedCommands: [{ command: "npm test", kind: "test", exitCode: 0 }] });
  const packets = ["claude", "codex", "gemini"].map((agent, i) => {
    const packet = writeHandoff(f.root, f.snout, { objective: agent + " checkpoint", sourceHarness: agent, changedFiles: ["src/index.ts"],
      openTasks: ["Finish tests"], hardConstraints: ["Keep exports stable."], triedAndFailed: ["Old parser"], testStatus: { command: "npm test", result: "passed", passed: true } });
    f.file(".snout/handoffs/" + packet.id + ".json", JSON.stringify({ ...packet, createdAt: new Date(Date.now() - (3 - i) * 60000).toISOString() }));
    return packet;
  });
  writeHandoff(f.root, f.snout, { objective: "Other branch", branch: "unrelated", sourceHarness: "antigravity" });
  f.file("src/index.ts", "export const n = 2;");
  const stamp = new Date().toISOString(), row = { session: "metrics", ts: stamp, tool: "Read", path: "lock.json", tier: 0, rule: "lockfile", value: 0, confidence: 1, mode: "enforce", tokensAvoidedEst: 100, tokensReadEst: 0 };
  f.file(".snout/ledger.jsonl", [
    { ...row, turn: 1, decision: "deny" }, { ...row, turn: 2, decision: "deny", observedOnly: true },
    { ...row, turn: 3, path: "override.json", decision: "deny" }, { ...row, turn: 4, path: "override.json", decision: "allow", rule: "reversal" },
    { ...row, turn: 5, decision: "deny", ts: "2020-01-01T00:00:00Z" }, { ...row, turn: 6, decision: "allow", value: 3, rule: "tool-output" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const ui = await f.start(), c = client(ui, { svg: true }); await c.wait(() => c.card("Shared Session Canvas"));
  const gemini = c.all(c.ids["session-rail"]).find((n) => n.tagName === "button" && n.textContent.includes("gemini checkpoint"));
  await gemini.emit("click");
  const canvas = c.card("Shared Session Canvas"), hasClass = (n, cls) => (n.className || "").split(" ").includes(cls);
  const thread = () => c.all(canvas).find((n) => hasClass(n, "session-thread"));
  const chain = c.all(canvas).find((n) => hasClass(n, "cross-ai-chain"));
  assert.deepEqual(c.all(chain).filter((n) => n.className === "ai-label").map((n) => n.textContent), ["Claude Code", "Codex", "Gemini"]);
  assert.match(chain.textContent, /Cross-AI Chain/); assert.equal(c.all(chain).filter((n) => n.className === "chain-arrow").length, 2);
  const checkpoints = c.all(thread()).filter((n) => hasClass(n, "checkpoint-turn"));
  assert.equal(checkpoints.length, 3);
  assert.deepEqual(checkpoints.map((n) => c.all(n).find((child) => child.className === "ai-label").textContent), ["Claude Code", "Codex", "Gemini"]);
  assert.ok(!thread().textContent.includes("Other branch"));
  for (const checkpoint of checkpoints) for (const text of ["Checkpoint · ~", "tok", "topic", "src/index.ts", "edited", "npm test", "Hard constraints", "Tried & failed", "Old parser"]) assert.ok(checkpoint.textContent.includes(text), text);
  const dividers = c.all(thread()).filter((n) => hasClass(n, "thread-drift")); assert.equal(dividers.length, 3);
  assert.ok(dividers.every((n) => n.textContent.includes("1 file changed since handoff") && n.textContent.includes("src/index.ts")));
  for (const text of ["Open tasks", "Changed files", "Verified commands", "Pinned gotchas"]) assert.ok(canvas.textContent.includes(text), text);
  const metrics = await success(ui, "overview"); assert.deepEqual(metrics.flaggedReadSavings, { flagged: 3, heldBack: 1 });
  assert.match(c.ids.content.textContent, /33% of flagged reads gated/);
  const task = c.all(canvas).find((n) => n.tagName === "textarea"); task.value = "Fix a typo " + marker;
  await c.click(canvas, "Send"); assert.equal(f.runs.length, 0);
  assert.equal(c.all(thread()).filter((n) => hasClass(n, "user-turn")).length, 0);
  await c.click(c.ids.dialog, "Cancel"); assert.equal(c.all(thread()).filter((n) => hasClass(n, "user-turn")).length, 0);
  await c.click(canvas, "Send"); await c.click(c.ids.dialog, "Confirm");
  assert.equal(f.runs.length, 1);
  const user = c.all(thread()).filter((n) => hasClass(n, "user-turn")), reply = c.all(thread()).filter((n) => hasClass(n, "ai-turn"));
  assert.equal(user.length, 1); assert.equal(reply.length, 1);
  assert.match(user[0].textContent, /You · Auto \/ Codex/); assert.ok(user[0].textContent.includes(task.value));
  for (const text of ["Codex", "gpt-6.1-terra", "fast", "Exit 0", "Handoff saved", "done", "stdout / stderr receipt", "No stderr."]) assert.ok(reply[0].textContent.includes(text), text);
  assert.ok(c.all(reply[0]).some((n) => n.tagName === "img" && n.className === "ai-logo ai-logo-codex" && n.src === "/brand/openai.png"));
  assert.ok(c.all(reply[0]).some((n) => n.tagName === "details" && n.className === "turn-receipt" && !n.open));
  assert.ok(thread().children.indexOf(user[0]) < thread().children.indexOf(reply[0]));
  assert.equal(c.sent.find((r) => r.path === "/api/send" && r.body.confirmed === true).body.id, packets[2].id);
  assert.ok(!c.all(canvas).some((n) => n.tagName === "script" || (n.tagName === "img" && !/^\/brand\/[a-z]+\.png$/.test(n.src))));
  await c.nav[1].emit("click"); await c.wait(() => c.card("Send & Switch AI"));
  await c.nav[0].emit("click"); await c.wait(() => c.card("Shared Session Canvas"));
  assert.equal(c.all(c.card("Shared Session Canvas")).filter((n) => hasClass(n, "user-turn")).length, 1);
  assert.equal(c.all(c.card("Shared Session Canvas")).filter((n) => hasClass(n, "ai-turn")).length, 1);
  f.file("src/index.ts", "export const n = 3;");
  await c.ids.refresh.emit("click");
  await c.wait(() => c.all(c.card("Shared Session Canvas")).filter((n) => hasClass(n, "thread-drift")).length === 4);
  assert.equal(c.all(c.card("Shared Session Canvas")).filter((n) => hasClass(n, "ai-turn")).length, 1, "drift after a relay remains visible beside its reply");
});

test("client first-run wizard continues locally, toggles theme, selects AIs and applies setup through native confirmation", async (t) => {
  const f = fixture(t); f.file("AGENTS.md", "Use tests");
  const ui = await f.start(), c = client(ui);
  await c.wait(() => c.ids.dialog.open && c.ids.dialog.textContent.includes("Continue with local setup"));
  assert.match(ui.html.body, /data-theme="dark"/); assert.equal(c.root.attributes["data-theme"], "dark");
  await c.ids.theme.emit("click"); assert.equal(c.root.attributes["data-theme"], "light"); assert.equal(c.ids.theme.textContent, "Dark");
  await c.ids.theme.emit("click"); assert.equal(c.root.attributes["data-theme"], "dark"); assert.equal(c.saved.get("snout-theme"), "dark");
  await c.click(c.ids.dialog, "Continue with local setup");
  assert.ok(!c.sent.some((r) => r.path === "/api/beta/invite"));
  for (const label of ["Claude Code", "Codex", "Cursor", "Gemini", "Antigravity", "VS Code"]) assert.ok(c.ids.dialog.textContent.includes(label));
  const choices = c.all(c.ids.dialog).filter((n) => n.tagName === "input" && n.type === "checkbox");
  for (const choice of choices) { choice.checked = false; await choice.emit("change"); }
  choices[1].checked = true; await choices[1].emit("change");
  await c.click(c.ids.dialog, "Continue");
  assert.ok(c.ids.dialog.textContent.includes("Smart Auto (Recommended)")); assert.ok(c.ids.dialog.textContent.includes("Max Savings")); assert.ok(c.ids.dialog.textContent.includes("Always Frontier"));
  await c.click(c.ids.dialog, "Apply Setup"); assert.equal(f.connections.length, 0); assert.equal(existsSync(f.snout), false);
  await c.click(c.ids.dialog, "Cancel"); assert.ok(c.ids.dialog.textContent.includes("Apply Setup"));
  await c.click(c.ids.dialog, "Apply Setup"); await c.click(c.ids.dialog, "Confirm");
  await c.wait(() => c.ids.status.textContent.includes("Workspace ready"));
  assert.equal(c.ids.dialog.open, false); assert.deepEqual(f.connections, [{ agent: "codex", cwd: f.root }]);
  assert.equal(existsSync(join(f.snout, "profile.json")), true);
  assert.deepEqual(c.sent.find((r) => r.path === "/api/onboarding/connect").body, { agents: ["codex"], preset: "smart-auto", refreshProfile: true, confirmed: true });
  assert.ok(c.card("Living Repo Profile")); assert.ok(c.card("Shared Session Canvas"));
  await c.ids.setup.emit("click"); await c.wait(() => c.ids.dialog.open); assert.match(c.ids.dialog.textContent, /Continue with local setup/);
});

test("saving a project without agents reports that none were connected", async t => {
  const f = fixture(t), ui = await f.start(), c = client(ui);
  await c.wait(() => c.ids.dialog.open);
  await c.click(c.ids.dialog, "Continue with local setup");
  for (const input of c.all(c.ids.dialog).filter(n => n.tagName === "input" && n.type === "checkbox")) {
    input.checked = false;
    await input.emit("change");
  }
  await c.click(c.ids.dialog, "Continue");
  await c.click(c.ids.dialog, "Apply Setup");
  await c.click(c.ids.dialog, "Confirm");
  await c.wait(() => c.ids.status.textContent.includes("No agents were connected"));
  assert.doesNotMatch(c.ids.status.textContent,/Workspace ready/);
  assert.equal(f.connections.length,0);
});

test("client shared-session rail renders XSS as text, opens checkpoints and pins the confirmed quick relay model", async (t) => {
  const f = fixture(t); f.file("src/index.ts", "export const n = 1;");
  f.json(".snout/config.json", { routeProfiles: { codex: { fast: "gpt-6.1-terra" } } });
  updateRepoProfileFromFacts(f.root, f.snout, { pins: [marker], verifiedCommands: [{ command: "npm test", kind: "test", exitCode: 0 }] });
  const packet = writeHandoff(f.root, f.snout, { objective: marker, sourceHarness: "claude", changedFiles: ["src/index.ts"], openTasks: ["Finish " + marker], hardConstraints: [marker], triedAndFailed: [marker] });
  const settled = writeHandoff(f.root, f.snout, { objective: "Ready to ship", sourceHarness: "gemini" });
  f.file("src/index.ts", "export const n = 2;");
  const ui = await f.start(), c = client(ui);
  await c.wait(() => c.card("Shared Session Canvas"));
  assert.match(c.ids["session-rail"].textContent, /Needs Attention \/ Active/); assert.match(c.ids["session-rail"].textContent, /Settled/);
  const item = c.all(c.ids["session-rail"]).find((n) => n.tagName === "button" && n.textContent.includes(marker)); assert.ok(item);
  await item.emit("click"); await c.wait(() => c.card("Shared Session Canvas").textContent.includes(marker));
  const canvas = c.card("Shared Session Canvas");
  assert.match(canvas.textContent, /file changed/); assert.match(canvas.textContent, /npm test/); assert.match(canvas.textContent, /Pinned gotchas/);
  assert.ok(!c.all(c.ids.content).some((n) => n.tagName === "script" || (n.tagName === "img" && !/^\/brand\/[a-z]+\.png$/.test(n.src))));
  assert.ok(c.all(c.ids.content).some((n) => n.tagName === "span" && n.textContent === marker));
  const task = c.all(canvas).find((n) => n.tagName === "textarea"); task.value = "Fix a typo " + marker;
  await c.click(canvas, "Preview Plan"); assert.match(canvas.textContent, /fast/); assert.match(canvas.textContent, /gpt-6.1-terra/);
  await c.click(canvas, "Send"); assert.equal(f.runs.length, 0); assert.equal(c.ids.dialog.open, true);
  assert.match(c.ids.dialog.textContent, /src\/index.ts \(modified\)/);
  f.json(".snout/config.json", { routeProfiles: { codex: { fast: "changed-model" } } });
  await c.click(c.ids.dialog, "Confirm");
  assert.equal(f.runs.length, 1); assert.ok(f.runs[0].invocation.args.includes("gpt-6.1-terra"));
  const live = c.sent.find((r) => r.path === "/api/send" && r.body.confirmed === true).body;
  assert.equal(live.id, packet.id); assert.equal(live.target, "codex"); assert.equal(live.task, task.value); assert.equal(live.write, undefined);
  assert.ok(c.ids["session-rail"].textContent.includes(settled.objective));
});

test("client invite errors stay in the wizard and local setup remains available", async (t) => {
  const f = fixture(t), ui = await f.start(), c = client(ui);
  await c.wait(() => c.ids.dialog.open);
  const form = c.all(c.ids.dialog).find((n) => n.tagName === "form"), code = c.all(form).find((n) => n.tagName === "input");
  code.value = "bad"; await form.emit("submit");
  await c.wait(() => c.ids.dialog.textContent.includes("continue with local setup"));
  assert.equal(existsSync(f.snout), false); await c.click(c.ids.dialog, "Continue with local setup");
  assert.match(c.ids.dialog.textContent, /Connect your agents/);
  await c.click(c.ids.dialog, "Back");
  const invite = c.all(c.ids.dialog).find((n) => n.tagName === "form"); c.all(invite).find((n) => n.tagName === "input").value = "ABCD-1234";
  await invite.emit("submit"); await c.wait(() => c.ids.dialog.textContent.includes("Private beta invite recorded locally"));
  assert.match(c.ids.dialog.textContent, /Connect your agents/);
});

test("UI sources and served assets contain no markup mutation sinks or external asset URLs", async (t) => {
  const f = fixture(t), ui = await f.start();
  const files = readdirSync(new URL("../src/ui/", import.meta.url), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  const source = files.map((name) => readFileSync(new URL("../src/ui/" + name, import.meta.url), "utf8")).join("\n");
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.doesNotMatch(source, /https?:\/\/(?!127\.0\.0\.1|localhost)[\w.-]+|@import/);
  for (const m of source.matchAll(/@font-face\s*\{[^}]*\}/g)) assert.match(m[0], /url\(["']?\/fonts\/[a-z-]+\.woff2["']?\)/);
  const js = (await ui.asset("/ui.js")).body, css = (await ui.asset("/ui.css")).body;
  assert.doesNotMatch(js + css + ui.html.body, /https?:\/\/(?!127\.0\.0\.1|localhost)/);
  assert.match(js, /createElement/); assert.match(js, /textContent/); assert.match(js, /replaceChildren/); assert.match(js, /showModal/);
  assert.match(css, /\.sidebar\s*\{[^}]*background:\s*var\(--rail\)/);
  assert.match(css, /--rail:\s*#282828/);
  assert.match(css, /data-theme=light|data-theme="light"/);
  assert.match(ui.html.body, /id="session-rail"/);
  for (const tab of ["overview", "handoffs", "memory", "audit"]) assert.ok(ui.html.body.includes('data-tab="' + tab + '"'));
});
