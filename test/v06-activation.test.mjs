import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { desktopConfigFile, routeTask } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

function fixture(t) {
  const userTemp = realpathSync(tmpdir());
  const parent = mkdtempSync(join(userTemp, "snout-v06-"));
  const root = join(parent, "project"), home = join(parent, "home");
  mkdirSync(root);
  mkdirSync(home);
  t.after(() => {
    const actual = realpathSync(parent), rel = relative(userTemp, actual);
    assert.ok(!isAbsolute(rel) && /^snout-v06-[^\\/]+$/.test(rel));
    rmSync(actual, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:SNOUT_|CODEX_HOME$|CLAUDE_)/.test(k)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), XDG_CONFIG_HOME: join(home, "config"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    SNOUT_CONFIG_DIR: join(home, "snout"), SNOUT_IMPORT: "off",
  });
  const file = (path, data) => {
    const abs = join(root, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
    return abs;
  };
  const json = (path, data) => file(path, JSON.stringify(data));
  const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
  const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: root, env: { ...env, ...opts.env }, input: opts.input, encoding: "utf8", timeout: 45_000, windowsHide: true,
  });
  const output = (args, opts) => {
    const result = run(args, opts);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  return { root, home, parent, env, file, json, read, run, output, git };
}

test("init discovers workspace and PATH harnesses and previews the same writes without creating state", (t) => {
  const f = fixture(t);
  f.file("CLAUDE.md", "# Workspace");
  f.file("AGENTS.md", "# Codex workspace");
  f.json(".agents/hooks.json", { custom: [] });
  f.json(".gemini/settings.json", { mcpServers: { other: { command: "other" } } });
  f.json(".cursor/settings.json", {});
  f.file(".jev/keep", "legacy state");
  mkdirSync(join(f.home, ".jev"));
  const bins = join(f.home, "bin");
  mkdirSync(bins);
  writeFileSync(join(bins, process.platform === "win32" ? "code.exe" : "code"), "", { mode: 0o755 });
  const desktop = join(f.home, "Claude", "claude_desktop_config.json");
  const env = { PATH: bins, PATHEXT: ".EXE;.CMD", SNOUT_CLAUDE_DESKTOP_CONFIG: desktop };
  const preview = f.output(["init", "--dry-run", "--json"], { env });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.detected.map((d) => d.agent), ["claude", "codex", "antigravity", "gemini", "cursor", "vscode"]);
  assert.deepEqual(preview.detected.at(-1).executables, ["code"]);
  assert.ok(preview.actions.some((a) => a.agent === "vscode" && basename(a.file) === "mcp.json"));
  assert.ok(preview.actions.every((a) => a.agent !== "desktop"));
  assert.ok(!existsSync(join(f.root, ".codex")) && !existsSync(join(f.root, ".mcp.json")));
  assert.ok(existsSync(join(f.root, ".jev")) && existsSync(join(f.home, ".jev")));
  assert.ok(!existsSync(join(f.root, ".snout")) && !existsSync(desktop));
  const applied = f.output(["init", "--all", "--json"], { env });
  assert.deepEqual(applied.actions, preview.actions);
  assert.ok(applied.actions.every((a) => !a.file || existsSync(a.file)));
  assert.equal(f.read(".mcp.json").mcpServers.snout.args.at(-1).includes("snout_route"), true);
  assert.equal(f.read(".gemini/settings.json").mcpServers.other.command, "other");
  assert.deepEqual(f.read(".agents/hooks.json").custom, []);
  assert.ok(!existsSync(desktop));
});

test("Desktop init is explicit, local, idempotent and preserves unrelated servers", (t) => {
  const f = fixture(t);
  const desktop = join(f.home, "Claude", "claude_desktop_config.json");
  const env = { SNOUT_CLAUDE_DESKTOP_CONFIG: desktop };
  const preview = f.output(["init", "desktop", "--dry-run", "--json"], { env });
  assert.deepEqual(preview.actions, [{ agent: "desktop", kind: "mcp", file: desktop, action: "write" }]);
  assert.ok(!existsSync(dirname(desktop)));
  mkdirSync(dirname(desktop));
  writeFileSync(desktop, JSON.stringify({ feature: true, mcpServers: { other: { command: "other" } } }));
  f.output(["init", "desktop", "--desktop-config", desktop, "--json"]);
  const installed = JSON.parse(readFileSync(desktop, "utf8"));
  assert.equal(installed.mcpServers.other.command, "other");
  assert.equal(installed.mcpServers.snout.command, "node");
  assert.equal(installed.mcpServers.snout.args[2], realpathSync(f.root));
  assert.match(installed.mcpServers.snout.args.at(-1), /snout_route/);
  assert.doesNotMatch(installed.mcpServers.snout.args.at(-1), /snout_memory_save|snout_handoff_write/);
  assert.equal(f.output(["init", "desktop", "--json"], { env }).actions[0].action, "unchanged");
  const removed = f.output(["init", "--desktop", "--remove", "--json"], { env });
  assert.equal(removed.actions[0].action, "remove");
  assert.deepEqual(JSON.parse(readFileSync(desktop, "utf8")), { feature: true, mcpServers: { other: { command: "other" } } });
  assert.equal(f.output(["init", "desktop", "--remove", "--json"], { env }).actions[0].action, "unchanged");
  assert.equal(desktopConfigFile(undefined, {}, "darwin", f.home), join(f.home, "Library", "Application Support", "Claude", "claude_desktop_config.json"));
  assert.equal(desktopConfigFile(undefined, { APPDATA: f.env.APPDATA }, "win32", f.home), join(f.env.APPDATA, "Claude", "claude_desktop_config.json"));
  assert.equal(desktopConfigFile(undefined, { XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME }, "linux", f.home), join(f.env.XDG_CONFIG_HOME, "Claude", "claude_desktop_config.json"));
});

test("route is deterministic across shapes and honors a configured profile of an available harness", (t) => {
  const f = fixture(t);
  const examples = [
    ["Fix a typo in the help output", "quick-edit", "fast"],
    ["Refactor error handling for both hooks", "refactor", "balanced"],
    ["Find the root cause of the intermittent crash", "deep-debug", "deep"],
    ["Design a system for project checkpointing", "architecture", "deep"],
    ["Review the hook protocol", "audit-review", "balanced"],
    ["Research storage trade-offs", "research", "balanced"],
    ["Inventory all instruction files", "bulk-scan", "fast"],
  ];
  for (const [task, shape, tier] of examples) {
    const input = { task, available: ["gemini"] };
    const result = routeTask(input);
    assert.deepEqual(result, routeTask(input));
    assert.equal(result.shape, shape);
    assert.equal(result.tier, tier);
    assert.equal(result.profile.harness, "gemini");
    assert.ok(result.rationale && result.compactionHint);
    assert.equal(typeof result.handoffRecommended, "boolean");
  }
  f.file(".agents/rules/workflow.md", "# Handoff");
  f.json(".snout/config.json", { routeProfiles: { antigravity: { deep: "local-deep" } } });
  const out = f.output(["route", "Debug a flaky build", "--from", "agy", "--json"], { env: { PATH: "" } });
  assert.deepEqual(out.profile, { harness: "antigravity", model: "local-deep" });
  assert.equal(out.contextRisk, "high");
  assert.equal(out.handoffRecommended, true);
  const replacement = { ...out, rationale: "Configured provider" };
  assert.equal(routeTask({ task: "Inspect the build" }, { route: () => replacement }), replacement);
  assert.equal(f.run(["route", "Fix a typo", "--from", "invalid", "--json"]).status, 1);
});

test("handoff to captures a clean project checkpoint, refuses sensitive files, and detects live drift", (t) => {
  const f = fixture(t);
  f.git("init", "-q", "-b", "activation-test");
  const source = f.file("src/feature.ts", "export const n = 1;\n");
  f.file(".env", "SECRET=not-for-the-handoff");
  f.file("sample.bin", Buffer.from([0, 255, 0, 1]));
  f.json(".snout/state.json", { session: "local" });
  f.json(".snout/memory/local.json", {
    v: 1, session: "local", agent: "codex", branch: "activation-test",
    request: "Keep current exports", rules: ["Use existing types"], changed: ["src/feature.ts", "../outside.txt"],
    test: { command: "node --test", result: "3 passed" }, open: ["Extend the fixture"],
  });
  const env = { PATHEXT: ".EXE;.CMD" };
  const first = f.output(["handoff", "to", "agy", "--from", "codex", "--objective", "Preserve the API password=discardthisvalue", "--print", "--json"], { env });
  assert.equal(first.target, "antigravity");
  assert.equal(first.packet.v, 2);
  assert.equal(first.packet.branch, "activation-test");
  assert.equal(first.packet.sourceHarness, "codex");
  assert.match(first.prompt, /^Resume in antigravity/);
  assert.match(first.prompt, /Use existing types/);
  assert.match(first.prompt, /node --test/);
  assert.doesNotMatch(JSON.stringify(first), /discardthisvalue|not-for-the-handoff|sample\.bin|\.env|outside\.txt/);
  assert.ok(first.packet.changedFiles.some((item) => item.path === "src/feature.ts" && /^[a-f0-9]{64}$/.test(item.sha256)));
  assert.equal(first.drift.driftedFiles.length, 0);
  assert.ok(first.tokensEst <= 450);

  writeFileSync(source, "export const n = 2;\n");
  const next = f.output(["handoff", "to", "antigravity", "--from", "codex", "--print", "--json"]);
  assert.equal(next.packet.id, first.packet.id);
  assert.deepEqual(next.drift.driftedFiles, [{ path: "src/feature.ts", reason: "modified" }]);
  assert.match(next.prompt, /Drift warning: 1 file drifted/);
  assert.ok(next.prompt.startsWith(first.prompt));
  const long = f.output(["handoff", "to", "codex", "--objective", "境界を確認する ".repeat(150), "--json"]);
  assert.ok(long.tokensEst <= 450);
  assert.doesNotMatch(long.prompt, /\ufffd/);
  assert.equal(f.run(["handoff", "to", "vscode", "--json"]).status, 1);
});

test("audit JSON inventories harnesses, marks cross-harness overlaps and leaves the workspace read-only", (t) => {
  const f = fixture(t);
  const common = "Use the same repository root before running any of the package test suites.";
  f.file("CLAUDE.md", common + "\n");
  f.file("AGENTS.md", common + "\n");
  f.file("GEMINI.md", common + "\nInspect the exit status before relying on results.\n");
  f.file(".cursorrules", common + "\n");
  f.json(".agents/hooks.json", { hooks: {} });
  f.file(".agents/rules/workflow.md", "---\ntrigger: always_on\n---\n" + common);
  f.file(".agents/skills/carry/SKILL.md", "---\nname: carry\ndescription: Save context.\n---\nUse a checkpoint");
  f.json(".gemini/settings.json", {});
  f.file(".gemini/skills/carry/SKILL.md", "---\nname: carry\ndescription: Save context.\n---\nUse a checkpoint");
  f.file(".jev/log.jsonl", "");
  const a = f.output(["audit", "context", "--json", "--max-tokens", "10"]);
  const b = f.output(["audit", "context", "--json", "--max-tokens", "10"]);
  assert.equal(a.healthScore, b.healthScore);
  assert.ok(a.healthScore >= 0 && a.healthScore < 100);
  assert.ok(a.alwaysLoadedTokensPerSession > 0);
  assert.ok(a.estimatedSaveableTokensPerSession > 0);
  assert.equal(a.projectedSavings100Sessions, 100 * a.estimatedSaveableTokensPerSession);
  const found = new Map(a.files.map((file) => [file.path, file]));
  assert.deepEqual(found.get(".agents/hooks.json").agents, ["antigravity"]);
  assert.equal(found.get(".agents/rules/workflow.md").kind, "always");
  assert.deepEqual(found.get(".agents/skills/carry/SKILL.md").agents, ["codex", "antigravity"]);
  assert.deepEqual(found.get(".gemini/skills/carry/SKILL.md").agents, ["gemini"]);
  assert.equal(found.get(".gemini/settings.json").role, "config");
  assert.ok(a.crossHarnessDuplicates.some((pair) => pair.kind === "exact" && [pair.a, pair.b].includes(".cursorrules")));
  assert.ok(a.crossHarnessDuplicates.some((pair) => pair.kind === "overlap" && [pair.a, pair.b].includes("GEMINI.md")));
  assert.ok(!existsSync(join(f.root, ".snout")) && existsSync(join(f.root, ".jev")));
});

test("MCP headers identify the project, live branch, result count and applicable drift", (t) => {
  const f = fixture(t);
  f.git("init", "-q", "-b", "activation-test");
  f.file("src/main.ts", "export const keep = true;\n");
  f.output(["handoff", "export", "--objective", "Verify the route", "--files", "src/main.ts", "--json"]);
  f.file("src/main.ts", "export const keep = false;\n");
  f.file(".env", "TOKEN=private-value");
  f.file("preview.png", Buffer.from([0, 255, 0, 255]));
  f.json(".snout/config.json", { alwaysAllow: ["**/*"] });
  f.file("AGENTS.md", "Use the tool only inside this project.");
  const names = ["snout_route", "snout_handoff_read", "snout_audit_context", "snout_context_query", "snout_memory_search", "snout_read"];
  const call = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const input = [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    call(2, "snout_route", { task: "Fix a typo", from: "codex" }),
    call(3, "snout_handoff_read", {}),
    call(4, "snout_audit_context", { format: "map" }),
    call(5, "snout_context_query", { query: "quasar whitespace orbiter" }),
    call(6, "snout_memory_search", { query: "no record in the project for this" }),
    call(7, "snout_read", { path: "../outside.txt" }),
    call(8, "snout_read", { path: ".env" }),
    call(9, "snout_read", { path: "preview.png" }),
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  const r = f.run(["mcp", f.root, "--tools", names.join(",")], { input });
  assert.equal(r.status, 0, r.stderr);
  const replies = new Map(r.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line)).map((reply) => [reply.id, reply.result]));
  assert.equal(replies.get(1).tools.find((tool) => tool.name === "snout_route").annotations.readOnlyHint, true);
  const body = (id) => replies.get(id).content[0].text;
  for (const id of [2, 3, 4, 5, 6]) assert.match(body(id), /Snout · project · activation-test · SHA-256 (?:n\/a|1 drifted) · \d+ results? · ~\d+ tokens/);
  assert.match(body(2), /quick-edit · fast/);
  assert.match(body(3), /SHA-256 1 drifted/);
  assert.match(body(4), /^# Agent context map/);
  assert.match(body(5), /No high-value context admitted/);
  assert.match(body(6), /^Nothing in memory matches/);
  for (const [id, expected] of [[7, /inside the project/], [8, /secret or credential/], [9, /binary/]]) {
    assert.equal(replies.get(id).isError, true);
    assert.match(body(id), expected);
  }
});

test("symlinked project config and retained records cannot escape the workspace", (t) => {
  const f = fixture(t);
  const outside = join(f.parent, "outside");
  mkdirSync(outside);
  const linkDir = (target, dest) => symlinkSync(target, dest, process.platform === "win32" ? "junction" : "dir");
  const orig = join(outside, "CLAUDE.md");
  writeFileSync(orig, "DO NOT READ THIS EXTERNAL INSTRUCTION");
  linkDir(outside, join(f.root, ".agents"));
  f.file("CLAUDE.md", "@.agents/CLAUDE.md\n");
  const init = f.run(["init", "agy", "--dry-run", "--json"]);
  assert.equal(init.status, 1);
  assert.match(JSON.parse(init.stdout).errors[0], /outside the project/);
  assert.ok(!existsSync(join(outside, "hooks.json")));
  const audit = f.output(["audit", "context", "--json"]);
  assert.ok(audit.files.some((file) => file.path === "CLAUDE.md"));
  assert.ok(!audit.files.some((file) => file.path === ".agents/CLAUDE.md"));
  const externalCode = join(outside, "private.ts");
  writeFileSync(externalCode, "export function outsideOnlyMarker() { return 'external'; }");
  f.git("init", "-q");
  f.file("src/private.ts", "export function outsideOnlyMarker() { return 'inside'; }");
  f.git("add", "src/private.ts");
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "snout_context_query", arguments: { query: "outsideOnlyMarker", scope: "code" } } };
  const context = () => f.run(["mcp", f.root, "--tools", "snout_context_query"], { input: JSON.stringify(request) + "\n" });
  assert.match(context().stdout, /return 'inside'/);
  renameSync(join(f.root, "src"), join(f.parent, "old-src"));
  linkDir(outside, join(f.root, "src"));
  const rpc = context();
  assert.equal(rpc.status, 0, rpc.stderr);
  assert.match(rpc.stdout, /No high-value context admitted/);
  assert.doesNotMatch(rpc.stdout, /return '(?:external|inside)'/);
  linkDir(outside, join(f.root, ".snout"));
  const handoff = f.run(["handoff", "to", "codex", "--objective", "Review", "--json"]);
  assert.equal(handoff.status, 1);
  assert.match(JSON.parse(handoff.stdout).error, /outside the project/);
  assert.ok(!existsSync(join(outside, "handoffs")));
});
