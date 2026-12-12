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

for (const agent of ["claude", "codex"]) {
  test(`${agent}: a final read-only review and prior implementation remain independently retrievable`, (t) => {
    const { root, snout, put, run } = workspace(t);
    put(".snout/config.json", '{"memory":true,"mode":"observe","fastHooks":false}');
    const path = "src/retry.ts";
    const full = put(path, "export const retries = 3;\n");
    const session = agent + "-work-and-review";
    const claude = agent === "claude";
    const user = (text) => claude ? { type: "user", message: { content: text } }
      : { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } };
    const reply = (text, final) => claude
      ? { type: "assistant", message: { stop_reason: final ? "end_turn" : "tool_use", content: [{ type: "text", text }] } }
      : { type: "response_item", payload: { type: "message", role: "assistant", phase: final ? "final_answer" : "commentary",
        content: [{ type: "output_text", text }] } };
    const rows = [user("Update retries. Decision: Keep the public API stable."), ...(claude ? [
      { type: "assistant", message: { content: [
        { type: "tool_use", name: "Edit", input: { file_path: full }, id: "e" },
        { type: "tool_use", name: "Bash", input: { command: "npm test" }, id: "t" },
      ] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "3 passed in 0.6s" }] } },
    ] : [
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/retry.ts\n*** End Patch" } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution",
        command: "npm test", aggregated_output: "3 passed in 0.6s", exit_code: 0 } } },
    ])];
    const stop = () => {
      const file = put("session.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      const result = run(claude ? ["stop"] : ["hook", "codex", "Stop"], JSON.stringify({
        session_id: session, cwd: root, transcript_path: file, hook_event_name: "Stop",
      }));
      assert.equal(result.status, 0, result.stderr);
      return listHandoffs(snout);
    };
    const byId = (id, action = ["load"]) => {
      const result = run(["handoff", ...action, "--id", id, "--json"]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    const [work] = stop();
    assert.equal(work.id, "ho_auto_" + createHash("sha256").update(session).digest("hex").slice(0, 32));
    assert.equal(work.changedFiles[0].path, path);
    assert.equal(work.testStatus?.passed, true);
    assert.match(work.decisions[0].text, /public API/);
    const decision = "Decision: Preserve three attempts.";
    rows.push(user("Review retries. Keep the workspace read-only. Do not edit any files. " + decision), reply("Still checking the test results.", false));
    assert.deepEqual(stop(), [work]);
    const secret = "sk-" + "placeholder".repeat(3);
    const result = "Verdict: pass. src/retry.ts:1 sets the attempt count to three.";
    rows.push(reply(result + " Token " + secret + ". " + "Additional verification. ".repeat(65) + "End reference R-316.", true));
    const packets = stop();
    assert.equal(packets.length, 2, "review must not replace the work checkpoint");
    const review = packets.find((p) => p.id !== work.id);
    assert.equal(review.sessionId, session);
    assert.deepEqual(review.changedFiles, []);
    assert.deepEqual(stop(), packets);
    assert.deepEqual(byId(work.id).packet, work);
    const saved = byId(review.id).packet;
    assert.deepEqual(saved.hardConstraints, []);
    assert.match(saved.objective, /read-only/);
    for (const target of ["claude", "codex"]) {
      for (const id of [work.id, review.id]) {
        assert.doesNotMatch(byId(id, ["to", target]).prompt, /read-only|do not edit/i);
      }
    }
    assert.match(saved.investigation, /End reference R-316/);
    assert.match(saved.investigation, /\[redacted\]/);
    assert.ok(!JSON.stringify(saved).includes(secret));
    const preview = byId(review.id, ["to", claude ? "codex" : "claude"]);
    assert.ok(preview.tokensEst <= 450 && preview.prompt.includes(review.id));
    assert.ok(preview.prompt.includes(decision) && preview.prompt.includes(result));
    assert.doesNotMatch(preview.prompt, /End reference|public API|Still checking/);
    put(path, "export const retries = 2;\n");
    assert.match(JSON.stringify(byId(work.id).drift), /retry\.ts/);
    rows.push(user("Can you review retries without editing any files?"), reply("Verdict: fail.", true));
    assert.equal(stop().length, 2);
    assert.equal(byId(review.id).packet.investigation, "Verdict: fail.");
    rows.push(user("Verify the new behavior and fix retries. Do not change the API."), reply("Implemented the fix and checked the result.", true));
    assert.equal(stop().length, 2);
    assert.equal(byId(review.id).packet.investigation, "Verdict: fail.");
    assert.notEqual(byId(work.id).packet.changedFiles[0].sha256, work.changedFiles[0].sha256);
    assert.doesNotMatch(JSON.stringify(byId(work.id).packet), /read-only|do not edit|without editing/i);
  });
  test(`${agent}: a review-first session keeps review rules out of later implementation`, (t) => {
    const { root, snout, put, run } = workspace(t);
    put(".snout/config.json", '{"memory":true,"mode":"observe","fastHooks":false}');
    const rows = [];
    const user = (text) => rows.push(agent === "claude" ? { type: "user", message: { content: text } }
      : { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    const stop = () => {
      const file = put("review-first.jsonl", rows.map(x => JSON.stringify(x)).join("\n") + "\n");
      const r = run(agent === "claude" ? ["stop"] : ["hook", "codex", "Stop"],
        JSON.stringify({ session_id: "review-first", cwd: root, transcript_path: file, hook_event_name: "Stop" }));
      assert.equal(r.status, 0, r.stderr);
    };
    user("Review the parser. Keep it read-only. Do not edit any files.");
    const text = "Verdict: broken. The parser skips nulls.";
    rows.push(agent === "claude" ? { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text }] } }
      : { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] } });
    stop();
    const [review] = listHandoffs(snout);
    user("Implement the parser fix. Decision: Preserve nulls. Always keep the public API stable.");
    stop();
    const work = listHandoffs(snout).find(p => p.id !== review.id);
    assert.match(work.objective, /Implement the parser fix/);
    assert.match(work.hardConstraints.join(" "), /public API stable/);
    for (const packet of [review, work]) {
      const preview = run(["handoff", "to", agent, "--id", packet.id, "--json"]);
      assert.equal(preview.status, 0);
      assert.doesNotMatch(JSON.parse(preview.stdout).prompt, /read-only|do not edit/i);
    }
  });
}

test("Claude Stop captures the current read-only review without carrying older edits", (t) => {
  const { root, snout, put, run, temp } = workspace(t);
  put(".snout/config.json", '{"memory":true,"mode":"observe","fastHooks":false}');
  const oldFile = put("older.ts", "export const old = 1;");
  const scratch = join(temp, "review-notes.txt");
  writeFileSync(scratch, "scratch evidence");
  const session = "claude-explicit-review";
  const request = "Independently verify exact checkpoint selection. Leave the release worktree read-only.";
  const rows = [
    { type: "user", message: { content: "Fix the earlier bug. Decision: Keep the original implementation." } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "old-edit", name: "Edit", input: { file_path: oldFile } }] } },
    { type: "user", message: { content: "Excellent, the new plugin is loaded. Here is the handoff: " + request } },
    { type: "assistant", message: { stop_reason: "tool_use", content: [
      { type: "text", text: "The checks are still running; do not treat this as a final review." },
      { type: "tool_use", id: "scratch-write", name: "Write", input: { file_path: scratch } },
    ] } },
  ];
  const stop = () => {
    const file = put("review.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const result = run(["stop"], JSON.stringify({ session_id: session, cwd: root, transcript_path: file, hook_event_name: "Stop" }));
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  };
  stop();
  assert.equal(listHandoffs(snout).length, 0);
  const verdict = "No blocker. All 21 checks passed. Next, exercise the Workbench branch-drift preview.";
  rows.push({ type: "assistant", message: { model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: verdict }] } });
  stop();
  const [packet] = listHandoffs(snout);
  assert.equal(packet.sessionId, session);
  assert.equal(packet.sourceModel, "claude-opus-5-5");
  assert.equal(packet.objective, request);
  assert.equal(packet.investigation, verdict);
  assert.deepEqual(packet.changedFiles, []);
  assert.deepEqual(packet.decisions, []);
  stop();
  assert.deepEqual(listHandoffs(snout), [packet]);
  const preview = run(["handoff", "to", "codex", "--id", packet.id, "--json"]);
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const rendered = JSON.parse(preview.stdout);
  assert.ok(rendered.prompt.includes(verdict));
  assert.ok(rendered.tokensEst <= 450);
  assert.doesNotMatch(rendered.prompt, /older\.ts|scratch evidence|original implementation|still running|new plugin is loaded/);
});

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
