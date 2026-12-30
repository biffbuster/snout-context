import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { projectHarness } from "../agents/init.js";
import { loadConfig, resolvePaths, type Config } from "../config.js";
import { estimateTokens } from "../ledger/tokens.js";
import { scrub } from "../memory/history.js";
import { workingState } from "../memory/memory.js";
import { containedPath, inside } from "../util/project-file.js";
import { safeText } from "../util/safe.js";
import { checkpointHead, handoffsDir, isHandoffId, listHandoffs, loadLatestHandoff, targetHandoff, writeHandoff } from "./handoff.js";
import { routeInProject, type TaskRoute } from "./route.js";
import { MODEL_TIERS, recordRouteOutcome } from "./route-ledger.js";

const TARGETS = ["claude", "codex", "antigravity", "gemini"] as const;
export type SendTarget = (typeof TARGETS)[number];
export interface SendInvocation { file: string; args: string[] }
export interface SendRequest {
  target: string;
  task: string;
  from?: string;
  model?: string;
  id?: string;
  noHandoff?: boolean;
  dryRun?: boolean;
  json?: boolean;
  write?: boolean;
}
interface SendRun {
  exitCode: number;
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
}
type ResolveBin = (name: string) => SendInvocation | undefined;
export interface SendOptions {
  resolveBin?: ResolveBin;
  runner?: (invocation: SendInvocation, cwd: string, capture: boolean) => Promise<SendRun>;
  /** The local UI binds sends to its selected workspace and guarded configuration. */
  projectOnly?: boolean;
  config?: Config;
}

export const SEND_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const TIERS = new Set(["fast", "balanced", "deep"]);
const MAX_OUTPUT = 16 * 1024;
const PATH_NAMES = /^[a-z][a-z0-9-]*$/;

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

/** Recognize the entry point in an npm shim as data. Never evaluate the batch file. */
function npmEntrypoint(shim: string): SendInvocation | undefined {
  try {
    const stat = statSync(shim);
    if (!stat.isFile() || stat.size > 8_192) return;
    const script = readFileSync(shim, "utf8");
    const entry = /(?:^|[ &\t])"(?:%dp0%|%~dp0)[\\/]?((?:node_modules[\\/]|\.\.[\\/])[a-z0-9@._/\\-]+\.(?:[cm]?js|exe))"[ \t]+%\*[ \t]*\r?$/im.exec(script)?.[1];
    if (!entry) return;
    const dir = dirname(shim);
    const local = /^\.\.[\\/]/.test(entry);
    if (local && basename(dir) !== ".bin") return;
    const modules = local ? dirname(dir) : join(dir, "node_modules");
    const file = containedPath(modules, resolve(dir, entry));
    if (!executable(file)) return;
    return /\.exe$/i.test(file) ? { file, args: [] } : { file: process.execPath, args: [file] };
  } catch { return undefined; }
}

/** Resolve absolute executable paths so the child cwd cannot change which program runs. */
export function resolveSendBin(name: string, env: NodeJS.ProcessEnv = process.env): SendInvocation | undefined {
  if (!PATH_NAMES.test(name)) return;
  const windows = process.platform === "win32";
  for (const item of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    const dir = item.replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const base = resolve(dir, name);
    if (!windows) {
      if (executable(base)) return { file: base, args: [] };
      continue;
    }
    for (const ext of [".exe", ".com"]) {
      if (executable(base + ext)) return { file: base + ext, args: [] };
    }
    const npm = npmEntrypoint(base + ".cmd");
    if (npm) return npm;
  }
}

export function resolveSendTargetBin(target: SendTarget | "grok", resolveBin: ResolveBin = resolveSendBin) {
  return target === "antigravity" ? resolveBin("agy") ?? resolveBin("antigravity") : resolveBin(target);
}

function sendTarget(name: string | null | undefined): SendTarget | undefined {
  const target = projectHarness(name ?? undefined);
  return TARGETS.find((candidate) => candidate === target);
}

export function buildSendInvocation(name: SendTarget | "agy", prompt: string, model?: string, resolveBin: ResolveBin = resolveSendBin, write = false): SendInvocation {
  const target = sendTarget(name);
  if (!target) throw new Error("Unsupported CLI target.");
  if (write && target !== "codex") throw new Error("--write is supported only for codex.");
  if (model !== undefined && !SEND_MODEL.test(model)) throw new Error("Invalid model name. Use up to 80 letters, digits, or ._:/-.");
  if (!prompt.trim() || prompt.includes("\0")) throw new Error("Provide nonempty prompt text without NUL characters.");
  // Some adapters take -p as a switch, others as a value. Refuse a flag-shaped prompt.
  if (prompt.startsWith("-")) throw new Error("A standalone task cannot start with a dash. Describe the task before its flags.");
  const bin = resolveSendTargetBin(target, resolveBin);
  if (!bin || !isAbsolute(bin.file)) throw new Error(`No usable ${target} CLI on PATH. Install its native executable or standard npm launcher.`);
  if (process.platform === "win32" && !/\.(?:exe|com)$/i.test(bin.file)) throw new Error("Windows relays require a native executable or a resolved Node entry point.");
  const modelArgs = model && target !== "antigravity" ? [target === "claude" ? "--model" : "-m", model] : [];
  const args = target === "codex" ? ["exec", ...(write ? ["-s", "workspace-write"] : []), ...modelArgs, prompt] : [...modelArgs, "-p", prompt];
  return { file: bin.file, args: [...bin.args, ...args] };
}

function outputBuffer() {
  const chunks: Buffer[] = [];
  let bytes = 0, truncated = false;
  return {
    push(chunk: Buffer) {
      if (bytes < MAX_OUTPUT) chunks.push(chunk.subarray(0, MAX_OUTPUT - bytes));
      bytes += chunk.length;
      truncated ||= bytes > MAX_OUTPUT;
    },
    read() {
      const buf = Buffer.concat(chunks);
      // Do not expose a partial line that might end inside a credential or UTF-8 character.
      return { text: scrub((truncated ? buf.subarray(0, buf.lastIndexOf(10) + 1) : buf).toString("utf8")), truncated };
    },
  };
}

// The desktop-only registered launcher conflicts with the standalone Windows
// npm Codex sandbox. Check the resolved entry point, never prompt text.
export function invocationEnv(invocation: SendInvocation): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === "win32" && invocation.file === process.execPath &&
      invocation.args[1] === "exec" && /[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(invocation.args[0] ?? ""))
    delete env.CODEX_WINDOWS_REGISTERED_CORE;
  return env;
}

function runChild(invocation: SendInvocation, cwd: string, capture: boolean): Promise<SendRun> {
  return new Promise((done, fail) => {
    const child = spawn(invocation.file, invocation.args, {
      env: invocationEnv(invocation), cwd, shell: false, windowsHide: true, stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit",
    });
    const stdout = outputBuffer(), stderr = outputBuffer();
    child.stdout?.on("data", stdout.push);
    child.stderr?.on("data", stderr.push);
    child.once("error", () => fail(new Error("Could not start the selected CLI. Check its installation and execute permissions.")));
    child.once("close", (code, signal) => {
      const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
      const out = stdout.read(), err = stderr.read();
      done({ exitCode, ...(capture ? { stdout: out.text, stderr: err.text, outputTruncated: out.truncated || err.truncated } : {}) });
    });
  });
}

export async function sendTask(projectDir: string, request: SendRequest, options: SendOptions = {}) {
  const { task, id, from } = request;
  if (!task.trim() || task.includes("\0")) throw new Error("Provide nonempty task text without NUL characters.");
  if (request.model !== undefined && !SEND_MODEL.test(request.model)) throw new Error("Invalid model name. Use up to 80 letters, digits, or ._:/-.");
  if (id !== undefined && !isHandoffId(id)) throw new Error("Invalid handoff id. Use a saved ho_ identifier.");
  if (id !== undefined && request.noHandoff) throw new Error("Choose either --id or --no-handoff.");
  if (from !== undefined && !projectHarness(from)) throw new Error("Unsupported source harness.");

  const paths = resolvePaths(projectDir, { readOnly: true, projectOnly: options.projectOnly });
  const storeRoot = !options.projectOnly && process.env.SNOUT_DIR ? paths.snoutDir : paths.projectDir;
  const checkStore = () => {
    containedPath(storeRoot, paths.snoutDir);
    containedPath(paths.snoutDir, paths.config);
    containedPath(paths.snoutDir, handoffsDir(paths.snoutDir));
    containedPath(paths.snoutDir, join(paths.snoutDir, "route-outcomes.jsonl"));
  };
  checkStore();
  const cfg = options.config ?? loadConfig(paths, { readOnly: true });
  let resolveBin = options.resolveBin ?? resolveSendBin;
  const routed = request.target === "auto";
  let target = sendTarget(request.target);
  let model = request.model;
  let route: TaskRoute;
  if (routed) {
    const available = new Map<SendTarget, SendInvocation>();
    for (const agent of TARGETS) {
      const bin = resolveSendTargetBin(agent, resolveBin);
      if (bin) available.set(agent, bin);
    }
    if (!available.size) throw new Error("No usable CLI on PATH. Install or add claude, codex, agy (or antigravity), or gemini.");
    route = routeInProject(paths.projectDir, task, from, cfg.routeProfiles, [...available.keys()], paths.snoutDir);
    target = sendTarget(route.profile.harness);
    if (!target) throw new Error("Could not select a runnable CLI.");
    const configured = cfg.routeProfiles?.[target]?.[route.tier];
    const explicit = typeof configured === "string" ? configured.trim() : "";
    if (!model && explicit === route.profile.model && !TIERS.has(explicit.toLowerCase()) && SEND_MODEL.test(explicit)) model = explicit;
    const bin = available.get(target);
    resolveBin = () => bin;
  }
  if (!target) throw new Error("Choose claude, codex, agy (or antigravity), gemini, or auto.");
  route ??= routeInProject(paths.projectDir, task, from, cfg.routeProfiles, [target], paths.snoutDir);
  if (target === "antigravity") model = undefined; // The prompt adapter does not require a model flag.
  // An explicit configured model can retry a cheaper tier and supply recovery evidence.
  const modelTier = model && MODEL_TIERS.find((tier) => cfg.routeProfiles?.[target]?.[tier]?.trim() === model);
  if (modelTier && modelTier !== route.tier) route = { ...route, tier: modelTier, calibrated: false, calibrationReason: undefined,
    estimatedTierCost: modelTier === "fast" ? "low" : modelTier === "deep" ? "high" : "medium", savingsNote: undefined };

  const head = request.dryRun && !request.noHandoff ? checkpointHead(paths.projectDir, true) : undefined;
  const loaded = request.noHandoff ? null : loadLatestHandoff(paths.projectDir, paths.snoutDir, { id, cfg, head });
  if (id && !loaded) throw new Error("No handoff found with that id.");
  const handoff = loaded && targetHandoff(target, loaded, paths.projectDir, cfg, paths.snoutDir);
  const prompt = handoff ? `${handoff.prompt}\n\nTask:\n${task}` : task;
  const invocation = buildSendInvocation(target, prompt, model, resolveBin, request.write);
  const plan = {
    target, routed, model: model ? scrub(model) : null,
    shape: route.shape, tier: route.tier, calibrated: route.calibrated,
    calibrationReason: route.calibrationReason, estimatedTierCost: route.estimatedTierCost, savingsNote: route.savingsNote,
    command: { file: scrub(invocation.file), args: invocation.args.map(scrub) },
    usedHandoffId: handoff?.packet.id ?? null,
    driftedFiles: handoff?.drift.driftedFiles ?? [],
    handoffTokensEst: handoff?.tokensEst ?? 0,
    promptTokensEst: estimateTokens(Buffer.byteLength(prompt), "resume.md"),
  };
  if (request.dryRun) return { ...plan, dryRun: true as const, exitCode: null, postHandoffId: null };

  const latestFromTarget = () => listHandoffs(paths.snoutDir, { cfg }).find((packet) => projectHarness(packet.sourceHarness) === target);
  const previous = latestFromTarget();
  const startedAt = Date.now();
  const started = performance.now();
  const result = await (options.runner ?? runChild)(invocation, paths.projectDir, !!request.json);
  const durationMs = Math.round(performance.now() - started);
  let routeOutcomeError: string | undefined;
  try {
    checkStore();
    recordRouteOutcome(paths.projectDir, paths.snoutDir, { v: 1, ts: new Date().toISOString(), shape: route.shape,
      tier: route.tier, harness: target, model, exitCode: result.exitCode, passed: result.exitCode === 0,
      durationMs, promptTokensEst: plan.promptTokensEst });
  } catch (err) { routeOutcomeError = safeText(scrub((err as Error).message), 240); }
  let postHandoffId: string | null = null;
  let postHandoffError: string | undefined;
  if (result.exitCode === 0) {
    try {
      checkStore();
      const after = latestFromTarget();
      if (after && Date.parse(after.createdAt) >= startedAt && (after.id !== previous?.id || after.createdAt !== previous.createdAt)) {
        postHandoffId = after.id;
      } else {
        const { dirty, branch } = workingState(paths.projectDir);
        postHandoffId = writeHandoff(paths.projectDir, paths.snoutDir, {
          sourceHarness: target, sourceModel: model, objective: scrub(task), branch,
          changedFiles: [...dirty].filter((file) => !inside(paths.snoutDir, resolve(paths.projectDir, file))),
        }, { cfg }).id;
      }
    } catch (err) {
      postHandoffError = safeText(scrub((err as Error).message), 240);
    }
  }
  return { ...plan, ...result, dryRun: false as const, postHandoffId, ...(postHandoffError ? { postHandoffError } : {}), ...(routeOutcomeError ? { routeOutcomeError } : {}) };
}
