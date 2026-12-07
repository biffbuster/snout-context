import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const commands = new URL("../commands/", import.meta.url);
const core = ["audit.md", "mode.md", "report.md"];
const lean = ["snout_memory_search", "snout_memory_fetch", "snout_memory_propose", "snout_route"];
const listing = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, "snout-tuning-"));
  const root = join(dir, "project"), home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home);
  t.after(() => {
    const actual = realpathSync(dir);
    assert.match(relative(temp, actual), /^snout-tuning-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:path$|SNOUT_|CODEX_|CLAUDE_|GIT_)/i.test(key)));
  Object.assign(env, {
    PATH: "", HOME: home, USERPROFILE: home, APPDATA: home, SNOUT_HOME: home, SNOUT_CONFIG_DIR: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), SNOUT_IMPORT: "off",
  });
  const run = (args, input) => {
    const child = spawnSync(process.execPath, [CLI, ...args], {
      cwd: root, env, encoding: "utf8", input: input === undefined ? "" : JSON.stringify(input) + "\n", timeout: 15_000, windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr || child.error?.message || child.stdout);
    return child.stdout.trim();
  };
  const put = (file, text) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const read = (file) => readFileSync(join(root, file), "utf8");
  const mcp = (args, request) => JSON.parse(run(["mcp", root, "--tools", args], request)).result;
  const list = (args) => mcp(args, listing).tools.map(({ name }) => name);
  return { root, put, read, run, mcp, list };
}

test("the package ships exactly three terse slash commands", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.files.includes("commands"));
  const names = readdirSync(commands).filter((path) => path.endsWith(".md")).sort();
  assert.deepEqual(names, core);
  const frontmatter = names.map((name) => {
    const source = readFileSync(new URL(name, commands), "utf8").replace(/\r\n/g, "\n");
    const block = /^---\n[\s\S]*?\n---\n/.exec(source)?.[0];
    assert.ok(block, name);
    const description = /^description: ([^\n]+)$/m.exec(block)?.[1];
    assert.ok(description && description.trim().split(/\s+/).length <= 10, name);
    return block;
  }).join("");
  assert.ok(estimateTokens(Buffer.byteLength(frontmatter), "commands.md") < 90);
});

test("default help shows the core workflow and both full-help forms expose diagnostics", (t) => {
  const f = fixture(t);
  const normal = f.run(["--help"]);
  assert.equal(f.run(["help"]), normal);
  for (const entry of ["init", "ui", "send", "handoff to", "route", "memory", "recall", "mode", "compact", "audit context", "spend", "report"]) {
    assert.ok(normal.includes("snout " + entry), entry);
  }
  assert.match(normal, /init [^\n]*desktop/);
  const advanced = f.run(["help", "--all"]);
  assert.equal(f.run(["--help", "--all"]), advanced);
  for (const name of ["replay", "scan", "explain", "allow", "doctor", "economics", "symbols", "docs", "map", "import", "coach", "output", "apply", "fast", "statusline", "reset"]) {
    assert.ok(!normal.includes("snout " + name), name);
    assert.ok(advanced.includes("snout " + name), name);
  }
  assert.match(f.run(["doctor"]), /HOOKS SEEN/);
});

test("auto-activated hooks have four tools and Desktop and IDE profiles retain bounded reads", (t) => {
  const f = fixture(t);
  for (const name of ["CLAUDE.md", "AGENTS.md", ".cursorrules", ".vscode/settings.json"]) f.put(name, "");
  const activation = JSON.parse(f.run(["init", "--all", "--json"]));
  assert.deepEqual(activation.errors, []);
  const claude = JSON.parse(f.read(".mcp.json")).mcpServers.snout.args.at(-1);
  const codex = /'--tools', '([^']+)'/.exec(f.read(".codex/config.toml"))?.[1];
  for (const args of [claude, codex]) {
    assert.ok(args);
    assert.deepEqual(args.split(","), lean);
    assert.deepEqual(f.list(args).sort(), [...lean].sort());
  }
  f.run(["init", "desktop", "--desktop-config", join(f.root, "desktop.json")]);
  const want = ["snout_read", "snout_memory_search", "snout_memory_fetch", "snout_context_query", "snout_handoff_read", "snout_audit_context", "snout_route"];
  const desktop = JSON.parse(f.read("desktop.json")).mcpServers.snout.args.at(-1);
  const vscode = JSON.parse(f.read(".vscode/mcp.json")).servers.snout.args.at(-1);
  const cursor = JSON.parse(f.read(".cursor/mcp.json")).mcpServers.snout.args.at(-1);
  assert.deepEqual(f.list(desktop).sort(), [...want].sort());
  for (const args of [vscode, cursor]) {
    assert.deepEqual(f.list(args).sort(), [...want, "snout_memory_propose", "snout_memory_save", "snout_classify"].sort());
  }
});

test("clean enforce starts silently and keeps heartbeats and explicit user output preferences", (t) => {
  const f = fixture(t);
  const config = (mode, extra = {}) => f.put(".snout/config.json", JSON.stringify({ mode, fastHooks: false, ...extra }));
  const input = { cwd: f.root, hook_event_name: "SessionStart", source: "startup" };
  const claude = ["session-start"], codex = ["hook", "codex", "SessionStart"];
  config("enforce");
  assert.deepEqual(JSON.parse(f.run(claude, { ...input, session_id: "claude-clean" })), {});
  assert.equal(f.run(codex, { ...input, session_id: "codex-clean" }), "");
  const rows = f.read(".snout/hooks.jsonl").trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.map(({ event }) => event), ["session-start", "session-start"]);
  config("enforce", { output: "concise" });
  const preferred = JSON.parse(f.run(claude, { ...input, session_id: "claude-style" }));
  assert.match(preferred.hookSpecificOutput.additionalContext, /set by the user through Snout/);
  config("observe");
  const observe = JSON.parse(f.run(claude, { ...input, session_id: "claude-observe" }));
  assert.match(observe.systemMessage, /Snout is on \(observe\)/);
  assert.equal(observe.hookSpecificOutput, undefined);
});

test("one MCP doc search cites the matching lines inside a long section and masks credentials", (t) => {
  const f = fixture(t);
  const secret = "fixture-private-credential";
  const lines = [
    "# Customer export deadlines",
    ...Array.from({ length: 100 }, (_, i) => "Background notes for team " + i),
    "-----BEGIN PRIVATE KEY-----", secret, "-----END PRIVATE KEY-----",
    "European customer exports must be completed within 72 hours.",
    "Escalate delays to the privacy lead.",
  ];
  f.put("docs/privacy.md", lines.join("\n"));
  const result = f.mcp("snout_doc_search", { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "snout_doc_search", arguments: { query: "European customer export hours" } } });
  assert.equal(result.isError, undefined);
  const body = result.content[0].text;
  const [, from, to] = /docs\/privacy\.md:(\d+)-(\d+)/.exec(body) ?? [];
  assert.ok(Number(from) > 1 && Number(to) - Number(from) < 14, body);
  assert.ok(Number(from) <= 105 && Number(to) >= 106, body);
  assert.match(body, /^105: European customer exports must be completed within 72 hours\.$/m);
  assert.match(body, /^106: Escalate delays to the privacy lead\.$/m);
  assert.match(body, /\[redacted\]/);
  assert.ok(!body.includes(secret) && body.length < 4_000);
});

test("one MCP code search includes the cited implementation, bounds long lines and masks secrets", (t) => {
  const f = fixture(t);
  const secret = "fixture-token-81736";
  f.put("src/billing.ts", [
    "// Calculate totals in integer cents.", "",
    "export function basketTotal(lines) {",
    "  // api_key=" + secret,
    "  // " + "x".repeat(20_000),
    "  return lines.reduce((n, { cents }) => n + cents, 0);",
    "}",
  ].join("\n"));
  const result = f.mcp("snout_code_search", { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "snout_code_search", arguments: { query: "basketTotal" } } });
  assert.equal(result.isError, undefined);
  const body = result.content[0].text;
  assert.match(body, /src\/billing\.ts:3-7/);
  assert.match(body, /^3: export function basketTotal\(lines\) \{$/m);
  assert.match(body, /^4: {3}\/\/ api_key=\[redacted\]$/m);
  assert.match(body, /^6: {3}return lines\.reduce\(\(n, \{ cents \}\) => n \+ cents, 0\);$/m);
  assert.ok(!body.includes(secret) && body.length < 1_500);
});
