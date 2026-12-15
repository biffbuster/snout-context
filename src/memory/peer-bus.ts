/**
 * Local multiplayer shared memory bus (`.snout/peer-activity.jsonl`).
 *
 * Lets multiple local coding agents working in the same repository (Claude Code, Codex,
 * Antigravity, Gemini CLI, Cursor) share lightweight, hash-verified turn deltas without
 * network calls, cloud sync, or flooding context windows.
 *
 * Security & token invariants:
 * - Strictly local under `.snout/` (never touches tracked files; symlink-contained).
 * - Every string is scrubbed for secrets before persistence and display.
 * - File-anchored EVOI silence gate: emits 0 tokens on greetings or unrelated prompts,
 *   and caps injected peer delta cards to <= 150 estimated tokens.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Config } from "../config.js";
import { estimateTokens } from "../ledger/tokens.js";
import { scrub } from "./history.js";
import { pathsIn } from "./retrieve.js";
import type { SessionAgent } from "../types.js";
import { writeAtomic } from "../util/atomic.js";
import { containedPath, inside, projectTextFile } from "../util/project-file.js";
import { looksCrafted, safeText } from "../util/safe.js";

export const PEER_ACTIVITY_FILE = "peer-activity.jsonl";
export const MAX_PEER_EVENTS = 64;
export const MAX_PEER_DELTA_TOKENS = 150;
const MAX_STORE_BYTES = 256 * 1024;
const MAX_HASH_BYTES = 2 * 1024 * 1024;
const PEER_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface PeerFileRef {
  path: string;
  sha256?: string;
}

export interface PeerActivityEvent {
  v: 1;
  id: string;
  ts: string;
  agent: SessionAgent;
  session: string;
  branch?: string;
  touchedFiles: PeerFileRef[];
  verifiedTest?: { command: string; result: string; passed: boolean };
  findingId?: string;
  verdict?: string;
  decisions?: string[];
  summary?: string;
}

export interface PeerActivityInput {
  agent: SessionAgent;
  session: string;
  branch?: string;
  touchedFiles?: string[];
  verifiedTest?: { command: string; result: string; passed: boolean };
  findingId?: string;
  verdict?: string;
  decisions?: string[];
  summary?: string;
}

export interface PeerDeltaResult {
  text: string;
  tokensEst: number;
  eventIds: string[];
  overlappedFiles: string[];
  driftedFiles: string[];
}

const normRel = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").trim();
const safeRel = (p: string) => !!p && !/^(?:[A-Za-z]:|\/)/.test(p) && !p.split("/").includes("..") && !looksCrafted(p) && scrub(p) === p;
const clean = (s: string, max: number) => safeText(scrub(s), max).trim();
const GREETING = /^(?:hi|hey|hello|yo|sup|thanks|thank you|ok|okay|yes|no|sure|cool|great)[.!?\s]*$/i;
const ACTIONABLE = /\b(?:implement|fix|update|refactor|debug|test|review|continue|check|add|wire|edit|change|build|migrate|resolve|patch|finish|complete)\b/i;

function hashFile(root: string, rel: string, cfg?: Config): { exists: boolean; sha256?: string } {
  const local = projectTextFile(root, rel, MAX_HASH_BYTES, cfg, true);
  if (!local) return { exists: false };
  try {
    const data = readFileSync(local.abs);
    if (data.length > MAX_HASH_BYTES) return { exists: true };
    return { exists: true, sha256: createHash("sha256").update(data).digest("hex").slice(0, 16) };
  } catch {
    return { exists: false };
  }
}

function storeFile(projectDir: string, snoutDir: string): string {
  if (inside(projectDir, snoutDir)) containedPath(projectDir, snoutDir);
  return containedPath(snoutDir, join(snoutDir, PEER_ACTIVITY_FILE));
}

function validEvent(raw: unknown): raw is PeerActivityEvent {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as PeerActivityEvent;
  return (
    e.v === 1 &&
    typeof e.id === "string" &&
    typeof e.ts === "string" &&
    typeof e.agent === "string" &&
    typeof e.session === "string" &&
    Array.isArray(e.touchedFiles) &&
    e.touchedFiles.every((f) => typeof f?.path === "string" && (f.sha256 === undefined || typeof f.sha256 === "string"))
  );
}

/** Reads recent local peer activity events, newest first. */
export function readPeerActivity(
  snoutDir: string,
  opts: { branch?: string; excludeSession?: string; sinceMs?: number; now?: number; limit?: number; cfg?: Config } = {},
): PeerActivityEvent[] {
  try {
    const file = containedPath(snoutDir, join(snoutDir, PEER_ACTIVITY_FILE));
    if (!existsSync(file)) return [];
    const local = projectTextFile(realpathSync(snoutDir), relative(realpathSync(snoutDir), file), MAX_STORE_BYTES, opts.cfg, true);
    if (!local) return [];
    const now = opts.now ?? Date.now();
    const minTs = opts.sinceMs !== undefined ? now - opts.sinceMs : 0;
    const out: PeerActivityEvent[] = [];
    for (const line of readFileSync(local.abs, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (!validEvent(parsed)) continue;
      if (opts.excludeSession && parsed.session === opts.excludeSession) continue;
      if (opts.branch && parsed.branch && parsed.branch !== opts.branch) continue;
      if (minTs && Date.parse(parsed.ts) < minTs) continue;
      out.push(parsed);
    }
    out.sort((a, b) => b.ts.localeCompare(a.ts) || b.id.localeCompare(a.id));
    return opts.limit ? out.slice(0, Math.max(1, opts.limit)) : out;
  } catch {
    return [];
  }
}

/**
 * Records one scrubbed, hash-verified peer activity event under `.snout/peer-activity.jsonl`.
 * Deduplicates identical consecutive state for the same session and rotates at MAX_PEER_EVENTS.
 */
export function recordPeerActivity(
  projectDir: string,
  snoutDir: string,
  input: PeerActivityInput,
  opts: { cfg?: Config; now?: Date } = {},
): PeerActivityEvent | null {
  if (!input.session?.trim()) return null;
  const root = existsSync(projectDir) ? realpathSync(projectDir) : resolve(projectDir);
  const seen = new Set<string>();
  const touchedFiles: PeerFileRef[] = [];
  for (const raw of input.touchedFiles ?? []) {
    if (typeof raw !== "string") continue;
    const rel = normRel(raw);
    if (!safeRel(rel) || seen.has(rel.toLowerCase())) continue;
    seen.add(rel.toLowerCase());
    const h = hashFile(root, rel, opts.cfg);
    if (!h.exists) continue;
    touchedFiles.push(h.sha256 ? { path: rel, sha256: h.sha256 } : { path: rel });
    if (touchedFiles.length >= 16) break;
  }
  const verifiedTest = input.verifiedTest?.command
    ? {
        command: clean(input.verifiedTest.command, 140),
        result: clean(input.verifiedTest.result ?? "", 100),
        passed: Boolean(input.verifiedTest.passed),
      }
    : undefined;
  const decisions = (input.decisions ?? []).map((d) => clean(d, 160)).filter(Boolean).slice(0, 3);
  const verdict = input.verdict ? clean(input.verdict, 140) : undefined;
  const summary = input.summary ? clean(input.summary, 160) : undefined;
  const findingId = input.findingId && /^ho_[A-Za-z0-9_-]{6,64}$/.test(input.findingId) ? input.findingId : undefined;
  if (!touchedFiles.length && !verifiedTest && !findingId && !decisions.length && !verdict) return null;

  const file = storeFile(projectDir, snoutDir);
  mkdirSync(snoutDir, { recursive: true });
  const existing = readPeerActivity(snoutDir, { cfg: opts.cfg }).reverse();
  const signature = JSON.stringify({
    agent: input.agent,
    session: input.session,
    branch: input.branch ? clean(input.branch, 80) : undefined,
    touchedFiles,
    verifiedTest,
    findingId,
    verdict,
    decisions,
  });
  const id = `pa_${createHash("sha256").update(signature).digest("hex").slice(0, 16)}`;
  const prevSame = existing.find((e) => e.id === id);
  if (prevSame) return prevSame;

  const event: PeerActivityEvent = {
    v: 1,
    id,
    ts: (opts.now ?? new Date()).toISOString(),
    agent: input.agent,
    session: clean(input.session, 120),
    ...(input.branch ? { branch: clean(input.branch, 80) } : {}),
    touchedFiles,
    ...(verifiedTest ? { verifiedTest } : {}),
    ...(findingId ? { findingId } : {}),
    ...(verdict ? { verdict } : {}),
    ...(decisions.length ? { decisions } : {}),
    ...(summary ? { summary } : {}),
  };

  // Keep only the latest event per session when that session updates, plus recent peers up to MAX_PEER_EVENTS.
  const next = [...existing.filter((e) => !(e.session === event.session && e.findingId === event.findingId)), event].slice(-MAX_PEER_EVENTS);
  writeAtomic(file, next.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return event;
}

function agoLabel(ts: string, now: number): string {
  const mins = Math.max(0, Math.round((now - Date.parse(ts)) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h ago`;
}

/**
 * Computes a bounded (<= 150 tokens) EVOI-gated peer delta card for multiplayer agents
 * sharing one local workspace. Emits an empty string when no relevant peer overlap exists.
 */
export function renderPeerDelta(
  projectDir: string,
  snoutDir: string,
  opts: {
    prompt: string;
    currentSession?: string;
    currentAgent?: SessionAgent;
    branch?: string;
    dirty?: Set<string>;
    alreadyShown?: Set<string>;
    /** Include same-agent parallel sessions (e.g. parallel subagents); default false keeps solo single-agent sessions silent. */
    includeSameAgent?: boolean;
    maxTokens?: number;
    now?: number;
    cfg?: Config;
  },
): PeerDeltaResult {
  const empty: PeerDeltaResult = { text: "", tokensEst: 0, eventIds: [], overlappedFiles: [], driftedFiles: [] };
  const prompt = (opts.prompt ?? "").trim();
  if (prompt.length < 6 || GREETING.test(prompt)) return empty;

  const now = opts.now ?? Date.now();
  const maxTokens = Math.min(opts.maxTokens ?? MAX_PEER_DELTA_TOKENS, MAX_PEER_DELTA_TOKENS);
  if (maxTokens < 35) return empty;

  const events = readPeerActivity(snoutDir, {
    branch: opts.branch,
    excludeSession: opts.currentSession,
    sinceMs: PEER_WINDOW_MS,
    now,
    cfg: opts.cfg,
  }).filter((e) => !opts.alreadyShown?.has(e.id));
  if (!events.length) return empty;

  const promptFiles = new Set(pathsIn(prompt).map((p) => normRel(p).toLowerCase()));
  const dirtyLower = new Set([...(opts.dirty ?? [])].map((p) => normRel(p).toLowerCase()));
  const isActionable = ACTIONABLE.test(prompt);
  const root = existsSync(projectDir) ? realpathSync(projectDir) : resolve(projectDir);

  // Pick only the latest event per peer session, ranked by direct file overlap first.
  const bySession = new Map<string, PeerActivityEvent>();
  for (const e of events) if (!bySession.has(e.session)) bySession.set(e.session, e);

  type Scored = { event: PeerActivityEvent; overlaps: string[]; dirtyHits: string[]; score: number };
  const candidates: Scored[] = [];
  for (const event of bySession.values()) {
    const overlaps = event.touchedFiles
      .map((f) => f.path)
      .filter((p) => {
        const lower = normRel(p).toLowerCase();
        if (promptFiles.has(lower)) return true;
        for (const pf of promptFiles) if (lower.endsWith(`/${pf}`) || pf.endsWith(`/${lower}`)) return true;
        return false;
      });
    const dirtyHits = event.touchedFiles
      .map((f) => f.path)
      .filter((p) => dirtyLower.has(normRel(p).toLowerCase()));
    const crossAgent = !!opts.currentAgent && event.agent !== opts.currentAgent;
    const sameAgentAllowed = opts.includeSameAgent === true;
    const admitted = (overlaps.length > 0 && (crossAgent || sameAgentAllowed)) || (crossAgent && dirtyHits.length > 0 && isActionable);
    if (!admitted) continue;
    const score = overlaps.length * 10 + (crossAgent ? 3 : 0) + dirtyHits.length * 2 + (event.findingId ? 2 : 0) + (event.verifiedTest ? 1 : 0);
    candidates.push({ event, overlaps, dirtyHits, score });
  }
  if (!candidates.length) return empty;
  candidates.sort((a, b) => b.score - a.score || b.event.ts.localeCompare(a.event.ts));

  const header = "Snout peer sync (local workspace; unverified peer records — verify live files):";
  const lines = [header];
  const eventIds: string[] = [];
  const overlappedFiles = new Set<string>();
  const driftedFiles = new Set<string>();

  for (const { event, overlaps, dirtyHits } of candidates.slice(0, 2)) {
    for (const f of overlaps) overlappedFiles.add(f);
    const focus = (overlaps.length ? overlaps : dirtyHits.length ? dirtyHits : event.touchedFiles.map((f) => f.path)).slice(0, 3);
    const fileLabels = focus.map((p) => {
      const ref = event.touchedFiles.find((f) => f.path === p);
      if (!ref?.sha256) return p;
      const live = hashFile(root, p, opts.cfg);
      if (!live.exists) {
        driftedFiles.add(p);
        return `${p} [missing]`;
      }
      if (live.sha256 && live.sha256 !== ref.sha256) {
        driftedFiles.add(p);
        return `${p} [modified since]`;
      }
      return p;
    });

    const details: string[] = [];
    if (fileLabels.length) details.push(`touched ${fileLabels.join(", ")}`);
    if (event.verifiedTest) {
      details.push(`test ${event.verifiedTest.passed ? "PASS" : "FAIL"} \`${safeText(event.verifiedTest.command, 45)}\``);
    }
    if (event.verdict) details.push(`verdict: ${safeText(event.verdict, 70)}`);
    else if (event.decisions?.[0]) details.push(`decision: ${safeText(event.decisions[0], 70)}`);
    if (event.findingId) details.push(`ref: \`snout handoff load --id ${event.findingId}\``);

    const line = `- ${event.agent} (${agoLabel(event.ts, now)}): ${details.join(" · ")}`;
    const candidateText = [...lines, line].join("\n");
    if (estimateTokens(Buffer.byteLength(candidateText), "peer.md") <= maxTokens) {
      lines.push(line);
      eventIds.push(event.id);
    } else if (lines.length === 1) {
      // Fit the top peer cleanly within the strict token cap.
      const budgetChars = Math.max(40, Math.floor(maxTokens * 2.5) - Buffer.byteLength(header) - 4);
      lines.push(safeText(line, budgetChars));
      eventIds.push(event.id);
      break;
    }
  }

  if (lines.length === 1) return empty;
  const text = lines.join("\n");
  return {
    text,
    tokensEst: estimateTokens(Buffer.byteLength(text), "peer.md"),
    eventIds,
    overlappedFiles: [...overlappedFiles],
    driftedFiles: [...driftedFiles],
  };
}
