// Phase 2 tests: map.ts fixes, SQLite symbol-block index, EVOI context engine,
// portable v2 handoffs with drift detection, branch-scoped leftOff, long Codex rollouts,
// and end-to-end CLI + MCP tool wiring.
import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  addObservation,
  closeIndex,
  closeSymbolIndex,
  codexSessionFacts,
  extractFileSymbols,
  extractSymbolBlock,
  inferTaskStage,
  leftOff,
  listHandoffs,
  loadLatestHandoff,
  localViewer,
  queryContext,
  renderCodeSearch,
  renderContextPacket,
  renderHandoff,
  searchSymbols,
  storesFor,
  writeHandoff,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "snout-p2-"));
  const cfgDir = join(root, ".cfg");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "pkg"), { recursive: true });
  mkdirSync(cfgDir, { recursive: true });

  writeFileSync(
    join(root, "src/auth.ts"),
    [
      "export interface AuthToken {",
      "  sub: string;",
      "  exp: number;",
      "}",
      "",
      "export function verifyToken(raw: string): AuthToken {",
      "  if (!raw.includes('.')) {",
      "    throw new Error('bad token');",
      "  }",
      "  return { sub: raw.split('.')[0], exp: 9999 };",
      "}",
      "",
      "export function foo(x: number): number {",
      "  return x + 1;",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/worker.py"),
    [
      "def parse_payload(data):",
      "    if not data:",
      "        return {}",
      "    return {'ok': True}",
      "",
      "class JobRunner:",
      "    def run(self):",
      "        return parse_payload('x')",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/validator.rb"),
    [
      "class RecordValidator",
      "  def valid?(item)",
      "    !item.nil?",
      "  end",
      "end",
    ].join("\n") + "\n",
  );

  writeFileSync(join(root, "pkg/server.go"), "package pkg\n\nfunc StartServer(port int) error {\n\treturn nil\n}\n");
  writeFileSync(join(root, ".env"), "SECRET_API_KEY=super-secret-value\n");
  return { root, cfgDir };
}

test("symbols.ts: SQLite symbol index extracts exact TS/Python/Ruby/Go blocks and refuses secrets", () => {
  const { root, cfgDir } = makeRepo();
  try {
    const syms = extractFileSymbols("src/auth.ts", "export function verifyToken(raw: string) {\n  return raw;\n}\n");
    assert.equal(syms.length, 1);
    assert.equal(syms[0].startLine, 1);
    assert.equal(syms[0].endLine, 3);

    const hits = searchSymbols(root, "verifyToken", { limit: 5, configDir: cfgDir });
    assert.equal(hits[0]?.symbol, "verifyToken");
    assert.equal(hits[0]?.matchKind, "exact");
    assert.equal(hits[0]?.startLine, 6);
    assert.equal(hits[0]?.endLine, 11);

    const pyHits = searchSymbols(root, "parse_payload", { limit: 5, configDir: cfgDir });
    assert.equal(pyHits[0]?.path, "src/worker.py");
    assert.equal(pyHits[0]?.startLine, 1);
    assert.equal(pyHits[0]?.endLine, 4);

    const rbHits = searchSymbols(root, "valid?", { limit: 5, configDir: cfgDir });
    assert.equal(rbHits[0]?.path, "src/validator.rb");
    assert.equal(rbHits[0]?.startLine, 2);
    assert.equal(rbHits[0]?.endLine, 4);

    const block = extractSymbolBlock(root, hits[0]);
    assert.ok(block);
    assert.match(block, /### verifyToken \(function\) — src\/auth\.ts:6-11/);
    assert.match(block, /6: export function verifyToken/);
    assert.match(block, /11: \}/);

    // Secret & traversal refusal
    assert.equal(extractSymbolBlock(root, { path: ".env", symbol: "SECRET", kind: "const", startLine: 1, endLine: 1 }), null);
    assert.equal(extractSymbolBlock(root, { path: "../outside.ts", symbol: "x", kind: "const", startLine: 1, endLine: 1 }), null);

    // Incremental sync picks up edits
    writeFileSync(join(root, "src/auth.ts"), "export function brandNewSymbol() {\n  return 42;\n}\n");
    const updated = searchSymbols(root, "brandNewSymbol", { limit: 5, configDir: cfgDir });
    assert.equal(updated[0]?.symbol, "brandNewSymbol");

    const rendered = renderCodeSearch(root, "brandNewSymbol", { limit: 3, configDir: cfgDir });
    assert.match(rendered, /brandNewSymbol/);
  } finally {
    closeSymbolIndex(root, cfgDir);
    rmSync(root, { recursive: true, force: true });
  }
});

test("symbols.ts: a rare definition survives a candidate limit even when signatures repeat its name", () => {
  const { root, cfgDir } = makeRepo();
  try {
    writeFileSync(join(root, "src/records.ts"), [
      "export interface RefundVoucher { amount: number }",
      ...Array.from({ length: 8 }, (_, i) =>
        `export function convert${i}(x: RefundVoucher): RefundVoucher { return x; }`),
      ...Array.from({ length: 600 }, (_, i) => `export const record${i} = ${i};`),
    ].join("\n"));
    for (const [query, kind] of [["RefundVoucher", "exact"], ["refundVoucher", "exact-ci"]]) {
      const hits = searchSymbols(root, query, { limit: 1, configDir: cfgDir });
      assert.equal(hits[0]?.matchKind, kind);
      assert.equal(hits[0]?.symbol, "RefundVoucher");
      const packet = queryContext({ projectDir: root, snoutDir: join(root, ".snout") }, {
        query, stage: "locate", scope: "code", includeMemory: false, includeDocs: false,
        maxItems: 1, budgetTokens: 300, configDir: cfgDir,
      });
      assert.equal(packet.items[0]?.title, "interface RefundVoucher");
    }
  } finally {
    closeSymbolIndex(root, cfgDir);
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine.ts: the first code excerpt respects tight budgets with accurate lines and a visible omission", () => {
  const { root, cfgDir } = makeRepo();
  try {
    writeFileSync(join(root, "src/tally.ts"), [
      "export function tallyLedger() {",
      ...Array.from({ length: 30 }, (_, i) => `  // entry ${i} ${"水".repeat(20)}`),
      "  return 42;",
      "}",
    ].join("\n"));
    const ask = (budgetTokens, alreadyRead = []) => queryContext(
      { projectDir: root, snoutDir: join(root, ".snout") },
      { query: "tallyLedger", stage: "locate", scope: "code", includeMemory: false,
        includeDocs: false, configDir: cfgDir, budgetTokens, alreadyRead },
    );
    const tight = ask(160);
    assert.ok(tight.tokensEst > 0 && tight.tokensEst <= 160);
    const item = tight.items[0];
    assert.match(item.snippet, /1: export function tallyLedger/);
    const [, last, omitted] = item.snippet.match(/tally\.ts:1-(\d+)\n[\s\S]*\[… (\d+) more lines\]$/);
    assert.equal(Number(last) + Number(omitted), 33);
    assert.equal(item.citation, "src/tally.ts:1-" + last);
    assert.ok(item.snippet.includes(last + ":   // entry " + (Number(last) - 2) + " " + "水".repeat(20) + "\n"));
    assert.equal(item.id, "sym:" + item.citation);
    assert.equal(ask(160, [item.id]).abstained, true);
    assert.match(ask(2400, [item.id]).items[0].snippet, /32:   return 42;/);
    for (const budget of [0, 4, 16]) {
      const packet = ask(budget);
      assert.equal(packet.tokensEst, 0);
      assert.equal(packet.reason, "budget");
      assert.ok(packet.dropped.some(d => d.reason === "budget"));
    }
    const full = ask(2400);
    assert.match(full.items[0].snippet, /32:   return 42;/);
    assert.doesNotMatch(full.items[0].snippet, /more lines/);
  } finally {
    closeSymbolIndex(root, cfgDir);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const fallback of [false, true]) test("engine.ts: read one source once per lookup, then see same-length edits immediately" + (fallback ? " without SQLite" : ""), () => {
  const indexMode = process.env.SNOUT_INDEX;
  const { root, cfgDir } = makeRepo();
  const src = join(root, "src/receipts.ts");
  const save = n => writeFileSync(src, [
    "export function feeTotal() { return " + n + "; }",
    "export function feeTax() { return 3; }",
    "export function feeUnit() { return 8; }",
  ].join("\n"));
  const lookup = () => queryContext({ projectDir: root, snoutDir: join(root, ".snout") }, {
    query: "fee", stage: "locate", scope: "code", configDir: cfgDir, includeMemory: false, includeDocs: false,
  });
  const original = fs.readFileSync;
  try {
    if (fallback) {
      process.env.SNOUT_INDEX = "off";
      // Lower-ranked matches must not crowd the winning file out of the cache.
      for (let i = 0; i < 9; i++) writeFileSync(join(root, "src", "archive-" + i + ".ts"), "export function oldFee() { return 0; }");
    }
    save(41);
    lookup(); // Warm the symbol index outside the measured call.
    const canonical = fs.realpathSync(src);
    let reads = 0;
    fs.readFileSync = (path, ...args) => {
      if (path === canonical) reads++;
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    const first = lookup();
    assert.ok(first.items.length >= 2);
    assert.equal(reads, 1);
    assert.match(first.items.map(i => i.snippet).join(" "), /return 41/);
    save(42);
    assert.match(lookup().items.map(i => i.snippet).join(" "), /return 42/);
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
    if (indexMode === undefined) delete process.env.SNOUT_INDEX;
    else process.env.SNOUT_INDEX = indexMode;
    closeSymbolIndex(root, cfgDir);
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine.ts: a cited project file disambiguates exact names without becoming a hard filter", () => {
  const { root, cfgDir } = makeRepo();
  try {
    const file = "src/z-ledger.ts";
    for (let i = 0; i < 24; i++) {
      writeFileSync(join(root, "src", "archive-" + i + ".ts"), "export function convertUnits() { return 0; }\n");
    }
    writeFileSync(join(root, file), "export function convertUnits(value: number) {\n  return Math.round(value * 100);\n}\n");
    const ask = (files, alreadyRead = []) => queryContext({ projectDir: root, snoutDir: join(root, ".snout") }, {
      query: "convertUnits", stage: "locate", scope: "code", files, alreadyRead, includeMemory: false, includeDocs: false,
      maxItems: 1, budgetTokens: 200, configDir: cfgDir,
    }).items[0];
    const hit = ask([".\\src\\z-ledger.ts"]);
    assert.deepEqual(hit.files, [file]);
    assert.match(hit.snippet, /Math\.round/);
    assert.match(ask([file], [file]).files[0], /^src\/archive-/);
    assert.deepEqual(ask(["../src/z-ledger.ts", "missing.ts", ".env"]), ask([]));
    for (let i = 1; i < 24; i++) unlinkSync(join(root, "src", "archive-" + i + ".ts"));
    writeFileSync(join(root, file), "export function ConvertUnits() { return 7; }\n");
    assert.match(ask([file]).files[0], /^src\/archive-/, "literal spelling wins even with a stale file hint");
    unlinkSync(join(root, file));
    assert.match(ask([file]).files[0], /^src\/archive-/);
  } finally {
    closeSymbolIndex(root, cfgDir);
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine.ts: task-stage inference, novelty skipping, and strict false-premise abstention", () => {
  const { root, cfgDir } = makeRepo();
  const snoutDir = join(root, ".snout");
  mkdirSync(snoutDir, { recursive: true });
  const stores = storesFor(root, snoutDir, cfgDir);
  try {
    assert.equal(inferTaskStage("Pick up where we left off on checkout"), "handoff");
    assert.equal(inferTaskStage("Why did pytest fail with AssertionError?"), "verify");
    assert.equal(inferTaskStage("Where is verifyToken defined?"), "locate");
    assert.equal(inferTaskStage("Implement token refresh middleware"), "implement");
    assert.equal(inferTaskStage("Explain the overall architecture"), "orient");

    const viewer = localViewer(root, stores.project);
    const user = viewer.principals.find((p) => p.startsWith("user:")) ?? "user:test";
    addObservation(stores, user, {
      text: "Always run npm run test:auth after modifying src/auth.ts",
      kind: "command",
      scope: "private",
      tags: ["test"],
      source: { via: "user", files: ["src/auth.ts"] },
    });
    const ctx = {
      stores,
      snoutDir,
      projectDir: root,
      viewer,
      user,
      agent: "test",
    };

    // Exact symbol + memory admitted
    const found = queryContext(ctx, { query: "verifyToken", budgetTokens: 1000 });
    assert.equal(found.abstained, false);
    assert.ok(found.items.some((i) => i.kind === "symbol" && i.files.includes("src/auth.ts")));
    const md = renderContextPacket(found);
    assert.match(md, /src\/auth\.ts:6-11/);

    // Novelty filter skips already-read files
    const skipped = queryContext(ctx, { query: "verifyToken", alreadyRead: ["src/auth.ts"], includeMemory: false });
    assert.equal(skipped.abstained, true);
    assert.equal(skipped.reason, "all-already-read");
    assert.ok(skipped.dropped.some((d) => d.reason === "already-read"));

    // False-premise / unrelated query strictly abstains
    const silent = queryContext(ctx, { query: "quantum blockchain refrigerator firmware" });
    assert.equal(silent.abstained, true);
    assert.equal(renderContextPacket(silent), "");
  } finally {
    if (stores.indexFile) closeIndex(stores.indexFile);
    closeSymbolIndex(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("handoff.ts: v2 write/load, branch preference, SHA-256 drift detection, and negative knowledge", () => {
  const { root } = makeRepo();
  const snoutDir = join(root, ".snout");
  mkdirSync(snoutDir, { recursive: true });
  try {
    const h1 = writeHandoff(root, snoutDir, {
      objective: "Migrate token verification to Ed25519 without changing AuthToken interface",
      sourceHarness: "antigravity",
      sourceModel: "gemini-4-neon",
      branch: "feat/ed25519",
      baseCommit: "abc123456789",
      hardConstraints: ["Keep AuthToken { sub, exp } exact shape", "Zero new runtime dependencies"],
      changedFiles: ["src/auth.ts", "src/worker.py"],
      testStatus: { command: "npm test", result: "12 passed, 1 failed", passed: false },
      unresolvedErrors: ["TypeError: invalid signature length in verifyToken"],
      openTasks: ["Wire Ed25519 key loading", "Add negative test for expired tokens"],
      decisions: [{ text: "Use node:crypto verify() directly", files: ["src/auth.ts"] }],
      triedAndFailed: ["Tried jose package — violates zero-dependency constraint"],
      nextPointers: ["src/auth.ts:6-11"],
    });
    assert.equal(h1.v, 2);
    assert.equal(h1.changedFiles.length, 2);
    assert.ok(h1.changedFiles[0].sha256, "computed live SHA-256 hash");

    // Newer handoff on another branch does not shadow feat/ed25519 when requesting feat/ed25519
    const h2 = writeHandoff(root, snoutDir, {
      objective: "Quick README typo fix on main",
      sourceHarness: "codex",
      branch: "main",
    });
    assert.equal(listHandoffs(snoutDir).length, 2);

    const loadedClean = loadLatestHandoff(root, snoutDir, { branch: "feat/ed25519" });
    assert.equal(loadedClean?.packet.id, h1.id);
    assert.equal(loadedClean?.drift.driftedFiles.length, 0);

    // Mutate src/auth.ts and delete src/worker.py -> drift detector catches both and flags the decision
    writeFileSync(join(root, "src/auth.ts"), "export function verifyToken() { return { sub: 'changed', exp: 0 }; }\n");
    unlinkSync(join(root, "src/worker.py"));

    const loadedDrifted = loadLatestHandoff(root, snoutDir, { id: h1.id });
    assert.ok(loadedDrifted);
    assert.deepEqual(loadedDrifted.drift.driftedFiles, [
      { path: "src/auth.ts", reason: "modified" },
      { path: "src/worker.py", reason: "missing" },
    ]);
    assert.deepEqual(loadedDrifted.drift.driftedDecisions, [0]);

    const rendered = renderHandoff(loadedDrifted.packet, loadedDrifted.drift);
    assert.match(rendered, /Drift warning:.*2 files drifted since handoff/);
    assert.match(rendered, /src\/auth\.ts \[modified since handoff\]/);
    assert.match(rendered, /src\/worker\.py \[missing since handoff\]/);
    assert.match(rendered, /\[related file drifted — re-verify\]/);
    assert.match(rendered, /Tried and failed \(avoid repeating\):/);
    assert.match(rendered, /violates zero-dependency constraint/);

    // Explicit branch=main returns h2
    assert.equal(loadLatestHandoff(root, snoutDir, { branch: "main" })?.packet.id, h2.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("leftOff(): newer clean session on another branch does not hide unfinished work on current branch", () => {
  const unfinishedOnFeat = {
    v: 1,
    session: "s-feat",
    agent: "claude",
    started: "2026-10-10T10:00:00.000Z",
    updated: "2026-10-10T10:30:00.000Z",
    branch: "feat/payments",
    task: "Wire refund webhooks in checkout",
    changed: ["src/checkout.ts"],
    open: ["Handle idempotency key"],
    rules: [],
    commits: [],
  };
  const finishedOnMain = {
    v: 1,
    session: "s-main",
    agent: "codex",
    started: "2026-10-10T11:00:00.000Z",
    updated: "2026-10-10T11:30:00.000Z",
    branch: "main",
    task: "Fix typo in README",
    changed: ["README.md"],
    rules: [],
    commits: [{ sha: "1234567890", subject: "docs: fix typo", ts: "2026-10-10T11:25:00.000Z" }],
    test: { command: "npm test", result: "20 passed" },
  };
  const now = Date.parse("2026-10-10T12:00:00.000Z");

  // Switching back to feat/payments recovers s-feat even though s-main is newer!
  const recovered = leftOff([unfinishedOnFeat, finishedOnMain], { now, dirty: new Set(), branch: "feat/payments" });
  assert.match(recovered, /Wire refund webhooks in checkout/);
  assert.match(recovered, /Handle idempotency key/);

  // On main, work is finished -> silent
  assert.equal(leftOff([unfinishedOnFeat, finishedOnMain], { now, dirty: new Set(), branch: "main" }), "");

  // A newer finished session on feat/payments itself DOES supersede s-feat -> silent
  const finishedOnFeat = { ...unfinishedOnFeat, session: "s-feat-2", updated: "2026-10-10T11:45:00.000Z", open: undefined, test: { command: "npm test", result: "20 passed" } };
  assert.equal(leftOff([unfinishedOnFeat, finishedOnMain, finishedOnFeat], { now, dirty: new Set(), branch: "feat/payments" }), "");
});

test("codexSessionFacts(): reads head for goal and session_meta.cwd when rollout exceeds tailBytes", () => {
  const { root } = makeRepo();
  try {
    const rollout = join(root, "rollout.jsonl");
    const headLines = [
      JSON.stringify({ type: "session_meta", payload: { cwd: root } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Fix token expiration bug in src/auth.ts and keep AuthToken unchanged." }],
        },
      }),
    ];
    // Pad middle with filler assistant turns so total size > 4096 bytes
    const padLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Inspecting step ${i} ${"x".repeat(120)}` }] },
      }),
    );
    const tailLines = [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: "p1",
          input: "*** Begin Patch\n*** Update File: src/auth.ts\n@@\n-return x + 1;\n+return x + 2;\n*** End Patch\n",
        },
      }),
    ];
    writeFileSync(rollout, [...headLines, ...padLines, ...tailLines].join("\n") + "\n");

    const facts = codexSessionFacts(rollout, root, 2048);
    assert.match(facts.goal ?? "", /Fix token expiration bug in src\/auth\.ts/);
    assert.ok(facts.changed.includes("src/auth.ts"), `expected relative src/auth.ts, got ${JSON.stringify(facts.changed)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI & MCP end-to-end: snout symbols, snout handoff, and new MCP tools", () => {
  const { root } = makeRepo();
  try {
    // CLI: snout symbols
    const symRun = spawnSync(process.execPath, [CLI, "symbols", "verifyToken"], { cwd: root, encoding: "utf8", timeout: 15_000 });
    assert.equal(symRun.status, 0, symRun.stderr);
    assert.match(symRun.stdout, /src\/auth\.ts:6-11/);

    // CLI: snout handoff export + load + list
    const expRun = spawnSync(
      process.execPath,
      [CLI, "handoff", "export", "--objective", "Ship Phase 2", "--harness", "antigravity", "--files", "src/auth.ts", "--failed", "Regex without escape"],
      { cwd: root, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(expRun.status, 0, expRun.stderr);
    assert.match(expRun.stdout, /Saved handoff ho_/);

    const loadRun = spawnSync(process.execPath, [CLI, "handoff", "load"], { cwd: root, encoding: "utf8", timeout: 15_000 });
    assert.equal(loadRun.status, 0, loadRun.stderr);
    assert.match(loadRun.stdout, /Ship Phase 2/);
    assert.match(loadRun.stdout, /Regex without escape/);

    const listRun = spawnSync(process.execPath, [CLI, "handoff", "list"], { cwd: root, encoding: "utf8", timeout: 15_000 });
    assert.equal(listRun.status, 0, listRun.stderr);
    assert.match(listRun.stdout, /1 handoff/);

    // MCP: snout_code_search, snout_context_query, snout_handoff_write, snout_handoff_read
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "snout_code_search", arguments: { query: "verifyToken" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "snout_context_query", arguments: { query: "quantum toaster unrelated" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "snout_handoff_write", arguments: { objective: "MCP handoff test", changed_files: ["src/auth.ts"], tried_and_failed: ["Bad approach"] } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "snout_handoff_read", arguments: {} } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "snout_context_query", arguments: { query: "verifyToken", scope: "code", budget_tokens: 4 } } },
    ];
    const mcpRun = spawnSync(
      process.execPath,
      [CLI, "mcp", root, "--tools", "snout_code_search,snout_context_query,snout_handoff_write,snout_handoff_read"],
      { input: msgs.map((m) => JSON.stringify(m)).join("\n") + "\n", encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(mcpRun.status, 0, mcpRun.stderr);
    const replies = Object.fromEntries(mcpRun.stdout.trim().split("\n").filter(Boolean).map((l) => { const j = JSON.parse(l); return [j.id, j]; }));
    assert.deepEqual(replies[2].result.tools.map((t) => t.name), ["snout_code_search", "snout_context_query", "snout_handoff_write", "snout_handoff_read"]);
    assert.match(replies[3].result.content[0].text, /verifyToken/);
    assert.match(replies[4].result.content[0].text, /No high-value context admitted/);
    assert.match(replies[5].result.content[0].text, /Saved handoff ho_/);
    assert.match(replies[6].result.content[0].text, /MCP handoff test/);
    assert.match(replies[6].result.content[0].text, /Bad approach/);
    assert.match(replies[7].result.content[0].text, /\(budget\)/);
  } finally {
    closeSymbolIndex(root);
    rmSync(root, { recursive: true, force: true });
  }
});
