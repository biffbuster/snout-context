/**
 * Run one chat turn on a coding agent's own CLI and stream what it does. The CLI keeps its own
 * session; Snout only remembers the session id so the next turn on the same agent can resume it.
 */
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { constants as osConstants } from "node:os";
import { scrub } from "../memory/history.js";
import { costOf } from "../spend/prices.js";
import { resolveSendBin, SEND_MODEL, type SendInvocation } from "../context/send.js";
import { safeText } from "../util/safe.js";
import { HARNESS_AGENTS, parseAgentLine, type HarnessAgent, type HarnessEvent, type HarnessTokens } from "./stream.js";

export interface TurnRequest {
  agent: HarnessAgent;
  prompt: string;
  model?: string;
  /** The agent's own session id from an earlier turn. */
  resume?: string;
  /** Let the agent edit files: Claude accepts edits, Codex runs in its workspace-write sandbox. */
  write?: boolean;
  /** Codex reports a resumed session's running total; what earlier turns of it already counted. */
  baseline?: HarnessTokens;
}
export interface TurnSummary {
  agent: HarnessAgent;
  model?: string;
  sessionId?: string;
  ok: boolean;
  exitCode: number;
  tokens: HarnessTokens;
  /** Prompt size of the last model call, when the agent reports it per call. */
  contextTokens?: number;
  /** API list price of the turn. Absent when the model has no known price. */
  costUsd?: number;
  durationMs: number;
  /** The agent's last message, bounded. */
  reply: string;
  error?: string;
}
export interface TurnOptions {
  resolveBin?: (name: string) => SendInvocation | undefined;
  onEvent?: (event: HarnessEvent) => void;
  signal?: AbortSignal;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const MAX_LINE = 1_048_576;
const MAX_STDERR = 4_096;

export function buildTurnInvocation(request: TurnRequest, resolveBin: TurnOptions["resolveBin"] = resolveSendBin): SendInvocation {
  const { agent, prompt, model, resume, write } = request;
  if (!HARNESS_AGENTS.includes(agent)) throw new Error("Choose claude, codex or antigravity.");
  if (!prompt.trim() || prompt.includes("\0")) throw new Error("Provide nonempty prompt text without NUL characters.");
  // Both CLIs would read a dash-led prompt as a flag.
  if (prompt.startsWith("-")) throw new Error("A prompt cannot start with a dash.");
  if (model !== undefined && !SEND_MODEL.test(model)) throw new Error("Invalid model name. Use up to 80 letters, digits, or ._:/-.");
  if (resume !== undefined && !SESSION_ID.test(resume)) throw new Error("Invalid session id.");
  const bin = agent === "antigravity" ? resolveBin("agy") ?? resolveBin("antigravity") : resolveBin(agent);
  if (!bin || !isAbsolute(bin.file)) throw new Error(`No usable ${agent} CLI on PATH.`);
  if (process.platform === "win32" && !/\.(?:exe|com)$/i.test(bin.file)) throw new Error("Windows relays require a native executable or a resolved Node entry point.");
  const modelArgs = model ? (agent === "claude" ? ["--model", model] : ["-m", model]) : [];
  const args = agent === "antigravity"
    ? ["--output-format", "stream-json", ...(model ? ["--model", model] : []), ...(write ? ["--mode", "accept-edits"] : []), ...(resume ? ["--resume", resume] : []), "-p", prompt]
    : agent === "claude"
    ? ["-p", "--output-format", "stream-json", "--verbose", ...modelArgs, ...(write ? ["--permission-mode", "acceptEdits"] : []), ...(resume ? ["--resume", resume] : []), prompt]
    : ["exec", ...(resume ? ["resume"] : []), "--json", ...modelArgs,
      ...(write ? ["-c", 'sandbox_mode="workspace-write"'] : []), ...(resume ? [resume] : []), prompt];
  return { file: bin.file, args: [...bin.args, ...args] };
}

const zero = (): HarnessTokens => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

export function runTurn(projectDir: string, request: TurnRequest, options: TurnOptions = {}): Promise<TurnSummary> {
  const { agent } = request;
  if (options.signal?.aborted) {
    return Promise.resolve({ agent, ...(request.model ? { model: request.model } : {}), ok: false, exitCode: 130, tokens: zero(), durationMs: 0, reply: "", error: "Turn cancelled." });
  }
  const invocation = buildTurnInvocation(request, options.resolveBin);
  const started = performance.now();
  return new Promise((done, fail) => {
    let settled = false;
    const finish = (summary: TurnSummary) => { if (!settled) { settled = true; done(summary); } };
    const abortSummary = (model: string | undefined, reply: string): TurnSummary => ({
      agent, ...(model ? { model } : {}), ok: false, exitCode: 130, tokens: zero(),
      durationMs: Math.round(performance.now() - started), reply, error: "Turn cancelled.",
    });
    const child = spawn(invocation.file, invocation.args, { cwd: projectDir, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal: options.signal });
    let model = request.model, sessionId: string | undefined, contextTokens: number | undefined, reply = "", error: string | undefined;
    let result: Extract<HarnessEvent, { type: "result" }> | undefined;
    const summed = zero();
    const emit = (event: HarnessEvent) => {
      if (event.type === "session") { sessionId = event.sessionId; model ??= event.model; }
      if (event.type === "text") reply = event.text;
      if (event.type === "usage") {
        if (event.contextTokens !== undefined) contextTokens = event.contextTokens;
        for (const k of Object.keys(summed) as (keyof HarnessTokens)[]) summed[k] += event.tokens[k];
      }
      if (event.type === "result") result = event;
      if (event.type === "error") error = event.message;
      try { options.onEvent?.(event); } catch { /* A listener cannot stop the turn. */ }
    };
    let pending = "", textEmitted = false;
    const deltas = new Map<number, string>(), completed = new Set<number>();
    const parseLine = (line: string) => {
      if (line.length > MAX_LINE) return;
      if (agent === "antigravity") {
        try {
          const row = JSON.parse(line), step = row.step_update;
          if (row.event === "step_update" && step?.step_type === "agent_response" && Number.isInteger(step.step_index)) {
            const index = step.step_index;
            if (completed.has(index)) return;
            if (typeof step.text_delta === "string") deltas.set(index, ((deltas.get(index) ?? "") + step.text_delta).slice(0, 16_384));
            if (step.state !== "DONE") return;
            step.text_delta = deltas.get(index) ?? "";
            deltas.delete(index); completed.add(index);
            line = JSON.stringify(row);
          }
          if (row.event === "result" && !textEmitted && typeof row.result?.response === "string" && row.result.response.trim()) {
            emit({ type: "text", text: scrub(row.result.response).replace(/\0/g, "").slice(0, 16_384) }); textEmitted = true;
          }
        } catch { /* malformed lines are skipped by the parser */ }
      }
      for (const event of parseAgentLine(agent, line)) { if (event.type === "text") textEmitted = true; emit(event); }
    };
    const lines = (chunk: string, flush = false) => {
      pending += chunk;
      const parts = pending.split("\n");
      pending = flush ? "" : parts.pop() ?? "";
      if (pending.length > MAX_LINE) pending = "";
      for (const line of parts) parseLine(line.replace(/\r$/, ""));
    };
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => lines(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_STDERR); });
    child.once("error", (err) => {
      if ((err as NodeJS.ErrnoException).name === "AbortError") {
        if (child.pid === undefined) finish(abortSummary(model, reply));
        return;
      }
      if (!settled) { settled = true; fail(new Error(`Could not start ${agent}. Check its installation and execute permissions.`)); }
    });
    child.once("close", (code, signal) => {
      lines("", true);
      const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
      const ok = exitCode === 0 && result?.ok === true;
      // Claude's result totals every call in the turn; Codex reports the session so far once.
      const reported = result?.tokens ?? summed;
      const base = agent === "codex" && request.resume ? request.baseline : undefined;
      const tokens = base ? { input: Math.max(0, reported.input - base.input), cacheRead: Math.max(0, reported.cacheRead - base.cacheRead),
        cacheWrite: Math.max(0, reported.cacheWrite - base.cacheWrite), output: Math.max(0, reported.output - base.output) } : reported;
      const priced = model ? costOf(model, { input: tokens.input, cacheRead: tokens.cacheRead, cacheWrite5m: tokens.cacheWrite, cacheWrite1h: 0, output: tokens.output }) : null;
      const costUsd = result?.costUsd ?? priced ?? undefined;
      const lastErr = stderr.trim().split("\n").pop();
      const failure = ok ? undefined : result?.error ?? error ?? (lastErr ? safeText(scrub(lastErr), 240) : `${agent} exited with code ${exitCode}.`);
      finish({ agent, ...(model ? { model } : {}), ...(sessionId ? { sessionId } : {}), ok, exitCode, tokens,
        ...(contextTokens !== undefined ? { contextTokens } : {}), ...(costUsd !== undefined ? { costUsd } : {}),
        durationMs: Math.round(performance.now() - started), reply, ...(failure ? { error: failure } : {}) });
    });
  });
}
