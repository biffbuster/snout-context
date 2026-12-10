import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { extractPromptTerms, trimMcp } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

const issues = () => JSON.stringify(Array.from({ length: 60 }, (_, i) => ({
  number: 1000 + i, title: `Checkout fails when cart has ${i} items`, state: i % 3 ? "open" : "closed",
  user: { login: `dev${i}`, id: i }, labels: [{ name: "bug" }, { name: "checkout" }],
  body: `Steps to reproduce:\n1. Add ${i} items\n2. Click checkout\n` + "Stack trace line ".repeat(40),
})), null, 2);

const snapshot = () => [
  "- document:", "  - banner:", "    - link \"Home\"",
  ...Array.from({ length: 400 }, (_, i) => i % 5 ? "    - generic: \"\"" : `    - listitem: "Product ${i}"`),
  "  - button \"Checkout\"",
].join("\n");

test("a GitHub issue list keeps its first 20 issues, each shortened, and indexes the rest one line each", () => {
  const t = trimMcp([{ type: "text", text: issues() }], ".snout/squeeze/x.json");
  assert.ok(t);
  const data = JSON.parse(t.output[0].text);
  assert.equal(data.length, 61);
  assert.equal(data[0].number, 1000);
  assert.match(data[20], /40 more items \(60 total\)/);
  // An agent looking for issue 45 finds it here instead of calling the tool again.
  assert.equal(data[21 + (45 - 20)], "number=1045 · title=Checkout fails when cart has 45 items · state=closed");
  assert.match(data[0].body, /… \(\d+ chars\)$/);
  assert.equal(data[0].user.login, "dev0", "structure and short fields are kept");
  assert.match(t.output.at(-1).text, /Full result, as searchable text: \.snout\/squeeze\/x\.json \(grep it/);
  assert.ok(t.afterChars < t.beforeChars * 0.3, `cut to ${Math.round((t.afterChars / t.beforeChars) * 100)}%`);
});

test("a browser snapshot collapses repeated lines and keeps the rest", () => {
  const t = trimMcp({ content: [{ type: "text", text: snapshot() }] }, "x.json");
  assert.ok(t);
  assert.ok(Array.isArray(t.output.content), "the { content } shape is kept");
  const text = t.output.content[0].text;
  assert.match(text, /button "Checkout"/);
  assert.match(text, /listitem: "Product 395"/);
  assert.match(text, /\(\+3 identical\)/);
});

test("a result passed as one string, as Claude Code passes GitHub's, is trimmed and stays a string", () => {
  const t = trimMcp(issues(), "x.json");
  assert.ok(t && typeof t.output === "string");
  assert.equal(JSON.parse(t.output.split("\n\n[Snout trimmed")[0]).length, 61);
  assert.match(t.output, /Full result, as searchable text: x\.json/);
});

test("small results, images, results over Claude Code's cap and non-MCP shapes pass through", () => {
  assert.equal(trimMcp([{ type: "text", text: "ok" }], "x"), null);
  const img = { type: "image", data: "iVBOR".repeat(5000), mimeType: "image/png" };
  const t = trimMcp([img, { type: "text", text: issues() }], "x");
  assert.deepEqual(t.output[0], img, "images are never touched");
  assert.equal(trimMcp([{ type: "text", text: "x\n".repeat(60_000) }], "x"), null, "over MAX_MCP_OUTPUT_TOKENS: Claude Code handles it");
  assert.equal(trimMcp({ stdout: "x".repeat(9000) }, "x"), null);
});

function hook(root, payload, mode = "enforce") {
  mkdirSync(join(root, ".snout"), { recursive: true });
  writeFileSync(join(root, ".snout/config.json"), JSON.stringify({ mode }));
  const r = spawnSync(process.execPath, [CLI, "squeeze"], { input: JSON.stringify({ session_id: "s", cwd: root, hook_event_name: "PostToolUse", ...payload }), encoding: "utf8" });
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

test("the hook trims an MCP result in its own shape, saves the full result, and records the saving", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-mcp-"));
  const out = hook(root, { tool_name: "mcp__github__list_issues", tool_input: { repo: "acme/shop" }, tool_response: [{ type: "text", text: issues() }] });
  const u = out.hookSpecificOutput.updatedToolOutput;
  assert.ok(Array.isArray(u) && u[0].type === "text");
  assert.equal(JSON.parse(u[0].text).length, 61);
  const saved = readdirSync(join(root, ".snout/squeeze"));
  assert.equal(saved.length, 1);
  const file = u.at(-1).text.match(/searchable text: (\S+)/)[1];
  assert.ok(isAbsolute(file) && !file.includes("\\"), "the note names an absolute path with forward slashes");
  const text = readFileSync(file, "utf8");
  assert.match(text, /^# mcp__github__list_issues\n# input: \{"repo":"acme\/shop"\}\n/);
  assert.match(text, /\n {2}"body": "Steps to reproduce:\\n1\. Add 59 items/, "the full result is on disk, one field per line, so grep finds a body the trim cut");
  const row = JSON.parse(readFileSync(join(root, ".snout/ledger.jsonl"), "utf8").trim().split("\n").pop());
  assert.equal(row.rule, "mcp-output");
  assert.equal(row.path, "mcp: github › list_issues");
  assert.ok(row.tokensAvoidedEst > 2000);
  assert.equal(hook(mkdtempSync(join(tmpdir(), "snout-mcp-")), { tool_name: "mcp__github__list_issues", tool_response: [{ type: "text", text: issues() }] }, "observe"), null, "observe never changes output");
});

test("enforce installs the MCP trim hook for every MCP tool", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-mcp-"));
  spawnSync(process.execPath, [CLI, "mode", "enforce"], { cwd: root, encoding: "utf8" });
  const s = JSON.parse(readFileSync(join(root, ".claude/settings.local.json"), "utf8"));
  assert.ok(s.hooks.PostToolUse.some((e) => e.matcher.split("|").includes("mcp__.*") && (/snout\.mjs" squeeze/.test(e.hooks[0].command ?? "") || /\/snout\/v1\/squeeze$/.test(e.hooks[0].url ?? ""))));
});

test("Smart JSON Crushing promotes deep error records, 3-sigma numeric outliers, schema anomalies, and newest tail whole", () => {
  const rows = Array.from({ length: 180 }, (_, i) => {
    const id = i + 1;
    const base = {
      id,
      name: `service-call-${String(id).padStart(3, "0")}`,
      status: "ok",
      latency_ms: 20 + (i % 15),
      payload: "metadata ".repeat(15),
    };
    if (id === 110) return { ...base, latency_ms: 9850 }; // >3-sigma spike
    if (id === 142) return { ...base, status: "error", error: "gateway timeout on chargeCard" };
    if (id === 160) return { ...base, deprecatedReason: "legacy v1 billing endpoint" };
    return base;
  });
  const t = trimMcp(JSON.stringify(rows), ".snout/squeeze/telemetry.txt");
  assert.ok(t);
  const parsed = JSON.parse(t.output.split("\n\n[Snout trimmed")[0]);
  const fullObjs = parsed.filter((x) => x && typeof x === "object");
  const ids = new Set(fullObjs.map((x) => x.id));
  assert.ok(ids.has(1), "keeps head schema items");
  assert.ok(ids.has(110), "promotes 3-sigma latency outlier whole");
  assert.ok(ids.has(142), "promotes deep error record whole");
  assert.ok(ids.has(160), "promotes rare-key schema anomaly whole");
  assert.ok(ids.has(180), "keeps newest tail item whole");
  assert.ok(!ids.has(50), "non-anomalous middle rows stay indexed, not duplicated whole");
  assert.ok(parsed.some((x) => typeof x === "string" && x.includes("id=50")), "omitted middle rows stay in 1-line index");
  assert.ok(t.afterChars < t.beforeChars * 0.35, `cut to ${Math.round((t.afterChars / t.beforeChars) * 100)}%`);
});

test("prompt-aware MCP trim captures non-secret prompt terms on UserPromptSubmit and promotes matching record whole on Turn 1", () => {
  const terms = extractPromptTerms("Update inventory_report.json for item 173 (ignore key sk-live-secret1234567890abcd and date 2026-04-01)");
  assert.ok(terms.includes("173"));
  assert.ok(terms.includes("inventory_report.json"));
  assert.ok(!terms.some((t) => t.includes("sk-live")), "secret-like tokens must never be stored in promptTerms");
  assert.ok(!terms.includes("2026-04-01"), "calendar dates must not pollute query promotion");

  const root = mkdtempSync(join(tmpdir(), "snout-mcp-prompt-"));
  mkdirSync(join(root, ".snout"), { recursive: true });
  writeFileSync(join(root, ".snout/config.json"), JSON.stringify({ mode: "enforce" }));

  // Turn 1 UserPromptSubmit captures promptTerms for session s-prompt.
  const ps = spawnSync(process.execPath, [CLI, "prompt-submit"], {
    input: JSON.stringify({
      session_id: "s-prompt",
      cwd: root,
      hook_event_name: "UserPromptSubmit",
      prompt: "Find id, name, and status for item 173 from search_items and write inventory_report.json.",
    }),
    encoding: "utf8",
  });
  assert.equal(ps.status, 0);

  const inventory = Array.from({ length: 180 }, (_, i) => ({
    id: i + 1,
    name: `Warehouse module ${String(i + 1).padStart(3, "0")} - revision ${String.fromCharCode(65 + (i % 8))}`,
    created_on: "2026-04-02",
    status: i % 3 === 1 ? "active" : "archived",
  }));

  const sq = spawnSync(process.execPath, [CLI, "squeeze"], {
    input: JSON.stringify({
      session_id: "s-prompt",
      cwd: root,
      hook_event_name: "PostToolUse",
      tool_name: "mcp__inventory__search_items",
      tool_input: { created_from: "2026-04-01", created_before: "2026-05-01" },
      tool_response: [{ type: "text", text: JSON.stringify(inventory) }],
    }),
    encoding: "utf8",
  });
  assert.equal(sq.status, 0);
  const out = JSON.parse(sq.stdout);
  const u = out.hookSpecificOutput.updatedToolOutput;
  const parsed = JSON.parse(u[0].text);
  const item173 = parsed.find((x) => x && typeof x === "object" && x.id === 173);
  assert.ok(item173, "item 173 must be promoted whole on Turn 1 without a follow-up grep");
  assert.equal(item173.name, "Warehouse module 173 - revision E");
  assert.equal(item173.status, "active");

  // Bounded Read of the saved .snout/squeeze/ file passes PreToolUse cleanly for zero-friction retrieval.
  const savedFile = u.at(-1).text.match(/searchable text: (\S+)/)[1];
  const bounded = spawnSync(process.execPath, [CLI, "pre-tool"], {
    input: JSON.stringify({
      session_id: "s-prompt",
      cwd: root,
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: savedFile, offset: 1, limit: 40 },
    }),
    encoding: "utf8",
  });
  assert.equal(bounded.status, 0);
  const gateRes = bounded.stdout.trim() ? JSON.parse(bounded.stdout) : {};
  assert.notEqual(gateRes?.hookSpecificOutput?.permissionDecision, "deny", "bounded read of saved squeeze file must never be denied");
});

test("long text MCP output preserves prompt-matching lines from the omitted middle", () => {
  const lines = [
    ...Array.from({ length: 400 }, (_, i) => `row ${i}: routine telemetry sync event ok batch=${i % 10} payload=${"x".repeat(60)}`),
    "row 401: ERR_CHECKSUM mismatch on partition=7 order_id=9921",
    ...Array.from({ length: 400 }, (_, i) => `row ${i + 402}: routine telemetry sync event ok batch=${i % 10} payload=${"y".repeat(60)}`),
  ].join("\n");
  const t = trimMcp(lines, ".snout/squeeze/text.txt", { queryTerms: ["ERR_CHECKSUM", "9921"] });
  assert.ok(t);
  assert.match(t.output, /ERR_CHECKSUM mismatch on partition=7 order_id=9921/);
  assert.match(t.output, /matching lines preserved below/);
});

test("Index-First Projection ranks multi-term prompt matches above single-word noise and keeps payload compact", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    number: 5700 - i,
    title: i === 24
      ? "compress() preserves incorrect Content-Length on HEAD when GET is compressed"
      : i % 4 === 0
        ? `Unrelated request handling issue #${i}`
        : `Routine feature request ${i}`,
    state: "open",
    body: i === 24
      ? "Middleware compress() keeps wrong Content-Length header on HEAD requests instead of matching GET."
      : "General discussion about requests and router ergonomics. ".repeat(14),
  }));
  const raw = JSON.stringify(rows);
  const terms = extractPromptTerms("Find the bug report about compress() middleware returning wrong Content-Length on HEAD requests.");
  const t = trimMcp([{ type: "text", text: raw }], ".snout/squeeze/issues.txt", { queryTerms: terms });
  assert.ok(t);
  const parsed = JSON.parse(t.output[0].text);
  const fullObjs = parsed.filter((x) => x && typeof x === "object");
  assert.ok(fullObjs.some((x) => x.number === 5676), "multi-term match (index 24 -> #5676) must be promoted whole");
  assert.ok(fullObjs.length <= 6, `expected <=6 full objects (2 head + top match + 1 tail), got ${fullObjs.length}`);
  assert.ok(t.afterChars < t.beforeChars * 0.3, `expected >70% reduction, got ${Math.round((t.afterChars / t.beforeChars) * 100)}%`);
});
