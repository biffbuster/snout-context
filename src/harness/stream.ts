/**
 * One event shape for Claude Code, Codex and Antigravity chat turns. Each CLI emits JSON lines;
 * unknown events are skipped so a newer CLI can add event types without breaking a turn.
 */
import { scrub } from "../memory/history.js";
import { safeText } from "../util/safe.js";

import { claudeAccessError, type HarnessAgent } from "./agents.js";
export { HARNESS_AGENTS, type HarnessAgent } from "./agents.js";

export interface HarnessTokens { input: number; cacheRead: number; cacheWrite: number; output: number }
export type HarnessEvent =
  | { type: "session"; sessionId: string; model?: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; detail?: string }
  /** One model call. contextTokens is the prompt that call sent: what the context meter shows. */
  | { type: "usage"; tokens: HarnessTokens; contextTokens?: number }
  | { type: "result"; ok: boolean; tokens?: HarnessTokens; costUsd?: number; error?: string }
  | { type: "error"; message: string; accessBlocked?: boolean };

// Keep complete message blocks within the existing JSON-line guard.
const MAX_TEXT = 1_048_576;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
const text = (s: unknown) => (typeof s === "string" ? scrub(s).replace(/\0/g, "").slice(0, MAX_TEXT) : "");
const label = (s: unknown, max = 160) => (typeof s === "string" && s.trim() ? safeText(scrub(s), max) : undefined);
const object = (v: unknown): Record<string, any> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : undefined);

function parse(line: string): Record<string, any> | undefined {
  if (!line.trim() || line.length > MAX_TEXT) return;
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
    const denied = claudeAccessError(row.error);
    if (denied) return [{ type: "error", message: denied, accessBlocked: true }];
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
  if (agent === "antigravity") return parseAntigravityLine(line);
  if (agent === "claude") return parseClaudeLine(line);
  if (agent === "codex") return parseCodexLine(line);
  return []; // ACP replies require a matched request and session.
}

export function parseAntigravityLine(line: string): HarnessEvent[] {
  const row = parse(line);
  if (row?.event === "init") return session(row.conversation_id, object(row.init)?.model);
  if (row?.event === "step_update") {
    const step = object(row.step_update);
    const name = label(step?.tool_name, 80);
    return step?.state === "DONE" && step.step_type === "tool" && name ? [{ type: "tool", name }] : [];
  }
  if (row?.event !== "result") return [];
  const result = object(row.result);
  if (!result) return [];
  // A denied tool can end with SUCCESS, usage and no answer. Never publish
  // that as a completed conversation or advance its checkpoint.
  const reply = text(result.response);
  const empty = result.status === "SUCCESS" && !reply.trim();
  const ok = result.status === "SUCCESS" && !empty;
  const usage = object(result.usage);
  // Keep the provider's input and output counters intact. Its separate cache attribution
  // is not an extra input charge, and can exceed a resumed turn's reported input.
  const tokens = usage ? { input: count(usage.input_tokens), cacheRead: 0, cacheWrite: 0, output: count(usage.output_tokens) } : undefined;
  return [
    ...(reply.trim() ? [{ type: "text" as const, text: reply }] : []),
    { type: "result", ok, ...(tokens ? { tokens } : {}),
      ...(!ok ? { error: label(result.error, 240) ?? (empty ? "Antigravity returned no reply. Check the conversation and tool permissions before trying again." : label(result.status, 80) ?? "The Antigravity turn failed.") } : {}) },
  ];
}
