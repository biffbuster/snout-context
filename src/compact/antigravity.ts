/** Convert Antigravity journey steps to the shared session fact input. */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { boundedRead, editPath, inside } from "./recording.js";

const APP_DIRS = ["antigravity-cli", "antigravity", "antigravity-ide"];
type Row = Record<string, unknown>;
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const string = (value: unknown) => typeof value === "string" ? value : undefined;

function sessionPath(file: string, root: string, projectDir: string, session?: string): string | undefined {
  if (!/\.jsonl$/i.test(file)) return;
  const override = process.env.ANTIGRAVITY_HOME;
  const home = resolve(override || process.env.HOME || process.env.USERPROFILE || homedir());
  const logicalRoot = resolve(projectDir);
  const requested = file.startsWith("~/") ? resolve(home, file.slice(2)) : resolve(root, file);
  const actual = realpathSync(requested);
  if ((inside(relative(root, requested)) || inside(relative(logicalRoot, requested))) && inside(relative(root, actual))) return actual;
  if (!session || !/^[\w-]{1,128}$/.test(session) || !/^transcript[^\\/]*\.jsonl$/i.test(basename(file))) return;
  const locations = APP_DIRS.map((app) => join(".gemini", app));
  if (override) locations.push("");
  const realHome = realpathSync(home);
  const logs = join("brain", session, ".system_generated", "logs");
  if (locations.some((dir) =>
    (!relative(join(home, dir, logs), dirname(requested)) || !relative(join(realHome, dir, logs), dirname(requested))) &&
    !relative(join(realHome, dir, logs), dirname(actual)))) return actual;
}

function userRequest(content: string): string {
  const stripped = content.replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g, "");
  if (stripped.includes("<USER_REQUEST>"))
    return /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(stripped)?.[1]?.trim() ?? "";
  return stripped.trim();
}

function decode(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function contentOf(row: Row): string {
  return string(row.content) ?? string(row.response) ?? string(row.text) ?? "";
}

type Command = { id: string; nativeId?: string; step: number };

function commandResult(row: Row, pending: Command[]): { command: Command; content: string; failed: boolean; exitCode: number } | undefined {
  const output = /^Command exited with code (-?\d+)\.?\s*(?:Command output:\s*)?([\s\S]*)$/i.exec(contentOf(row).trim());
  if (!output) return;
  const id = string(row.tool_call_id ?? row.toolCallId);
  const step = row.tool_step_index ?? row.parent_step_index;
  const index = pending.findIndex((call) => call.step < (row.step_index as number) &&
    (id === undefined || call.nativeId === id) && (step === undefined || call.step === step));
  if (index < 0) return;
  const [command] = pending.splice(index, 1);
  const code = Number(output[1]);
  const body = output[2]!.trim();
  const failed = code !== 0;
  // Preserve a diagnostic when the command emits no error line, and make its exit status win
  // over a passing count printed earlier by a runner.
  const content = failed ? "ShellError: Command exited with code " + code + ".\n" + body + "\nFAIL" : body;
  return { command: command!, content, failed, exitCode: code };
}

export function readAntigravityTranscript(file: string, projectDir: string, session?: string, cwd = projectDir) {
  try {
    const root = realpathSync(projectDir);
    const path = sessionPath(file, root, projectDir, session);
    const text = path && boundedRead(path);
    if (!text) return null;
    const steps: Row[] = [];
    for (const line of text.split("\n")) {
      let row: Row;
      try { row = object(JSON.parse(line)); } catch { continue; }
      if (Number.isSafeInteger(row.step_index) && ["USER_INPUT", "PLANNER_RESPONSE", "GENERIC"].includes(String(row.type))) steps.push(row);
    }
    if (!steps.length) return null;
    steps.sort((a, b) => (a.step_index as number) - (b.step_index as number));
    const readFiles = new Set<string>();
    const rows: string[] = [];
    const emit = (type: string, content: unknown, model?: string) => rows.push(JSON.stringify({ type, message: { content, model } }));
    const pending: Command[] = [];
    let startedAt: number | undefined;
    for (const row of steps) {
      if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT") {
        const text = userRequest(contentOf(row));
        if (text) {
          emit("user", text);
          const stamp = Date.parse(string(row.created_at) ?? "");
          if (Number.isFinite(stamp)) startedAt ??= stamp;
        }
      } else if (row.type === "PLANNER_RESPONSE") {
        const model = string(row.model ?? row.model_name ?? row.modelName);
        const response = contentOf(row);
        const content: Row[] = response ? [{ type: "text", text: response }] : [];
        const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
        for (const [i, raw] of calls.entries()) {
          const call = object(raw);
          const args = object(decode(call.args));
          const step = row.step_index as number;
          const id = "antigravity-" + step + "-" + i;
          const status = String(call.status ?? row.status ?? "");
          if (/error|fail|cancel|reject|skip/i.test(status)) continue;
          if (call.name === "run_command") {
            const command = string(decode(args.CommandLine));
            if (command) {
              pending.push({ id, nativeId: string(call.id), step });
              content.push({ type: "tool_use", name: "Bash", id, input: { command } });
            }
          } else if (call.name === "read_file" || call.name === "edit_file" || call.name === "write_file") {
            const file_path = editPath(decode(args.Path), root, cwd, projectDir);
            if (!file_path) continue;
            if (call.name === "read_file") {
              if (readFiles.size < 40) readFiles.add(file_path);
            } else content.push({ type: "tool_use", name: "Edit", id, input: { file_path } });
          }
        }
        if (content.length || model) emit("assistant", content, model);
      } else if (row.type === "GENERIC") {
        const result = commandResult(row, pending);
        if (result) emit("user", [{ type: "tool_result", tool_use_id: result.command.id,
          content: result.content, is_error: result.failed, exitCode: result.exitCode }]);
      }
    }
    return rows.length ? { rows, startedAt, readFiles: [...readFiles] } : null;
  } catch {
    return null;
  }
}
