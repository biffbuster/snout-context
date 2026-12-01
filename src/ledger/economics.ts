/**
 * Full economic accounting for SNOUT experiments and multi-model orchestration.
 *
 * Primary metric:
 *   CPST (Cost per Successful Task) = Total expenditure across ALL attempts / Independently verified successful tasks
 * Secondary metric:
 *   TPST (Tokens per Successful Task) = Total model tokens across ALL attempts / Independently verified successful tasks
 *
 * Accounts for orchestrator, worker, reviewer, verifier, retrieval/compression, context migration,
 * failed attempts/retries, cached/uncached input, output, billed reasoning tokens, and infrastructure.
 * Never hides failed attempts or excludes orchestration overhead.
 */
import { readFileSync } from "node:fs";
import { costOf } from "../spend/prices.js";
import { fmtTokens } from "./tokens.js";

export type CostRole =
  | "orchestrator"
  | "worker"
  | "reviewer"
  | "verifier"
  | "retrieval"
  | "migration"
  | "infra";

export type AblationArm =
  | "native"
  | "existing-snout"
  | "symbol-index"
  | "evoi-engine"
  | "shared-memory"
  | "handoff-v2"
  | "combined-snout"
  | "multi-model"
  | (string & {});

export interface CostEntry {
  role: CostRole;
  model?: string;
  input?: number;
  cacheRead?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  output?: number;
  /** Billed reasoning/thinking tokens (billed at output rate when computed from model pricing). */
  reasoning?: number;
  /** Explicit USD cost override (for infra costs, fixed fees, or invoice-exact numbers). */
  costUsd?: number;
  fast?: boolean;
}

export interface TrialRecord {
  taskId: string;
  arm: AblationArm;
  attempt: number;
  repeat?: number;
  verifiedSuccess: boolean;
  domain?: "coding" | "noncoding" | string;
  harness?: string;
  durationMs?: number;
  entries: CostEntry[];
}

export interface ArmEconomics {
  arm: string;
  runs: number;
  attempts: number;
  verifiedSuccesses: number;
  successRate: number;
  totalCostUsd: number;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** Cost per verified successful task, or null when verifiedSuccesses === 0. */
  cpstUsd: number | null;
  /** Tokens per verified successful task, or null when verifiedSuccesses === 0. */
  tpst: number | null;
  costByRole: Record<CostRole, number>;
  overheadShare: number;
  failedSpendShare: number;
  unpricedEntries: number;
}

export interface ArmComparison extends ArmEconomics {
  verdict: "baseline" | "improved" | "regressed" | "neutral" | "failed";
  cpstDeltaUsd: number | null;
  cpstDeltaPct: number | null;
  tpstDeltaPct: number | null;
  successRateDelta: number | null;
}

export interface EconomicsComparison {
  baseline: string;
  arms: ArmComparison[];
}

const ALL_ROLES: CostRole[] = ["orchestrator", "worker", "reviewer", "verifier", "retrieval", "migration", "infra"];
const OVERHEAD_ROLES = new Set<CostRole>(["orchestrator", "reviewer", "verifier", "retrieval", "migration", "infra"]);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Total tokens consumed by one cost entry (input + cache reads/writes + output + reasoning). */
export function entryTokens(e: CostEntry): number {
  return num(e.input) + num(e.cacheRead) + num(e.cacheWrite5m) + num(e.cacheWrite1h) + num(e.output) + num(e.reasoning);
}

/** Exact USD cost of one entry. Uses explicit costUsd when set, else SNOUT's model pricing table. */
export function entryCostUsd(e: CostEntry, configDir?: string): { usd: number; unpriced: boolean } {
  if (typeof e.costUsd === "number" && Number.isFinite(e.costUsd) && e.costUsd >= 0) {
    return { usd: e.costUsd, unpriced: false };
  }
  if (!e.model) return { usd: 0, unpriced: entryTokens(e) > 0 };
  const usd = costOf(
    e.model,
    {
      input: num(e.input),
      cacheWrite5m: num(e.cacheWrite5m),
      cacheWrite1h: num(e.cacheWrite1h),
      cacheRead: num(e.cacheRead),
      output: num(e.output) + num(e.reasoning),
      ...(e.fast ? { fast: true } : {}),
    },
    configDir,
  );
  if (usd === null) return { usd: 0, unpriced: entryTokens(e) > 0 };
  return { usd, unpriced: false };
}

/** Aggregates full CPST/TPST economics for a single arm across all attempts (including failures). */
export function summarizeArm(arm: string, trials: TrialRecord[], configDir?: string): ArmEconomics {
  const costByRole = Object.fromEntries(ALL_ROLES.map((r) => [r, 0])) as Record<CostRole, number>;
  const runKeys = new Set<string>();
  const solvedRunKeys = new Set<string>();
  let totalCostUsd = 0;
  let failedCostUsd = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let unpricedEntries = 0;

  for (const t of trials) {
    const rk = `${t.taskId}#${t.repeat ?? 1}`;
    runKeys.add(rk);
    if (t.verifiedSuccess) solvedRunKeys.add(rk);

    let attemptCost = 0;
    for (const e of t.entries) {
      const role: CostRole = ALL_ROLES.includes(e.role) ? e.role : "worker";
      const { usd, unpriced } = entryCostUsd(e, configDir);
      if (unpriced) unpricedEntries++;
      attemptCost += usd;
      costByRole[role] += usd;
      inputTokens += num(e.input);
      cacheReadTokens += num(e.cacheRead);
      cacheWriteTokens += num(e.cacheWrite5m) + num(e.cacheWrite1h);
      outputTokens += num(e.output);
      reasoningTokens += num(e.reasoning);
      totalTokens += entryTokens(e);
    }
    totalCostUsd += attemptCost;
    if (!t.verifiedSuccess) failedCostUsd += attemptCost;
  }

  const runs = runKeys.size;
  const verifiedSuccesses = solvedRunKeys.size;
  const overheadCost = ALL_ROLES.filter((r) => OVERHEAD_ROLES.has(r)).reduce((s, r) => s + costByRole[r], 0);

  return {
    arm,
    runs,
    attempts: trials.length,
    verifiedSuccesses,
    successRate: runs > 0 ? verifiedSuccesses / runs : 0,
    totalCostUsd,
    totalTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    cpstUsd: verifiedSuccesses > 0 ? totalCostUsd / verifiedSuccesses : null,
    tpst: verifiedSuccesses > 0 ? totalTokens / verifiedSuccesses : null,
    costByRole,
    overheadShare: totalCostUsd > 0 ? overheadCost / totalCostUsd : 0,
    failedSpendShare: totalCostUsd > 0 ? failedCostUsd / totalCostUsd : 0,
    unpricedEntries,
  };
}

/** Compares all arms in a trial set against a baseline arm (default "native"). */
export function compareArms(trials: TrialRecord[], opts: { baseline?: string; configDir?: string } = {}): EconomicsComparison {
  const byArm = new Map<string, TrialRecord[]>();
  for (const t of trials) {
    const list = byArm.get(t.arm);
    if (list) list.push(t);
    else byArm.set(t.arm, [t]);
  }

  const baselineName = opts.baseline ?? (byArm.has("native") ? "native" : [...byArm.keys()][0] ?? "native");
  const raw = [...byArm.entries()].map(([arm, rows]) => summarizeArm(arm, rows, opts.configDir));
  const base = raw.find((a) => a.arm === baselineName);

  const arms: ArmComparison[] = raw.map((a) => {
    if (a.arm === baselineName) {
      return {
        ...a,
        verdict: a.verifiedSuccesses === 0 ? "failed" : "baseline",
        cpstDeltaUsd: 0,
        cpstDeltaPct: 0,
        tpstDeltaPct: 0,
        successRateDelta: 0,
      };
    }
    const successRateDelta = base ? a.successRate - base.successRate : null;
    const cpstDeltaUsd = base && base.cpstUsd !== null && a.cpstUsd !== null ? a.cpstUsd - base.cpstUsd : null;
    const cpstDeltaPct = base && base.cpstUsd && a.cpstUsd !== null ? ((a.cpstUsd - base.cpstUsd) / base.cpstUsd) * 100 : null;
    const tpstDeltaPct = base && base.tpst && a.tpst !== null ? ((a.tpst - base.tpst) / base.tpst) * 100 : null;

    let verdict: ArmComparison["verdict"] = "neutral";
    if (a.verifiedSuccesses === 0) {
      verdict = "failed";
    } else if (base) {
      const qualityDropped = a.successRate < base.successRate - 1e-6;
      const qualityGained = a.successRate > base.successRate + 1e-6;
      const cheaper = cpstDeltaPct !== null && cpstDeltaPct <= -2;
      const costlier = cpstDeltaPct !== null && cpstDeltaPct >= 2;
      if (qualityDropped) verdict = "regressed";
      else if (cheaper || (qualityGained && !costlier)) verdict = "improved";
      else if (costlier) verdict = "regressed";
    }

    return { ...a, verdict, cpstDeltaUsd, cpstDeltaPct, tpstDeltaPct, successRateDelta };
  });

  // Put baseline first, then lowest CPST first (failed arms last).
  arms.sort((a, b) => {
    if (a.arm === baselineName) return -1;
    if (b.arm === baselineName) return 1;
    if (a.cpstUsd === null && b.cpstUsd === null) return a.arm.localeCompare(b.arm);
    if (a.cpstUsd === null) return 1;
    if (b.cpstUsd === null) return -1;
    return a.cpstUsd - b.cpstUsd;
  });

  return { baseline: baselineName, arms };
}

/** Reads newline-delimited JSON TrialRecords from disk (skipping blank/corrupt lines). */
export function readTrialLog(filePath: string): TrialRecord[] {
  const raw = readFileSync(filePath, "utf8");
  const out: TrialRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as TrialRecord;
      if (parsed && typeof parsed.taskId === "string" && typeof parsed.arm === "string" && Array.isArray(parsed.entries)) {
        out.push(parsed);
      }
    } catch {
      /* skip malformed row */
    }
  }
  return out;
}

/** Renders a concise, honest CPST/TPST comparison table. */
export function renderEconomicsReport(comp: EconomicsComparison): string {
  if (!comp.arms.length) return "No benchmark trials to report.";
  const usd = (v: number | null) => (v === null ? "n/a" : `$${v.toFixed(4)}`);
  const pct = (v: number | null) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`);
  const pad = (s: string, n: number, left = false) => (left ? s.padEnd(n) : s.padStart(n));

  const lines = [
    `SNOUT Economic Accounting (baseline: ${comp.baseline})`,
    "CPST = Total Spend across ALL attempts (incl. failures & overhead) / Verified Successes",
    "",
    `${pad("ARM", 18, true)}${pad("SOLVED", 10)}${pad("SPEND", 11)}${pad("CPST", 11)}${pad("ΔCPST", 9)}${pad("TPST", 10)}${pad("OVERHEAD", 10)}${pad("VERDICT", 11)}`,
    "-".repeat(90),
  ];

  for (const a of comp.arms) {
    lines.push(
      `${pad(a.arm.slice(0, 17), 18, true)}` +
      `${pad(`${a.verifiedSuccesses}/${a.runs}`, 10)}` +
      `${pad(usd(a.totalCostUsd), 11)}` +
      `${pad(usd(a.cpstUsd), 11)}` +
      `${pad(a.arm === comp.baseline ? "base" : pct(a.cpstDeltaPct), 9)}` +
      `${pad(a.tpst === null ? "n/a" : fmtTokens(Math.round(a.tpst)), 10)}` +
      `${pad(`${Math.round(a.overheadShare * 100)}%`, 10)}` +
      `${pad(a.verdict, 11)}`,
    );
  }

  const unpriced = comp.arms.reduce((s, a) => s + a.unpricedEntries, 0);
  if (unpriced > 0) {
    lines.push("", `Note: ${unpriced} cost entr${unpriced === 1 ? "y had" : "ies had"} an unpriced/local model (counted as $0.00; tokens still included in TPST).`);
  }
  return lines.join("\n");
}
