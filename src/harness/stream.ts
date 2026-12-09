/**
 * One event shape for every agent a chat thread can drive. Claude Code's `-p --output-format
 * stream-json` and Codex's `exec --json` print one JSON object per line; each line becomes zero or
 * more of these. Unknown lines are skipped, so a newer CLI that adds event types cannot break a turn.
 */
import { scrub } from "../memory/history.js";
import { safeText } from "../util/safe.js";

export const HARNESS_AGENTS = ["claude", "codex", "antigravity"] as const;
export type HarnessAgent = (typeof HARNESS_AGENTS)[number];

export interface HarnessTokens { input: number; cacheRead: number; cacheWrite: number; output: number }
export type HarnessEvent =
  | { type: "session"; sessionId: string; model?: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; detail?: string }
  /** One model call. contextTokens is the prompt that call sent: what the context meter shows. */
  | { type: "usage"; tokens: HarnessTokens; contextTokens?: number }
  | { type: "result"; ok: boolean; tokens?: HarnessTokens; costUsd?: number; error?: string }
  | { type: "error"; message: string };

const MAX_TEXT = 16_384;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
const text = (s: unknown) => (typeof s === "string" ? scrub(s).replace(/\0/g, "").slice(0, MAX_TEXT) : "");
const label = (s: unknown, max = 160) => (typeof s === "string" && s.trim() ? safeText(scrub(s), max) : undefined);
const object = (v: unknown): Record<string, any> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : undefined);

function parse(line: string): Record<string, any> | undefined {
  if (!line.trim() || line.length > 1_048_576) return;
  try { return object(JSON.parse(line)); } catch { return undefined; }
}

function session(id: unknown, model?: unknown): HarnessEvent[] {
  if (typeof id !== "string" || !SESSION_ID.test(id)) return [];
  const m = label(model, 80);
  return [{ type: "session", sessionId: id, ...(m ? { model: m } : {}) }];
}

function claudeTokens(u: Record<string, any> | undefined): HarnessTokens {
  return { input: count(u?.input_tokens), cacheRead: count(u?.cache_read_input_tokens),
    cacheWrite: count(u?.cache_creation_input_tokens), output: count(u?.output_tokens) };
}

/** The argument a person would want to see for a tool call: the file, command or query. */
function toolDetail(input: Record<string, any> | undefined): string | undefined {
  return label(input?.file_path ?? input?.path ?? input?.command ?? input?.pattern ?? input?.query ?? input?.url);
}

export function parseClaudeLine(line: string): HarnessEvent[] {
  const row = parse(line);
  if (!row) return [];
  if (row.type === "system" && row.subtype === "init") return session(row.session_id, row.model);
  if (row.type === "assistant") {
    const message = object(row.message);
    const out: HarnessEvent[] = [];
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === "text" && text(block.text).trim()) out.push({ type: "text", text: text(block.text) });
      if (block?.type === "tool_use" && label(block.name, 80)) {
        const detail = toolDetail(object(block.input));
        out.push({ type: "tool", name: label(block.name, 80)!, ...(detail ? { detail } : {}) });
      }
    }
    const usage = object(message?.usage);
    if (usage) {
      const tokens = claudeTokens(usage);
      out.push({ type: "usage", tokens, contextTokens: tokens.input + tokens.cacheRead + tokens.cacheWrite });
    }
    return out;
  }
  if (row.type === "result") {
    const ok = row.subtype === "success" && row.is_error !== true;
    const cost = typeof row.total_cost_usd === "number" && Number.isFinite(row.total_cost_usd) && row.total_cost_usd >= 0 ? row.total_cost_usd : undefined;
    const error = ok ? undefined : label(row.result, 240) ?? label(row.subtype, 80) ?? "The turn failed.";
    return [{ type: "result", ok, tokens: claudeTokens(object(row.usage)), ...(cost === undefined ? {} : { costUsd: cost }), ...(error ? { error } : {}) }];
  }
  return [];
}

/** Codex reports cached input inside input_tokens; split it so both agents price the same way. */
function codexTokens(u: Record<string, any> | undefined): HarnessTokens {
  const input = count(u?.input_tokens), cached = Math.min(count(u?.cached_input_tokens), input);
  return { input: input - cached, cacheRead: cached, cacheWrite: 0, output: count(u?.output_tokens) };
}

export function parseCodexLine(line: string): HarnessEvent[] {
  const row = parse(line);
  if (!row) return [];
  if (row.type === "thread.started") return session(row.thread_id);
  if (row.type === "item.completed") {
    const item = object(row.item);
    if (item?.type === "agent_message" && text(item.text).trim()) return [{ type: "text", text: text(item.text) }];
    if (item?.type === "command_execution") {
      const detail = label(item.command);
      return [{ type: "tool", name: "shell", ...(detail ? { detail } : {}) }];
    }
    if (item?.type === "file_change") {
      const paths = (Array.isArray(item.changes) ? item.changes : []).map((c: any) => c?.path).filter((p: unknown) => typeof p === "string");
      const detail = label(paths.join(", "));
      return [{ type: "tool", name: "edit", ...(detail ? { detail } : {}) }];
    }
    if (item?.type === "mcp_tool_call" && label(item.tool, 80)) return [{ type: "tool", name: `${label(item.server, 60) ?? "mcp"}.${label(item.tool, 80)}` }];
    if (item?.type === "web_search") {
      const detail = label(item.query);
      return [{ type: "tool", name: "web_search", ...(detail ? { detail } : {}) }];
    }
    if (item?.type === "error" && label(item.message, 240)) return [{ type: "error", message: label(item.message, 240)! }];
    return [];
  }
  if (row.type === "turn.completed") {
    const tokens = codexTokens(object(row.usage));
    return [{ type: "usage", tokens }, { type: "result", ok: true, tokens }];
  }
  if (row.type === "turn.failed") return [{ type: "result", ok: false, error: label(object(row.error)?.message, 240) ?? "The turn failed." }];
  if (row.type === "error" && label(row.message, 240)) return [{ type: "error", message: label(row.message, 240)! }];
  return [];
}

export function parseAgentLine(agent: HarnessAgent, line: string): HarnessEvent[] {
  return agent === "claude" ? parseClaudeLine(line) : agent === "codex" ? parseCodexLine(line) : parseAntigravityLine(line);
}

/** Response deltas are assembled per step by runTurn before parsing. */
export function parseAntigravityLine(line: string): HarnessEvent[] {
  const row = parse(line);
  if (!row) return [];
  if (row.event === "init") return session(row.conversation_id);
  const tokensOf = (u: Record<string, any> | undefined): HarnessTokens => ({ input: count(u?.input_tokens), cacheRead: count(u?.cache_read_tokens), cacheWrite: 0, output: count(u?.output_tokens) });
  if (row.event === "step_update") {
    const step = object(row.step_update);
    if (step?.state === "ACTIVE" && step.step_type === "tool") {
      const name = label(step.tool_name ?? step.tool_info?.name, 80), p = object(step.tool_info?.parameters);
      const detail = label(p?.Path ?? p?.path ?? p?.file_path ?? p?.CommandLine ?? p?.command ?? p?.Query ?? p?.query ?? p?.Pattern ?? p?.pattern ?? p?.url);
      return name ? [{ type: "tool", name, ...(detail ? { detail } : {}) }] : [];
    }
    if (step?.state === "DONE" && step.step_type === "agent_response") {
      const out: HarnessEvent[] = [];
      if (text(step.text_delta).trim()) out.push({ type: "text", text: text(step.text_delta) });
      if (object(step.usage)) { const tokens = tokensOf(step.usage); out.push({ type: "usage", tokens, contextTokens: tokens.input + tokens.cacheRead }); }
      return out;
    }
  }
  if (row.event === "result" && object(row.result)) {
    const r = row.result, ok = r.status === "SUCCESS";
    return [{ type: "result", ok, tokens: tokensOf(object(r.usage)), ...(!ok ? { error: label(r.error?.message ?? r.error ?? r.response, 240) ?? "The turn failed." } : {}) }];
  }
  return [];
}
