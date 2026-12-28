import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addObservation, checkProposals, claudeSlug, proposeLesson, startUiServer, storesFor, userPrincipal, writeHandoff } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const marker = "<script>alert(1)</script>";

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const base = mkdtempSync(join(temp, "snout-ui-"));
  const project = join(base, "workshop");
  const config = join(base, "config");
  const roots = { claude: join(base, "claude"), codex: join(base, "codex") };
  mkdirSync(project);
  let ui;
  t.after(async () => {
    if (ui?.server.listening) await new Promise((done) => ui.server.close(done));
    const real = realpathSync(base), rel = relative(temp, real);
    assert.ok(!isAbsolute(rel) && /^snout-ui-[^\\/]+$/.test(rel));
    rmSync(real, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
  });
  const put = (abs, text) => { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, text); };
  const file = (path, text) => put(join(project, path), text);
  const json = (path, value) => file(path, JSON.stringify(value));
  const read = (path) => JSON.parse(readFileSync(join(project, path), "utf8"));
  const start = async () => {
    ui = await startUiServer(project, { port: 0, configDir: config, spendRoots: roots, bin: CLI });
    const html = await exchange(ui.url, "/");
    const token = html.body.match(/name="snout-token" content="([a-f0-9]{48})"/)?.[1];
    assert.ok(token);
    return { ...ui, token, html, call: (path, opts = {}) => exchange(ui.url, "/api/" + path, { token, ...opts }) };
  };
  return { base, project, config, roots, put, file, json, read, start };
}

function exchange(origin, path, { method, token, headers = {}, body } = {}) {
  return new Promise((done, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(origin + path, {
      agent: false, method: method ?? (data ? "POST" : "GET"),
      timeout: 5000,
      headers: { ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
        ...(token ? { "X-Snout-Token": token } : {}), ...headers },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body,
        json: res.headers["content-type"]?.includes("application/json") ? JSON.parse(body) : undefined }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("UI request timed out")));
    req.end(data);
  });
}

test("first recovery in Workbench needs a goal or actual work before saving a checkpoint", async (t) => {
  const f = fixture(t);
  const ui = await f.start();
  const preview = (body) => ui.call("handoffs/render", { body: { target: "codex", ...body } });
  const empty = await preview({});
  assert.equal(empty.status, 400, empty.body);
  assert.match(empty.body, /No work to resume/i);
  assert.equal((await ui.call("handoffs")).json.latest, null);
  const first = await preview({ objective: "Check shipping totals" });
  assert.equal(first.status, 200, first.body);
  assert.match(first.json.prompt, /Check shipping totals/);
  assert.equal((await preview({})).json.packet.id, first.json.packet.id);
  assert.equal((await ui.call("handoffs")).json.handoffs.length, 1);
});

test("UI binds loopback and requires an exact Host, same Origin and per-process API token", async (t) => {
  const f = fixture(t), ui = await f.start();
  assert.equal(ui.server.address().address, "127.0.0.1");
  assert.equal(ui.html.status, 200);
  assert.match(ui.html.headers["content-security-policy"], /default-src 'none'; script-src 'self'/);
  for (const [key, value] of [
    ["x-content-type-options", "nosniff"], ["x-frame-options", "DENY"], ["referrer-policy", "no-referrer"], ["cache-control", "no-store"],
  ]) assert.equal(ui.html.headers[key], value);
  for (const path of ["/", "/ui.js", "/api/overview"]) {
    const foreign = await exchange(ui.url, path, { token: ui.token, headers: { Host: "invalid.test:" + ui.port } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.headers["x-frame-options"], "DENY");
  }
  for (const origin of ["https://invalid.test", "null", "http://localhost:" + ui.port]) {
    assert.equal((await ui.call("overview", { headers: { Origin: origin } })).status, 403);
  }
  assert.equal((await exchange(ui.url, "/api/audit")).status, 403);
  assert.equal((await ui.call("audit", { token: "0".repeat(48) })).status, 403);
  assert.equal((await ui.call("never-defined", { token: null })).status, 403);
  assert.equal((await ui.call("overview", { headers: { Origin: ui.url } })).status, 200);
  const local = "localhost:" + ui.port;
  assert.equal((await ui.call("overview", { headers: { Host: local, Origin: "http://" + local } })).status, 200);
  assert.equal((await ui.call("route", { body: { task: "anything" }, headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await ui.call("route", { body: { task: "x".repeat(17 * 1024) } })).status, 413);
  assert.equal(existsSync(join(f.project, ".snout")), false, "overview and audit never create state");
});

test("a busy default port falls back while an explicitly requested port fails", async (t) => {
  const f = fixture(t);
  const busy = createServer();
  t.after(() => { if (busy.listening) busy.close(); });
  await new Promise((done, reject) => {
    busy.once("error", (err) => err.code === "EADDRINUSE" ? done() : reject(err));
    busy.listen(4317, "127.0.0.1", done);
  });
  const opts = { configDir: f.config, spendRoots: f.roots };
  await assert.rejects(startUiServer(f.project, { ...opts, port: 4317 }), { code: "EADDRINUSE" });
  const ui = await startUiServer(f.project, opts);
  try {
    assert.notEqual(ui.port, 4317);
    assert.equal(ui.server.address().address, "127.0.0.1");
  } finally {
    await new Promise((done) => ui.server.close(done));
  }
});

test("overview uses local transcript and ledger totals, and mode writes the existing hook configuration", async (t) => {
  const f = fixture(t);
  const git = spawnSync("git", ["init", "-q", "-b", "workbench"], { cwd: f.project, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  f.file("CLAUDE.md", "Use the package test command.");
  f.file("GEMINI.md", "Use the package test command.");
  f.json(".snout/config.json", { mode: "observe", fastHooks: false, routeProfiles: { claude: { fast: "local-fast" } } });
  f.json(".claude/settings.local.json", { extra: true });
  const stamp = new Date().toISOString();
  f.put(join(f.roots.claude, claudeSlug(f.project), "use.jsonl"), JSON.stringify({ timestamp: stamp, cwd: f.project, message: { id: "local", model: "claude-haiku-4-5", usage: { input_tokens: 1200, output_tokens: 100 } } }) + "\n");
  f.file(".snout/ledger.jsonl", JSON.stringify({ session: "sample", turn: 1, ts: stamp, tool: "Read", path: "package-lock.json",
    tier: 0, rule: "lockfile", value: 0, confidence: 1, decision: "deny", mode: "enforce", bytes: 5000, tokensAvoidedEst: 3100, tokensReadEst: 0 }) + "\n");
  const ui = await f.start();
  const initial = (await ui.call("overview")).json;
  assert.equal(initial.project, "workshop");
  assert.equal(initial.branch, "workbench");
  assert.equal(initial.mode, "observe");
  assert.ok(initial.harnesses.some(({ agent }) => agent === "claude"));
  assert.equal(initial.spend.requests, 1);
  assert.equal(initial.spend.tokens, 1300);
  assert.ok(initial.spend.costUsd > 0);
  assert.equal(initial.heldBack, 3100);
  assert.equal(initial.latestHandoff, null);
  assert.ok(initial.overlaps.some((pair) => pair.kind === "exact"));
  assert.equal((await ui.call("mode", { body: { mode: "enforce" } })).json.mode, "enforce");
  assert.equal(f.read(".snout/config.json").routeProfiles.claude.fast, "local-fast");
  assert.ok(f.read(".claude/settings.local.json").hooks.PreToolUse.length);
  assert.equal((await ui.call("mode", { body: { mode: "observe" } })).json.mode, "observe");
  assert.deepEqual(f.read(".claude/settings.local.json"), { extra: true });
});

test("handoffs list, render and detect live drift without interpolating stored text into HTML", async (t) => {
  const f = fixture(t);
  f.file("src/feature.ts", "export const value = 1");
  f.file(".env.local", "TOKEN=unit-test-secret");
  const packet = writeHandoff(f.project, join(f.project, ".snout"), {
    objective: marker, sourceHarness: "claude", changedFiles: ["src/feature.ts"],
    hardConstraints: ["Keep the interface stable"], triedAndFailed: ["Type mismatch in parser"],
  });
  const ui = await f.start();
  const clean = (await ui.call("handoffs")).json;
  assert.equal(clean.latest.packet.id, packet.id);
  assert.equal(clean.latest.packet.objective, marker);
  assert.equal(clean.latest.drift.driftedFiles.length, 0);
  assert.ok(clean.latest.preview.includes(marker));
  f.file("src/feature.ts", "export const value = 2");
  const rendered = await ui.call("handoffs/render", { body: { target: "agy", id: packet.id } });
  assert.equal(rendered.status, 200, rendered.body);
  assert.equal(rendered.json.target, "antigravity");
  assert.equal(rendered.json.drift.driftedFiles[0].reason, "modified");
  assert.match(rendered.json.prompt, /Drift warning: 1 file drifted/);
  assert.ok(rendered.json.tokensEst <= 450);
  const fresh = await ui.call("handoffs/render", { body: { target: "gemini", from: "claude", objective: "Continue the bug fix" } });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.packet.sourceHarness, "claude");
  assert.notEqual(fresh.json.packet.id, packet.id);
  assert.equal((await ui.call("handoffs/render", { body: { target: "codex", id: "../../other" } })).status, 400);
  const html = await exchange(ui.url, "/");
  assert.ok(!html.body.includes(marker));
  assert.ok(!html.body.includes(f.project));
  assert.ok(!html.body.includes("unit-test-secret"));
  const script = await exchange(ui.url, "/ui.js");
  assert.equal(script.status, 200);
  assert.doesNotMatch(script.body, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(script.body, /createElement/);
});

test("router returns the same task shape, profile and rationale for the same input", async (t) => {
  const f = fixture(t);
  f.file("AGENTS.md", "Keep the public CLI stable.");
  const ui = await f.start();
  const body = { task: "Debug an intermittent race condition", from: "codex" };
  const first = await ui.call("route", { body });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, (await ui.call("route", { body })).json);
  assert.equal(first.json.shape, "deep-debug");
  assert.equal(first.json.tier, "deep");
  assert.equal(first.json.profile.harness, "codex");
  assert.equal(first.json.handoffRecommended, true);
});

test("memory actions honor the viewer and evidence gates, and a skill needs the exact confirmed preview", async (t) => {
  const f = fixture(t);
  const store = { ...storesFor(f.project, join(f.project, ".snout"), f.config), indexFile: undefined };
  const user = userPrincipal(f.project);
  const evidence = "Use the small package test suite before changing this interface.";
  const lesson = (session, text, applies) => proposeLesson(store, user, { text, basis: "decision", evidence, applies, session, agent: "codex" });
  const approved = lesson("session-a", "Run package tests for this module.", "after updating the module");
  const rejected = lesson("session-b", "Export invoices with the full currency code.", "when saving payment records");
  checkProposals(store, { session: "session-a", agent: "codex", commits: [] }, [evidence]);
  const foreign = addObservation(store, "user:somebody-else", { kind: "fact", text: "Another user's private note.", via: "manual" });
  const ui = await f.start();
  const action = (body) => ui.call("memory/action", { body });
  assert.equal((await ui.call("overview")).json.pendingProposals, 2);
  const inbox = (await ui.call("memory")).json;
  assert.equal(inbox.proposals[0].id, approved.id);
  assert.match(inbox.proposals[0].citation, /session:session-a/);
  assert.equal(inbox.observations.length, 0);
  const library = (await ui.call("context/library")).json;
  assert.deepEqual(library.observations.map(o => o.id).sort(),[approved.id,rejected.id].sort());
  assert.doesNotMatch(JSON.stringify(library),/Another user's private note/);
  assert.equal((await action({ action: "delete", id: foreign.id, confirmed: true })).status, 404);
  assert.equal((await action({ action: "approve", id: rejected.id })).status, 400);
  assert.equal((await action({ action: "edit", id: rejected.id, applies: "inside billing tests" })).json.lesson.applies, "inside billing tests");
  assert.equal((await action({ action: "reject", id: rejected.id })).json.status, "archived");
  assert.equal((await action({ action: "approve", id: approved.id })).json.lesson.review, "approved");
  const promotion = { action: "promote", id: approved.id, name: "package-tests" };
  const preview = (await action(promotion)).json;
  assert.ok(preview.files.every((file) => file.path.endsWith("package-tests/SKILL.md")));
  assert.equal(existsSync(join(f.project, ".agents/skills/package-tests/SKILL.md")), false);
  assert.equal((await action({ ...promotion, code: preview.code })).status, 400);
  assert.equal((await action({ ...promotion, code: "incorrect".slice(0, 8), confirmed: true })).status, 400);
  assert.equal((await action({ ...promotion, code: preview.code, confirmed: true })).status, 200);
  assert.match(readFileSync(join(f.project, ".agents/skills/package-tests/SKILL.md"), "utf8"), /Run package tests/);
  const created = (await ui.call("memory/create", { body: { kind: "gotcha", text: marker + " token=abcdef1234567890" } })).json;
  assert.match(created.text, /\[redacted\]/);
  assert.doesNotMatch(created.text, /abcdef1234567890/);
  assert.equal((await ui.call("memory?kind=gotcha&q=alert")).json.observations[0].id, created.id);
  assert.ok((await ui.call("memory?kind=gotcha")).json.observations[0].text.includes(marker));
  assert.ok(!(await exchange(ui.url, "/")).body.includes(marker));
  const newer = (await action({ action: "supersede", id: created.id, text: "Corrected finding" })).json;
  assert.notEqual(newer.id, created.id);
  assert.equal((await action({ action: "archive", id: newer.id })).status, 400);
  assert.equal((await action({ action: "archive", id: newer.id, confirmed: true })).json.status, "archived");
  assert.equal((await action({ action: "delete", id: newer.id, confirmed: true })).json.deleted, newer.id);
});

test("audit lists duplicates and archives safely with explicit confirmation and no overwrite", async (t) => {
  const f = fixture(t);
  const rule = "Use the existing package test command to verify the project before reviewing changes.";
  f.file("CLAUDE.md", rule);
  f.file("GEMINI.md", rule);
  f.file("docs/archive-me.md", "Useful historical record");
  f.file(".env.example", "EXAMPLE_KEY=not-for-this-interface");
  f.file("image.png", Buffer.from([0, 1, 255, 0]));
  f.put(join(f.base, "outside.md"), "outside workspace");
  const ui = await f.start();
  const original = await ui.call("audit");
  assert.equal(original.status, 200);
  assert.ok(original.json.healthScore >= 0 && original.json.healthScore <= 100);
  assert.equal(original.json.crossHarnessDuplicates.some((x) => x.a === "CLAUDE.md" && x.b === "GEMINI.md"), true);
  assert.equal(original.json.projectedSavings100Sessions, 100 * original.json.estimatedSaveableTokensPerSession);
  assert.doesNotMatch(original.body, /\.env\.example|not-for-this-interface|outside workspace/);
  for (const path of ["../outside.md", ".env.example", "image.png"]) assert.equal((await ui.call("audit/archive", { body: { paths: [path], confirmed: true } })).status, 400);
  assert.equal((await ui.call("audit/archive", { body: { paths: ["docs/archive-me.md"] } })).status, 400);
  const archive = (await ui.call("audit/archive", { body: { paths: ["docs/archive-me.md"], confirmed: true } })).json;
  assert.ok(archive.id);
  assert.equal(existsSync(join(f.project, "docs/archive-me.md")), false);
  assert.equal((await ui.call("audit")).json.archives[0].files[0].path, "docs/archive-me.md");
  assert.equal((await ui.call("audit/restore", { body: { id: archive.id } })).status, 400);
  f.file("docs/archive-me.md", "New local file");
  const conflict = await ui.call("audit/restore", { body: { id: archive.id, confirmed: true } });
  assert.deepEqual(conflict.json, { restored: [], skipped: ["docs/archive-me.md"] });
  assert.equal(readFileSync(join(f.project, "docs/archive-me.md"), "utf8"), "New local file");
  rmSync(join(f.project, "docs/archive-me.md"));
  const restored = await ui.call("audit/restore", { body: { id: archive.id, confirmed: true } });
  assert.deepEqual(restored.json, { restored: ["docs/archive-me.md"], skipped: [] });
  assert.equal(readFileSync(join(f.project, "docs/archive-me.md"), "utf8"), "Useful historical record");
});

test("loopback API refuses linked worktree state and linked source files", async (t) => {
  const f = fixture(t);
  const outside = join(f.base, "outside");
  f.put(join(outside, "agent.md"), "must stay outside");
  const link = (target, file) => symlinkSync(target, file, process.platform === "win32" ? "junction" : "dir");
  link(outside, join(f.project, ".claude"));
  link(outside, join(f.project, "linked"));
  f.file("CLAUDE.md", "@linked/agent.md\n");
  const ui = await f.start();
  assert.equal((await ui.call("mode", { body: { mode: "enforce" } })).status, 400);
  assert.equal(existsSync(join(f.project, ".snout/config.json")), false);
  assert.equal((await ui.call("audit/archive", { body: { paths: ["linked/agent.md"], confirmed: true } })).status, 400);
  assert.doesNotMatch((await ui.call("audit")).body, /must stay outside/);
  link(outside, join(f.project, ".snout"));
  assert.equal((await ui.call("handoffs/render", { body: { target: "codex", objective: "Continue" } })).status, 400);
  assert.equal(existsSync(join(outside, "handoffs")), false);
});

test("CLI prints one loopback URL as JSON and exits cleanly when its launcher disconnects", { timeout: 12_000 }, async (t) => {
  const f = fixture(t);
  const child = fork(CLI, ["ui", "--port", "0", "--no-open", "--json"], { cwd: f.project, execArgv: [], silent: true, env: {
    ...process.env, CLAUDE_PROJECT_DIR: f.project, CLAUDE_CONFIG_DIR: f.roots.claude, CODEX_HOME: f.roots.codex,
    HOME: f.base, USERPROFILE: f.base, SNOUT_CONFIG_DIR: f.config, SNOUT_HOME: f.config,
  } });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const closed = once(child, "exit");
  const [first] = await Promise.race([once(child.stdout, "data"),closed.then(([code]) => { throw new Error("CLI exited early: " + code); })]);
  const data = JSON.parse(first.toString());
  assert.equal(data.url, "http://127.0.0.1:" + data.port);
  assert.ok(data.port > 0);
  assert.equal((await exchange(data.url, "/")).status, 200);
  child.disconnect();
  assert.deepEqual(await closed, [0, null]);
});
