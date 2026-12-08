/** Gemini CLI recordings translated to the rows consumed by the shared fact extractor. */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { boundedRead, editPath, inside } from "./recording.js";

const EDITS = new Set(["write_file", "replace", "edit_file"]);
type Row = Record<string, unknown>;
const object = (x: unknown): Row => x && typeof x === "object" && !Array.isArray(x) ? x as Row : {};
const string = (x: unknown): string | undefined => typeof x === "string" ? x : undefined;
const array = (x: unknown): unknown[] => Array.isArray(x) ? x : [];

function sessionPath(file: string, root: string, projectDir: string): string | undefined {
  if (!/\.(?:json|jsonl)$/i.test(file)) return;
  const logicalRoot = resolve(projectDir);
  const requested = resolve(root, file);
  const actual = realpathSync(requested);
  if ((inside(relative(root, requested)) || inside(relative(logicalRoot, requested))) && inside(relative(root, actual))) return actual;
  // Gemini CLI stores its session transcripts in <home>/.gemini/tmp/<project>/chats.
  const logicalHome = resolve(process.env.GEMINI_CLI_HOME || homedir());
  const logicalTemp = join(logicalHome, ".gemini", "tmp");
  const realTemp = join(realpathSync(logicalHome), ".gemini", "tmp");
  const chatPath = (path: string, base: string) => {
    const rel = relative(base, path);
    return inside(rel) && /^[^\\/]+[\\/]chats[\\/]session-[^\\/]+\.(?:json|jsonl)$/i.test(rel);
  };
  if ((chatPath(requested, logicalTemp) || chatPath(requested, realTemp)) && chatPath(actual, realpathSync(realTemp))) return actual;
}

function recording(text: string): { metadata: Row; messages: Row[] } | undefined {
  // Legacy recordings are a JSON object. Modern recordings append metadata, messages and patches.
  try {
    const entry = object(JSON.parse(text));
    if (Array.isArray(entry.messages)) return { metadata: entry, messages: entry.messages.map(object) };
    if (!Object.keys(entry).length) return;
  } catch { /* attempt the JSONL format */ }

  let metadata: Row = {};
  const messages = new Map<string, Row>();
  let sequence = 0;
  const add = (entry: Row) => messages.set(string(entry.id) ?? "stream-" + sequence++, entry);
  function patch(entry: Row): void {
    const id = string(entry.id);
    const message = id && messages.get(id);
    if (!message) return;
    if (entry.content !== undefined) message.content = entry.content;
    if (entry.displayContent !== undefined) message.displayContent = entry.displayContent;
    if (Array.isArray(entry.toolCalls)) {
      const updates = new Map(entry.toolCalls.map(object).map((tool) => [tool.id, tool]));
      message.toolCalls = array(message.toolCalls).map(object).map((tool) => ({ ...tool, ...updates.get(tool.id) }));
    }
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: Row;
    try { entry = object(JSON.parse(line)); } catch { continue; }
    if (entry.$set) {
      const update = object(entry.$set);
      metadata = { ...metadata, ...update };
      if (Array.isArray(update.messages)) {
        messages.clear();
        for (const message of update.messages) add(object(message));
      }
      continue;
    }
    if (entry.$rewindTo !== undefined) {
      let reached = !messages.has(String(entry.$rewindTo));
      for (const key of messages.keys()) {
        if (key === entry.$rewindTo) reached = true;
        if (reached) messages.delete(key);
      }
      continue;
    }
    if (entry.$patch) {
      const change = object(entry.$patch);
      patch(change);
      for (const update of array(change.updates)) patch(object(update));
      for (const id of array(change.removeIds)) if (typeof id === "string") messages.delete(id);
      if (Array.isArray(change.orderIds)) {
        const ordered = change.orderIds.filter((id): id is string => typeof id === "string" && messages.has(id))
          .map((id): [string, Row] => [id, messages.get(id)!]);
        for (const [id] of ordered) messages.delete(id);
        for (const [id, message] of ordered) messages.set(id, message);
      }
      continue;
    }
    if (typeof entry.sessionId === "string" || entry.type === "init") metadata = { ...metadata, ...entry };
    if (entry.type === "init") continue;
    if (entry.type || entry.role) add(entry);
  }
  return messages.size ? { metadata, messages: [...messages.values()] } : undefined;
}

function textParts(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => string(part) ?? string(object(part).text) ?? "").join("\n");
  return string(object(value).text) ?? "";
}

function userText(entry: Row): string {
  if (entry.displayContent === undefined && array(entry.content ?? entry.parts).some((part) => object(part).functionResponse)) return "";
  // BeforeAgent appends this wrapper to the model's prompt. It is not the user's text.
  return textParts(entry.displayContent ?? entry.content ?? entry.parts)
    .replace(/<hook_context>[\s\S]*?(?:<\/hook_context>|$)/g, "")
    .replace(/<function_response>[\s\S]*?(?:<\/function_response>|$)/g, "").trim();
}

function shellEvidence(result: { output: string; failed: boolean }, failed: boolean): string {
  // A runner may print passing counts before its process fails. The exit status wins.
  if (!failed && !result.failed) return result.output;
  if (result.output) return result.output + "\nFAIL";
  return "Error: Shell command failed.\nFAIL";
}

function toolResult(value: unknown): { output: string; failed: boolean; exitCode?: number } {
  if (typeof value === "string") {
    return { output: value.replace(/^Output: /, ""), failed: /^Exit Code:\s*[1-9]\d*\s*$/m.test(value) };
  }
  let failed = false;
  let exitCode: number | undefined;
  const parts = Array.isArray(value) ? value : [value];
  const output = parts.map((part) => {
    if (typeof part === "string") return part;
    const row = object(part);
    const response = object(object(row.functionResponse).response ?? row.response ?? row);
    const code = response.exitCode ?? response.exit_code;
    if (typeof code === "number") exitCode = code;
    failed ||= (typeof code === "number" && code !== 0) || !!response.error;
    const data = response.output ?? response.content ?? response.text ?? object(response.error).message ?? response.error;
    return textParts(data);
  }).filter(Boolean).join("\n");
  failed ||= /^Exit Code:\s*[1-9]\d*\s*$/m.test(output);
  return { output: output.replace(/^Output: /, ""), failed, exitCode };
}

export function readGeminiTranscript(file: string, projectDir: string, session?: string) {
  try {
    const root = realpathSync(projectDir);
    const path = sessionPath(file, root, projectDir);
    const text = path && boundedRead(path);
    const log = text ? recording(text) : undefined;
    if (!log || log.metadata.kind === "subagent") return null;
    const recordedSession = log.metadata.sessionId ?? log.metadata.session_id;
    if (session && typeof recordedSession === "string" && recordedSession !== session) return null;
    // The CLI's home directory can hold other projects' chats. An external record must identify this session.
    if (!inside(relative(root, path!)) && (!session || recordedSession !== session)) return null;
    const started = string(log.metadata.startTime ?? log.metadata.timestamp) ??
      log.messages.map((message) => string(message.timestamp)).find(Boolean);
    const since = started ? Date.parse(started) : NaN;
    return { rows: geminiRows(log.messages, root, projectDir, string(log.metadata.model)), startedAt: Number.isFinite(since) ? since : undefined };
  } catch {
    return null;
  }
}

function* geminiRows(messages: Row[], root: string, projectDir: string, model?: string): Iterable<string> {
  const emit = (type: string, content: unknown, model?: string) => JSON.stringify({ type, message: { content, model } });
  const streamResults = new Map(messages.filter((entry) => entry.type === "tool_result")
    .map((entry) => [entry.tool_id ?? entry.tool_call_id, entry]));
  let nextId = 0;
  if (model) yield JSON.stringify({ type: "model", model });
  for (const message of messages) {
    const type = message.type === "message" ? message.role : message.type ?? message.role;
    if (type === "user") {
      const text = userText(message);
      if (text) yield emit("user", text);
      continue;
    }
    if (type === "tool_result") {
      const id = string(message.tool_id) ?? string(message.tool_call_id);
      const result = toolResult(message.output ?? message.result ?? message.content ?? message.error);
      const failed = result.failed || message.status === "error";
      if (id) yield emit("user", [{ type: "tool_result", tool_use_id: "gemini-" + id,
        content: shellEvidence(result, failed), is_error: failed, exitCode: result.exitCode }]);
      continue;
    }
    if (type !== "gemini" && type !== "assistant" && type !== "model" && type !== "tool_use") continue;
    const body = textParts(message.content ?? message.parts);
    const content: Row[] = body ? [{ type: "text", text: body }] : [];
    const results: Row[] = [];
    const calls = type === "tool_use" ? [message] : array(message.toolCalls).map(object);
    for (const call of calls) {
      if (call.status === "cancelled" || call.status === "skipped" || call.status === "rejected") continue;
      const name = string(call.name ?? call.tool_name);
      if (!name) continue;
      const args = object(call.args ?? call.parameters ?? call.tool_input);
      const id = "gemini-" + (string(call.tool_id ?? call.id) ?? nextId++);
      const result = toolResult(call.result);
      const streamStatus = streamResults.get(call.tool_id ?? call.id)?.status;
      if (EDITS.has(name) && (type === "tool_use" ? streamStatus === "success" : call.status !== "error" && !result.failed)) {
        const file = editPath(args.file_path ?? args.absolute_path ?? args.path, root, projectDir, projectDir);
        if (file) content.push({ type: "tool_use", id, name: "Edit", input: { file_path: file } });
      } else if (name === "run_shell_command" && typeof args.command === "string") {
        const directory = string(args.dir_path);
        let cwd = "";
        if (directory) {
          const resolvedDir = resolve(projectDir, directory);
          const relDir = inside(relative(root, resolvedDir)) ? relative(root, resolvedDir) : relative(resolve(projectDir), resolvedDir);
          if (!inside(relDir)) continue;
          cwd = relDir;
        }
        const command = cwd ? "cd " + JSON.stringify(cwd.split(sep).join("/")) + " && " + args.command : args.command;
        content.push({ type: "tool_use", id, name: "Bash", input: { command } });
        if (call.result != null || call.status === "error") {
          const failed = result.failed || call.status === "error";
          results.push({ type: "tool_result", tool_use_id: id, content: shellEvidence(result, failed), is_error: failed, exitCode: result.exitCode });
        }
      }
    }
    if (content.length || message.model) yield emit("assistant", content, string(message.model));
    if (results.length) yield emit("user", results);
  }
}
