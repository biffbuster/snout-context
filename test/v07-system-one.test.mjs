import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULTS, addObservation, applySystemOneGate, applySystemOneRerank, applySystemOneRoute, calibrateTier, closeIndex,
  decide, getSystemOneProvider, localSystemOneProvider, localViewer, rankSearch, readRouteOutcomes, recordRouteOutcome,
  rerankMemory, routeInProject, routeTask, sendTask, setSystemOneProvider, startUiServer, storesFor,
  summarizeRouteOutcomes, userPrincipal,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const TASK = "What is the configured timeout?";
const SECRET = "fixture-private-value-739162";
const row = (extra = {}) => ({ v: 1, ts: "2026-12-07T12:00:00.000Z", shape: "lookup", tier: "fast", harness: "codex",
  exitCode: 1, passed: false, durationMs: 12, promptTokensEst: 10, ...extra });
const pass = (extra = {}) => row({ exitCode: 0, passed: true, ...extra });
const provider = (extra = {}) => ({ name: "fixture", ...extra });
const resolver = () => ({ file: process.execPath, args: [] });
function fixture(t) {
  const temp = realpathSync(tmpdir()), base = mkdtempSync(join(temp, "snout-system-one-"));
  const root = join(base, "project"), home = join(base, "home"), bin = join(base, "bin"), snout = join(root, ".snout");
  for (const dir of [root, home, bin]) mkdirSync(dir);
  const stores = storesFor(root, snout, home);
  t.after(() => {
    setSystemOneProvider(); closeIndex(stores.indexFile);
    const actual = realpathSync(base);
    assert.match(relative(temp, actual), /^snout-system-one-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const put = (name, text) => { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file; };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:path$|SNOUT_|CODEX_|CLAUDE_|GIT_)/i.test(key)));
  Object.assign(env, { PATH: bin, HOME: home, USERPROFILE: home, APPDATA: home, SNOUT_HOME: home, SNOUT_CONFIG_DIR: home, SNOUT_IMPORT: "off" });
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr || r.error?.message || r.stdout); return r.stdout.trim();
  };
  const record = (r) => recordRouteOutcome(root, snout, r);
  const read = (limit) => readRouteOutcomes(root, snout, limit);
  const send = (request = {}, options = {}) => sendTask(root, { target: "auto", task: TASK, noHandoff: true, ...request },
    { projectOnly: true, config: { ...DEFAULTS }, resolveBin: resolver, runner: async () => ({ exitCode: 1 }), ...options });
  return { base, root, home, bin, snout, stores, put, cli, record, read, send };
}
function snapshot(dir) {
  if (!existsSync(dir)) return null;
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const file = join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshot(file) : [statSync(file).mtimeMs, readFileSync(file, "hex")]];
  }));
}
async function uiFor(t, f) {
  const ui = await startUiServer(f.root, { port: 0, configDir: f.home });
  t.after(async () => { if (ui.server.listening) await new Promise((done) => ui.server.close(done)); });
  const exchange = (path, token, body) => new Promise((done, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(ui.url + path, { agent: false, method: data ? "POST" : "GET", headers: {
      ...(token ? { "X-Snout-Token": token } : {}), ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
    } }, (res) => { let text = ""; res.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
      res.on("end", () => done({ status: res.statusCode, text })); });
    req.on("error", reject); req.end(data);
  });
  const page = await exchange("/");
  const token = /name="snout-token" content="([a-f0-9]{48})"/.exec(page.text)?.[1]; assert.ok(token);
  return async (path, body) => { const r = await exchange("/api/" + path, token, body); assert.equal(r.status, 200, r.text); return JSON.parse(r.text); };
}

test("live injected sends persist compact scrubbed success and failure receipts without prompt or output fields", async (t) => {
  const f = fixture(t), task = TASK + " password=" + SECRET;
  const result = await f.send({ target: "codex", task, model: "sk-" + "a".repeat(40) }, {
    runner: async () => ({ exitCode: 9, stdout: "api_key=" + SECRET, stderr: task }),
  });
  assert.equal(result.exitCode, 9); assert.equal(result.routeOutcomeError, undefined);
  const [receipt] = f.read();
  assert.equal(receipt.shape, "lookup"); assert.equal(receipt.tier, "fast"); assert.equal(receipt.harness, "codex");
  assert.equal(receipt.exitCode, 9); assert.equal(receipt.passed, false); assert.ok(receipt.durationMs >= 0); assert.ok(receipt.promptTokensEst > 0);
  assert.ok(Number.isFinite(Date.parse(receipt.ts))); assert.match(receipt.model, /redacted/);
  const disk = readFileSync(join(f.snout, "route-outcomes.jsonl"), "utf8");
  assert.ok(disk.length < 500); assert.ok(!disk.includes(SECRET) && !disk.includes(task) && !disk.includes("a".repeat(40)));
  assert.deepEqual(Object.keys(receipt).sort(), ["v", "ts", "shape", "tier", "harness", "model", "exitCode", "passed", "durationMs", "promptTokensEst"].sort());
  await f.send({}, { runner: async () => ({ exitCode: 0 }) });
  assert.equal(f.read().at(-1).passed, true);
});

test("ledger picks schema fields and scrubs model text on both writes and reads", (t) => {
  const f = fixture(t);
  f.record(row({ model: "vendor\napi_key=" + SECRET, task: TASK, prompt: SECRET, nested: { password: SECRET } }));
  assert.ok(!readFileSync(join(f.snout, "route-outcomes.jsonl"), "utf8").includes(SECRET));
  appendFileSync(join(f.snout, "route-outcomes.jsonl"), JSON.stringify(row({ model: "password=" + SECRET, prompt: SECRET })) + "\n");
  assert.ok(!JSON.stringify(f.read()).includes(SECRET)); assert.equal(f.read()[0].model.includes("\n"), false);
  assert.equal("prompt" in f.read()[1], false);
});

test("dry-run sends and routes never create absent state or change existing state", async (t) => {
  const f = fixture(t);
  for (const target of ["auto", "codex"]) {
    const p = await f.send({ target, dryRun: true }, { runner: async () => { throw new Error("Dry run executed"); } });
    assert.equal(p.exitCode, null); assert.equal(p.tier, "fast");
  }
  assert.deepEqual(f.read(), []); assert.equal(routeInProject(f.root, TASK).tier, "fast");
  assert.equal(f.cli("route", TASK, "--json").includes('"fast"'), true);
  assert.equal(existsSync(f.snout), false);
  f.record(row()); const before = snapshot(f.root);
  await f.send({ dryRun: true }); f.read(); routeInProject(f.root, TASK);
  assert.deepEqual(snapshot(f.root), before);
});

test("two live fast failures escalate route CLI and auto send; balanced failures escalate to deep", async (t) => {
  const f = fixture(t);
  const cfg = { ...DEFAULTS, routeProfiles: { codex: { fast: "model-fast", balanced: "model-balanced", deep: "model-deep" } } };
  f.put(".snout/config.json", JSON.stringify(cfg));
  for (let i = 0; i < 2; i++) assert.equal((await f.send({}, { config: cfg })).tier, "fast");
  const routed = JSON.parse(f.cli("route", TASK, "--json"));
  assert.equal(routed.tier, "balanced"); assert.equal(routed.calibrated, true); assert.equal(routed.profile.model, "model-balanced");
  assert.match(routed.calibrationReason, /fast after 2 recent failures on lookup/);
  assert.match(f.cli("route", TASK), /Escalated from fast/);
  let invocation;
  for (let i = 0; i < 2; i++) {
    const p = await f.send({}, { config: cfg, runner: async (v) => { invocation = v; return { exitCode: 2 }; } });
    assert.equal(p.tier, "balanced"); assert.equal(p.model, "model-balanced"); assert.ok(invocation.args.includes("model-balanced"));
  }
  const deep = await f.send({ dryRun: true }, { config: cfg });
  assert.equal(deep.tier, "deep"); assert.equal(deep.calibrated, true); assert.equal(deep.model, "model-deep");
  assert.equal(JSON.parse(f.cli("route", TASK, "--json")).tier, "deep");
  assert.deepEqual(f.read().map((r) => r.tier), ["fast", "fast", "balanced", "balanced"]);
});

test("two consecutive explicit fast passes recover routing, then new failures can escalate again", async (t) => {
  const f = fixture(t), cfg = { ...DEFAULTS, routeProfiles: { codex: { fast: "retry-fast", balanced: "retry-balanced" } } };
  await f.send({}, { config: cfg }); await f.send({}, { config: cfg });
  for (let i = 0; i < 2; i++) {
    const r = await f.send({ target: "codex", model: "retry-fast" }, { config: cfg, runner: async () => ({ exitCode: 0 }) });
    assert.equal(r.tier, "fast");
    assert.equal(routeInProject(f.root, TASK).tier, i ? "fast" : "balanced");
  }
  assert.equal(routeInProject(f.root, TASK).calibrated, false);
  await f.send({}, { config: cfg }); await f.send({}, { config: cfg });
  assert.equal(routeInProject(f.root, TASK).tier, "balanced");
});

test("calibration is shape-specific, bounded to ten receipts, recovers each tier and never downgrades", () => {
  const fails = [row(), row()], balanced = [row({ tier: "balanced" }), row({ tier: "balanced" })];
  assert.deepEqual(calibrateTier("lookup", "fast", []), { tier: "fast", calibrated: false });
  assert.equal(calibrateTier("lookup", "fast", fails).tier, "balanced");
  assert.equal(calibrateTier("lookup", "fast", balanced).tier, "deep");
  assert.equal(calibrateTier("lookup", "balanced", balanced).tier, "deep");
  assert.equal(calibrateTier("lookup", "fast", [...fails, pass(), row(), pass()]).tier, "balanced");
  assert.equal(calibrateTier("lookup", "fast", [...fails, pass(), pass()]).calibrated, false);
  assert.equal(calibrateTier("lookup", "balanced", [...balanced, pass({ tier: "balanced" }), pass({ tier: "balanced" })]).calibrated, false);
  assert.equal(calibrateTier("lookup", "fast", [...fails, ...Array.from({ length: 10 }, () => pass({ tier: "deep" }))]).tier, "fast");
  assert.equal(calibrateTier("research", "balanced", fails).calibrated, false);
  assert.equal(calibrateTier("lookup", "deep", [...fails, ...balanced]).calibrated, false);
  assert.equal(calibrateTier("lookup", "fast", [...fails, ...Array.from({ length: 8 }, () => pass({ shape: "research" }))]).tier, "balanced");
});

test("stats CLI and profiles API expose compact summaries without any disk writes", async (t) => {
  const f = fixture(t), call = await uiFor(t, f), before = snapshot(f.root);
  assert.deepEqual(JSON.parse(f.cli("route", "--stats", "--json")), {});
  assert.equal(f.cli("route", "--stats"), "No route outcomes recorded.");
  assert.deepEqual((await call("profiles")).routeOutcomes, {});
  assert.deepEqual(snapshot(f.root), before); assert.equal(existsSync(f.snout), false);
  f.record(row()); f.record(row()); f.record(pass({ shape: "research", tier: "balanced" }));
  const existing = snapshot(f.root), summary = summarizeRouteOutcomes(f.read());
  assert.deepEqual(summary.lookup, { attempts: 2, passes: 0, failures: 2, recentFailures: 2, recommendedFloor: "balanced" });
  assert.deepEqual(summary.research, { attempts: 1, passes: 1, failures: 0, recentFailures: 0 });
  assert.deepEqual(JSON.parse(f.cli("route", "--stats", "--json")), summary);
  assert.match(f.cli("route", "--stats"), /lookup: 2 attempts.*2 failures.*recommended floor: balanced/);
  assert.deepEqual((await call("profiles")).routeOutcomes, summary);
  assert.equal((await call("route", { task: TASK })).tier, "balanced");
  assert.deepEqual(snapshot(f.root), existing);
});

test("ledger skips malformed rows, bounds reads, and never writes while reading unreadable files", (t) => {
  const f = fixture(t);
  assert.deepEqual(f.read(), []); assert.equal(existsSync(f.snout), false);
  const invalid = ["broken", "null", "[]", JSON.stringify(row({ v: 2 })), JSON.stringify(row({ shape: TASK })),
    JSON.stringify(row({ harness: SECRET })), JSON.stringify(row({ ts: SECRET })), JSON.stringify(row({ passed: true })),
    JSON.stringify(row({ durationMs: -1 })), JSON.stringify(row({ promptTokensEst: "10" })), JSON.stringify(row({ exitCode: 1.5 }))];
  f.put(".snout/route-outcomes.jsonl", [JSON.stringify(row()), ...invalid, JSON.stringify(pass())].join("\n") + "\n");
  const before = snapshot(f.root);
  assert.equal(f.read().length, 2); assert.equal(f.read(1)[0].passed, true);
  for (const limit of [0, 0.5, -1, NaN, Infinity]) assert.deepEqual(f.read(limit), []);
  assert.deepEqual(snapshot(f.root), before);
  for (const value of [row({ tier: "other" }), row({ model: 42 }), row({ exitCode: -1 })]) assert.throws(() => f.record(value), /Invalid route outcome/);
  unlinkSync(join(f.snout, "route-outcomes.jsonl")); mkdirSync(join(f.snout, "route-outcomes.jsonl"));
  assert.deepEqual(f.read(), []);
});

test("route outcome ledger rotates beyond 8 MiB and retains the most recent 5000 rows", (t) => {
  const f = fixture(t), line = JSON.stringify(row()) + "\n";
  const file = f.put(".snout/route-outcomes.jsonl", line.repeat(Math.ceil(8 * 1024 * 1024 / Buffer.byteLength(line))));
  f.record(pass());
  assert.ok(statSync(file).size < 8 * 1024 * 1024);
  assert.equal(f.read(10_000).length, 5_000); assert.equal(f.read().length, 200); assert.equal(f.read().at(-1).passed, true);
});

for (const boundary of ["store", "ledger"]) test(`route outcomes refuse ${boundary} symlink escapes on reads, writes and sends`, async (t) => {
  const f = fixture(t), outside = join(f.home, "outside"); mkdirSync(outside);
  if (boundary === "store") symlinkSync(outside, f.snout, process.platform === "win32" ? "junction" : "dir");
  else {
    mkdirSync(f.snout); const external = join(outside, "route-outcomes.jsonl"); writeFileSync(external, JSON.stringify(row()) + "\n");
    try { symlinkSync(external, join(f.snout, "route-outcomes.jsonl"), "file"); }
    catch (err) { if (!["EPERM", "EACCES"].includes(err.code)) throw err; symlinkSync(outside, join(f.snout, "route-outcomes.jsonl"), "junction"); }
  }
  const before = snapshot(outside);
  assert.deepEqual(f.read(), []); assert.throws(() => f.record(row()), /outside/);
  let runs = 0;
  for (const dryRun of [false, true]) await assert.rejects(f.send({ dryRun }, { runner: async () => { runs++; return { exitCode: 0 }; } }), /outside/);
  assert.equal(runs, 0); assert.deepEqual(snapshot(outside), before);
});

const gateInput = { relPath: "logs/events.txt", bytes: 100_000, ext: "txt", preview: "Repeated event data", tier0Rule: "unclassified" };
test("System-1 gate trims only at or above 0.85 and source guard never invokes the provider", () => {
  const trim = (confidence) => provider({ gateAmbiguous: () => ({ action: "trim", confidence, reason: "Repeated bulk events." }) });
  assert.equal(applySystemOneGate(trim(0.85), gateInput).action, "trim");
  assert.equal(applySystemOneGate(trim(1), gateInput).action, "trim");
  assert.equal(applySystemOneGate(trim(0.849), gateInput).action, "allow");
  assert.equal(applySystemOneGate(trim(0.9), gateInput, 0.95).action, "allow");
  assert.equal(applySystemOneGate(trim(0.8), gateInput, 0.1).action, "allow");
  let calls = 0;
  assert.equal(applySystemOneGate(provider({ gateAmbiguous: () => { calls++; return { action: "trim", confidence: 1, reason: "Trim source" }; } }), { ...gateInput, tier0Rule: "source" }).action, "allow");
  assert.equal(calls, 0);
});

for (const malformed of [null, undefined, {}, { action: "deny", confidence: 1, reason: "No" }, { action: "trim", confidence: NaN, reason: "No" },
  { action: "trim", confidence: 1.01, reason: "No" }, { action: "trim", confidence: "1", reason: "No" },
  { action: "trim", confidence: 1, reason: "" }, { action: "trim", confidence: 1, reason: null }]) {
  test(`System-1 gate fails open on malformed output ${JSON.stringify(malformed)}`, () => {
    assert.equal(applySystemOneGate(provider({ gateAmbiguous: () => malformed }), gateInput).action, "allow");
  });
}
test("System-1 gate fails open on absent or throwing providers and scrubs preview and reasons", () => {
  for (const p of [undefined, localSystemOneProvider, provider({ gateAmbiguous: () => { throw new Error(SECRET); } })]) assert.equal(applySystemOneGate(p, gateInput).action, "allow");
  let seen;
  const result = applySystemOneGate(provider({ gateAmbiguous: (input) => { seen = input; return { action: "trim", confidence: 1, reason: "api_key=" + SECRET + "\nnext" }; } }),
    { ...gateInput, preview: "password=" + SECRET });
  assert.ok(!JSON.stringify(seen).includes(SECRET) && !JSON.stringify(result).includes(SECRET)); assert.ok(!result.reason.includes("\n"));
  assert.equal(applySystemOneGate(provider({ gateAmbiguous: () => Object.assign([], { action: "trim", confidence: 1, reason: "Invalid container" }) }), gateInput).action, "allow");
});

test("decide wires optional bulk trims safely and default gate behavior stays identical", (t) => {
  const f = fixture(t), bulk = f.put("events.txt", "event\n".repeat(5_000));
  const cfg = { ...DEFAULTS, mode: "enforce" }, input = { projectDir: f.root, absPath: bulk, cfg };
  const baseline = decide(input); assert.equal(baseline.verdict, "allow"); assert.equal(baseline.trim, undefined);
  setSystemOneProvider(provider({ gateAmbiguous: () => ({ action: "trim", confidence: 0.9, reason: "Repeated event data." }) }));
  const result = decide(input); assert.equal(result.verdict, "allow"); assert.equal(result.trim, true); assert.equal(result.tier, 1);
  assert.equal(decide({ ...input, cfg: { ...cfg, mode: "observe" } }).trim, undefined);
  for (const name of ["src/code.ts", "test/code.test.ts", "Makefile", "src/code.sql", "README.md"]) {
    const source = f.put(name, "export const answer = 42;\n");
    assert.equal(decide({ ...input, absPath: source }).trim, undefined);
  }
  setSystemOneProvider(); assert.deepEqual(decide(input), baseline);
});

test("System-1 rerank sorts known IDs, drops unknown, duplicate and nonfinite scores and keeps the tail", () => {
  const candidates = [{ id: "a", text: "alpha" }, { id: "b", text: "beta" }, { id: "c" }, { id: "d" }];
  const ranked = applySystemOneRerank(provider({ rerankMemory: () => [
    { id: "injected", score: 1_000 }, { id: "b", score: NaN }, { id: "b", score: 9 }, { id: "b", score: 100 },
    { id: "c", score: Infinity }, { id: "c", score: 7 }, { id: "d", score: "50" }, null,
  ] }), "query", candidates);
  assert.deepEqual(ranked.map((c) => c.id), ["b", "c", "a", "d"]); assert.equal(ranked[0], candidates[1]);
  assert.deepEqual(candidates.map((c) => c.id), ["a", "b", "c", "d"]);
});

test("System-1 rerank preserves the exact original on null, error or malformed result and contains plugin mutation", () => {
  const candidates = [{ id: "a", text: "password=" + SECRET }, { id: "b" }];
  for (const result of [null, undefined, {}]) assert.equal(applySystemOneRerank(provider({ rerankMemory: () => result }), "q", candidates), candidates);
  const throwing = provider({ rerankMemory: (_query, copies) => { copies.reverse(); copies[1].id = "injected"; throw new Error("fail"); } });
  assert.equal(applySystemOneRerank(throwing, "q", candidates), candidates); assert.equal(candidates[0].id, "a");
  assert.equal(applySystemOneRerank(localSystemOneProvider, "q", candidates), candidates);
  let seen;
  applySystemOneRerank(provider({ rerankMemory: (q, cs) => { seen = [q, cs]; return null; } }), "api_key=" + SECRET, candidates);
  assert.ok(!JSON.stringify(seen).includes(SECRET));
});

test("memory search applies the registered reranker after local candidate admission", (t) => {
  const f = fixture(t), user = userPrincipal(f.root), viewer = localViewer(f.root, f.stores.project, user);
  const ctx = { stores: f.stores, snoutDir: f.snout, projectDir: f.root, viewer, user };
  for (const text of ["Parser timeout is configured in the settings.", "Parser timeout allows a bounded retry.", "Unrelated weather forecast."])
    addObservation(f.stores, user, { kind: "fact", text, scope: "private", via: "manual", files: [] });
  const baseline = rankSearch(ctx, "parser timeout").hits; assert.ok(baseline.length >= 2);
  let called = 0;
  setSystemOneProvider(provider({ rerankMemory: (_query, candidates) => { called++; assert.equal(candidates.length, baseline.length);
    return [...candidates].reverse().map((c, i) => ({ id: c.id, score: candidates.length - i })); } }));
  assert.deepEqual(rankSearch(ctx, "parser timeout").hits.map((h) => h.id), baseline.map((h) => h.id).reverse());
  assert.equal(called, 1); if (Number(process.versions.node.split(".")[0]) >= 22) assert.ok(statSync(f.stores.indexFile).size > 0);
  setSystemOneProvider(); assert.deepEqual(rankSearch(ctx, "parser timeout").hits.map((h) => h.id), baseline.map((h) => h.id));
});

test("System-1 route accepts a complete custom route and scrubs returned text", () => {
  const input = { task: TASK }, fallback = routeTask(input);
  const custom = { ...fallback, tier: "deep", profile: { harness: "codex", model: "custom-model" }, rationale: "api_key=" + SECRET };
  const actual = applySystemOneRoute(provider({ routeTask: () => custom }), input, () => { throw new Error("Fallback called"); });
  assert.equal(actual.tier, "deep"); assert.equal(actual.profile.model, "custom-model"); assert.ok(!actual.rationale.includes(SECRET));
});

test("System-1 route rejects invalid shapes, tiers, profiles and fields and falls back deterministically", () => {
  const input = { task: TASK, available: ["codex"] }, fallback = routeTask(input);
  const bad = [null, {}, { ...fallback, shape: "injected" }, { ...fallback, tier: "ultra" }, { ...fallback, profile: null },
    { ...fallback, profile: { harness: "unknown", model: "m" } }, { ...fallback, profile: { harness: "claude", model: "m" } },
    { ...fallback, profile: { harness: "codex", model: "" } }, { ...fallback, contextRisk: "other" }, { ...fallback, handoffRecommended: "true" },
    { ...fallback, compactionHint: null }, { ...fallback, rationale: "" }, { ...fallback, estimatedTierCost: "other" }, { ...fallback, calibrated: "yes" }];
  for (const output of bad) assert.equal(applySystemOneRoute(provider({ routeTask: () => output }), input, () => fallback), fallback);
  assert.equal(applySystemOneRoute(provider({ routeTask: () => { throw new Error("fail"); } }), input, () => fallback), fallback);
  assert.equal(applySystemOneRoute(undefined, input, () => fallback), fallback);
});

test("project routing supplies outcome summaries and retains calibrated Tier-0 fallback on invalid providers", (t) => {
  const f = fixture(t); f.record(row()); f.record(row());
  const fallback = routeInProject(f.root, TASK, undefined, undefined, ["codex"]);
  assert.equal(fallback.tier, "balanced");
  for (const output of [null, { ...fallback, tier: "bad" }]) {
    setSystemOneProvider(provider({ routeTask: (input) => { assert.equal(input.outcomes.lookup.failures, 2); input.available.reverse(); return output; } }));
    assert.deepEqual(routeInProject(f.root, TASK, undefined, undefined, ["codex"]), fallback);
  }
  setSystemOneProvider(provider({ routeTask: () => { throw new Error("offline"); } }));
  assert.deepEqual(routeInProject(f.root, TASK, undefined, undefined, ["codex"]), fallback);
  const custom = { ...fallback, tier: "deep", rationale: "Custom local reasoning." };
  setSystemOneProvider(provider({ routeTask: () => custom }));
  assert.equal(routeInProject(f.root, TASK, undefined, undefined, ["codex"]).tier, "deep");
});

test("provider registration resets to the zero-I/O local provider and default hooks are no-ops", (t) => {
  fixture(t); setSystemOneProvider(); assert.equal(getSystemOneProvider(), localSystemOneProvider);
  const cs = [{ id: "a" }]; assert.equal(rerankMemory("query", cs), cs);
  const p = provider(); setSystemOneProvider(p); assert.equal(getSystemOneProvider(), p);
  setSystemOneProvider(null); assert.equal(getSystemOneProvider(), localSystemOneProvider);
  assert.equal(applySystemOneGate(localSystemOneProvider, gateInput).action, "allow");
  assert.deepEqual(summarizeRouteOutcomes([]), {});
});

test("default local routing, gate, reranking and live receipts make zero network calls", async (t) => {
  const f = fixture(t), file = f.put("events.txt", "event data\n");
  let calls = 0;
  const refuse = () => { calls++; throw new Error("Unexpected network call"); };
  for (const [object, key] of [[globalThis, "fetch"], [http, "request"], [http, "get"], [https, "request"], [https, "get"],
    [net, "connect"], [net, "createConnection"], [net.Socket.prototype, "connect"]]) t.mock.method(object, key, refuse);
  syncBuiltinESMExports();
  try {
    setSystemOneProvider(); routeTask({ task: TASK }); routeInProject(f.root, TASK);
    decide({ projectDir: f.root, absPath: file, cfg: DEFAULTS }); rerankMemory("query", [{ id: "a" }]);
    await f.send(); assert.equal(f.read().length, 1); assert.equal(calls, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("a store link swapped during execution cannot redirect the outcome write", async (t) => {
  const f = fixture(t), outside = join(f.home, "outside"); mkdirSync(outside);
  const result = await f.send({}, { runner: async () => {
    symlinkSync(outside, f.snout, process.platform === "win32" ? "junction" : "dir"); return { exitCode: 7 };
  } });
  assert.equal(result.exitCode, 7); assert.match(result.routeOutcomeError, /outside/); assert.deepEqual(readdirSync(outside), []);
});
