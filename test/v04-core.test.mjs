import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkHandoffDrift, closeDocIndex, closeIndex, closeSymbolIndex, docIndexFile,
  extractDocBlock, extractDocSections, indexEnabled, listHandoffs, localViewer,
  queryContext, renderContextPacket, searchDocSections, searchSymbols, storesFor,
} from "../dist/lib.mjs";
import { budgetProxy, MODELS, spendGuard } from "../eval/case-study-budget.mjs";

const cli = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const runner = fileURLToPath(new URL("../eval/case-study.mjs", import.meta.url));
const objective = "Update billing retries. Stop here for today.";
const doc = [
  "# Operations", "Only use this guide for billing.", "## Billing SLA",
  "The billing availability objective is 99.95%.", "```sh", "# Fake Heading",
  "```", "## Deployment", "Review release logs.",
].join("\n") + "\n";

function workspace(t) {
  const temp = mkdtempSync(join(tmpdir(), "snout-v04-"));
  const root = join(temp, "project");
  const cfg = join(temp, "config");
  const snout = join(root, ".snout");
  mkdirSync(snout, { recursive: true });
  const env = { ...process.env, SNOUT_CONFIG_DIR: cfg, SNOUT_IMPORT: "off" };
  const stores = storesFor(root, snout, cfg);
  t.after(() => {
    closeIndex(stores.indexFile);
    closeSymbolIndex(root, cfg);
    closeDocIndex(root, cfg);
    rmSync(temp, { recursive: true, force: true });
  });
  const put = (path, contents) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  };
  const run = (args, input, program = cli) => spawnSync(process.execPath, [program, ...args], {
    cwd: root, env, input, encoding: "utf8", timeout: 40_000, windowsHide: true,
  });
  return { root, cfg, snout, stores, put, run, temp };
}

for (const agent of ["claude", "codex"]) {
  test(`${agent}: Stop and PreCompact write one repeatable handoff and detect drift`, (t) => {
    const { root, cfg, snout, put, run } = workspace(t);
    put(".snout/config.json", '{"memory":true,"mode":"observe","fastHooks":false}');
    const path = "src/billing.ts";
    const before = "export const retries = 3;\n";
    const fullPath = put(path, before);
    const model = MODELS[agent];
    const session = `${agent}-checkpoint`;
    const rows = agent === "claude"
      ? [{ type: "user", message: { content: objective } },
        { type: "assistant", message: { model, content: [{ type: "tool_use", name: "Edit", id: "e",
          input: { file_path: fullPath } }] } }]
      : [{ type: "session_meta", payload: { cwd: root } },
        { type: "turn_context", payload: { cwd: root, model } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: objective }] } },
        { type: "response_item", payload: { type: "custom_tool_call", call_id: "e", name: "apply_patch",
          input: "*** Begin Patch\n*** Update File: src/billing.ts\n*** End Patch" } }];
    const transcript = (data) => put("transcript.jsonl", data.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const fire = (event, id, file) => {
      const args = agent === "codex" ? ["hook", "codex", event] : [event === "Stop" ? "stop" : "pre-compact"];
      const result = run(args, JSON.stringify({ session_id: id, cwd: root, transcript_path: file, hook_event_name: event }));
      assert.equal(result.status, 0, result.stderr || result.error?.message);
    };
    const quiet = agent === "claude" ? rows.slice(0, 1) : rows.slice(0, 3);
    fire("Stop", "quiet", transcript(quiet));
    assert.equal(listHandoffs(snout).length, 0);

    const file = transcript(rows);
    fire("PreCompact", session, file);
    const [packet] = listHandoffs(snout);
    assert.equal(packet?.auto, true);
    assert.equal(packet.sessionId, session);
    assert.equal(packet.sourceHarness, agent);
    assert.equal(packet.sourceModel, model);
    assert.equal(packet.objective, "Update billing retries.");
    const oldRef = packet.changedFiles[0];
    assert.equal(oldRef.path, path);
    assert.equal(oldRef.sha256, createHash("sha256").update(before).digest("hex"));
    fire("Stop", session, file);
    assert.deepEqual(listHandoffs(snout), [packet]);

    put(path, "export const retries = 2;\n");
    assert.match(JSON.stringify(checkHandoffDrift(root, packet)), /billing\.ts/);
    fire("Stop", session, file);
    const [updated] = listHandoffs(snout);
    assert.equal(listHandoffs(snout).length, 1);
    assert.equal(updated.id, packet.id);
    assert.notEqual(updated.changedFiles[0].sha256, oldRef.sha256);
    assert.equal(existsSync(docIndexFile(root, cfg)), false, "hooks should leave document indexing lazy");
  });
}

test("section ranges preserve exact source lines for headings and structured files", () => {
  assert.deepEqual(extractDocSections("runbook.md", doc).map(({ title, startLine, endLine }) => [title, startLine, endLine]), [
    ["Operations", 1, 9], ["Billing SLA", 3, 7], ["Deployment", 8, 9],
  ]);
  for (const [path, source, titles] of [
    ["service.yaml", "billing:\n  retries: 3\ncache:\n  ttl: 90\n", ["billing", "cache"]],
    ["service.toml", "[billing]\nretries = 3\n[cache]\nttl = 90\n", ["billing", "cache"]],
    ["service.json", "{\n  \"billing\": {\n    \"retries\": 3\n  },\n  \"cache\": 90\n}\n", ["billing", "cache"]],
    ["service.rst", "Billing\n=======\nRetries: 3\nCache\n-----\nTTL: 90\n", ["Billing", "Cache"]],
    ["service.txt", "Billing retries\nRetry three times\n\nCache TTL\nExpire after 90 seconds", ["Billing retries", "Cache TTL"]],
  ]) {
    const sections = extractDocSections(path, source);
    assert.deepEqual(sections.map((section) => section.title), titles);
    assert.equal(sections[0].endLine + 1 + Number(path.endsWith(".txt")), sections[1].startLine);
  }
});

test("document retrieval isolates code, obeys scope and novelty, and abstains", (t) => {
  const { root, cfg, snout, stores, put } = workspace(t);
  put("docs/runbook.md", doc);
  put("src/billing.ts", "export function verifyBilling() { return true; }\n");
  put(".env", "BILLING_SECRET='hidden'\n");
  put("package-lock.json", '{"secret":"ibis unicorn"}\n');
  assert.equal(existsSync(docIndexFile(root, cfg)), false);
  assert.equal(searchSymbols(root, "verifyBilling", { configDir: cfg })[0]?.symbol, "verifyBilling");
  assert.equal(existsSync(docIndexFile(root, cfg)), false);
  assert.ok(searchSymbols(root, "Billing SLA", { configDir: cfg }).every((hit) => hit.path.endsWith(".ts")));
  const hits = searchDocSections(root, "billing sla", { configDir: cfg });
  assert.equal(hits.length, 1, "the overlapping parent section adds no additional context");
  const [hit] = hits;
  assert.equal(hit?.path, "docs/runbook.md");
  assert.match(extractDocBlock(root, hit), /docs\/runbook\.md:3-7/);
  assert.equal(searchDocSections(root, "ibis unicorn", { configDir: cfg }).length, 0);
  for (const path of [".env", "package-lock.json", "../outside.md"]) {
    assert.equal(extractDocBlock(root, { path, title: "Secret", startLine: 1, endLine: 1 }), null);
  }
  const viewer = localViewer(root, stores.project);
  const ctx = { stores, snoutDir: snout, projectDir: root, viewer, user: viewer.principals[0], agent: "test" };
  const query = (input) => queryContext(ctx, { includeMemory: false, configDir: cfg, ...input });
  assert.deepEqual(query({ query: "billing sla", scope: "docs" }).items.map((item) => item.kind), ["doc"]);
  assert.match(renderContextPacket(query({ query: "billing sla", scope: "all" })), /docs\/runbook\.md:3-7/);
  assert.ok(query({ query: "verifyBilling", scope: "code" }).items.some((item) => item.kind === "symbol"));
  assert.equal(query({ query: "billing sla", scope: "docs", alreadyRead: ["docs/runbook.md"] }).tokensEst, 0);
  assert.equal(query({ query: "billing sla", scope: "docs", budgetTokens: 4 }).tokensEst, 0);
  const silent = query({ query: "billing SLA orbital greenhouse target", scope: "docs" });
  assert.equal(silent.tokensEst, 0);
  assert.equal(renderContextPacket(silent), "");
  assert.equal(query({ query: "orbital greenhouse target", scope: "all" }).tokensEst, 0);
});

test("FTS and in-memory fallback rank the same exact section", (t) => {
  if (!indexEnabled()) return t.skip("SQLite unavailable or disabled");
  const { root, cfg, put } = workspace(t);
  put("docs/runbook.md", doc);
  const sql = searchDocSections(root, "billing sla", { configDir: cfg });
  assert.ok(existsSync(docIndexFile(root, cfg)));
  const previous = process.env.SNOUT_INDEX;
  process.env.SNOUT_INDEX = "off";
  try {
    const fallback = searchDocSections(root, "billing sla", { configDir: cfg });
    assert.deepEqual(fallback.map((entry) => [entry.path, entry.startLine]), sql.map((entry) => [entry.path, entry.startLine]));
  } finally {
    if (previous === undefined) delete process.env.SNOUT_INDEX;
    else process.env.SNOUT_INDEX = previous;
  }
});

test("docs works in CLI and as an opt-in MCP tool", (t) => {
  const { root, put, run } = workspace(t);
  put("docs/runbook.md", doc);
  const output = run(["docs", "billing SLA"]);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /docs\/runbook\.md:3-7/);
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "snout_doc_search", arguments: { query: "billing SLA" } } };
  const request = (args, msgs) => {
    const result = run(args, msgs.map((msg) => JSON.stringify(msg)).join("\n") + "\n");
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  };
  const [defaultTools] = request(["mcp", root], [list]);
  assert.ok(!defaultTools.result.tools.some((tool) => tool.name === "snout_doc_search"));
  const enabled = request(["mcp", root, "--tools", "snout_doc_search"], [list, call]);
  assert.ok(enabled.find((row) => row.id === 1).result.tools.some((tool) => tool.name === "snout_doc_search"));
  assert.match(enabled.find((row) => row.id === 2).result.content[0].text, /docs\/runbook\.md:3-7/);
});

test("case study validates offline and requires an explicit cap before live setup", (t) => {
  const { run } = workspace(t);
  const dry = run([], undefined, runner);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /12\/12 baseline-fail\/reference-pass/);
  const denied = run(["--live", "--agent", "codex"], undefined, runner);
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /explicit positive --max-usd cap/);
});

test("the API proxy refuses generation before an exhausted cap, without sending it upstream", async () => {
  const calls = [];
  const proxy = await budgetProxy({
    agent: "codex", key: "unused", guard: spendGuard(0.001),
    reserve() { assert.fail("A rejected request must not reserve any money"); },
    settle() { assert.fail("A rejected request has no usage"); },
    providerFetch(url) {
      calls.push(new URL(url).pathname);
      return Promise.resolve(Response.json({ input_tokens: 600 }));
    },
  });
  try {
    const response = await fetch(proxy.url + "/v1/responses", {
      method: "POST", headers: { Authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: MODELS.codex, input: "test" }),
    });
    assert.equal(response.status, 402);
    assert.equal(proxy.blocked, true);
    assert.deepEqual(calls, ["/v1/responses/input_tokens"]);
  } finally {
    await proxy.close();
  }
});
