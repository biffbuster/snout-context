#!/usr/bin/env node
/**
 * Provider-independent SNOUT ablation & economic benchmark harness.
 *
 * Runs completely offline (no Claude Code, no paid API calls required) to measure the
 * independent contribution of each SNOUT component across coding AND non-coding tasks:
 *   1. Code Retrieval & Context Selection: native vs existing-snout vs symbol-index vs evoi-engine
 *   2. Silence / False-Premise Abstention & Novelty Skipping
 *   3. Cross-Model Handoff & Live Drift Integrity (coding + non-coding runbook tasks)
 *   4. Counterfactual CPST / TPST Economic Accounting (offline modeled 8-turn cache replay,
 *      OR real recorded live trials when passed `--trials <path.jsonl>`).
 *
 * Usage:
 *   node eval/ablation.mjs
 *   node eval/ablation.mjs --json
 *   node eval/ablation.mjs --trials path/to/trials.jsonl [--baseline native] [--json]
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addObservation,
  buildMap,
  candidates,
  closeDocIndex,
  closeIndex,
  closeSymbolIndex,
  compareArms,
  estimateTokens,
  extractSymbolBlock,
  leftOff,
  loadLatestHandoff,
  localViewer,
  queryContext,
  readTrialLog,
  renderCodeSearch,
  renderContextPacket,
  renderDocSearch,
  renderEconomicsReport,
  renderHandoff,
  searchSymbols,
  storesFor,
  writeHandoff,
} from "../dist/lib.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const trialsFlag = args.indexOf("--trials");
const baselineFlag = args.indexOf("--baseline");

// Mode 1: Score an external real-run JSONL trial log (provider-independent: Antigravity, Codex, Claude, Ollama, etc.)
if (trialsFlag >= 0 && args[trialsFlag + 1]) {
  const file = args[trialsFlag + 1];
  const baseline = baselineFlag >= 0 ? args[baselineFlag + 1] : undefined;
  const trials = readTrialLog(file);
  const comp = compareArms(trials, baseline ? { baseline } : {});
  if (asJson) console.log(JSON.stringify(comp, null, 2));
  else console.log(renderEconomicsReport(comp));
  process.exit(0);
}

// Mode 2: Deterministic offline ablation benchmark across coding & non-coding fixtures.
function fillerLines(prefix, count) {
  return Array.from({ length: count }, (_, i) => `export function ${prefix}Helper${i}(n: number): number { return n + ${i}; }`).join("\n");
}

function buildCodingFixture() {
  const root = mkdtempSync(join(tmpdir(), "snout-ablation-"));
  const cfgDir = join(root, ".cfg");
  const snoutDir = join(root, ".snout");
  mkdirSync(join(root, "src/billing"), { recursive: true });
  mkdirSync(join(root, "src/auth"), { recursive: true });
  mkdirSync(join(root, "docs/runbooks"), { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(snoutDir, { recursive: true });

  // Realistic 220-line TS file where target function sits deep past line 160 (defeating blind 60-line head trim!)
  const billingFile = [
    "// Billing engine module",
    fillerLines("billing", 165),
    "",
    "export function calculateProration(planCents: number, daysUsed: number, periodDays: number): number {",
    "  if (periodDays <= 0) throw new Error('invalid billing period');",
    "  const clamped = Math.max(0, Math.min(daysUsed, periodDays));",
    "  return Math.round((planCents * clamped) / periodDays);",
    "}",
    "",
    fillerLines("billingTail", 40),
  ].join("\n") + "\n";

  const authFile = [
    "// Authentication verification module",
    fillerLines("auth", 140),
    "",
    "export function verifySessionJwt(token: string, secret: string): { sub: string; scope: string[] } {",
    "  if (!token || !secret) throw new Error('missing credentials');",
    "  const parts = token.split('.');",
    "  if (parts.length !== 3) throw new Error('malformed jwt');",
    "  return { sub: parts[0], scope: ['read'] };",
    "}",
    "",
    fillerLines("authTail", 35),
  ].join("\n") + "\n";

  // Non-coding operational runbook & SLA policy file
  const runbookFile = [
    "# Incident Escalation & Refund Policy Runbook",
    "",
    "## Tier 1 Triage",
    ...Array.from({ length: 244 }, (_, i) => `- Step ${i + 1}: Verify alert metadata and customer account status before escalating.`),
    "",
    "## Hard Compliance Constraints",
    "- Never issue refunds above $500 without Finance VP written sign-off.",
    "- Retain all audit log IDs for 365 days in immutable storage.",
    "- EU customer export requests must be fulfilled within 72 hours.",
  ].join("\n") + "\n";

  writeFileSync(join(root, "src/billing/prorate.ts"), billingFile);
  writeFileSync(join(root, "src/auth/jwt.ts"), authFile);
  writeFileSync(join(root, "docs/runbooks/incident-policy.md"), runbookFile);

  const stores = storesFor(root, snoutDir, cfgDir);
  const viewer = localViewer(root, stores.project);
  const user = viewer.principals.find((p) => p.startsWith("user:")) ?? "user:bench";
  addObservation(stores, user, {
    text: "Run `npm run test:billing` after changing src/billing/prorate.ts (full suite takes 9m).",
    kind: "command",
    scope: "private",
    tags: ["test"],
    source: { via: "user", files: ["src/billing/prorate.ts"] },
  });
  addObservation(stores, user, {
    text: "Never issue refunds above $500 without Finance VP written sign-off (docs/runbooks/incident-policy.md).",
    kind: "decision",
    scope: "private",
    tags: ["policy", "refunds"],
    source: { via: "user", files: ["docs/runbooks/incident-policy.md"] },
  });

  const ctx = { stores, snoutDir, projectDir: root, viewer, user, agent: "ablation" };
  return { root, cfgDir, snoutDir, stores, ctx, billingFile, authFile, runbookFile };
}

function tok(text, file = "x.ts") {
  return estimateTokens(Buffer.byteLength(text), file);
}

function runAblation() {
  const fx = buildCodingFixture();
  try {
    // -------------------------------------------------------------------------
    // Track 1: Code Retrieval Precision & Token Economy
    // -------------------------------------------------------------------------
    const retrievalTasks = [
      { id: "code-prorate", query: "calculateProration", file: "src/billing/prorate.ts", fullText: fx.billingFile, needle: "Math.round((planCents * clamped) / periodDays)" },
      { id: "code-jwt", query: "verifySessionJwt", file: "src/auth/jwt.ts", fullText: fx.authFile, needle: "if (parts.length !== 3) throw new Error('malformed jwt')" },
    ];

    const { map } = buildMap(fx.root);
    const track1 = {
      native: { solved: 0, total: retrievalTasks.length, tokens: 0 },
      "existing-snout": { solved: 0, total: retrievalTasks.length, tokens: 0 },
      "symbol-index": { solved: 0, total: retrievalTasks.length, tokens: 0 },
      "evoi-engine": { solved: 0, total: retrievalTasks.length, tokens: 0 },
    };

    for (const t of retrievalTasks) {
      // Native: reads whole file directly
      track1.native.tokens += tok(t.fullText, t.file);
      if (t.fullText.includes(t.needle)) track1.native.solved++;

      // Existing SNOUT (repo map candidate + blind 60-line head trim)
      const mapCands = candidates(map, t.query, 5);
      const head60 = t.fullText.split("\n").slice(0, 60).join("\n");
      track1["existing-snout"].tokens += tok(JSON.stringify(mapCands) + head60, t.file);
      if (head60.includes(t.needle)) track1["existing-snout"].solved++;

      // Symbol index only: exact syntax-aware block
      const symOut = renderCodeSearch(fx.root, t.query, { limit: 3, configDir: fx.cfgDir });
      track1["symbol-index"].tokens += tok(symOut, t.file);
      if (symOut.includes(t.needle)) track1["symbol-index"].solved++;

      // Unified EVOI context engine
      const pkt = queryContext(fx.ctx, { query: t.query, budgetTokens: 800 });
      const evoiOut = renderContextPacket(pkt);
      track1["evoi-engine"].tokens += tok(evoiOut, t.file);
      if (evoiOut.includes(t.needle)) track1["evoi-engine"].solved++;
    }

    const runbookPath = "docs/runbooks/incident-policy.md";
    const excerpt = renderDocSearch(fx.root, "Hard Compliance Constraints", { configDir: fx.cfgDir });
    const docPacket = queryContext(fx.ctx, { query: "Hard Compliance Constraints", scope: "docs", configDir: fx.cfgDir });
    const docs = {
      targetRecall: Number(excerpt.includes("Finance VP written sign-off") && renderContextPacket(docPacket).includes("Finance VP written sign-off")),
      wholeTokens: tok(fx.runbookFile, runbookPath),
      excerptTokens: tok(excerpt, runbookPath),
    };
    docs.reductionPct = 100 * (1 - docs.excerptTokens / docs.wholeTokens);
    if (docs.targetRecall !== 1 || docs.reductionPct <= 80) throw new Error("Track 1b failed document recall or reduction.");

    // -------------------------------------------------------------------------
    // Track 2: Silence / False-Premise Abstention & Novelty Skipping
    // -------------------------------------------------------------------------
    const falsePremiseQueries = [
      "quantum refrigerator bluetooth pairing",
      "kubernetes terraform helm chart ingress",
      "graphql federation apollo subgraph resolver",
    ];
    let abstainedCount = 0;
    let silenceTokens = 0;
    for (const q of falsePremiseQueries) {
      const pkt = queryContext(fx.ctx, { query: q });
      if (pkt.abstained) abstainedCount++;
      silenceTokens += tok(renderContextPacket(pkt), "x.md");
    }
    // Novelty test: file already read should drop symbol block and abstain cleanly
    const noveltyPkt = queryContext(fx.ctx, { query: "calculateProration", alreadyRead: ["src/billing/prorate.ts"], includeMemory: false });
    const noveltySkipped = noveltyPkt.abstained && noveltyPkt.dropped.some((d) => d.reason === "already-read");

    const track2 = {
      falsePremiseAbstained: abstainedCount,
      falsePremiseTotal: falsePremiseQueries.length,
      falsePremiseTokens: silenceTokens,
      noveltySkipped,
    };

    // -------------------------------------------------------------------------
    // Track 3: Cross-Model Handoff & Drift Integrity (Coding + Non-Coding)
    // -------------------------------------------------------------------------
    const codingHandoff = writeHandoff(fx.root, fx.snoutDir, {
      objective: "Fix proration rounding edge case in src/billing/prorate.ts without changing exported signature",
      sourceHarness: "antigravity",
      sourceModel: "gemini-4-neon",
      branch: "feat/proration",
      hardConstraints: ["Keep calculateProration(planCents, daysUsed, periodDays) exact signature", "Run npm run test:billing"],
      changedFiles: ["src/billing/prorate.ts"],
      testStatus: { command: "npm run test:billing", result: "14 passed, 1 failed", passed: false },
      openTasks: ["Clamp negative daysUsed", "Add leap-year test"],
      decisions: [{ text: "Use integer cents throughout", files: ["src/billing/prorate.ts"] }],
      triedAndFailed: ["Floating-point division caused 1-cent drift on 31-day months"],
    });

    const nonCodingHandoff = writeHandoff(fx.root, fx.snoutDir, {
      objective: "Prepare Q4 enterprise refund audit response following docs/runbooks/incident-policy.md",
      sourceHarness: "antigravity",
      sourceModel: "gemini-4-neon",
      branch: "ops/q4-refund-audit",
      hardConstraints: ["Never issue refunds above $500 without Finance VP written sign-off", "EU export requests within 72 hours"],
      changedFiles: ["docs/runbooks/incident-policy.md"],
      openTasks: ["Compile 365-day audit log IDs", "Send draft to Finance VP"],
      decisions: [{ text: "Flag 3 accounts over $500 for manual Finance sign-off", files: ["docs/runbooks/incident-policy.md"] }],
      triedAndFailed: ["Auto-approving enterprise credits violated Finance VP sign-off rule"],
    });

    // Simulate file drift on disk for BOTH coding and non-coding files before loading!
    writeFileSync(join(fx.root, "src/billing/prorate.ts"), fx.billingFile + "\n// drifted on disk\n");
    writeFileSync(join(fx.root, "docs/runbooks/incident-policy.md"), fx.runbookFile + "\n- Updated threshold note\n");

    const loadedCoding = loadLatestHandoff(fx.root, fx.snoutDir, { id: codingHandoff.id });
    const loadedNonCoding = loadLatestHandoff(fx.root, fx.snoutDir, { id: nonCodingHandoff.id });
    const renderedCoding = renderHandoff(loadedCoding.packet, loadedCoding.drift);
    const renderedNonCoding = renderHandoff(loadedNonCoding.packet, loadedNonCoding.drift);

    // Compare against raw transcript paste (~16 KB prose) & branch-scoped leftOff
    const rawTranscriptTokens = tok("User and assistant transcript turn. ".repeat(450), "x.md");
    const handoffCodingTokens = tok(renderedCoding, "x.md");
    const handoffNonCodingTokens = tok(renderedNonCoding, "x.md");

    // Verify branch-scoped leftOff recovery when another branch had a newer clean session
    const leftOffRecovered = leftOff(
      [
        { v: 1, session: "s-feat", agent: "codex", started: "2026-10-10T10:00:00Z", updated: "2026-10-10T10:30:00Z", branch: "feat/proration", task: "Fix proration rounding", changed: ["src/billing/prorate.ts"], open: ["Clamp negative daysUsed"], rules: [], commits: [] },
        { v: 1, session: "s-main", agent: "claude", started: "2026-10-10T11:00:00Z", updated: "2026-10-10T11:30:00Z", branch: "main", task: "Docs fix", changed: ["README.md"], rules: [], commits: [{ sha: "aaaaaaa", subject: "docs", ts: "2026-10-10T11:25:00Z" }], test: { command: "npm test", result: "10 passed" } },
      ],
      { now: Date.parse("2026-10-10T12:00:00Z"), dirty: new Set(), branch: "feat/proration" },
    );

    const track3 = {
      coding: {
        rawTranscriptTokens,
        handoffV2Tokens: handoffCodingTokens,
        constraintsRetained: renderedCoding.includes("exact signature") && renderedCoding.includes("npm run test:billing"),
        negativeKnowledgeRetained: renderedCoding.includes("1-cent drift"),
        driftDetected: loadedCoding.drift.driftedFiles.length === 1 && loadedCoding.drift.driftedDecisions.includes(0),
      },
      nonCoding: {
        rawTranscriptTokens,
        handoffV2Tokens: handoffNonCodingTokens,
        constraintsRetained: renderedNonCoding.includes("$500") && renderedNonCoding.includes("72 hours"),
        negativeKnowledgeRetained: renderedNonCoding.includes("violated Finance VP"),
        driftDetected: loadedNonCoding.drift.driftedFiles.length === 1 && loadedNonCoding.drift.driftedDecisions.includes(0),
      },
      branchScopedLeftOffRecovered: leftOffRecovered.includes("Fix proration rounding"),
    };

    // -------------------------------------------------------------------------
    // Track 4: Modeled 8-Turn CPST / TPST Ablation Accounting (using real PRICES)
    // Uses exact measured context/migration tokens from Tracks 1-3 replayed across
    // an 8-turn session (1 cache write + 7 cache reads) on claude-sonnet-5-5.
    // Explicitly labeled as OFFLINE MODELED — real live trials use `--trials`.
    // -------------------------------------------------------------------------
    const model = "claude-sonnet-5-5";
    const basePrompt = 3000;
    const baseOut = 600;
    const makeSessionEntry = (role, contextTok, turns = 8, m = model) => ({
      role,
      model: m,
      input: 1200,
      cacheWrite5m: basePrompt + contextTok,
      cacheRead: (turns - 1) * (basePrompt + contextTok),
      output: baseOut * turns,
    });

    const nativeCtx = Math.round(track1.native.tokens / 2);
    const existingCtx = Math.round(track1["existing-snout"].tokens / 2);
    const symCtx = Math.round(track1["symbol-index"].tokens / 2);
    const evoiCtx = Math.round(track1["evoi-engine"].tokens / 2);

    const modeledTrials = [
      // Native: solves coding & non-coding, but pays full whole-file + raw transcript migration tokens
      { taskId: "t1-code", arm: "native", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", nativeCtx)] },
      { taskId: "t2-handoff-code", arm: "native", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", nativeCtx + rawTranscriptTokens)] },
      { taskId: "t3-handoff-ops", arm: "native", attempt: 1, verifiedSuccess: true, domain: "noncoding", entries: [makeSessionEntry("worker", rawTranscriptTokens)] },

      // Existing SNOUT: blind 60-line head trim misses deep function -> requires retry (attempt 1 fails, attempt 2 reads whole file)
      { taskId: "t1-code", arm: "existing-snout", attempt: 1, verifiedSuccess: false, domain: "coding", entries: [makeSessionEntry("worker", existingCtx, 4)] },
      { taskId: "t1-code", arm: "existing-snout", attempt: 2, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", nativeCtx, 6)] },
      { taskId: "t2-handoff-code", arm: "existing-snout", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", existingCtx + tok(leftOffRecovered, "x.md"))] },
      { taskId: "t3-handoff-ops", arm: "existing-snout", attempt: 1, verifiedSuccess: true, domain: "noncoding", entries: [makeSessionEntry("worker", rawTranscriptTokens)] },

      // Symbol Index only
      { taskId: "t1-code", arm: "symbol-index", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", symCtx), { role: "retrieval", costUsd: 0 }] },
      { taskId: "t2-handoff-code", arm: "symbol-index", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", symCtx + rawTranscriptTokens)] },
      { taskId: "t3-handoff-ops", arm: "symbol-index", attempt: 1, verifiedSuccess: true, domain: "noncoding", entries: [makeSessionEntry("worker", rawTranscriptTokens)] },

      // Handoff v2 only
      { taskId: "t1-code", arm: "handoff-v2", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", nativeCtx)] },
      { taskId: "t2-handoff-code", arm: "handoff-v2", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", nativeCtx + handoffCodingTokens), { role: "migration", costUsd: 0 }] },
      { taskId: "t3-handoff-ops", arm: "handoff-v2", attempt: 1, verifiedSuccess: true, domain: "noncoding", entries: [makeSessionEntry("worker", handoffNonCodingTokens), { role: "migration", costUsd: 0 }] },

      // Combined SNOUT (symbol-index + EVOI silence gate + handoff-v2)
      { taskId: "t1-code", arm: "combined-snout", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", evoiCtx), { role: "retrieval", costUsd: 0 }] },
      { taskId: "t2-handoff-code", arm: "combined-snout", attempt: 1, verifiedSuccess: true, domain: "coding", entries: [makeSessionEntry("worker", evoiCtx + handoffCodingTokens), { role: "migration", costUsd: 0 }] },
      { taskId: "t3-handoff-ops", arm: "combined-snout", attempt: 1, verifiedSuccess: true, domain: "noncoding", entries: [makeSessionEntry("worker", handoffNonCodingTokens), { role: "migration", costUsd: 0 }] },

      // Multi-model orchestration (explicitly includes orchestrator + reviewer overhead!)
      {
        taskId: "t1-code", arm: "multi-model", attempt: 1, verifiedSuccess: true, domain: "coding",
        entries: [
          makeSessionEntry("orchestrator", 400, 1, "claude-haiku-5-5"),
          makeSessionEntry("worker", evoiCtx, 6, "gpt-6.1-sol"),
          makeSessionEntry("reviewer", evoiCtx, 1, "claude-haiku-5-5"),
        ],
      },
      {
        taskId: "t2-handoff-code", arm: "multi-model", attempt: 1, verifiedSuccess: true, domain: "coding",
        entries: [
          makeSessionEntry("orchestrator", 400, 1, "claude-haiku-5-5"),
          makeSessionEntry("worker", evoiCtx + handoffCodingTokens, 6, "gpt-6.1-sol"),
          makeSessionEntry("reviewer", handoffCodingTokens, 1, "claude-haiku-5-5"),
        ],
      },
      {
        taskId: "t3-handoff-ops", arm: "multi-model", attempt: 1, verifiedSuccess: true, domain: "noncoding",
        entries: [
          makeSessionEntry("orchestrator", 300, 1, "claude-haiku-5-5"),
          makeSessionEntry("worker", handoffNonCodingTokens, 6, "gpt-6.1-sol"),
          makeSessionEntry("reviewer", handoffNonCodingTokens, 1, "claude-haiku-5-5"),
        ],
      },
    ];

    const economics = compareArms(modeledTrials, { baseline: "native" });
    return {
      mode: "offline-ablation",
      measuredAt: new Date().toISOString().slice(0, 10),
      node: process.version,
      track1_retrieval: track1,
      track1b_document_retrieval: docs,
      track2_silence: track2,
      track3_handoff: track3,
      track4_modeled_economics: economics,
    };
  } finally {
    if (fx.stores.indexFile) closeIndex(fx.stores.indexFile);
    closeSymbolIndex(fx.root, fx.cfgDir);
    closeSymbolIndex(fx.root);
    closeDocIndex(fx.root, fx.cfgDir);
    closeDocIndex(fx.root);
    rmSync(fx.root, { recursive: true, force: true });
  }
}

const result = runAblation();
if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const t1 = result.track1_retrieval;
  const t2 = result.track2_silence;
  const t3 = result.track3_handoff;
  const pct = (a, b) => (b ? `${(((a - b) / b) * 100).toFixed(1)}%` : "n/a");

  console.log(`snout ablation eval — offline provider-independent suite (${result.measuredAt}, ${result.node})\n`);
  console.log("TRACK 1 — CODE RETRIEVAL & TOKEN ECONOMY (measured directly on 220-line multi-function fixtures)");
  console.log(`  native (whole files)      solved ${t1.native.solved}/${t1.native.total}  tokens ${t1.native.tokens}`);
  console.log(`  existing-snout (60L trim) solved ${t1["existing-snout"].solved}/${t1["existing-snout"].total}  tokens ${t1["existing-snout"].tokens}  (${pct(t1["existing-snout"].tokens, t1.native.tokens)} vs native — misses deep symbol)`);
  console.log(`  symbol-index (SQLite)     solved ${t1["symbol-index"].solved}/${t1["symbol-index"].total}  tokens ${t1["symbol-index"].tokens}  (${pct(t1["symbol-index"].tokens, t1.native.tokens)} vs native)`);
  console.log(`  evoi-engine (unified)     solved ${t1["evoi-engine"].solved}/${t1["evoi-engine"].total}  tokens ${t1["evoi-engine"].tokens}  (${pct(t1["evoi-engine"].tokens, t1.native.tokens)} vs native)\n`);
  const docs = result.track1b_document_retrieval;
  console.log("TRACK 1b — DOCUMENT SECTION RETRIEVAL");
  console.log(`  target recall ${docs.targetRecall}/1; ${docs.excerptTokens} vs ${docs.wholeTokens} estimated tokens (${docs.reductionPct.toFixed(1)}% reduction)\n`);

  console.log("TRACK 2 — SILENCE GATE & NOVELTY SKIPPING");
  console.log(`  false-premise abstention  ${t2.falsePremiseAbstained}/${t2.falsePremiseTotal} abstained (${t2.falsePremiseTokens} wasted tokens)`);
  console.log(`  already-read novelty skip ${t2.noveltySkipped ? "PASS (0 repeated tokens)" : "FAIL"}\n`);

  console.log("TRACK 3 — CROSS-MODEL HANDOFF v2 & LIVE SHA-256 DRIFT (coding + non-coding runbook)");
  console.log(`  coding handoff            ${t3.coding.handoffV2Tokens} tok vs ${t3.coding.rawTranscriptTokens} raw (${pct(t3.coding.handoffV2Tokens, t3.coding.rawTranscriptTokens)}) · constraints=${t3.coding.constraintsRetained} · negKnow=${t3.coding.negativeKnowledgeRetained} · drift=${t3.coding.driftDetected}`);
  console.log(`  non-coding runbook        ${t3.nonCoding.handoffV2Tokens} tok vs ${t3.nonCoding.rawTranscriptTokens} raw (${pct(t3.nonCoding.handoffV2Tokens, t3.nonCoding.rawTranscriptTokens)}) · constraints=${t3.nonCoding.constraintsRetained} · negKnow=${t3.nonCoding.negativeKnowledgeRetained} · drift=${t3.nonCoding.driftDetected}`);
  console.log(`  branch-scoped leftOff     ${t3.branchScopedLeftOffRecovered ? "PASS" : "FAIL"}\n`);

  console.log("TRACK 4 — MODELED 8-TURN CPST/TPST ACCOUNTING (offline replay of measured tokens; use --trials <file.jsonl> for live runs)");
  console.log(renderEconomicsReport(result.track4_modeled_economics));
}
