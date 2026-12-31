import { join } from "node:path";
import { detectHarnesses, projectHarness, type ProjectHarness } from "../agents/init.js";
import { safeText } from "../util/safe.js";
import { scrub } from "../memory/history.js";
import { calibrateTier, readRouteOutcomes } from "./route-ledger.js";

export type TaskShape = "lookup" | "quick-edit" | "refactor" | "deep-debug" | "architecture" | "audit-review" | "research" | "bulk-scan" | "general";
export type ModelTier = "fast" | "balanced" | "deep";
export type ModelProfiles = Partial<Record<ProjectHarness, Partial<Record<ModelTier, string>>>>;
export interface RouteInput {
  task: string;
  from?: ProjectHarness;
  available?: readonly ProjectHarness[];
  profiles?: ModelProfiles;
}
export interface TaskRoute {
  shape: TaskShape;
  tier: ModelTier;
  profile: { harness: ProjectHarness | null; model: string };
  rationale: string;
  handoffRecommended: boolean;
  contextRisk: "low" | "medium" | "high";
  compactionHint: string;
  /** Optional for compatibility with existing custom RouteProvider implementations. Built-in routes always include it. */
  estimatedTierCost?: "low" | "medium" | "high";
  savingsNote?: string;
  calibrated?: boolean;
  calibrationReason?: string;
}
export interface RouteProvider {
  route(input: RouteInput): TaskRoute;
}

// "Inventory" names a domain as well as an action. Only count a request to inventory
// something or to produce an inventory, never a mention such as src/inventory/stock.ts.
const SCAN = /\b(?:bulk scan|inventory of|enumerate|catalog|list all|scan (?:the |every |all )?(?:repo\w*|files?|worktree\w*))\b|(?:^\s*|\b(?:please|you|then)\s+)inventory(?=\s|$)/i;
// "List all refactoring candidates" is discovery. "List all, then refactor" is an edit.
const REFACTOR_ACTION = /(?:^\s*|[\n,;:][ \t]*|(?:[.!?]|\b(?:and|then|please|you))\s+)(?:(?:perform|do) (?:a )?)?(?:cross[- ]service |multi[- ]file )?(?:refactor|migrate|extract|restructure|rename across)\b/i;
const RULES: { shape: TaskShape; tier: ModelTier; match: RegExp; rationale: string }[] = [
  { shape: "architecture", tier: "deep", match: /\b(?:architect\w*|system design|design (?:the|a|an) (?:service|system|schema|api)|design proposal)\b/i, rationale: "System design needs trade-off and interface reasoning." },
  { shape: "deep-debug", tier: "deep", match: /\b(?:root cause|debug\w*|race condition|deadlock|flaky|regression|intermittent|memory leak|crash\w*)\b/i, rationale: "Diagnosis needs evidence and verification across failure paths." },
  { shape: "audit-review", tier: "balanced", match: /\b(?:audit|review|code review|risk assessment)\b/i, rationale: "A review needs evidence, coverage and prioritization." },
  { shape: "bulk-scan", tier: "fast", match: SCAN, rationale: "Broad discovery is mostly local search and filtering." },
  { shape: "refactor", tier: "balanced", match: /\b(?:refactor\w*|migrate|extract|restructure|rename across)\b/i, rationale: "A structural edit needs compatibility and regression checks." },
  { shape: "research", tier: "balanced", match: /\b(?:research|compare|investigate options|survey|trade[- ]offs)\b/i, rationale: "Research needs focused evidence and comparison." },
  { shape: "quick-edit", tier: "fast", match: /\b(?:typo|quick edit|one[- ]line|small edit|formatting|copy edit|rename|bump version)\b/i, rationale: "A narrow edit has few dependencies and a small verification surface." },
  { shape: "lookup", tier: "fast", match: /\b(?:what (?:is|are) (?:the|this)|how (?:many|long|much)\b|find the (?:line|value|definition)|check (?:the )?config\w*|read [^\s]+ and (?:report|check|tell|return)|where is .+ defined|look up)\b/i, rationale: "A single fact needs a bounded documentation, configuration or code lookup." },
];
const PREFER: Record<ModelTier, ProjectHarness[]> = {
  fast: ["codex", "claude", "gemini", "antigravity", "cursor", "vscode"],
  balanced: ["claude", "codex", "gemini", "antigravity", "cursor", "vscode"],
  deep: ["claude", "codex", "antigravity", "gemini", "cursor", "vscode"],
};

export function routeTask(input: RouteInput, provider?: RouteProvider): TaskRoute {
  if (!input.task.trim()) throw new Error("Task is required.");
  const bounded = { ...input, task: input.task.slice(0, 16_384) };
  return provider ? provider.route(bounded) : localRoute(bounded);
}

function localRoute({ task, from, available = [], profiles }: RouteInput, floor?: ModelTier): TaskRoute {
  const rawMatch = RULES.find(rule => rule.match.test(task) &&
    !(rule.shape === "bulk-scan" && REFACTOR_ACTION.test(task)));
  const match = rawMatch?.shape === "lookup" && /\b(?:fix|implement|patch|rewrite|redesign|modify|update|change|add|remove|delete)\b/i.test(task) ? undefined : rawMatch;
  const shape = match?.shape ?? "general";
  const longRefactor = shape === "refactor" && /\b(?:multi[- ]file|across (?:files|services|packages)|cross[- ]service|long[- ]horizon|multiple (?:files|services|packages)|monorepo)\b/i.test(task);
  const handoffDrift = /\bhandoff\b/i.test(task) && /\bdrift\w*\b/i.test(task);
  const tier = floor ?? (longRefactor || handoffDrift ? "deep" : match?.tier ?? "balanced");
  const modelFor = (agent: ProjectHarness) => {
    const model = profiles?.[agent]?.[tier];
    return typeof model === "string" && model.trim() ? safeText(scrub(model.trim()), 80) : undefined;
  };
  const configured = PREFER[tier].filter((agent) => !!modelFor(agent));
  const candidates = available.length ? available : configured;
  const chosen = candidates.length === 1 ? candidates[0] : candidates.length
    ? [...configured, ...(from ? [from] : []), ...PREFER[tier]].find((a) => candidates.includes(a)) : from;
  const contextRisk = tier === "deep" || shape === "bulk-scan" || task.length > 2_000 ? "high" : tier === "fast" ? "low" : "medium";
  const compactionHint = contextRisk === "high" ? "Keep a fresh handoff before changing harnesses or compacting."
    : contextRisk === "medium" ? "Keep a short checkpoint if the work spans sessions." : "Use the current session and a bounded read.";
  return {
    shape, tier,
    profile: { harness: chosen ?? null, model: (chosen && modelFor(chosen)) || tier },
    rationale: longRefactor || handoffDrift ? "Changes spanning files or sessions need deeper compatibility and drift checks." : match?.rationale ?? "The task has no narrow or deep signal. Start with a balanced profile.",
    handoffRecommended: contextRisk === "high" || !!(from && chosen && from !== chosen) || /\b(?:handoff|resume|continue earlier work)\b/i.test(task),
    contextRisk, compactionHint,
    estimatedTierCost: tier === "fast" ? "low" : tier === "deep" ? "high" : "medium",
    ...(tier === "fast" ? { savingsNote: "Use a fast model for this bounded task to avoid frontier-tier pricing." } : {}),
  };
}

export function routeInProject(projectDir: string, task: string, source?: string, profiles?: ModelProfiles, available?: readonly ProjectHarness[], snoutDir = join(projectDir, ".snout")): TaskRoute {
  const from = projectHarness(source);
  if (source !== undefined && !from) throw new Error("Unsupported source harness.");
  const outcomes = readRouteOutcomes(projectDir, snoutDir);
  return routeTask({ task, from, profiles, available: available ?? detectHarnesses(projectDir).map(({ agent }) => agent) }, {
    route: (input) => {
      const base = localRoute(input);
      const calibration = calibrateTier(base.shape, base.tier, outcomes);
      return { ...(calibration.calibrated ? localRoute(input, calibration.tier) : base), ...calibration };
    },
  });
}

export function renderRoute(route: TaskRoute): string {
  const { shape, tier, profile, rationale, handoffRecommended, contextRisk, compactionHint } = route;
  return `${shape} · ${tier} · ${profile.harness ? `${profile.harness}/${profile.model}` : "use an available harness"}\n${rationale}${route.calibrationReason ? `\n${route.calibrationReason}` : ""}\nContext risk: ${contextRisk} · handoff: ${handoffRecommended ? "recommended" : "optional"}. ${compactionHint}${route.estimatedTierCost ? `\nEstimated tier cost: ${route.estimatedTierCost}.${route.savingsNote ? ` ${route.savingsNote}` : ""}` : ""}`;
}
