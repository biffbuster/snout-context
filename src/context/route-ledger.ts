/** Compact local process receipts. Prompts and child output never enter this ledger. */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { projectHarness, type ProjectHarness } from "../agents/init.js";
import { rotateIfLarge } from "../ledger/store.js";
import { scrub } from "../memory/history.js";
import { containedPath } from "../util/project-file.js";
import { safeText } from "../util/safe.js";
import { tailLines } from "../util/tail.js";
import type { ModelTier, TaskShape } from "./route.js";

export const TASK_SHAPES: readonly TaskShape[] = ["lookup", "quick-edit", "refactor", "deep-debug", "architecture", "audit-review", "research", "bulk-scan", "general"];
export const MODEL_TIERS: readonly ModelTier[] = ["fast", "balanced", "deep"];
export interface RouteOutcome {
  v: 1;
  ts: string;
  shape: TaskShape;
  tier: ModelTier;
  harness: ProjectHarness;
  model?: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  promptTokensEst: number;
}
export interface ShapeOutcomeSummary {
  attempts: number;
  passes: number;
  failures: number;
  recentFailures: number;
  recommendedFloor?: ModelTier;
}
export type RouteOutcomeSummary = Partial<Record<TaskShape, ShapeOutcomeSummary>>;

function outcomePath(projectDir: string, snoutDir: string): string {
  containedPath(projectDir, snoutDir);
  return containedPath(snoutDir, join(snoutDir, "route-outcomes.jsonl"));
}

function normalise(raw: unknown): RouteOutcome | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as RouteOutcome;
  if (r.v !== 1 || typeof r.ts !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(r.ts) || r.ts.length > 32 || !Number.isFinite(Date.parse(r.ts)) ||
      !TASK_SHAPES.includes(r.shape) || !MODEL_TIERS.includes(r.tier) || typeof r.harness !== "string" || projectHarness(r.harness) !== r.harness ||
      !Number.isSafeInteger(r.exitCode) || r.exitCode < 0 || typeof r.passed !== "boolean" || r.passed !== (r.exitCode === 0) ||
      !Number.isFinite(r.durationMs) || r.durationMs < 0 || !Number.isSafeInteger(r.promptTokensEst) || r.promptTokensEst < 0 ||
      (r.model !== undefined && typeof r.model !== "string")) return null;
  const model = r.model === undefined ? undefined : safeText(scrub(r.model), 80);
  // Pick fields explicitly: callers cannot accidentally persist a prompt or arbitrary metadata.
  return { v: 1, ts: r.ts, shape: r.shape, tier: r.tier, harness: r.harness, ...(model ? { model } : {}),
    exitCode: r.exitCode, passed: r.passed, durationMs: Math.round(r.durationMs), promptTokensEst: r.promptTokensEst };
}

export function recordRouteOutcome(projectDir: string, snoutDir: string, row: RouteOutcome): void {
  outcomePath(projectDir, snoutDir);
  const clean = normalise(row);
  if (!clean) throw new Error("Invalid route outcome.");
  mkdirSync(snoutDir, { recursive: true });
  const file = outcomePath(projectDir, snoutDir);
  appendFileSync(file, JSON.stringify(clean) + "\n");
  rotateIfLarge(outcomePath(projectDir, snoutDir));
}

/** Bounded tail, in append order. Absent, inaccessible and malformed ledgers cost no writes. */
export function readRouteOutcomes(projectDir: string, snoutDir: string, limit = 200): RouteOutcome[] {
  if (!Number.isFinite(limit) || Math.floor(limit) < 1) return [];
  try {
    const lines = tailLines(outcomePath(projectDir, snoutDir), Math.min(5_000, Math.floor(limit)));
    return lines.flatMap((line) => {
      if (line.length > 4_096) return [];
      try { const row = normalise(JSON.parse(line)); return row ? [row] : []; } catch { return []; }
    });
  } catch { return []; }
}

/** Two consecutive passes reset earlier failures at that tier; later failures can escalate again. */
function unrecovered(recent: readonly RouteOutcome[], tier: ModelTier): number {
  let failures = 0, passes = 0;
  for (const row of recent.filter((r) => r.tier === tier).reverse()) {
    passes = row.passed ? passes + 1 : 0;
    if (passes >= 2) break;
    if (!row.passed) failures++;
  }
  return failures;
}

export function calibrateTier(shape: TaskShape, baseTier: ModelTier, outcomes: readonly RouteOutcome[]): { tier: ModelTier; calibrated: boolean; calibrationReason?: string } {
  const recent = outcomes.filter((r) => r.shape === shape).slice(-10);
  let tier = baseTier;
  const reasons: string[] = [];
  for (const current of MODEL_TIERS.slice(0, -1)) {
    const failures = unrecovered(recent, current);
    if (failures < 2 || MODEL_TIERS.indexOf(current) < MODEL_TIERS.indexOf(baseTier)) continue;
    tier = current === "fast" ? "balanced" : "deep";
    reasons.push(`Escalated from ${current} after ${failures} recent failures on ${shape} tasks.`);
  }
  return { tier, calibrated: tier !== baseTier, ...(reasons.length ? { calibrationReason: reasons.join(" ") } : {}) };
}

export function summarizeRouteOutcomes(outcomes: readonly RouteOutcome[]): RouteOutcomeSummary {
  const summary: RouteOutcomeSummary = {};
  for (const shape of TASK_SHAPES) {
    const rows = outcomes.filter((r) => r.shape === shape);
    if (!rows.length) continue;
    const passes = rows.filter((r) => r.passed).length;
    const floor = calibrateTier(shape, "fast", rows);
    summary[shape] = { attempts: rows.length, passes, failures: rows.length - passes,
      recentFailures: rows.slice(-10).filter((r) => !r.passed).length,
      ...(floor.calibrated ? { recommendedFloor: floor.tier } : {}) };
  }
  return summary;
}
