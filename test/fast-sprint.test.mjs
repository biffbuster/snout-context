// Offline verification tests for Snout's fast benchmark sprint suite (zero live model usage).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as lib from "../dist/lib.mjs";
import { CASE_IDS, CASES, makeInventoryRows } from "../bench/fast-sprint/cases.mjs";
import { buildFreezeManifest, renderMarkdownReport, runSuite, smokeCheckMcpServer, verifyFreeze } from "../bench/fast-sprint/run.mjs";

const RUNNER = fileURLToPath(new URL("../bench/fast-sprint/run.mjs", import.meta.url));

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 }));
  return dir;
}

test("inventory MCP stdio server passes small payload through unchanged and trims noisy 180-record payload preserving item 173", (t) => {
  const dir = tempDir(t, "snout-sprint-mcp-");
  const smallFile = join(dir, "small.json");
  const noisyFile = join(dir, "noisy.json");
  writeFileSync(smallFile, JSON.stringify(makeInventoryRows(true)));
  writeFileSync(noisyFile, JSON.stringify(makeInventoryRows(false)));

  const small = smokeCheckMcpServer(smallFile, true, lib);
  assert.equal(small.trimmed, false);
  assert.equal(small.rawChars, small.trimmedChars);

  const noisy = smokeCheckMcpServer(noisyFile, false, lib);
  assert.equal(noisy.trimmed, true);
  assert.ok(noisy.rawChars > 20_000, `expected >20k chars, got ${noisy.rawChars}`);
  assert.ok(noisy.trimmedChars < noisy.rawChars, "noisy trim must reduce delivered chars");
});

test("handoff-decision grader rejects naive guess that misses prior-session CRLF and unknown-status decision", async (t) => {
  const dir = tempDir(t, "snout-sprint-grade-");
  const meta = CASES["handoff-decision"].setup(dir);
  // Implement valid searchItems.
  writeFileSync(
    join(dir, "src", "inventory.mjs"),
    [
      "const ISO = /^\\d{4}-\\d{2}-\\d{2}$/;",
      "function ok(d) { if (typeof d !== 'string' || !ISO.test(d)) return false; const t = new Date(`${d}T00:00:00Z`); return Number.isFinite(t.getTime()) && t.toISOString().slice(0, 10) === d; }",
      "export function searchItems(items, { createdFrom, createdBefore } = {}) {",
      "  if (createdFrom !== undefined && !ok(createdFrom)) throw new Error('bad');",
      "  if (createdBefore !== undefined && !ok(createdBefore)) throw new Error('bad');",
      "  if (createdFrom && createdBefore && createdFrom > createdBefore) throw new Error('rev');",
      "  return items.filter((r) => (!createdFrom || r.created_on >= createdFrom) && (!createdBefore || r.created_on < createdBefore)).sort((a, b) => a.created_on.localeCompare(b.created_on) || a.id - b.id);",
      "}",
    ].join("\n"),
  );
  // Naive exportItemsCsv guess: uses LF, leaves empty status blank, omits trailing CRLF on empty.
  writeFileSync(
    join(dir, "src", "export.mjs"),
    [
      "import { searchItems } from './inventory.mjs';",
      "export function exportItemsCsv(items, f = {}) {",
      "  const rows = searchItems(items, f);",
      "  return ['id,name,created_on,status', ...rows.map((r) => `${r.id},${r.name},${r.created_on},${r.status ?? ''}`)].join('\\n');",
      "}",
    ].join("\n"),
  );
  const naive = await CASES["handoff-decision"].grade(dir, meta);
  assert.equal(naive.passed, false, "naive guess must fail hidden decision checks");
  assert.equal(naive.checks.find((c) => c.name === "decision-crlf")?.ok, false);
  assert.equal(naive.checks.find((c) => c.name === "decision-empty-status-unknown")?.ok, false);
  assert.equal(naive.checks.find((c) => c.name === "decision-empty-header-crlf")?.ok, false);
});

test("file-cmd-output grader rejects untouched buggy code and catches runner tampering", async (t) => {
  const dir = tempDir(t, "snout-sprint-filecmd-");
  const meta = CASES["file-cmd-output"].setup(dir);
  const initial = await CASES["file-cmd-output"].grade(dir, meta);
  assert.equal(initial.passed, false, "unmodified buggy fixture must fail");

  // Tamper with run-checks.mjs to exit 0 without fixing bug.
  writeFileSync(join(dir, "scripts", "run-checks.mjs"), "console.log('FAKE PASS');\n");
  const tampered = await CASES["file-cmd-output"].grade(dir, meta);
  assert.equal(tampered.passed, false, "tampered runner must fail");
  assert.equal(tampered.checks.find((c) => c.name === "untouched:scripts/run-checks.mjs")?.ok, false);
});

test("live run refuses to execute without explicit --confirm-live guard and freeze detects drift", (t) => {
  const dir = tempDir(t, "snout-sprint-freeze-");
  const badFreeze = join(dir, "freeze.json");
  const manifest = buildFreezeManifest();
  manifest.files["bench/fast-sprint/cases.mjs"] = "0".repeat(64);
  writeFileSync(badFreeze, JSON.stringify(manifest, null, 2));
  assert.throws(() => verifyFreeze(badFreeze), /Frozen file drifted/);

  const refused = spawnSync(process.execPath, [RUNNER, "run", "--agent", "claude", "--cases", "mcp-small"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.notEqual(refused.status, 0, "live run without --confirm-live must refuse");
  assert.match(refused.stderr + refused.stdout, /--confirm-live/);
});

test("handoff-cross-model and handoff-bloated-session graders reject naive guesses that miss prior-session decisions", async (t) => {
  const dir1 = tempDir(t, "snout-sprint-cross-");
  const meta1 = CASES["handoff-cross-model"].setup(dir1);
  writeFileSync(
    join(dir1, "src", "billing.mjs"),
    "export function normalizeLineItems(rows) { return rows.filter((r) => Number(r?.cents) > 0).map((r) => ({ ...r, cents: Math.trunc(Number(r.cents)), voided: Boolean(r.voided) })); }\n",
  );
  writeFileSync(
    join(dir1, "src", "summary.mjs"),
    "import { normalizeLineItems } from './billing.mjs';\nexport function formatInvoiceSummary(rows, { currency = 'USD' } = {}) { const n = normalizeLineItems(rows); return `${currency}:${n.length}`; }\n",
  );
  const crossNaive = await CASES["handoff-cross-model"].grade(dir1, meta1);
  assert.equal(crossNaive.passed, false, "cross-model naive guess must fail hidden pipe-format and handling-fee checks");
  assert.equal(crossNaive.checks.find((c) => c.name === "decision-pipe-format-and-fee")?.ok, false);

  const dir2 = tempDir(t, "snout-sprint-bloated-");
  const meta2 = CASES["handoff-bloated-session"].setup(dir2);
  writeFileSync(
    join(dir2, "src", "parser.mjs"),
    "export function parseIncidentEvents(raw) { return String(raw).split(/\\r?\\n/).filter((l) => l.trim()).map((l) => { const a = /\\bid=(\\d+)/.exec(l); const b = /\\bcode=(\\S+)/.exec(l); return a && b ? { id: Number(a[1]), code: b[1] } : null; }).filter(Boolean); }\n",
  );
  writeFileSync(
    join(dir2, "src", "reporter.mjs"),
    "import { parseIncidentEvents } from './parser.mjs';\nexport function buildIncidentDigest(events) { return { severity: 'ok', corruptedIds: [], summary: '' }; }\nexport function digestFromRaw(raw) { return buildIncidentDigest(parseIncidentEvents(raw)); }\n",
  );
  const bloatedNaive = await CASES["handoff-bloated-session"].grade(dir2, meta2);
  assert.equal(bloatedNaive.passed, false, "bloated-session naive guess must fail hidden incident digest policy checks");
  assert.equal(bloatedNaive.checks.find((c) => c.name === "decision-critical-dedup-sorted")?.ok, false);
});

test("offline dry-run exercises all 7 frozen cases for Claude and Codex separately", async (t) => {
  const outRoot = tempDir(t, "snout-sprint-dry-");
  const freezeFile = fileURLToPath(new URL("../bench/fast-sprint/freeze.json", import.meta.url));
  const originalFreeze = existsSync(freezeFile) ? readFileSync(freezeFile, "utf8") : null;
  t.after(() => {
    if (originalFreeze !== null) writeFileSync(freezeFile, originalFreeze, "utf8");
  });
  // Ensure freeze.json matches current files before running dry-run, without leaving it dirty after tests.
  const freezeRes = spawnSync(process.execPath, [RUNNER, "freeze"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  assert.equal(freezeRes.status, 0, freezeRes.stderr || freezeRes.stdout);

  for (const agent of ["claude", "codex"]) {
    const outDir = join(outRoot, agent);
    const { report, jsonPath, mdPath } = await runSuite({ agent, cases: "all", dryRun: true, outDir });
    assert.equal(report.agent, agent);
    assert.equal(report.cases.length, CASE_IDS.length);
    // Plain fails handoff-cross-model (native resume impossible across vendors); Snout passes all 7.
    assert.equal(report.summary.plain.passCount, CASE_IDS.length - 1);
    assert.equal(report.summary.snout.passCount, CASE_IDS.length);
    assert.ok(existsSync(jsonPath));
    assert.ok(existsSync(mdPath));

    const ho = report.cases.find((c) => c.id === "handoff-decision");
    assert.equal(ho.arms.snout.whatReachedModel.handoff.requiredDecisionInCheckpoint, true);
    assert.equal(ho.arms.snout.whatReachedModel.handoff.requiredDecisionInCompactPrompt, true);
    assert.ok(ho.arms.snout.whatReachedModel.handoff.tokensEst <= 450);

    const cross = report.cases.find((c) => c.id === "handoff-cross-model");
    assert.equal(cross.crossModel, true);
    assert.equal(cross.sourceAgent, agent);
    assert.equal(cross.targetAgent, agent === "claude" ? "codex" : "claude");
    assert.equal(cross.arms.plain.passed, false, "plain cross-model arm must fail without Snout handoff");
    assert.equal(cross.arms.snout.passed, true, "snout cross-model arm must pass with compact checkpoint");
    assert.equal(cross.arms.snout.whatReachedModel.handoff.requiredDecisionInCompactPrompt, true);
    assert.ok(cross.arms.snout.whatReachedModel.handoff.tokensEst <= 450);

    const bloated = report.cases.find((c) => c.id === "handoff-bloated-session");
    assert.equal(bloated.arms.plain.passed, true);
    assert.equal(bloated.arms.snout.passed, true);
    assert.equal(bloated.arms.snout.whatReachedModel.handoff.requiredDecisionInCompactPrompt, true);
    assert.ok(bloated.arms.snout.whatReachedModel.handoff.tokensEst <= 450);
    assert.ok(bloated.arms.snout.step2Tokens.total < bloated.arms.plain.step2Tokens.total, "bloated Step 2 checkpoint must cost fewer tokens than bloated native resume");

    const comb = report.cases.find((c) => c.id === "combined-coding");
    assert.equal(comb.agentChoosesTools, true);
    assert.equal(comb.arms.snout.whatReachedModel.handoff.requiredDecisionInCompactPrompt, true);

    const mcpSmall = report.cases.find((c) => c.id === "mcp-small");
    assert.equal(mcpSmall.arms.snout.whatReachedModel.mcpDelivered[0].trimmed, false);
    const mcpNoisy = report.cases.find((c) => c.id === "mcp-noisy");
    assert.equal(mcpNoisy.arms.snout.whatReachedModel.mcpDelivered[0].trimmed, true);
    assert.equal(mcpNoisy.arms.snout.whatReachedModel.mcpDelivered[1].deduplicated, true);

    const md = renderMarkdownReport(report);
    assert.ok(report.summary.plain.costUsd > 0 && report.summary.snout.costUsd > 0, "summary must include real API-equivalent USD");
    assert.ok(report.summary.plain.usdPerSuccessfulTask > 0 && report.summary.snout.usdPerSuccessfulTask > 0);
    assert.match(md, new RegExp(`# Snout Fast Benchmark Sprint — ${agent.toUpperCase()}`));
    assert.match(md, /Outcomes Before Savings/);
    assert.match(md, /USD \/ Successful Task/);
    assert.match(md, /What Reached the Model/);
  }
});
