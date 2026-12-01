// Phase 3 tests: full CPST/TPST economic accounting (failed attempts, reasoning tokens,
// orchestration overhead, counterfactual verdicts), CLI `snout economics`, and offline ablation harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareArms,
  entryCostUsd,
  entryTokens,
  readTrialLog,
  renderEconomicsReport,
  summarizeArm,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const ABLATION = fileURLToPath(new URL("../eval/ablation.mjs", import.meta.url));

test("economics.ts: includes failed attempts, reasoning tokens, and all overhead roles in CPST and TPST", () => {
  // Model claude-sonnet-5-5: input $2/M, cacheRead $0.10/M, cacheWrite5m $2.50/M, output $10/M
  const e = { role: "worker", model: "claude-sonnet-5-5", input: 100_000, cacheRead: 200_000, output: 10_000, reasoning: 5_000 };
  assert.equal(entryTokens(e), 315_000);
  // $0.20 (input) + $0.02 (cacheRead) + $0.15 (output + reasoning = 15k @ $10/M) = $0.37
  const c = entryCostUsd(e);
  assert.equal(c.unpriced, false);
  assert.ok(Math.abs(c.usd - 0.37) < 1e-9, `expected 0.37, got ${c.usd}`);

  const trials = [
    // Native: 2 tasks, both succeed at $0.40 each -> CPST $0.40
    { taskId: "t1", arm: "native", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.4, input: 10_000 }] },
    { taskId: "t2", arm: "native", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.4, input: 10_000 }] },

    // Failed retry arm: t1 fails once ($0.30) then succeeds ($0.30), t2 succeeds ($0.20) -> total $0.80 / 2 = $0.40 (failed spend NOT hidden!)
    { taskId: "t1", arm: "retry-arm", attempt: 1, verifiedSuccess: false, entries: [{ role: "worker", costUsd: 0.3, input: 8_000 }] },
    { taskId: "t1", arm: "retry-arm", attempt: 2, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.3, input: 8_000 }] },
    { taskId: "t2", arm: "retry-arm", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.2, input: 6_000 }] },

    // Bloated multi-model arm: worker is cheap ($0.10), but orchestrator+reviewer+infra overhead makes it $0.55 -> REGRESSED!
    {
      taskId: "t1", arm: "multi-model", attempt: 1, verifiedSuccess: true,
      entries: [
        { role: "orchestrator", costUsd: 0.2, input: 2_000 },
        { role: "worker", costUsd: 0.1, input: 4_000 },
        { role: "reviewer", costUsd: 0.2, input: 2_000 },
        { role: "infra", costUsd: 0.05 },
      ],
    },
    {
      taskId: "t2", arm: "multi-model", attempt: 1, verifiedSuccess: true,
      entries: [
        { role: "orchestrator", costUsd: 0.2, input: 2_000 },
        { role: "worker", costUsd: 0.1, input: 4_000 },
        { role: "reviewer", costUsd: 0.2, input: 2_000 },
        { role: "infra", costUsd: 0.05 },
      ],
    },

    // Truly improved arm: solves 2/2 at $0.25 each including retrieval/migration overhead -> IMPROVED
    { taskId: "t1", arm: "combined-snout", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.22, input: 5_000 }, { role: "retrieval", costUsd: 0.03, input: 500 }] },
    { taskId: "t2", arm: "combined-snout", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.22, input: 5_000 }, { role: "migration", costUsd: 0.03, input: 500 }] },

    // Zero-success arm: spends $0.10, solves 0/2 -> CPST is null (not $0!), verdict = failed
    { taskId: "t1", arm: "broken", attempt: 1, verifiedSuccess: false, entries: [{ role: "worker", costUsd: 0.05, input: 1_000 }] },
    { taskId: "t2", arm: "broken", attempt: 1, verifiedSuccess: false, entries: [{ role: "worker", costUsd: 0.05, input: 1_000 }] },
  ];

  const retrySummary = summarizeArm("retry-arm", trials.filter((t) => t.arm === "retry-arm"));
  assert.equal(retrySummary.verifiedSuccesses, 2);
  assert.equal(retrySummary.attempts, 3);
  assert.ok(Math.abs(retrySummary.totalCostUsd - 0.8) < 1e-9);
  assert.ok(Math.abs(retrySummary.cpstUsd - 0.4) < 1e-9);
  assert.ok(Math.abs(retrySummary.failedSpendShare - 0.375) < 1e-9);

  const comp = compareArms(trials, { baseline: "native" });
  const byName = Object.fromEntries(comp.arms.map((a) => [a.arm, a]));
  assert.equal(byName["native"].verdict, "baseline");
  assert.equal(byName["retry-arm"].verdict, "neutral");
  assert.equal(byName["multi-model"].verdict, "regressed", "overhead must cause regression verdict");
  assert.ok(byName["multi-model"].overheadShare > 0.8);
  assert.equal(byName["combined-snout"].verdict, "improved");
  assert.equal(byName["broken"].cpstUsd, null);
  assert.equal(byName["broken"].verdict, "failed");

  const report = renderEconomicsReport(comp);
  assert.match(report, /combined-snout/);
  assert.match(report, /improved/);
  assert.match(report, /regressed/);
});

test("CLI `snout economics` and `eval/ablation.mjs` run end-to-end cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-p3-"));
  try {
    const logFile = join(dir, "trials.jsonl");
    const rows = [
      { taskId: "t1", arm: "native", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.5, input: 20_000 }] },
      { taskId: "t1", arm: "combined-snout", attempt: 1, verifiedSuccess: true, entries: [{ role: "worker", costUsd: 0.2, input: 6_000 }] },
    ];
    writeFileSync(logFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.equal(readTrialLog(logFile).length, 2);

    const cliRun = spawnSync(process.execPath, [CLI, "economics", logFile], { encoding: "utf8", timeout: 15_000 });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    assert.match(cliRun.stdout, /combined-snout/);
    assert.match(cliRun.stdout, /-60\.0%/);

    // Offline ablation benchmark runs with --json and passes all invariants
    const abRun = spawnSync(process.execPath, [ABLATION, "--json"], { encoding: "utf8", timeout: 20_000 });
    assert.equal(abRun.status, 0, abRun.stderr);
    const data = JSON.parse(abRun.stdout);
    assert.equal(data.track1_retrieval["symbol-index"].solved, 2);
    assert.equal(data.track1_retrieval["evoi-engine"].solved, 2);
    assert.ok(data.track1_retrieval["symbol-index"].tokens < data.track1_retrieval.native.tokens * 0.25, "symbol index cuts retrieval tokens >75%");
    assert.equal(data.track2_silence.falsePremiseAbstained, 3);
    assert.equal(data.track2_silence.falsePremiseTokens, 0);
    assert.equal(data.track2_silence.noveltySkipped, true);
    assert.equal(data.track3_handoff.coding.driftDetected, true);
    assert.equal(data.track3_handoff.nonCoding.driftDetected, true);
    assert.equal(data.track3_handoff.branchScopedLeftOffRecovered, true);
    const combined = data.track4_modeled_economics.arms.find((a) => a.arm === "combined-snout");
    assert.equal(combined.verdict, "improved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
