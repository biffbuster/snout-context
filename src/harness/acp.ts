/**
 * One Agent Client Protocol connection per turn. The project receipt owns the session
 * ID. History replay during load must never become the current assistant reply.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { invocationEnv, type SendInvocation } from "../context/send.js";
import { scrub } from "../memory/history.js";
import { AGENT_CAPABILITIES, validSessionId } from "./agents.js";
import type { TurnOptions, TurnRequest, TurnSummary } from "./run.js";
import type { HarnessEvent, HarnessTokens } from "./stream.js";

const MAX_BYTES = 1_048_576;
const POLICY = '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n';

function usage(raw: Record<string, unknown> | undefined): HarnessTokens {
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
  const input = count(raw?.inputTokens), cached = Math.min(input, count(raw?.cachedReadTokens));
  return { input: input - cached, cacheRead: cached, cacheWrite: 0, output: count(raw?.outputTokens) };
}

export async function runAcp(projectDir: string, request: TurnRequest, invocation: SendInvocation, options: TurnOptions): Promise<TurnSummary> {
  const { agent, prompt, resume } = request;
  const name = AGENT_CAPABILITIES[agent].label;
  if (/^\s*[/$]/.test(prompt)) throw new Error("Describe the task in words. Workbench does not run agent commands.");
  const env = { ...invocationEnv(invocation), NO_BROWSER: "true" };
  const args = [...invocation.args];
  let privateDir: string | undefined;
  try {
    if (agent === "gemini") {
      // Plan mode alone may permit edits to a plan. Disable tool execution independently.
      privateDir = mkdtempSync(join(tmpdir(), "snout-gemini-"));
      const policy = join(privateDir, "readonly.toml");
      if (policy.includes(",")) throw new Error("Gemini CLI needs a temporary folder without commas.");
      writeFileSync(policy, POLICY, { flag: "wx", mode: 0o600 });
      args.push("--policy", policy, "--allowed-mcp-server-names", "snout-none-" + randomUUID());
      Object.assign(env, { GEMINI_CLI_NO_RELAUNCH: "1" });
    }
    return await connect();
  } finally {
    if (privateDir) rmSync(privateDir, { recursive: true, force: true, maxRetries: 3 });
  }

  function connect(): Promise<TurnSummary> {
    const start = performance.now();
    const cwd = resolve(projectDir);
    return new Promise((done) => {
      const child = spawn(invocation.file, args, { cwd, env, shell: false, windowsHide: true, stdio: "pipe" });
      if (child.pid) {
        try { options.onSpawn?.(child.pid); } catch { /* A listener must not strand the child. */ }
      }
      let id = 0, waiting = "", sessionId = "", pending = "", answer = "", bytes = 0;
      let outcome: TurnSummary | undefined;
      let timer: NodeJS.Timeout, killer: NodeJS.Timeout;
      const emit = (event: HarnessEvent) => {
        try { options.onEvent?.(event); } catch { /* A UI listener cannot cancel the turn. */ }
      };
      const write = (row: object) => {
        if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...row }) + "\n");
      };
      const finish = (error?: string, exitCode = error ? 1 : 0, tokens = usage(undefined), accessBlocked = false) => {
        if (outcome) return;
        clearTimeout(timer);
        const reply = error ? "" : scrub(answer).replace(/\0/g, "");
        outcome = { agent, ok: !error, exitCode, tokens, reply, durationMs: Math.round(performance.now() - start),
          ...(sessionId ? { sessionId } : {}), ...(error ? { error } : {}), ...(accessBlocked ? { accessBlocked: true } : {}) };
        options.signal?.removeEventListener("abort", abort);
        if (error && waiting === "session/prompt") write({ method:"session/cancel", params:{sessionId} });
        child.stdin.end();
        killer = setTimeout(() => child.kill(), 1000);
        killer.unref();
        if (reply) emit({ type: "text", text: reply });
        emit({ type: "result", ok: !error, tokens, ...(error ? {error} : {}) });
      };
      const abort = () => finish("Turn cancelled.", 130);
      const call = (method: string, params: object) => {
        waiting = method;
        clearTimeout(timer);
        timer = setTimeout(() => finish(`${name} timed out. Check its sign-in and connection.`),
          method === "session/prompt" ? 180_000 : 45_000);
        write({ id: ++id, method, params });
      };
      const open = () => call(resume ? "session/load" : "session/new", {
        cwd, mcpServers: [], ...(resume ? {sessionId:resume} : {}),
      });
      const message = (line: string) => {
        if (outcome || !line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return finish(`${name} sent an invalid ACP message.`); }
        if (msg?.jsonrpc !== "2.0") return finish(`${name} sent an invalid ACP message.`);
        if (msg.method) {
          // No filesystem, terminal, credential, or permission grants from the client.
          if (msg.id != null) {
            if (msg.method === "session/request_permission")
              write({ id:msg.id, result:{outcome:{outcome:"cancelled"}} });
            else write({ id:msg.id, error:{code:-32601,message:"Unsupported client capability"} });
            return;
          }
          if (msg.method !== "session/update") return;
          // A load may replay history before it acknowledges the request. Check
          // the conversation even though replayed content is never displayed.
          if (waiting === "session/load") {
            if (msg.params?.sessionId !== resume) return finish("The history belongs to another conversation.");
            return;
          }
          if (waiting !== "session/prompt") return;
          if (msg.params?.sessionId !== sessionId) return finish("The reply belongs to another conversation.");
          const u = msg.params.update;
          if (u?.sessionUpdate !== "agent_message_chunk" || u.content?.type !== "text" || typeof u.content.text !== "string") return;
          if (u._meta?.reset === true) { answer = ""; bytes = 0; }
          bytes += Buffer.byteLength(u.content.text);
          if (bytes > MAX_BYTES) return finish(`${name} returned too much text.`);
          answer += u.content.text;
          return;
        }
        if (msg.id !== id) return finish(`${name} sent an unexpected response.`);
        const r = msg.result;
        if (msg.error || !r || typeof r !== "object" || Array.isArray(r)) {
          // Provider errors can include credentials, project paths and echoed prompts.
          const reason = typeof msg.error?.message === "string" ? msg.error.message : "";
          if (agent === "gemini" && /code assist for individuals|this client is no longer supported/i.test(reason))
            return finish("Google retired this Gemini CLI sign-in. Choose a Gemini API key or Vertex AI in Gemini CLI, or select Antigravity.", 1, undefined, true);
          if (msg.error?.code === -32000 || /authenticat|sign[ -]?in|credential|invalid api key/i.test(reason))
            return finish(`Sign in to ${name}, then send your message again.`, 1, undefined, true);
          return finish(waiting === "session/load" ? `${name} could not reopen the original conversation.` :
            `${name} could not complete ${waiting}. Check the CLI and account.`);
        }
        switch (waiting) {
          case "initialize": {
            if (r.protocolVersion !== 1) return finish(`${name} requires an unsupported ACP version.`);
            if (resume && r.agentCapabilities?.loadSession !== true)
              return finish(`${name} cannot reopen this conversation. Start a new chat with the saved handoff.`);
            if (agent === "grok" && Array.isArray(r.authMethods)) {
              const methods = r.authMethods.map((item: {id?:string})=>item?.id);
              const methodId = process.env.XAI_API_KEY && methods.includes("xai.api_key") ? "xai.api_key" :
                methods.includes("cached_token") ? "cached_token" : undefined;
              if (methodId) return call("authenticate", {methodId, _meta:{headless:true}});
            }
            return open();
          }
          case "authenticate": return open();
          case "session/new":
          case "session/load": {
            // A successful ACP load acknowledges the exact requested ID. Some agents omit it in the response.
            const actual = waiting === "session/load" && !Object.hasOwn(r, "sessionId") ? resume : r.sessionId;
            if (!validSessionId(agent, actual) || (resume && resume !== actual))
              return finish(`${name} did not confirm the requested conversation.`);
            if (agent === "gemini" && r.modes?.currentModeId !== "plan")
              return finish("Gemini CLI did not confirm plan mode. Check the project's trust settings. Nothing was sent.");
            sessionId = actual;
            emit({ type: "session", sessionId });
            if (!outcome) call("session/prompt", { sessionId, prompt: [{ type:"text", text:prompt }] });
            return;
          }
          case "session/prompt": {
            // A terminal response already closed the prompt. Keep any reported
            // usage even when the partial text cannot become a checkpoint.
            waiting = "";
            const tokens = usage(r.usage);
            if (r.stopReason === "cancelled") return finish("Turn cancelled.", 130, tokens);
            if (r.stopReason !== "end_turn" || !answer.trim())
              return finish(`${name} returned no completed reply. Check the conversation before retrying.`, 1, tokens);
            return finish(undefined, 0, tokens);
          }
        }
      };
      options.signal?.addEventListener("abort", abort, { once:true });
      child.stderr.resume();
      child.stdin.on("error", () => finish(`${name} stopped accepting requests.`));
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        if (outcome) return;
        pending += data;
        let at;
        while (!outcome && (at = pending.indexOf("\n")) !== -1) {
          if (at > MAX_BYTES) return finish(`${name} returned an oversized message.`);
          message(pending.slice(0,at)); pending = pending.slice(at+1);
        }
        if (pending.length > MAX_BYTES) finish(`${name} returned an oversized message.`);
      });
      child.once("error", () => finish(`Could not start ${name}. Check its installation.`));
      child.once("close", () => {
        if (!outcome) finish(`${name} disconnected before the reply finished.`);
        clearTimeout(killer);
        done(outcome!);
      });
      if (options.signal?.aborted) abort();
      else call("initialize", { protocolVersion:1, clientCapabilities:{} });
    });
  }
}
