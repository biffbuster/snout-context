/**
 * A chat thread: one task, many turns, any mix of agents. A turn on the same agent resumes that
 * agent's own session. A turn on another agent starts a fresh session that opens with Snout's
 * handoff from the last turn, so the work carries across without replaying the conversation.
 *
 * The thread file holds turn receipts (agent, model, session id, tokens, cost, outcome) and a short
 * title. Prompts and replies stay in each agent's own transcript.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, resolvePaths, type Config } from "../config.js";
import { isHandoffId, listHandoffs, loadLatestHandoff, targetHandoff, writeHandoff } from "../context/handoff.js";
import { routeInProject, type ModelTier, type TaskShape } from "../context/route.js";
import { MODEL_TIERS, recordRouteOutcome } from "../context/route-ledger.js";
import { estimateTokens } from "../ledger/tokens.js";
import { scrub } from "../memory/history.js";
import { workingState } from "../memory/memory.js";
import { writeAtomic } from "../util/atomic.js";
import { containedPath, inside } from "../util/project-file.js";
import { safeText } from "../util/safe.js";
import { projectHarness } from "../agents/init.js";
import { runTurn, type TurnOptions, type TurnSummary } from "./run.js";
import { HARNESS_AGENTS, type HarnessAgent, type HarnessTokens } from "./stream.js";

export interface ThreadTurn {
  ts: string;
  agent: HarnessAgent;
  model?: string;
  sessionId?: string;
  shape: TaskShape;
  tier: ModelTier;
  ok: boolean;
  exitCode: number;
  tokens: HarnessTokens;
  contextTokens?: number;
  costUsd?: number;
  durationMs: number;
  /** The handoff this turn opened with, when it switched agents. */
  handoffId?: string;
  handoffTokensEst?: number;
  /** The checkpoint left after this turn, for the next agent. */
  postHandoffId?: string;
  error?: string;
}
export interface Thread { v: 1; id: string; title: string; createdAt: string; updatedAt: string; turns: ThreadTurn[] }
export interface ThreadTurnRequest { threadId?: string; handoffId?: string; agent: HarnessAgent; prompt: string; model?: string; write?: boolean }
export interface ThreadOptions extends TurnOptions { config?: Config; projectOnly?: boolean }

const THREAD_ID = /^th_[A-Za-z0-9_-]{8,40}$/;
const MAX_THREAD_BYTES = 512 * 1024;
/** Steps a handoff carries, newest first: the compact render shows the first three. */
const MAX_STEPS = 8;
const checkpointBefore = (thread: Thread) => thread.turns.findLast((t) => t.postHandoffId)?.postHandoffId;
export const isThreadId = (id: string): boolean => THREAD_ID.test(id);
const threadsDir = (snoutDir: string) => join(snoutDir, "threads");

function threadFile(snoutDir: string, id: string): string {
  if (!isThreadId(id)) throw new Error("Invalid thread id.");
  return containedPath(snoutDir, join(threadsDir(snoutDir), `${id}.json`));
}

export function loadThread(snoutDir: string, id: string): Thread | null {
  try {
    const raw = readFileSync(threadFile(snoutDir, id), "utf8");
    if (raw.length > MAX_THREAD_BYTES) return null;
    const t = JSON.parse(raw) as Thread;
    return t?.v === 1 && t.id === id && Array.isArray(t.turns) && typeof t.title === "string" ? t : null;
  } catch { return null; }
}

/** Newest first. */
export function listThreads(snoutDir: string, limit = 50): Thread[] {
  let names: string[] = [];
  try { names = readdirSync(threadsDir(snoutDir)); } catch { return []; }
  return names.filter((n) => n.endsWith(".json") && isThreadId(n.slice(0, -5)))
    .flatMap((n) => loadThread(snoutDir, n.slice(0, -5)) ?? [])
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

/** What the thread has cost and how its turns went, for the sidebar and the task header. */
export function threadTotals(thread: Thread) {
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let costUsd = 0, unpriced = 0;
  for (const turn of thread.turns) {
    for (const k of Object.keys(tokens) as (keyof HarnessTokens)[]) tokens[k] += turn.tokens[k];
    if (turn.costUsd === undefined) unpriced++; else costUsd += turn.costUsd;
  }
  return { turns: thread.turns.length, agents: [...new Set(thread.turns.map((t) => t.agent))], tokens, costUsd, unpriced,
    handoffs: thread.turns.filter((t) => t.handoffId).length, ok: thread.turns.at(-1)?.ok ?? false };
}

export async function runThreadTurn(projectDir: string, request: ThreadTurnRequest, options: ThreadOptions = {}) {
  const { agent, prompt, model, write } = request;
  if (!HARNESS_AGENTS.includes(agent)) throw new Error("Choose claude, codex or antigravity.");
  if (!prompt.trim() || prompt.includes("\0")) throw new Error("Provide nonempty prompt text without NUL characters.");
  if (request.threadId !== undefined && !isThreadId(request.threadId)) throw new Error("Invalid thread id.");
  if (request.handoffId !== undefined && !isHandoffId(request.handoffId)) throw new Error("Invalid handoff id.");
  if (request.handoffId !== undefined && request.threadId !== undefined) throw new Error("A handoff id cannot be combined with a thread id.");
  const paths = resolvePaths(projectDir, { readOnly: true, projectOnly: options.projectOnly });
  const storeRoot = !options.projectOnly && process.env.SNOUT_DIR ? paths.snoutDir : paths.projectDir;
  containedPath(storeRoot, paths.snoutDir);
  const cfg = options.config ?? loadConfig(paths, { readOnly: true });

  const now = new Date().toISOString();
  const existing = request.threadId ? loadThread(paths.snoutDir, request.threadId) : null;
  if (request.threadId && !existing) throw new Error("No thread found with that id.");
  const thread: Thread = existing ?? { v: 1, id: `th_${randomBytes(9).toString("base64url")}`,
    title: safeText(scrub(prompt.trim()), 80), createdAt: now, updatedAt: now, turns: [] };
  const last = thread.turns.at(-1);

  // Same agent: its own session already holds the conversation. Another agent: open with the handoff.
  const resume = last?.agent === agent && last.sessionId ? last.sessionId : undefined;
  // Use the latest checkpoint, including any failed turn and its unresolved error.
  const checkpoint = resume ? undefined : request.handoffId ?? checkpointBefore(thread);
  const loaded = checkpoint ? loadLatestHandoff(paths.projectDir, paths.snoutDir, { id: checkpoint, cfg }) : null;
  if (request.handoffId && !loaded) throw new Error("No handoff found with that id.");
  const handoff = loaded && targetHandoff(agent, loaded, paths.projectDir, cfg, paths.snoutDir);
  const fullPrompt = handoff ? `${handoff.prompt}\n\nTask:\n${prompt}` : prompt;

  const route = routeInProject(paths.projectDir, prompt, last?.agent, cfg.routeProfiles, [agent], paths.snoutDir);
  // A model the user configured for a tier tells the ledger which tier actually ran.
  const tier = (model && MODEL_TIERS.find((t) => cfg.routeProfiles?.[agent]?.[t]?.trim() === model)) || route.tier;

  const previous = listHandoffs(paths.snoutDir, { cfg }).find((p) => projectHarness(p.sourceHarness) === agent);
  const startedAt = Date.now();
  const baseline = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const t of thread.turns) if (resume && t.sessionId === resume) for (const k of Object.keys(baseline) as (keyof HarnessTokens)[]) baseline[k] += t.tokens[k];
  const summary: TurnSummary = await runTurn(paths.projectDir, { agent, prompt: fullPrompt, model, resume, write, baseline }, options);

  const turn: ThreadTurn = { ts: new Date().toISOString(), agent, ...(summary.model ? { model: summary.model } : {}),
    ...(summary.sessionId ? { sessionId: summary.sessionId } : {}), shape: route.shape, tier, ok: summary.ok, exitCode: summary.exitCode,
    tokens: summary.tokens, ...(summary.contextTokens !== undefined ? { contextTokens: summary.contextTokens } : {}),
    ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd } : {}), durationMs: summary.durationMs,
    ...(handoff ? { handoffId: handoff.packet.id, handoffTokensEst: handoff.tokensEst } : {}), ...(summary.error ? { error: summary.error } : {}) };

  try {
    recordRouteOutcome(paths.projectDir, paths.snoutDir, { v: 1, ts: turn.ts, shape: route.shape, tier, harness: agent,
      ...(summary.model ? { model: summary.model } : {}), exitCode: summary.exitCode, passed: summary.ok, durationMs: summary.durationMs,
      promptTokensEst: estimateTokens(Buffer.byteLength(fullPrompt), "resume.md") });
  } catch { /* The ledger is a receipt; a full disk cannot lose the turn. */ }

  if (summary.exitCode !== 130) {
    try {
      // Prefer the checkpoint the agent's own Snout hooks wrote during the turn.
      const after = listHandoffs(paths.snoutDir, { cfg }).find((p) => projectHarness(p.sourceHarness) === agent);
      const hooked = after && Date.parse(after.createdAt) >= startedAt && (after.id !== previous?.id || after.createdAt !== previous.createdAt) ? after : undefined;
      {
        const { dirty, branch } = workingState(paths.projectDir);
        // The title alone loses the middle of the thread: carry each earlier request and answer forward.
        const before = checkpointBefore(thread);
        const prior = before ? loadLatestHandoff(paths.projectDir, paths.snoutDir, { id: before, cfg })?.packet : loaded?.packet;
        const carried = prior?.decisions ?? [];
        const step = `${agent}: ${safeText(scrub(prompt.trim()), 60)} → ${safeText(scrub(summary.reply.trim()), 45) || "(no reply)"}`;
        turn.postHandoffId = writeHandoff(paths.projectDir, paths.snoutDir, {
          sourceHarness: agent, sourceModel: summary.model, objective: thread.title, branch,
          decisions: [step, ...(hooked?.decisions ?? []), ...carried].slice(0, MAX_STEPS),
          hardConstraints: [...(hooked?.hardConstraints ?? []), ...(prior?.hardConstraints ?? [])], testStatus: hooked?.testStatus ?? prior?.testStatus,
          unresolvedErrors: [...(summary.error ? [summary.error] : []), ...(hooked?.unresolvedErrors ?? []), ...(prior?.unresolvedErrors ?? [])], openTasks: hooked?.openTasks ?? prior?.openTasks,
          triedAndFailed: [...(hooked?.triedAndFailed ?? []), ...(prior?.triedAndFailed ?? [])], nextPointers: hooked?.nextPointers ?? prior?.nextPointers,
          changedFiles: [...new Set([...dirty, ...(hooked?.changedFiles.map((f) => f.path) ?? []), ...(prior?.changedFiles.map((f) => f.path) ?? [])])].filter((file) => !inside(paths.snoutDir, resolve(paths.projectDir, file))),
        }, { cfg }).id;
      }
    } catch { /* No checkpoint: the next agent starts from the project as it is. */ }
  }

  thread.turns.push(turn);
  thread.updatedAt = turn.ts;
  mkdirSync(threadsDir(paths.snoutDir), { recursive: true });
  writeAtomic(threadFile(paths.snoutDir, thread.id), JSON.stringify(thread, null, 2));
  return { thread, turn, reply: summary.reply };
}
