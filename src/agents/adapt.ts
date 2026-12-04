/**
 * Adapters from other coding agents' hook protocols to the one the gate already speaks
 * (Claude Code's), and back. The gate itself never learns which agent called it.
 *
 * Pure: no I/O, so each protocol is testable from the payloads in its vendor's docs.
 *
 *   Gemini CLI  BeforeTool can rewrite arguments, so a flagged read is trimmed as in Claude.
 *   Cursor      beforeReadFile / beforeShellExecution can only allow or deny, so a trim
 *               becomes a deny, and every response must be valid JSON: Cursor treats
 *               anything else as a block.
 *   Codex CLI   shares the event envelope, but supports a smaller set of hook decisions.
 *               Translate responses so unsupported Claude fields never reach Codex.
 */
import type { HookInput } from "../types.js";
import { resolve } from "node:path";

export const AGENTS = ["gemini", "cursor", "codex", "antigravity"] as const;
export type Agent = (typeof AGENTS)[number];

export function isAgent(a: unknown): a is Agent {
  return typeof a === "string" && (AGENTS as readonly string[]).includes(a);
}

export const canonicalAgent = (name: string | undefined) => name === "agy" ? "antigravity" : name;

type Raw = Record<string, unknown>;
type Out = Record<string, unknown> | null;

/** The internal hook event and payload for one agent event, or null when we ignore it. */
export function toInternal(agent: Agent, event: string, raw: Raw): { command: string; input: HookInput } | null {
  if (agent === "codex") {
    const command = CODEX_EVENTS[event];
    return command ? { command, input: raw as HookInput } : null;
  }
  if (agent === "gemini") return geminiIn(event, raw);
  if (agent === "antigravity") return antigravityIn(event, raw);
  return cursorIn(event, raw);
}

/** The text to print on stdout for this agent, given the gate's Claude-shaped response. */
export function fromInternal(agent: Agent, event: string, out: Out): string {
  if (agent === "codex") {
    const result = codexOut(event, out);
    return result ? JSON.stringify(result) : "";
  }
  if (agent === "gemini") return JSON.stringify(geminiOut(event, out));
  if (agent === "antigravity") {
    const result = antigravityOut(event, out);
    return result ? JSON.stringify(result) : "";
  }
  return JSON.stringify(cursorOut(event, out));
}

// ---------- Codex ----------

const CODEX_EVENTS: Record<string, string> = {
  PreToolUse: "pre-tool",
  PostToolUse: "post-tool",
  SessionStart: "session-start",
  UserPromptSubmit: "prompt-submit",
  PreCompact: "pre-compact",
  Stop: "stop",
};

function codexOut(event: string, out: Out): Raw | null {
  if (!out) return null;
  const hook = hso(out);
  if (event === "PreToolUse") {
    const result: Raw = {};
    if (str(out.systemMessage)) result.systemMessage = out.systemMessage;
    if (!hook) return Object.keys(result).length ? result : null;
    const decision = str(hook.permissionDecision);
    const reason = str(hook.permissionDecisionReason);
    const specific: Raw = { hookEventName: "PreToolUse" };
    // Codex fails open on "ask". An unexpected ask must never silently expose a file.
    if (decision === "ask") {
      specific.permissionDecision = "deny";
      specific.permissionDecisionReason = reason ? `${reason} Codex cannot request approval from PreToolUse; use a bounded read or targeted search, or ask the user to add this file to Snout's allow-list if a full read is necessary.` : "Codex cannot request approval from PreToolUse; use a bounded read or targeted search, or ask the user to add this file to Snout's allow-list if a full read is necessary.";
    } else if (decision === "deny") {
      specific.permissionDecision = "deny";
      if (reason) specific.permissionDecisionReason = reason;
    } else if (decision === "allow") {
      const updated = hook.updatedInput;
      if (updated && typeof updated === "object" && !Array.isArray(updated)) {
        specific.permissionDecision = "allow";
        specific.updatedInput = updated;
      }
    }
    if (str(hook.additionalContext)) specific.additionalContext = hook.additionalContext;
    if (Object.keys(specific).length > 1) result.hookSpecificOutput = specific;
    return Object.keys(result).length ? result : null;
  }
  if (event === "PostToolUse") {
    // Codex does not support Claude's updatedToolOutput. Observations stay observations;
    // never report that the original tool output was replaced.
    const result: Raw = {};
    if (str(out.systemMessage)) result.systemMessage = out.systemMessage;
    if (str(hook?.additionalContext)) result.hookSpecificOutput = { hookEventName: "PostToolUse", additionalContext: hook!.additionalContext };
    return Object.keys(result).length ? result : null;
  }
  return out;
}

// ---------- Gemini CLI ----------

const GEMINI_TOOLS: Record<string, string> = {
  read_file: "Read",
  run_shell_command: "Bash",
  glob: "Glob",
  web_fetch: "WebFetch",
  google_web_search: "WebSearch",
};

export const GEMINI_TOOL_MATCHER = "^(" + Object.keys(GEMINI_TOOLS).join("|") + ")$";

const GEMINI_EVENTS: Record<string, string> = {
  BeforeTool: "pre-tool",
  AfterTool: "post-tool",
  SessionStart: "session-start",
  BeforeAgent: "prompt-submit",
  AfterAgent: "stop",
  PreCompress: "pre-compact",
};

function geminiIn(event: string, raw: Raw): { command: string; input: HookInput } | null {
  if (!Object.hasOwn(GEMINI_EVENTS, event) || !str(raw.cwd)) return null;
  const command = GEMINI_EVENTS[event]!;
  const base: HookInput = { session_id: str(raw.session_id), cwd: str(raw.cwd), transcript_path: str(raw.transcript_path), hook_event_name: event };
  const model = str(raw.model);
  if (command === "session-start") return { command, input: { ...base, model, source: str(raw.source) ?? str(raw.reason) } };
  if (command === "prompt-submit") {
    const prompt = str(raw.prompt) ?? (geminiText(raw.user_message) || undefined);
    return prompt?.trim() ? { command, input: { ...base, prompt, prompt_id: str(raw.prompt_id) } } : null;
  }
  if (command === "stop") return { command, input: { ...base, model } };
  if (command === "pre-compact") return { command, input: { ...base, model, compaction_reason: str(raw.trigger) } };
  const name = str(raw.tool_name) ?? "";
  const ti = (raw.tool_input as Raw) ?? {};
  let toolInput: Raw = ti;
  if (name === "read_file") {
    const file_path = str(ti.absolute_path) ?? str(ti.file_path) ?? str(ti.path);
    toolInput = { file_path };
    // Gemini's offset is a 0-based line number; the gate's (Claude's) is 1-based.
    if (typeof ti.offset === "number") toolInput.offset = ti.offset + 1;
    if (typeof ti.limit === "number") toolInput.limit = ti.limit;
  } else if (name === "run_shell_command") {
    toolInput = { command: str(ti.command) };
  }
  const input: HookInput = { ...base, tool_name: GEMINI_TOOLS[name] ?? name, tool_input: toolInput };
  if (command === "post-tool") input.tool_response = geminiText((raw.tool_response as Raw)?.llmContent);
  return { command, input };
}

/** llmContent is a string or a list of parts; the gate measures text. */
function geminiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : str((p as Raw)?.text) ?? "")).join("");
  return "";
}

function geminiOut(event: string, out: Out): Record<string, unknown> {
  if (event === "AfterAgent" || event === "PreCompress") return {};
  const h = hso(out);
  const note = str(out?.systemMessage);
  if (event === "SessionStart" || event === "BeforeAgent") {
    const context = str(h?.additionalContext);
    return { ...(note ? { systemMessage: note } : {}),
      ...(context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : {}) };
  }
  if (!h?.permissionDecision) return note ? { systemMessage: note } : {};
  const reason = str(h.permissionDecisionReason) ?? str(h.additionalContext) ?? "";
  if (h.permissionDecision === "deny") return { decision: "deny", reason, ...(note ? { systemMessage: note } : {}) };
  if (h.permissionDecision === "ask") return { decision: "ask", reason, ...(note ? { systemMessage: note } : {}) };
  const u = h.updatedInput as Raw | undefined;
  if (u && typeof u.limit === "number") {
    const offset = typeof u.offset === "number" ? u.offset - 1 : 0;
    return { decision: "allow", hookSpecificOutput: { tool_input: { offset, limit: u.limit } }, ...(note ? { systemMessage: note } : {}) };
  }
  return { decision: "allow", ...(note ? { systemMessage: note } : {}) };
}

// ---------- Antigravity ----------

const ANTIGRAVITY_EVENTS: Record<string, string> = {
  SessionStart: "session-start",
  PreInvocation: "prompt-submit",
  PreToolUse: "pre-tool",
  PostToolUse: "post-tool",
  Stop: "stop",
};

function antigravityIn(event: string, raw: Raw): { command: string; input: HookInput } | null {
  const session = str(raw.conversationId);
  if (!Object.hasOwn(ANTIGRAVITY_EVENTS, event) || !session || !/^[\w-]{1,128}$/.test(session)) return null;
  const workspace = Array.isArray(raw.workspacePaths) ? str(raw.workspacePaths[0]) : undefined;
  const cwd = str(raw.cwd) ?? workspace ?? process.cwd();
  const base: HookInput = { session_id: session, cwd, transcript_path: str(raw.transcriptPath),
    hook_event_name: event, model: str(raw.modelName) };
  const command = ANTIGRAVITY_EVENTS[event]!;
  const prompt = str(raw.lastUserInput);
  if (event === "SessionStart") return { command, input: { ...base, source: "startup" } };
  if (event === "Stop") return { command, input: { ...base, prompt, antigravityIdle: raw.fullyIdle === true && raw.continuationActive !== true } };
  if (event === "PreInvocation") {
    if (!prompt?.trim()) return null;
    const prompt_id = Number.isSafeInteger(raw.invocationNum) && Number.isSafeInteger(raw.initialNumSteps)
      ? String(raw.invocationNum) + ":" + String(raw.initialNumSteps) : undefined;
    return { command, input: { ...base, prompt, prompt_id } };
  }
  const call = raw.toolCall as Raw | undefined;
  const args = call?.args as Raw | undefined;
  const path = str(args?.Path);
  const file_path = path && resolve(cwd, path);
  const start = positiveLine(args?.StartLine);
  const end = positiveLine(args?.EndLine);
  const tool = str(call?.name);
  const mapped = tool === "run_command" ? "Bash" : tool === "read_file" ? "Read" : tool === "edit_file" ? "Edit" : tool === "write_file" ? "Write" : undefined;
  if (!mapped) return null;
  const tool_input = mapped === "Bash" ? { command: str(args?.CommandLine) } : {
    file_path, ...(mapped === "Read" ? { offset: start, limit: end && (!start || end >= start) ? end - (start ?? 1) + 1 : undefined } : {}),
  };
  return { command, input: { ...base, tool_name: mapped, tool_use_id: str(call?.id), tool_input,
    ...(event === "PostToolUse" ? { tool_response: raw.toolResult ?? raw.toolResponse, tool_error: str(raw.error) } : {}) } };
}

const positiveLine = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;

function antigravityOut(event: string, out: Out): Raw | null {
  const h = hso(out);
  if (event === "SessionStart" || event === "PreInvocation") {
    const context = str(h?.additionalContext);
    return context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {};
  }
  if (event !== "PreToolUse") return {};
  // Antigravity rejects `{}` on PreToolUse as a denial; empty stdout abstains so Antigravity
  // applies its own permission checks instead of force-allowing or denying unrelated calls.
  if (!h) return null;
  const decision = h.permissionDecision;
  if (decision === "deny" || decision === "ask") {
    const reason = str(h.permissionDecisionReason) ?? str(h.additionalContext);
    return { decision, ...(reason ? { reason } : {}) };
  }
  if (decision !== "allow") return null;
  const input = h.updatedInput as Raw | undefined;
  const command = str(input?.command);
  if (command) return { decision: "allow", overwrite: { CommandLine: command } };
  const limit = positiveLine(input?.limit);
  const start = positiveLine(input?.offset) ?? 1;
  const end = limit === undefined ? undefined : positiveLine(start + limit - 1);
  return end ? { decision: "allow", overwrite: { StartLine: start, EndLine: end } } : null;
}

// ---------- Cursor ----------

function cursorIn(event: string, raw: Raw): { command: string; input: HookInput } | null {
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  const base: HookInput = {
    session_id: str(raw.conversation_id),
    cwd: str(raw.cwd) ?? str(roots[0]),
    hook_event_name: event,
  };
  if (event === "beforeReadFile") return { command: "pre-tool", input: { ...base, tool_name: "Read", tool_input: { file_path: str(raw.file_path) } } };
  if (event === "beforeShellExecution") return { command: "pre-tool", input: { ...base, tool_name: "Bash", tool_input: { command: str(raw.command) } } };
  return null;
}

function cursorOut(event: string, out: Out): Record<string, unknown> {
  const h = hso(out);
  const decision = str(h?.permissionDecision);
  const trimmed = decision === "allow" && !!h?.updatedInput;
  const reason = str(h?.permissionDecisionReason) ?? str(h?.additionalContext) ?? "";
  const note = str(out?.systemMessage) ?? reason;
  // Cursor cannot trim a read, so the read the gate would have cut goes the way of a deny.
  if (decision === "deny" || trimmed) {
    return event === "beforeShellExecution" ? { permission: "deny", user_message: note, agent_message: reason } : { permission: "deny", user_message: note || reason };
  }
  // A read has no "ask" in Cursor; when unsure, the read goes ahead.
  if (decision === "ask" && event === "beforeShellExecution") return { permission: "ask", user_message: note, agent_message: reason };
  return { permission: "allow" };
}

// ---------- helpers ----------

function hso(out: Out): Raw | undefined {
  return (out?.hookSpecificOutput as Raw | undefined) ?? undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
