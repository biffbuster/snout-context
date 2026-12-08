/** Optional synchronous intelligence hooks. The default provider performs no inference or I/O. */
import { projectHarness } from "../agents/init.js";
import { scrub } from "../memory/history.js";
import { safeText } from "../util/safe.js";
import { MODEL_TIERS, TASK_SHAPES, type RouteOutcomeSummary } from "./route-ledger.js";
import type { RouteInput, TaskRoute } from "./route.js";

export interface AmbiguousGateInput {
  relPath: string;
  bytes: number;
  ext: string;
  preview: string;
  tier0Rule?: string;
}
export interface AmbiguousGateDecision { action: "allow" | "trim"; confidence: number; reason: string }
export interface MemoryCandidate { readonly id: string; readonly text?: string; readonly score?: number }
export type SystemOneRouteInput = RouteInput & { outcomes?: RouteOutcomeSummary };
export interface SystemOneProvider {
  name: string;
  gateAmbiguous?(input: AmbiguousGateInput): AmbiguousGateDecision | null;
  rerankMemory?(query: string, candidates: readonly MemoryCandidate[]): readonly { id: string; score: number }[] | null;
  routeTask?(input: SystemOneRouteInput): TaskRoute | null;
}

export const localSystemOneProvider: SystemOneProvider = Object.freeze({ name: "local" });
let activeProvider = localSystemOneProvider;
export function setSystemOneProvider(provider?: SystemOneProvider | null): void { activeProvider = provider ?? localSystemOneProvider; }
export function getSystemOneProvider(): SystemOneProvider { return activeProvider; }
const clean = (s: string, max: number) => safeText(scrub(s), max);

export function applySystemOneGate(provider: SystemOneProvider | null | undefined, input: AmbiguousGateInput, minConfidence = 0.85): AmbiguousGateDecision {
  const allow: AmbiguousGateDecision = { action: "allow", confidence: 0, reason: "Keep the deterministic read." };
  if (input.tier0Rule === "source") return allow;
  try {
    const decision = provider?.gateAmbiguous?.({ ...input, relPath: clean(input.relPath, 240), preview: clean(input.preview, 2_048) });
    if (!decision || typeof decision !== "object" || Array.isArray(decision) || (decision.action !== "allow" && decision.action !== "trim") ||
        typeof decision.confidence !== "number" || !Number.isFinite(decision.confidence) || decision.confidence > 1 ||
        decision.confidence < Math.max(0.85, minConfidence) || !Number.isFinite(minConfidence) ||
        typeof decision.reason !== "string" || !decision.reason.trim()) return allow;
    const reason = clean(decision.reason, 240);
    return reason.trim() ? { action: decision.action, confidence: decision.confidence, reason } : allow;
  } catch { return allow; }
}

export function applySystemOneRerank<T extends MemoryCandidate>(provider: SystemOneProvider | null | undefined, query: string, candidates: readonly T[]): readonly T[] {
  try {
    // Give plugins copies: an error must preserve the exact input order and objects.
    const ranked = provider?.rerankMemory?.(clean(query, 16_384), candidates.map(({ id, text, score }) => ({ id, ...(text === undefined ? {} : { text: clean(text, 4_096) }), score })));
    if (!Array.isArray(ranked)) return candidates;
    const known = new Map(candidates.map((c) => [c.id, c]));
    const seen = new Set<string>();
    const valid = ranked.filter((r) => {
      if (!r || typeof r.id !== "string" || !known.has(r.id) || seen.has(r.id) || typeof r.score !== "number" || !Number.isFinite(r.score)) return false;
      seen.add(r.id); return true;
    }).sort((a, b) => b.score - a.score);
    return [...valid.map((r) => known.get(r.id)!), ...candidates.filter((c) => !seen.has(c.id))];
  } catch { return candidates; }
}

function validRoute(r: TaskRoute, input: RouteInput): boolean {
  const text = (s: unknown, max: number) => typeof s === "string" && s.length <= max && !!clean(s, max).trim();
  const risk = (s: unknown) => s === "low" || s === "medium" || s === "high";
  return !!r && typeof r === "object" && !Array.isArray(r) && TASK_SHAPES.includes(r.shape) && MODEL_TIERS.includes(r.tier) &&
    !!r.profile && typeof r.profile === "object" && !Array.isArray(r.profile) &&
    (r.profile.harness === null || (typeof r.profile.harness === "string" && projectHarness(r.profile.harness) === r.profile.harness &&
      (!input.available?.length || input.available.includes(r.profile.harness)))) && text(r.profile.model, 80) &&
    text(r.rationale, 1_024) && typeof r.handoffRecommended === "boolean" && risk(r.contextRisk) && text(r.compactionHint, 1_024) &&
    (r.estimatedTierCost === undefined || risk(r.estimatedTierCost)) && (r.savingsNote === undefined || text(r.savingsNote, 1_024)) &&
    (r.calibrated === undefined || typeof r.calibrated === "boolean") && (r.calibrationReason === undefined || text(r.calibrationReason, 1_024));
}

export function applySystemOneRoute(provider: SystemOneProvider | null | undefined, input: SystemOneRouteInput, fallback: (input: SystemOneRouteInput) => TaskRoute): TaskRoute {
  try {
    const route = provider?.routeTask?.({ ...input, available: input.available && [...input.available],
      profiles: input.profiles && structuredClone(input.profiles), outcomes: input.outcomes && structuredClone(input.outcomes) });
    if (route && validRoute(route, input)) return { shape: route.shape, tier: route.tier,
      profile: { harness: route.profile.harness, model: clean(route.profile.model, 80) }, rationale: clean(route.rationale, 1_024),
      handoffRecommended: route.handoffRecommended, contextRisk: route.contextRisk, compactionHint: clean(route.compactionHint, 1_024),
      ...(route.estimatedTierCost ? { estimatedTierCost: route.estimatedTierCost } : {}),
      ...(route.savingsNote ? { savingsNote: clean(route.savingsNote, 1_024) } : {}),
      ...(route.calibrated === undefined ? {} : { calibrated: route.calibrated }),
      ...(route.calibrationReason ? { calibrationReason: clean(route.calibrationReason, 1_024) } : {}) };
  } catch { /* An optional provider cannot prevent local routing. */ }
  return fallback(input);
}
