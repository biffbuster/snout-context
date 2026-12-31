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
import { startUiServer, updateRepoProfileFromFacts, writeHandoff } from "../dist/lib.mjs";

const marker = "<script>alert(1)</script>";
const secret = "fixture-relay-secret-821736";
const linkDir = (target, file) => symlinkSync(target, file, process.platform === "win32" ? "junction" : "dir");
const unlinkDir = (file) => process.platform === "win32" ? rmdirSync(file) : unlinkSync(file);
function fixture(t) {
  const temp = realpathSync(tmpdir()), base = mkdtempSync(join(temp, "snout-relay-"));
  const root = join(base, "project"), config = join(base, "config"), snout = join(root, ".snout");
  mkdirSync(root);
  let ui, runs = [];
  t.after(async () => {
    if (ui?.server.listening) await new Promise((done) => ui.server.close(done));
    const actual = realpathSync(base);
    assert.match(relative(temp, actual), /^snout-relay-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const file = (path, text) => put(join(root, path), text);
  const json = (path, value) => file(path, JSON.stringify(value));
  const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const start = async (options = {}) => {
    ui = await startUiServer(root, { port: 0, configDir: config,
      spendRoots: { claude: join(base, "claude"), codex: join(base, "codex") },
      resolveSendBin: (name) => ["claude", "codex", "agy", "gemini"].includes(name) ? { file: process.execPath, args: [] } : undefined,
      sendRunner: async (invocation, cwd, capture) => { runs.push({ invocation, cwd, capture }); return { exitCode: 0, stdout: "done", stderr: "" }; }, ...options });
    const html = await exchange(ui.url, "/");
    const token = /name="snout-token" content="([a-f0-9]{48})"/.exec(html.body)?.[1];
    assert.ok(token);
    return { ...ui, token, call: (path, options = {}) => exchange(ui.url, "/api/" + path, { token, ...options }),
      asset: (path) => exchange(ui.url, path) };
  };
  return { base, root, snout, config, runs, put, file, json, read, start };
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
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("Local API timed out"))); req.end(data);
  });
}
function snapshot(dir) {
  if (!existsSync(dir)) return null;
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map((entry) => [entry.name,
    entry.isDirectory() ? snapshot(join(dir, entry.name)) : readFileSync(join(dir, entry.name), "hex")]));
}
async function success(ui, path, body) {
  const r = await ui.call(path, body === undefined ? {} : { body });
  assert.equal(r.status, 200, r.body); return r.json;
}

test("UI relay endpoints retain Host, Origin, token and CSP gates", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const [path, body] of [["send", { target: "codex", task: "Fix typo", dryRun: true }], ["profiles"], ["profiles", { routeProfiles: {} }],
    ["profile"], ["profile", { action: "refresh" }]]) {
    for (const options of [{ token: null }, { token: "0".repeat(48) }, { headers: { Host: "other.test:" + ui.port } },
      { headers: { Origin: "https://other.test" } }, { headers: { "X-Snout-Token": [ui.token, ui.token] } }]) {
      const r = await ui.call(path, { body, ...options });
      assert.equal(r.status, 403, r.body);
      assert.match(r.headers["content-security-policy"], /default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'/);
      assert.equal(r.headers["cache-control"], "no-store");
    }
  }
  assert.equal(existsSync(f.snout), false);
});

test("send previews spawn no subprocesses, use injected resolution and leave absent state absent", async (t) => {
  const f = fixture(t), ui = await f.start();
  let attempts = 0;
  for (const key of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
    t.mock.method(cp, key, () => { attempts++; throw new Error("Preview attempted a subprocess"); });
  }
  syncBuiltinESMExports();
  try {
    for (const target of ["auto", "claude", "codex", "agy", "antigravity", "gemini"]) {
      const p = await success(ui, "send", { target, task: "Fix a typo", dryRun: true });
      assert.equal(p.target, target === "auto" ? "codex" : target === "agy" ? "antigravity" : target);
      assert.equal(p.dryRun, true); assert.equal(p.exitCode, null); assert.equal(p.postHandoffId, null);
      assert.equal(p.usedHandoffId, null); assert.equal(p.handoffTokensEst, 0); assert.equal(p.tier, "fast");
      assert.match(p.savingsNote, /fast model/); assert.ok(p.promptTokensEst > 0);
    }
    assert.equal(attempts, 0); assert.equal(f.runs.length, 0); assert.equal(existsSync(f.snout), false);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("preview reads saved handoffs and profile drift without rewriting any state", async (t) => {
  const f = fixture(t);
  f.file("src/index.ts", "export const n = 1;");
  const packet = writeHandoff(f.root, f.snout, { sourceHarness: "claude", objective: "Continue password=" + secret,
    branch: "topic", baseCommit: "1".repeat(40), changedFiles: ["src/index.ts"] });
  updateRepoProfileFromFacts(f.root, f.snout, { changed: ["src/index.ts"], pins: ["Keep exported names stable."] });
  f.file("src/index.ts", "export const n = 2;");
  const ui = await f.start(), before = snapshot(f.snout);
  let attempts = 0;
  for (const key of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
    t.mock.method(cp, key, () => { attempts++; throw new Error("Unexpected preview process"); });
  }
  syncBuiltinESMExports();
  try {
    const p = await success(ui, "send", { target: "codex", task: "Continue", id: packet.id, dryRun: true });
    assert.equal(p.usedHandoffId, packet.id);
    assert.deepEqual(p.driftedFiles, [{ path: "src/index.ts", reason: "modified" }]);
    assert.ok(p.handoffTokensEst > 0 && p.handoffTokensEst <= 450);
    assert.match(p.command.args.at(-1), /Drift warning: 1 file drifted/);
    assert.ok(!JSON.stringify(p).includes(secret));
    assert.equal((await success(ui, "send", { target: "codex", task: "Continue", noHandoff: true, dryRun: true })).usedHandoffId, null);
    assert.deepEqual(snapshot(f.snout), before); assert.equal(attempts, 0); assert.equal(f.runs.length, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("live send requires literal confirmation and injected execution creates a scrubbed handoff", async (t) => {
  const f = fixture(t), calls = [];
  const ui = await f.start({ sendRunner: async (invocation, cwd, capture) => {
    calls.push({ invocation, cwd, capture }); return { exitCode: 0, stdout: "password=" + secret, stderr: "api_key=" + secret };
  } });
  const body = { target: "codex", task: "Fix typo password=" + secret, write: true };
  for (const confirmed of [undefined, false, "true", 1]) assert.equal((await ui.call("send", { body: { ...body, confirmed } })).status, 400);
  assert.equal(calls.length, 0); assert.equal(existsSync(f.snout), false);
  const r = await success(ui, "send", { ...body, confirmed: true });
  assert.equal(calls.length, 1); assert.equal(calls[0].cwd, f.root); assert.equal(calls[0].capture, true);
  assert.deepEqual(calls[0].invocation.args.slice(0, 3), ["exec", "-s", "workspace-write"]);
  assert.equal(r.target, "codex"); assert.equal(r.exitCode, 0); assert.match(r.postHandoffId, /^ho_/);
  assert.match(r.stdout, /\[redacted\]/); assert.match(r.stderr, /\[redacted\]/);
  assert.ok(!JSON.stringify(r).includes(secret));
  assert.ok(!readFileSync(join(f.snout, "handoffs", r.postHandoffId + ".json"), "utf8").includes(secret));
  assert.equal((await success(ui, "overview")).latestHandoff.packet.id, r.postHandoffId);
});

test("live send output scrubs before UTF-8 truncation and shares one 16 KB output budget", async (t) => {
  const f = fixture(t), ui = await f.start({ sendRunner: async () => ({ exitCode: 7,
    stdout: "password=" + secret + "\n" + "界".repeat(6000), stderr: "api_key=" + secret + "\n" + "x".repeat(20000) }) });
  const r = await success(ui, "send", { target: "gemini", task: "Review code", confirmed: true });
  assert.equal(r.exitCode, 7); assert.equal(r.postHandoffId, null); assert.equal(r.outputTruncated, true);
  assert.ok(Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr) <= 16 * 1024);
  assert.doesNotMatch(r.stdout + r.stderr, /\uFFFD/); assert.ok(!JSON.stringify(r).includes(secret));
  assert.deepEqual(readdirSync(f.snout), ["route-outcomes.jsonl"]);
  const receipt = JSON.parse(readFileSync(join(f.snout, "route-outcomes.jsonl"), "utf8"));
  assert.equal(receipt.exitCode, 7); assert.equal(receipt.passed, false);
});

test("UI sends use the selected root and guarded user config even with ambient store overrides", async (t) => {
  const f = fixture(t);
  f.put(join(f.config, "config.json"), JSON.stringify({ routeProfiles: { codex: { fast: "vendor/custom-fast" } } }));
  const previous = { SNOUT_DIR: process.env.SNOUT_DIR, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR };
  process.env.SNOUT_DIR = join(f.base, "unrelated"); process.env.CLAUDE_PROJECT_DIR = f.base;
  t.after(() => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const ui = await f.start({ resolveSendBin: (name) => name === "codex" ? { file: process.execPath, args: [] } : undefined });
  const r = await success(ui, "send", { target: "auto", task: "Fix a typo", confirmed: true, write: true });
  assert.equal(r.target, "codex"); assert.equal(r.model, "vendor/custom-fast");
  assert.equal(f.runs[0].cwd, f.root); assert.ok(existsSync(join(f.snout, "handoffs", r.postHandoffId + ".json")));
  assert.equal(existsSync(join(f.base, "unrelated")), false);
});

test("send validates input, rejects bypass options and allows write only when resolved to Codex", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const bad of [{ target: "other" }, { target: "" }, { target: "../codex" }, { task: "" }, { task: " " }, { task: "x".repeat(8001) },
    { task: "nul\0task" }, { task: "--unsafe" }, { model: "--unsafe" }, { model: "x;echo" }, { model: "a".repeat(81) }, { model: "fast" },
    { model: "Balanced" }, { model: "deep" }, { model: 1 }, { id: "../../escape" }, { from: "other" }, { noHandoff: "true" },
    { dryRun: "true" }, { write: "true" }, { target: "claude", write: true }, { target: "auto", task: "Debug a crash", write: true },
    { id: "ho_abcdef", noHandoff: true }, { unsafe: true }, { args: ["--unsafe"] }]) {
    const r = await ui.call("send", { body: { target: "codex", task: "Fix typo", dryRun: true, ...bad } });
    assert.equal(r.status, 400, JSON.stringify(bad) + " " + r.body);
  }
  const valid = await success(ui, "send", { target: "codex", task: "x".repeat(8000), model: "vendor/model_2.1:latest", dryRun: true });
  assert.equal(valid.model, "vendor/model_2.1:latest");
  assert.equal(f.runs.length, 0); assert.equal(existsSync(f.snout), false);
});

test("send fails cleanly when no runnable target exists and never reaches its runner", async (t) => {
  const f = fixture(t), ui = await f.start({ resolveSendBin: () => undefined });
  for (const target of ["auto", "codex"]) assert.equal((await ui.call("send", { body: { target, task: "Fix typo", confirmed: true } })).status, 400);
  assert.equal(f.runs.length, 0); assert.equal(existsSync(f.snout), false);
});

test("profiles GET reads effective project/user config and suggestions without creating project state", async (t) => {
  const f = fixture(t);
  f.put(join(f.config, "config.json"), JSON.stringify({ routeProfiles: { gemini: { fast: "vendor/user-fast" } } }));
  f.file("GEMINI.md", "Use local tests.");
  const ui = await f.start(), r = await success(ui, "profiles");
  assert.equal(r.routeProfiles.gemini.fast, "vendor/user-fast"); assert.ok(r.harnesses.some((h) => h.agent === "gemini"));
  assert.deepEqual(Object.keys(r.suggested).sort(), ["antigravity", "claude", "codex", "gemini"]);
  for (const preset of Object.values(r.suggested)) assert.deepEqual(Object.keys(preset), ["fast", "balanced", "deep"]);
  assert.equal(r.suggested.claude.fast, "haiku"); assert.equal(r.suggested.codex.fast.length > 0, true);
  assert.equal(existsSync(f.snout), false);
  f.json(".snout/config.json", { routeProfiles: { claude: { deep: "project-deep" } } });
  assert.deepEqual((await success(ui, "profiles")).routeProfiles, { claude: { deep: "project-deep" } });
});

test("profiles save strips blanks and preserves every unrelated config field", async (t) => {
  const f = fixture(t), original = { mode: "observe", fastHooks: false, alwaysAllow: ["src/**"],
    alwaysDeny: ["private/**"], redact: ["*.credential"], custom: { keep: true }, routeProfiles: { claude: { fast: "old-model" } } };
  f.json(".snout/config.json", original);
  const ui = await f.start(), body = { routeProfiles: { claude: { fast: "  haiku  ", balanced: "", deep: "opus" }, codex: { fast: "  " }, gemini: {} } };
  const r = await success(ui, "profiles", body);
  assert.deepEqual(r.routeProfiles, { claude: { fast: "haiku", deep: "opus" } });
  assert.deepEqual(f.read(".snout/config.json"), { ...original, routeProfiles: r.routeProfiles });
  assert.deepEqual(readdirSync(f.snout), ["config.json"]);
  assert.deepEqual((await success(ui, "profiles", { routeProfiles: {} })).routeProfiles, {});
});

test("profiles save creates only its config when absent", async (t) => {
  const f = fixture(t), ui = await f.start();
  await success(ui, "profiles", { routeProfiles: { codex: { balanced: "vendor/model-2" } } });
  assert.deepEqual(readdirSync(f.snout), ["config.json"]);
  assert.deepEqual(f.read(".snout/config.json"), { routeProfiles: { codex: { balanced: "vendor/model-2" } } });
});

test("profiles reject invalid harnesses, tiers, model syntax and generic tier names without writes", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const routeProfiles of [undefined, null, [], "text", { other: {} }, { "": {} }, { agy: {} }, { codex: [] }, { codex: null },
    { codex: { "": "model-1" } }, { codex: { fastest: "model-1" } }, ...["--unsafe", "fast", "balanced", "deep", "Deep", "has space", "a\nb", "a".repeat(81), 12, null]
      .map((fast) => ({ codex: { fast } }))]) {
    assert.equal((await ui.call("profiles", { body: { routeProfiles } })).status, 400, JSON.stringify(routeProfiles));
  }
  assert.equal(existsSync(f.snout), false);
});

test("profiles refuse malformed existing JSON and leave it byte-for-byte intact", async (t) => {
  const f = fixture(t), ui = await f.start();
  for (const existing of ["{broken", "[]", "null", "false", '"text"']) {
    f.file(".snout/config.json", existing);
    assert.equal((await ui.call("profiles", { body: { routeProfiles: { codex: { fast: "model-1" } } } })).status, 400);
    assert.equal(readFileSync(join(f.snout, "config.json"), "utf8"), existing);
  }
});

test("profile and overview detect manifests read-only and do not invent passing commands", async (t) => {
  const f = fixture(t);
  f.json("package.json", { name: "local-app", packageManager: "npm@10.0.0", devDependencies: { typescript: "5" }, main: "src/index.ts", scripts: { test: "imaginary" } });
  f.file("src/index.ts", "export const n = 1;");
  const ui = await f.start(), p = await success(ui, "profile"), overview = await success(ui, "overview");
  assert.equal(p.exists, false); assert.equal(p.profile.packageManager, "npm@10.0.0"); assert.deepEqual(p.profile.toolchain, ["node", "typescript"]);
  assert.deepEqual(p.profile.verifiedCommands, []); assert.deepEqual(p.driftedEntrypoints, []);
  assert.match(p.rendered, /Repo profile: local-app/); assert.ok(p.tokensEst > 0 && p.tokensEst <= 300);
  assert.deepEqual(overview.profileSummary, { packageManager: "npm@10.0.0", toolchain: ["node", "typescript"], verifiedCommandsCount: 0, gotchasCount: 0, driftedCount: 0 });
  assert.equal(existsSync(f.snout), false);
});

test("profile refresh retains verified facts and pins, shows live drift and refreshes hashes", async (t) => {
  const f = fixture(t); f.json("package.json", { name: "app", main: "src/index.ts" }); f.file("src/index.ts", "export const n = 1;");
  updateRepoProfileFromFacts(f.root, f.snout, { pins: ["Keep exports stable."], verifiedCommands: [{ command: "npm test", kind: "test", exitCode: 0 }] });
  const ui = await f.start(), before = snapshot(f.snout);
  const first = await success(ui, "profile"); assert.equal(first.exists, true); assert.deepEqual(snapshot(f.snout), before);
  f.file("src/index.ts", "export const n = 2;");
  const drift = await success(ui, "profile");
  assert.deepEqual(drift.driftedEntrypoints, [{ path: "src/index.ts", reason: "modified" }]); assert.match(drift.rendered, /Drift: src\/index.ts/);
  assert.equal((await success(ui, "overview")).profileSummary.driftedCount, 1);
  const refreshed = await success(ui, "profile", { action: "refresh" });
  assert.deepEqual(refreshed.driftedEntrypoints, []); assert.deepEqual(refreshed.profile.gotchas, ["Keep exports stable."]);
  assert.equal(refreshed.profile.verifiedCommands[0].command, "npm test");
  assert.equal(refreshed.profile.entrypoints.find((f) => f.path === "src/index.ts").sha256, createHash("sha256").update("export const n = 2;").digest("hex"));
  unlinkSync(join(f.root, "src/index.ts"));
  assert.deepEqual((await success(ui, "profile")).driftedEntrypoints, [{ path: "src/index.ts", reason: "missing/unavailable" }]);
});

test("profile refresh from an absent store writes only a bounded profile", async (t) => {
  const f = fixture(t), ui = await f.start(); f.file("go.mod", "module local/app\ngo 1.23");
  const p = await success(ui, "profile", { action: "refresh" });
  assert.equal(p.exists, true); assert.deepEqual(p.profile.toolchain, ["go"]); assert.deepEqual(readdirSync(f.snout), ["profile.json"]);
  assert.ok(readFileSync(join(f.snout, "profile.json")).length < 16384);
});

test("pin gotcha bounds, scrubs and deduplicates notes without claiming a verified run", async (t) => {
  const f = fixture(t), ui = await f.start();
  const note = "Never expose password=" + secret;
  const p = await success(ui, "profile", { action: "pin", note });
  assert.equal(p.exists, true); assert.deepEqual(p.profile.gotchas, ["Never expose password=[redacted]"]);
  assert.ok(!readFileSync(join(f.snout, "profile.json"), "utf8").includes(secret));
  assert.equal((await success(ui, "profile", { action: "pin", note })).profile.gotchas.length, 1);
  const command = await success(ui, "profile", { action: "pin", note: "npm test" });
  assert.deepEqual(command.profile.verifiedCommands, []); assert.ok(command.profile.gotchas.includes("npm test"));
  for (const bad of ["", " ", "x".repeat(141), 1, null]) assert.equal((await ui.call("profile", { body: { action: "pin", note: bad } })).status, 400);
  const exact = await success(ui, "profile", { action: "pin", note: "x".repeat(140) }); assert.equal(exact.profile.gotchas[0].length, 140);
  for (let i = 0; i < 8; i++) await success(ui, "profile", { action: "pin", note: "Keep rule " + i });
  assert.equal((await success(ui, "profile")).profile.gotchas.length, 5);
});

test("profile clear requires literal confirmation and removes only the saved profile", async (t) => {
  const f = fixture(t), ui = await f.start();
  await success(ui, "profile", { action: "pin", note: "Keep this." }); f.json(".snout/config.json", { mode: "observe" });
  for (const confirmed of [undefined, false, "true", 1]) assert.equal((await ui.call("profile", { body: { action: "clear", confirmed } })).status, 400);
  assert.equal(existsSync(join(f.snout, "profile.json")), true);
  assert.equal((await success(ui, "profile", { action: "clear", confirmed: true })).exists, false);
  assert.deepEqual(readdirSync(f.snout), ["config.json"]);
  assert.equal((await success(ui, "profile", { action: "clear", confirmed: true })).exists, false);
  assert.equal((await ui.call("profile", { body: { action: "unknown" } })).status, 400);
});

test("clearing an absent profile never creates .snout", async (t) => {
  const f = fixture(t), ui = await f.start();
  assert.equal((await success(ui, "profile", { action: "clear", confirmed: true })).exists, false);
  assert.equal(existsSync(f.snout), false);
});

test("every new record endpoint refuses a .snout symlink escaping the workspace", async (t) => {
  const f = fixture(t), outside = join(f.base, "outside"); mkdirSync(outside);
  f.put(join(outside, "config.json"), '{"mode":"observe"}');
  const ui = await f.start(); linkDir(outside, f.snout);
  const before = snapshot(outside);
  for (const [path, body] of [["send", { target: "codex", task: "Fix typo", dryRun: true }], ["send", { target: "codex", task: "Fix typo", confirmed: true }],
    ["context/library"], ["profiles"], ["profiles", { routeProfiles: {} }], ["profile"], ["profile", { action: "refresh" }],
    ["profile", { action: "pin", note: "Keep it" }], ["profile", { action: "clear", confirmed: true }]]) {
    assert.equal((await ui.call(path, { body })).status, 400, path);
  }
  assert.equal(f.runs.length, 0); assert.deepEqual(snapshot(outside), before);
});

test("send refuses linked handoff directories and config/profile links outside the workspace", async (t) => {
  const f = fixture(t), outside = join(f.base, "outside"); mkdirSync(outside); mkdirSync(f.snout);
  const ui = await f.start(); linkDir(outside, join(f.snout, "handoffs"));
  assert.equal((await ui.call("send", { body: { target: "codex", task: "Fix typo", confirmed: true } })).status, 400);
  unlinkDir(join(f.snout, "handoffs"));
  for (const name of ["config.json", "profile.json"]) {
    // A directory junction needs no Windows file-symlink privilege and must also be refused as a file.
    linkDir(outside, join(f.snout, name));
    assert.equal((await ui.call("send", { body: { target: "codex", task: "Fix typo", dryRun: true } })).status, 400);
    if (name === "config.json") assert.equal((await ui.call("profiles", { body: { routeProfiles: {} } })).status, 400);
    else assert.equal((await ui.call("profile", { body: { action: "clear", confirmed: true } })).status, 400);
    unlinkDir(join(f.snout, name));
  }
  assert.equal(f.runs.length, 0); assert.deepEqual(readdirSync(outside), []);
});

test("task, gotcha and profile XSS payloads stay data; served UI has no HTML mutation sinks", async (t) => {
  const f = fixture(t); f.json("package.json", { name: marker, main: "src/index.ts" }); f.file("src/index.ts", "export const n = 1;");
  const ui = await f.start();
  await success(ui, "profile", { action: "pin", note: marker });
  const p = await success(ui, "profile"); assert.equal(p.profile.project, marker); assert.ok(p.profile.gotchas.includes(marker));
  const plan = await success(ui, "send", { target: "codex", task: marker, dryRun: true }); assert.equal(plan.command.args.at(-1), marker);
  await success(ui, "send", { target: "codex", task: marker, confirmed: true });
  const html = await ui.asset("/"), js = await ui.asset("/ui.js");
  assert.ok(!html.body.includes(marker)); assert.ok(!html.body.includes(f.root));
  assert.doesNotMatch(js.body, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.doesNotMatch(readFileSync(new URL("../src/ui/client.browser.js", import.meta.url), "utf8"), /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(js.body, /createElement/); assert.match(js.body, /textContent/); assert.match(js.body, /showModal/);
  for (const copy of ["Send & Switch AI", "Preview Plan", "Send Task", "Auto route", "Living Repo Profile", "Pin Gotcha", "Fast / Balanced / Deep"]) assert.ok(js.body.includes(copy), copy);
  assert.doesNotMatch(html.body + js.body, /https?:\/\/[^\s"'<>]+\.(?:js|css|woff2?)/);
});

// A small DOM fixture exercises the shipped client against the real local API without a browser dependency.
function client(ui) {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; this.attributes = {}; this.dataset = {}; this.value = ""; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; this._text = ""; }
    set textContent(text) { this._text = String(text); this.children = []; }
    get textContent() { return (this._text || "") + this.children.map((n) => n.textContent).join(""); }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(event, fn) { (this.events[event] ??= []).push(fn); }
    get options() { return this.children; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    async emit(type) { for (const fn of this.events[type] ?? []) await fn({ preventDefault() {}, currentTarget: this }); }
  }
  const ids = Object.fromEntries(["content", "dialog", "status", "heading", "project", "refresh"].map((id) => [id, new Element("div")]));
  const nav = ["overview", "handoffs", "memory", "audit"].map((tab) => { const n = new Element("button"); n.dataset.tab = tab; return n; });
  const sent = [];
  const context = createContext({ Node: Element, URLSearchParams, setTimeout, clearTimeout,
    navigator: { clipboard: { writeText: async () => {} } },
    document: { createElement: (tag) => new Element(tag), getElementById: (id) => ids[id],
      querySelector: () => ({ content: ui.token }), querySelectorAll: () => nav },
    fetch: async (path, options) => { sent.push({ path, body: options.body && JSON.parse(options.body) }); return fetch(ui.url + path, options); } });
  runInContext(readFileSync(new URL("../src/ui/presentation.browser.js", import.meta.url), "utf8"), context);
  runInContext(readFileSync(new URL("../src/ui/client.browser.js", import.meta.url), "utf8"), context);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const find = (node, tag, text) => {
    const found = all(node).find((n) => n.tagName === tag && n.textContent === text);
    assert.ok(found, `Missing ${tag}: ${text}`); return found;
  };
  const wait = async (condition) => {
    for (let i = 0; i < 200; i++) { if (condition()) return; await new Promise((done) => setTimeout(done, 10)); }
    assert.fail("Client did not settle: " + ids.status.textContent);
  };
  return { ids, nav, sent, all, find, wait, click: (node, text) => find(node, "button", text).emit("click"),
    card: (title) => all(ids.content).find((n) => n.tagName === "section" && n.children[0]?.textContent === title) };
}

test("client sends through a fresh native confirmation, saves presets and edits the living profile", async (t) => {
  const f = fixture(t); f.json("package.json", { name: "client-fixture", main: "src/index.ts", packageManager: "npm@10" });
  f.file("src/index.ts", "export const n = 1;");
  const packet = writeHandoff(f.root, f.snout, { objective: "Continue the fixture", changedFiles: ["src/index.ts"] });
  updateRepoProfileFromFacts(f.root, f.snout, { verifiedCommands: [{ command: "npm test", kind: "test", exitCode: 0 }] });
  f.file("src/index.ts", "export const n = 2;");
  const ui = await f.start(), c = client(ui);
  await c.wait(() => c.card("Living Repo Profile"));
  assert.match(c.card("Living Repo Profile").textContent, /1 entrypoint changed/);
  await c.nav[1].emit("click"); await c.wait(() => c.card("Send & Switch AI"));
  const settings = c.card("Model Tiers (Fast / Balanced / Deep)");
  const codexRow = c.all(settings).find((n) => n.tagName === "tr" && n.textContent.startsWith("Codex"));
  await c.click(codexRow, "Use suggested"); await c.click(settings, "Save");
  assert.equal(f.read(".snout/config.json").routeProfiles.codex.fast, "gpt-6.1-terra");
  const send = c.card("Send & Switch AI"), task = c.all(send).find((n) => n.tagName === "textarea");
  const toggles = c.all(send).filter((n) => n.tagName === "input" && n.type === "checkbox");
  assert.equal(toggles[0].checked, false); assert.equal(toggles[1].checked, true);
  await c.click(send, "Claude"); assert.equal(toggles[0].disabled, true);
  await c.click(send, "Codex"); assert.equal(toggles[0].disabled, false);
  await c.click(send, "Auto route");
  task.value = "Fix a typo " + marker;
  await c.click(send, "Preview Plan");
  assert.match(send.textContent, /gpt-6.1-terra/); assert.match(send.textContent, /Files changed since/); assert.equal(f.runs.length, 0);
  await c.click(send, "Send Task");
  assert.equal(c.ids.dialog.open, true); assert.match(c.ids.dialog.textContent, /Codex using gpt-6.1-terra \(fast\)/);
  assert.match(c.ids.dialog.textContent, /src\/index.ts \(modified\)/); assert.equal(f.runs.length, 0);
  // Changing the configured model after the preview cannot change the model the user confirmed.
  f.json(".snout/config.json", { routeProfiles: { codex: { fast: "different-model" } } });
  await c.click(c.ids.dialog, "Confirm");
  assert.equal(f.runs.length, 1); assert.equal(c.ids.dialog.open, false);
  assert.ok(f.runs[0].invocation.args.includes("gpt-6.1-terra")); assert.match(send.textContent, /Exit 0/); assert.match(send.textContent, /Handoff saved/);
  const live = c.sent.filter((r) => r.path === "/api/send" && r.body.confirmed === true).at(-1).body;
  assert.equal(live.target, "codex"); assert.equal(live.model, "gpt-6.1-terra"); assert.equal(live.id, packet.id);
  assert.equal(live.task, task.value); assert.equal(live.noHandoff, false);
  await c.nav[2].emit("click");
  await c.click(c.ids.content,"Project profile");
  const profile = c.all(c.ids.dialog).find(n => n.tagName === "section" && n.children[0]?.textContent === "Living Repo Profile");
  assert.ok(profile);
  assert.match(profile.textContent, /Verified passing commands.*npm test/); assert.match(profile.textContent, /modified/);
  c.all(profile).find((n) => n.tagName === "input").value = marker;
  await c.all(profile).find((n) => n.tagName === "form").emit("submit");
  await c.wait(() => profile.textContent.includes(marker));
  assert.ok(!c.all(c.ids.content).some((n) => n.tagName === "script"));
  await c.click(profile, "Refresh"); assert.ok(!profile.textContent.includes("modified"));
  await c.click(profile, "Clear"); assert.equal(c.ids.dialog.open, true);
  await c.click(c.ids.dialog, "Cancel"); assert.equal(existsSync(join(f.snout, "profile.json")), true);
});
