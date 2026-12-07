/**
 * Single entry point for every hook event and every slash command.
 *
 * Protocol rules, all of them load-bearing:
 *   - stdout carries the hook JSON response and nothing else. Diagnostics go to stderr.
 *   - we always exit 0. A non-zero exit from a context classifier would turn our failure
 *     into the user's failure, and the plugin's worst case must be being useless.
 *   - no top-level throw can escape. Every handler is wrapped.
 *
 * A note on token cost: this plugin exists to save tokens, so it must not spend them.
 * User-facing text goes in `systemMessage`, which the user reads and the model never sees.
 * We deliberately emit no `additionalContext` in Phase 0.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync, type Dirent } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { attach, configDir, ensureDir, loadConfig, isValidMode, readLayer, resolvePaths, userConfigPath, configSource, writeConfigKey, DEFAULTS, type Config, type Paths } from "./config.js";
import { applyMode, bandOf, decide, searchHint, withOverride, worthGating, THRESHOLDS, type Band } from "./gate/decide.js";
import { fingerprintOf, scoreFile, sizeOf, tier0, toRel } from "./gate/tier0.js";
import { labelOf } from "./gate/rules.js";
import { summarize, type ScannedFile, type Summary } from "./gate/summary.js";
import { dumpTargets, rangeRead, readTargets } from "./gate/bash.js";
import { boundedPowerShellRead, powerShellDumpTargets, powerShellRangeRead, powerShellSearchHint } from "./gate/powershell.js";
import { outline } from "./gate/outline.js";
import { splitGrepOutput } from "./gate/grep.js";
import { outputSavedAside, responseBytes, responseText } from "./gate/response.js";
import { appendRow, loadState, readDecisions, readRows, readTurns, recordedSession, rotateIfLarge, saveState, type SessionState } from "./ledger/store.js";
import { estimateTokens, fmtTokens, readTranscriptUsage } from "./ledger/tokens.js";
import { percentile, renderReport, totalsOf, JEV_USD_PER_MTOK } from "./ledger/report.js";
import { claudeMdLine, tipsOf, type Tip } from "./ledger/tips.js";
import { renderStatusline } from "./ledger/statusline.js";
import type { Decision, DecisionRow, HookInput, SessionAgent, TurnRow, Verdict } from "./types.js";
import { debug, recordError } from "./util/log.js";
import { safePath, safeText } from "./util/safe.js";
import { writeAtomic } from "./util/atomic.js";
import { AGENTS, canonicalAgent, fromInternal, isAgent, toInternal } from "./agents/adapt.js";
import { version as VERSION } from "../package.json";
import { agentHooksFile, codexHooksBesidePlugin, detectHarnesses, initAgent, needsSharedSkill, PLUGIN_FLAG, projectHarness, removeAgent, type ProjectHarness } from "./agents/init.js";
import { addMcp, mcpConfigFile, removeMcp, setupDesktop, type McpClient } from "./agents/mcp-init.js";
import { startMcp } from "./mcp.js";
import { createRequire } from "node:module";
import { compactionWhatIf, COMPACTION_COSTS, renderReplay, replaySession, totals, type HookRunner } from "./replay/replay.js";
import { antigravitySessionFacts, codexSessionFacts, geminiSessionFacts, sessionFacts, type SessionFacts } from "./compact/memory.js";
import { editPath } from "./compact/recording.js";
import { changeMode, installGate, refreshGate, removeGate, HOOK_PORT, isSnoutUrl } from "./gate/install.js";
import { CLAUDE_COMPACT_RESERVE, clearCompactPoint, compactPoint, DEFAULT_COMPACT_AT, fmtCompactAt, MIN_COMPACT_AT, parseCompactAt, setCompactPoint } from "./gate/compact.js";
import { readSpend } from "./spend/usage.js";
import { summarizeSpend } from "./spend/summary.js";
import { PRICES_AS_OF } from "./spend/prices.js";
import { dailyAggregates, summarizeLedger } from "./ledger/summary.js";
import { scorePrompt, scoreWithJev } from "./coach/coach.js";
import { kindOf, squeeze } from "./squeeze/squeeze.js";
import { mcpBlocks, mcpPlainText, trimMcp } from "./squeeze/mcp.js";
import { auditServers, disableHint } from "./audit/mcp-servers.js";
import { archiveFiles, auditContext, listArchives, renderAudit, renderMap, restoreArchive, toJson } from "./audit/context.js";
import { auditCi, renderCi } from "./audit/ci.js";
import { docWindow, type DocWindow } from "./gate/longdoc.js";
import { afterCompaction, asksToContinue, captureSession, COMMITS, continuesWork, embedKey, embedText, withoutStaleClaims, forgetCard, leftOff, LEFT_OFF_DAYS, linkCommit, listCards, packVector, readCard, readCards, readVectors, recall, renderRecall, repoBrief, shareMemory, unpackVector, withShellEdits, workCards, workingState, writeVectors, CARD_KIND, cardsDir } from "./memory/memory.js";
import { memoryFetch, memoryHint, memorySearch, prepareHistorySearch, recentIndex, type MemoryContext } from "./memory/tools.js";
import { commandFiles, fileHistoryNotes, fileHistoryStateFile, type FileHistoryState } from "./memory/file-history.js";
import { catchUpSession, claimImport, githubNudge, sessionStartedAt, HIST_KIND, importHistory, readImportState, scrub, type ImportResult } from "./memory/history.js";
import { applyDistilled, installedFor, keepSuggestion, rejectSuggestion, replaceOlder, retireElsewhere, retireInstalled, retireOneOff, suggestions } from "./memory/distill.js";
import { coveredBy, instructionText, lastUses, nearDuplicate, restoreObservation, retireUnused, verification } from "./memory/quality.js";
import { lessonQuestion, parseLessons } from "./memory/lessons.js";
import { approved as approvedLesson, approveLesson, checkProposals, editLesson, lessonCite, lessonDetail, lessons as allLessons, proposals, proposeLesson, proposeSessionLesson, rejectLesson, replaceLesson } from "./memory/review.js";
import { installMemorySkill, memorySkillPath, promote, promotionPreview, removeMemorySkill } from "./memory/skill.js";
import { cite, factKey, FACTS_HEAD, fittingLessons, heldBack, MAX_PROMPT_NOTES, rankedFit, staleClaims, verified } from "./memory/facts.js";
import { onPath } from "./util/path.js";
import { containedPath, inside, projectTextFile } from "./util/project-file.js";
import { acceptObservation, addObservation, archiveObservation, deleteObservation, shareObservation, listObservations, localViewer, MEMORY_BUDGET, memoryBlock, migratePrefs, OBS_KIND, projectKey, recallable, sessionViewer, storesFor, supersedeObservation, userPrincipal, type MemoryBlock, type ObsKind, type Observation } from "./memory/store.js";
import { indexStatus, rebuildIndex } from "./memory/sqlite.js";
import { readRecallDecisions, recallOutcomes, summarizeRecall } from "./memory/receipts.js";
import { forgetPref, judgeAndSave, prefCandidates, readPrefs } from "./memory/prefs.js";
import { installModel, loadEmbedder, MODEL, modelDir, modelReady, removeModel } from "./memory/embed.js";
import { prepareMeaning, semanticOn } from "./memory/semantic.js";
import { buildMap, candidates, renderCandidates, shouldSuggest, type RepoMap } from "./map/map.js";
import { renderCodeSearch, searchSymbols } from "./map/symbols.js";
import { renderDocSearch, searchDocSections } from "./map/docs.js";
import { copyHandoff, handoffFromFacts, listHandoffs, loadLatestHandoff, prepareHandoff, renderHandoff, writeHandoff } from "./context/handoff.js";
import { renderRoute, routeInProject } from "./context/route.js";
import { readRouteOutcomes, summarizeRouteOutcomes } from "./context/route-ledger.js";
import { sendTask, type SendRequest } from "./context/send.js";
import { carryRepoProfile, clearRepoProfile, detectRepoProfile, loadRepoProfile, renderRepoProfile, updateRepoProfileFromFacts } from "./context/profile.js";
import { startUiServer } from "./ui/server.js";
import { pathsIn } from "./memory/retrieve.js";
import { compareArms, readTrialLog, renderEconomicsReport } from "./ledger/economics.js";
import { closeReadsDb, forgetReads, rememberRead, repeatOf, repeatOutput, requestedWindow, returnedWindow } from "./gate/repeat.js";

/** This bundle, by absolute path: what the gate hook runs. */
const BIN = resolve(process.argv[1] ?? "dist/snout.mjs");

/** When the current hook call started. A one-shot hook starts at process start; `snout serve` resets it per request. */
let requestStart = 0;
const elapsedMs = () => Math.round(performance.now() - requestStart);

const HOOK_EVENTS = new Set(["session-start", "prompt-submit", "pre-tool", "post-tool", "pre-compact", "stop", "squeeze", "file-history"]);

/** The hooks that ship non-blocking. `pre-tool` is opt-in, so its absence is not a fault. */
const RECORDING_HOOKS = ["session-start", "prompt-submit", "post-tool", "pre-compact", "stop"];

/** Tools whose reads we classify. Grep/Glob are observed but never gated in Phase 0. */
const GATED_TOOLS = new Set(["Read", "NotebookRead"]);

/** Set when main leaves async work running; it then ends the process itself. */
let pending = false;

function main(): void {
  const command = process.argv[2] ?? "status";
  if (command === "send") {
    pending = true;
    void cmdSend(process.argv.slice(3));
    return;
  }
  if (command === "ui") {
    pending = true;
    void cmdUi(process.argv.slice(3)).catch((err) => {
      process.stderr.write(`snout ui: ${safeText((err as Error).message, 200)}\n`);
      process.exitCode = 1;
    });
    return;
  }
  // The MCP server owns stdin for its whole life, so it must start before the one-shot read.
  if (command === "mcp") {
    // `snout mcp [dir] [--tools snout_memory_search,snout_memory_fetch]`: only those tools are offered.
    const rest = process.argv.slice(3);
    const t = rest.indexOf("--tools");
    const only = t >= 0 ? new Set(String(rest[t + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) : undefined;
    const paths = resolvePaths(rest.find((a, i) => !a.startsWith("--") && (t < 0 || i !== t + 1)), { readOnly: true });
    containedPath(process.env.SNOUT_DIR ? paths.snoutDir : paths.projectDir, paths.config);
    attach(paths);
    return startMcp(paths.projectDir, loadConfig(paths, { readOnly: true }), VERSION, writeOut, only);
  }
  if (command === "serve") {
    if (process.argv.includes("--ensure")) {
      pending = true;
      // Ends on its own: process.exit() while fetch's sockets close trips a libuv assertion on
      // Windows (exit 127, about 3 in 10 runs after starting a new server).
      void ensureServer().catch((err) => recordError("ensureServer", err));
    }
    else startServer();
    return;
  }
  if (command === "audit") {
    void cmdAudit(process.argv.slice(3)).catch((err) => recordError("audit", err)).finally(() => process.exit(0));
    return;
  }
  if (command === "memory" && process.argv[3] === "model") {
    pending = true;
    void cmdMemoryModel(process.argv[4]).catch((err) => say(`snout memory model: ${safeText((err as Error).message, 200)}`)).finally(() => process.exit(0));
    return;
  }
  // Only hook invocations read JSON payloads from stdin; CLI commands must not block on open non-TTY pipes.
  const input = HOOK_EVENTS.has(command) || command === "hook" ? readHookInput() : {};
  if (command === "route") return cmdRoute(process.argv.slice(3));
  if (command === "profile") return cmdProfile(process.argv.slice(3));
  if (command === "handoff" && process.argv[3] === "to") {
    return cmdHandoffTo(resolvePaths(process.cwd(), { readOnly: true }), process.argv.slice(4));
  }
  if (command === "init") {
    const args = process.argv.slice(3);
    const activation = !args[0] || args[0].startsWith("--") || args[0] === "desktop" ||
      args.some((a) => ["--all", "--desktop", "--desktop-config", "--dry-run", "--json"].includes(a));
    return activation ? cmdActivation(args) : cmdInit(args[0], input.cwd);
  }
  const run = () => (command === "hook" ? onAgentHook(process.argv[3], process.argv[4] ?? "", input as Record<string, unknown>) : dispatch(command, input));
  // With meaning on (memory/semantic.ts), a prompt waits for its vectors first; the hook itself stays synchronous.
  const promptInput = command === "hook" && process.argv[3] === "gemini" && process.argv[4] === "BeforeAgent" && input
    ? toInternal("gemini", "BeforeAgent", input as Record<string, unknown>)?.input : undefined;
  const meaningInput = promptInput ?? input;
  if ((promptInput || command === "prompt-submit" || (command === "hook" && process.argv[4] === "UserPromptSubmit")) && meaningWanted(meaningInput)) {
    pending = true;
    void prepareMeaningFor(meaningInput).catch((err) => recordError("meaning", err)).finally(() => { run(); process.exit(0); });
    return;
  }
  run();
}

async function cmdUi(args: string[]): Promise<void> {
  const portAt = args.indexOf("--port");
  const value = portAt < 0 ? undefined : args[portAt + 1];
  if ((portAt >= 0 && (!value || !/^\d{1,5}$/.test(value))) ||
      args.some((arg, i) => !["--no-open", "--json"].includes(arg) && (portAt < 0 || (i !== portAt && i !== portAt + 1)))) {
    throw new Error("Usage: snout ui [--port <0–65535>] [--no-open] [--json]");
  }
  const project = resolvePaths(process.cwd(), { readOnly: true }).projectDir;
  const ui = await startUiServer(project, { port: value === undefined ? undefined : Number(value), bin: BIN });
  const stop = () => ui.server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.connected) process.once("disconnect", stop);
  ui.server.once("close", () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.removeListener("disconnect", stop);
  });
  say(args.includes("--json") ? JSON.stringify({ url: ui.url, port: ui.port }) : ui.url);
  if (args.includes("--no-open") || !process.stdin.isTTY || !process.stdout.isTTY) return;
  const [program, ...params] = process.platform === "win32"
    ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", ui.url]
    : process.platform === "darwin" ? ["/usr/bin/open", ui.url] : ["xdg-open", ui.url];
  const browser = spawn(program!, params, { stdio: "ignore", windowsHide: true });
  browser.on("error", () => { /* the URL is already printed */ });
  browser.unref();
}

function meaningWanted(input: HookInput): boolean {
  try {
    const cfg = loadConfig(resolvePaths(input.cwd));
    return cfg.memory !== false && semanticOn(cfg) && typeof input.prompt === "string" && !!input.prompt.trim();
  } catch {
    return false;
  }
}

/** The vectors a prompt's notes are weighed with: the prompt's and every note it may see. */
async function prepareMeaningFor(input: HookInput): Promise<void> {
  if (!meaningWanted(input)) return;
  const paths = resolvePaths(input.cwd);
  const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
  const notes = recallable(stores, [sessionViewer(paths.projectDir, stores.project)]).map((o) => o.text);
  await prepareMeaning(paths.snoutDir, input.prompt!, notes);
}

/**
 * Another agent's hook event: translate it to the gate's protocol, run the same handler a
 * Claude Code hook would, and translate the answer back. The handler's output is captured
 * instead of printed, so exactly one response reaches the agent.
 */
function onAgentHook(agent: string | undefined, event: string, raw: Record<string, unknown>): void {
  agent = canonicalAgent(agent);
  if (!isAgent(agent)) return say(`snout hook: unknown agent "${safeText(agent ?? "", 20)}". Supported: ${AGENTS.join(", ")}.`);
  if ((agent === "gemini" || agent === "antigravity") && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
    if (!(agent === "antigravity" && event === "PreToolUse")) writeOut("{}");
    return;
  }
  // Codex runs a plugin's hooks and a project's side by side: where `snout init codex` set Snout
  // up, the plugin's copy does nothing, so Snout sees each event once.
  if (agent === "codex" && process.argv.includes(PLUGIN_FLAG) && codexHooksBesidePlugin(typeof raw.cwd === "string" ? raw.cwd : process.cwd())) return;
  const mapped = Object.keys(raw).length ? toInternal(agent, event, raw) : null;
  let out: Record<string, unknown> | null = null;
  if (mapped) {
    captured = null;
    capturing = true;
    client = agent;
    try {
      dispatch(mapped.command, mapped.input);
    } catch (err) {
      recordError(`hook ${agent} ${event}`, err);
    } finally {
      capturing = false;
    }
    out = captured;
  }
  const text = fromInternal(agent, event, out);
  if (text) writeOut(text);
}

/** Where parsed spend is cached: inside `.snout/` only if Snout already keeps state here. */
const spendCache = (paths: Paths): string | null => (existsSync(paths.snoutDir) ? join(paths.snoutDir, "spend-cache.json") : null);

/**
 * `snout` with no arguments: whether it is on, what it has kept out of context, what that
 * saved, and the one next step. The answer to "is this doing anything?" in five lines.
 */
function cmdStatus(paths: Paths, cfg: Config): void {
  const rows = readDecisions(paths.ledger, 20_000);
  const s = summarizeLedger(rows);
  let rate = 0;
  let spentToday = 0;
  try {
    const cfgDir = configDir();
    const spend = summarizeSpend([...readSpend(paths.projectDir, spendCache(paths), cfgDir).values()].flat(), "", new Date(), cfgDir);
    rate = spend.inputRate;
    spentToday = spend.series.find((d) => d.day === s.today.day)?.costUsd ?? 0;
  } catch {
    // no agent logs: savings are shown in tokens only
  }
  const usd = (tokens: number) => (rate ? ` (~$${((tokens * rate) / 1e6).toFixed(2)})` : "");
  const lines = [`snout ${VERSION} · ${basename(paths.projectDir)} · mode ${cfg.mode}`, ""];
  if (!s.reads) {
    lines.push("  No reads recorded yet in this project.", "", `  Next: ${gateInstalled(paths) || existsSync(paths.hooks) ? "start your agent here and work as usual" : "snout init claude (or codex, cursor, gemini)"}`);
    return say(lines.join("\n"));
  }
  lines.push(`  Today     ~${fmtTokens(s.today.heldBack)} tokens kept out of context${usd(s.today.heldBack)} across ${s.today.reads} read(s)${spentToday ? ` · agents spent $${spentToday.toFixed(2)}` : ""}`);
  lines.push(`  All time  ~${fmtTokens(s.heldBack)} tokens kept out${usd(s.heldBack)} · ${s.gated} of ${s.reads} reads trimmed · ${Math.round(s.savedShare * 100)}% of what agents asked to read`);
  if (s.couldHoldBack > 0 && cfg.mode === "observe") lines.push(`  Waiting   ~${fmtTokens(s.couldHoldBack)} more tokens would have been kept out in enforce mode`);
  lines.push("", `  Next: ${cfg.mode === "observe" ? "snout mode enforce   (start trimming)" : "snout spend          (check agent spend)"}`);
  say(lines.join("\n"));
}

/**
 * What the agents actually spent, from their own usage records, priced per model. `--all`
 * sums every project on this machine, which is the question a single ledger cannot answer.
 */
function cmdSpend(paths: Paths, args: string[]): void {
  const all = args.includes("--all");
  const i = args.indexOf("--days");
  const days = i >= 0 ? Math.max(1, Number(args[i + 1]) || 30) : 30;
  const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const cfgDir = configDir();
  const spend = readSpend(all ? null : paths.projectDir, all ? join(cfgDir, "spend-cache.json") : join(paths.snoutDir, "spend-cache.json"), cfgDir);
  const s = summarizeSpend([...spend.values()].flat(), since, new Date(), cfgDir);
  const daily = all ? [] : dailyAggregates(readDecisions(paths.ledger, 20_000), since);
  const held = daily.reduce((a, d) => a + d.heldBack, 0);
  // What the reads Snout saw would have put into context, each once (kept out or let in).
  const read = daily.reduce((a, d) => a + d.heldBack + d.inContext, 0);
  const projects = [...spend.entries()].map(([dir, r]) => ({ dir, s: summarizeSpend(r, since, new Date(), cfgDir) })).filter((p) => p.s.requests > 0).sort((a, b) => b.s.costUsd - a.s.costUsd);
  if (args.includes("--json")) {
    return say(JSON.stringify({ days, pricesAsOf: PRICES_AS_OF, ...s, heldBack: held, projects: all ? projects.map((p) => ({ dir: p.dir, costUsd: p.s.costUsd, requests: p.s.requests, tokens: p.s.tokens })) : undefined }, null, 2));
  }
  const usd = (n: number) => `$${n < 100 ? n.toFixed(2) : Math.round(n).toLocaleString()}`;
  const pad = (v: string, n: number, left = false) => (left ? v.padEnd(n) : v.padStart(n));
  const lines = [`snout spend — ${all ? "all projects on this machine" : basename(paths.projectDir)} · last ${days} days · API list prices of ${PRICES_AS_OF}`, ""];
  if (!s.requests) {
    lines.push("  No agent usage recorded in this range. Claude Code and Codex sessions are read from their own logs.");
    return say(lines.join("\n"));
  }
  const cachedShare = s.tokens ? Math.round((s.cacheRead / s.tokens) * 100) : 0;
  lines.push(`  ${usd(s.costUsd)} across ${s.requests.toLocaleString()} requests · ${fmtTokens(s.tokens)} tokens (${cachedShare}% cache reads)`);
  if (held > 0) lines.push(`  Snout held back ~${fmtTokens(held)} tokens, about ${usd((held * s.inputRate) / 1e6)} at your blended input rate ($${s.inputRate.toFixed(2)}/M), counted once`);
  // Why that share is often small: input counts the conversation again on every request; a read counts once.
  const sent = s.input + s.cacheWrite + s.cacheRead;
  if (read > 0 && sent > 0) {
    lines.push(`  The reads Snout saw added ~${fmtTokens(read)} tokens when they were read; agents sent ${fmtTokens(sent)} input tokens in all, because every request sends the conversation so far again. Trimming acts only on reads, so its share of spend is small when sessions are long and read little.`);
    if (held > 0) lines.push("  A token kept out is also not sent again on the session's later requests, so the saving is larger than counted once. Snout doesn't estimate by how much.");
  }
  lines.push("", `  ${pad("BY MODEL", 26, true)}${pad("requests", 10)}${pad("tokens", 10)}${pad("cost", 11)}`);
  for (const m of s.byModel) lines.push(`    ${pad(safeText(m.key, 22), 22, true)}${pad(m.requests.toLocaleString(), 10)}${pad(fmtTokens(m.tokens), 10)}${pad(usd(m.costUsd), 11)}`);
  if (all) {
    lines.push("", `  ${pad("BY PROJECT", 46, true)}${pad("cost", 11)}`);
    for (const p of projects.slice(0, 10)) lines.push(`    ${pad(safeText(p.dir.replace(homedir(), "~"), 60).slice(-42), 42, true)}${pad(usd(p.s.costUsd), 11)}`);
    const rest = projects.slice(10);
    if (rest.length) lines.push(`    ${pad(`${rest.length} more`, 42, true)}${pad(usd(rest.reduce((a, p) => a + p.s.costUsd, 0)), 11)}`);
  }
  if (s.unpriced.length) lines.push("", `  No list price for ${s.unpriced.map((m) => safeText(m, 40)).join(", ")}: tokens counted, cost left out. Add it to ${join(configDir(), "prices.json")}.`);
  lines.push("", "  A Claude or ChatGPT subscription is not billed per token; this is what the same work costs on the API.");
  say(lines.join("\n"));
}

const INIT_USAGE = "Usage: snout init [claude|codex|antigravity|gemini|cursor|vscode|desktop|--all] [--desktop] [--dry-run] [--json] [--remove]";

function cmdActivation(args: string[]): void {
  const dryRun = args.includes("--dry-run"), json = args.includes("--json"), remove = args.includes("--remove");
  const configAt = args.indexOf("--desktop-config");
  const desktopConfig = configAt === -1 ? undefined : args[configAt + 1];
  const positionals = args.filter((a, i) => !a.startsWith("--") && i !== (configAt === -1 ? -1 : configAt + 1));
  const name = positionals[0], explicit = projectHarness(name);
  const desktop = name === "desktop" || args.includes("--desktop");
  const automatic = !name || args.includes("--all");
  const { projectDir } = resolvePaths(process.cwd(), { readOnly: true });
  const detected = detectHarnesses(projectDir);
  const selected = name === "desktop" || (remove && desktop && !name && !args.includes("--all")) ? []
    : explicit ? [explicit] : automatic ? detected.map(({ agent }) => agent) : [];
  type Action = { agent: ProjectHarness | "desktop"; kind: "hooks" | "mcp" | "skill" | "plugin"; file?: string; action: "write" | "remove" | "unchanged" | "manual"; events?: string[] };
  const collect = (preview: boolean): Action[] => {
    const actions: Action[] = [];
    const changes = (changed: boolean) => changed ? remove ? "remove" : "write" : "unchanged";
    const skillFiles = new Set<string>();
    for (const agent of selected) {
      if (isAgent(agent)) {
        if (remove) {
          const result = removeAgent(agent, projectDir, preview);
          actions.push({ agent, kind: "hooks", file: result.file, action: changes(!!result.removed) });
        } else {
          const result = initAgent(agent, projectDir, undefined, preview);
          actions.push({ agent, kind: "hooks", ...result, action: "write" });
        }
      }
      if (agent === "claude" && !automatic && !args.includes("--mcp")) actions.push({ agent, kind: "plugin", action: "manual" });
      if (agent !== "antigravity" && (agent !== "claude" || automatic || remove || args.includes("--mcp"))) {
        const result = remove ? removeMcp(agent, projectDir, preview) :
          { file: addMcp(agent, projectDir, undefined, { dryRun: preview, activation: automatic }), removed: true };
        actions.push({ agent, kind: "mcp", file: result.file, action: changes(result.removed) });
      }
      if (agent !== "codex" && agent !== "gemini" && agent !== "antigravity") continue;
      const file = memorySkillPath(projectDir, agent);
      if (skillFiles.has(file)) continue;
      skillFiles.add(file);
      const other = agent === "codex" ? "antigravity" : "codex";
      const keep = remove && agent !== "gemini" && !selected.includes(other) && needsSharedSkill(agent, projectDir);
      const changed = keep ? null : remove ? removeMemorySkill(projectDir, agent, preview) : installMemorySkill(projectDir, agent, preview);
      actions.push({ agent, kind: "skill", file, action: changes(!!changed) });
    }
    if (desktop) {
      const { file, changed } = setupDesktop(projectDir, { config: desktopConfig, remove, dryRun: preview });
      actions.push({ agent: "desktop", kind: "mcp", file, action: changes(changed) });
    }
    return actions;
  };
  const errors: string[] = [];
  let actions: Action[] = [];
  try {
    const known = new Set(["--all", "--desktop", "--desktop-config", "--dry-run", "--json", "--remove", "--mcp"]);
    if (positionals.length > 1 || (name && !explicit && name !== "desktop") || (name && args.includes("--all")) ||
        args.some((a) => a.startsWith("--") && !known.has(a)) ||
        (configAt >= 0 && (!desktop || !desktopConfig || desktopConfig.startsWith("--")))) throw new Error(INIT_USAGE);
    actions = collect(true);
    if (!dryRun) actions = collect(false);
  } catch (err) {
    errors.push(safeText((err as Error).message, 240));
    process.exitCode = 1;
  }
  if (json) return say(JSON.stringify({ projectDir, dryRun, detected, actions, errors }, null, 2));
  if (errors.length) return say(`snout init: ${errors[0]}`);
  if (!actions.length) return say(`No supported harness detected in this workspace or on PATH.\n${INIT_USAGE}`);
  const lines = actions.map(({ agent, kind, file, action }) => file
    ? `${agent} (${kind}): ${dryRun ? "plan " : ""}${action} ${safePath(agent === "desktop" ? file : toRel(file, projectDir))}`
    : "claude: set up the Claude Code plugin with the marketplace install, or use snout init claude --mcp.");
  if (!remove && !dryRun && selected.some((a) => a === "codex" || a === "antigravity" || a === "gemini")) {
    lines.push("Open the harness in this workspace, trust the folder and review the installed hooks with /hooks.");
  }
  if (!dryRun && desktop) lines.push("Restart Claude Desktop to reload its MCP config.");
  say(lines.join("\n"));
}

function cmdInit(agent: string | undefined, cwd?: string): void {
  agent = canonicalAgent(agent);
  if (process.argv.includes("--remove")) return cmdRemove(agent, cwd);
  if (agent === "claude" || agent === "claude-code") {
    if (process.argv.includes("--mcp")) return initMcpOnly("claude", cwd, "Claude Code asks once before it starts a project's MCP server; approve snout. The plugin already gives it memory search and fetch; this is for Claude Code without the plugin.");
    return say("Claude Code runs Snout as a plugin:\n\n  claude plugin marketplace add biffbuster/snout-context\n  claude plugin install snout@snout-context\n\nThen start a new session in this project. `snout` shows what it's doing. The plugin gives the agent Snout's memory search and fetch tools.");
  }
  if (agent === "vscode") return initMcpOnly("vscode", cwd, "In VS Code, open Copilot Chat in agent mode and start the snout server from the tools list.");
  if (!isAgent(agent)) return say(`Usage: snout init <claude|vscode|${AGENTS.join("|")}>\n\nSets that agent up in this project: hooks where it has them, and Snout's MCP server (read tool and shared memory).`);
  const paths = resolvePaths(cwd);
  try {
    validateInitPaths(agent, paths.projectDir);
    const { file, events } = initAgent(agent, paths.projectDir);
    say(`snout init ${agent}: wrote ${toRel(file, paths.projectDir)} (${events.join(", ")}).`);
    if (agent === "antigravity") {
      const skill = installMemorySkill(paths.projectDir, agent);
      if (skill) say("Skill: wrote " + toRel(skill, paths.projectDir) + ".");
      say("Open Antigravity in this workspace and review Snout's hooks with /hooks.");
    } else {
      const mcp = addMcp(agent, paths.projectDir);
      say(`MCP: registered snout in ${toRel(mcp, paths.projectDir)} (snout_read and shared memory: index, search, fetch, save).`);
    }
    if (agent === "codex") {
      const skill = installMemorySkill(paths.projectDir);
      if (skill) say(`Skill: wrote ${toRel(skill, paths.projectDir)}, which tells Codex when to search memory and when to skip it.`);
      say("Codex loads project hooks only in a trusted folder: open Codex here, trust the folder, then approve Snout's hooks with /hooks. If Snout's Codex plugin is installed too, its hooks stand down in this project, so Snout runs once.");
    }
    if (agent === "gemini") {
      const skill = installMemorySkill(paths.projectDir, agent);
      if (skill) say("Skill: wrote " + toRel(skill, paths.projectDir) + ".");
      say("Gemini CLI loads project hooks in a trusted folder. Open Gemini here and review Snout's hooks with /hooks.");
    }
    const mode = loadConfig(paths).mode;
    say(mode === "observe" ? "Mode: observe (records reads and trims nothing; memory still shows). `snout mode enforce` makes it trim; `snout report` shows what it saw." : `Mode: ${mode}. \`snout report\` shows what it saw.`);
  } catch (err) {
    recordError("init", err);
    say(`snout init ${agent} failed: ${safeText((err as Error).message, 200)}`);
  }
}

/** `snout init vscode` and `snout init claude --mcp`: only the MCP server, for a client Snout has no hooks in. */
function initMcpOnly(client: McpClient, cwd: string | undefined, next: string): void {
  const paths = resolvePaths(cwd);
  try {
    const file = addMcp(client, paths.projectDir);
    say(`snout init ${client}: registered Snout's MCP server in ${toRel(file, paths.projectDir)} (snout_read and shared memory: index, search, fetch, save). ${next}`);
  } catch (err) {
    recordError("init", err);
    say(`snout init ${client} failed: ${safeText((err as Error).message, 200)}`);
  }
}

/** Takes Snout's MCP entry out of a client's config, and says so. */
function removeMcpEntry(client: McpClient, projectDir: string): string {
  const { file, removed } = removeMcp(client, projectDir);
  return removed ? `Removed snout from ${toRel(file, projectDir)}; other MCP servers are untouched.` : "";
}

/** `snout init <agent> --remove`: undoes `snout init` for that agent in this project. */
function cmdRemove(agent: string | undefined, cwd?: string): void {
  agent = canonicalAgent(agent);
  const rest = "Snout's records stay in .snout/ until you delete that folder; the local fast-hook server, if running, stops after 30 idle minutes once no project still sends it gated calls.";
  if (agent === "claude" || agent === "claude-code") {
    const mcp = removeMcpEntry("claude", resolvePaths(cwd).projectDir);
    return say(`To remove Snout from Claude Code:\n\n  snout mode observe                        # takes out the gate in .claude/settings.local.json\n  claude plugin uninstall snout@snout-context\n\n${mcp ? `${mcp}\n` : ""}${rest}`);
  }
  if (agent === "vscode") return say(removeMcpEntry("vscode", resolvePaths(cwd).projectDir) || "No snout server in .vscode/mcp.json.");
  if (!isAgent(agent)) return say(`Usage: snout init <claude|vscode|${AGENTS.join("|")}> --remove`);
  const paths = resolvePaths(cwd);
  try {
    validateInitPaths(agent, paths.projectDir);
    const { file, removed } = removeAgent(agent, paths.projectDir);
    const mcp = agent === "antigravity" ? "" : removeMcpEntry(agent, paths.projectDir);
    const skill = agent === "gemini" || ((agent === "codex" || agent === "antigravity") && !needsSharedSkill(agent, paths.projectDir))
      ? removeMemorySkill(paths.projectDir, agent) : null;
    if (skill) say(`Removed ${toRel(skill, paths.projectDir)}.`);
    say(`${removed ? `Removed Snout's ${removed} hook entr${removed === 1 ? "y" : "ies"} from ${toRel(file, paths.projectDir)}; other hooks are untouched.` : `No Snout hooks in ${toRel(file, paths.projectDir)}.`}${mcp ? ` ${mcp}` : ""} ${rest}`);
  } catch (err) {
    recordError("init", err);
    say(`snout init ${agent} --remove failed: ${safeText((err as Error).message, 200)}`);
  }
}

function validateInitPaths(agent: Parameters<typeof initAgent>[0], dir: string): void {
  agentHooksFile(agent, dir);
  if (agent !== "antigravity") containedPath(dir, mcpConfigFile(agent, dir));
  if (agent !== "cursor") memorySkillPath(dir, agent);
}

function dispatch(command: string, input: HookInput): void {
  // A hook event with no payload means we could not read stdin. `cwd` is the only reliable
  // source of the project directory, so without it we must not guess and must not write:
  // a misrouted .snout directory is worse than a missed decision.
  if (HOOK_EVENTS.has(command) && Object.keys(input).length === 0) {
    debug("empty hook payload for", command, "- doing nothing");
    return;
  }

  // `snout replay` runs the real handlers against a temporary .snout directory, always enforcing.
  const paths = replayDir ? rebase(resolvePaths(input.cwd), replayDir) : resolvePaths(input.cwd);
  if (client === "antigravity" && input.session_id) paths.state = antigravityState(paths.snoutDir, input.session_id);
  attach(paths);
  const cfg: Config = replayDir ? { ...loadConfig(paths), mode: "enforce" } : loadConfig(paths);

  if (HOOK_EVENTS.has(command)) recordHeartbeat(paths, command, input);
  pluginNotice = !client && !replayDir && (command === "pre-tool" || command === "squeeze") ? pluginMissingNotice(paths, input) : null;

  switch (command) {
    case "session-start": return onSessionStart(input, paths, cfg);
    case "prompt-submit": return onPromptSubmit(input, paths, cfg);
    case "pre-tool": return onPreTool(input, paths, cfg);
    case "post-tool": return onPostTool(input, paths, cfg);
    case "squeeze": return onSqueeze(input, paths, cfg);
    case "file-history": return onFileHistory(input, paths, cfg);
    case "pre-compact": return onPreCompact(input, paths, cfg);
    case "stop": return onStop(input, paths, cfg);

    case "report": return cmdReport(paths, cfg, process.argv.slice(3));
    case "replay": return cmdReplay(paths, process.argv.slice(3));
    case "statusline": return cmdStatusline(paths, cfg);
    case "mode": return cmdMode(paths, cfg, process.argv[3]);
    case "compact": return cmdCompact(paths, cfg, process.argv.slice(3));
    case "allow": return cmdAllow(paths, cfg, process.argv[3]);
    case "apply": return cmdApply(paths, cfg, process.argv.slice(3));
    case "explain": return cmdExplain(paths, cfg, process.argv.slice(3));
    case "scan": return cmdScan(paths, cfg, process.argv.slice(3));
    case "reset": return cmdReset(paths);
    case "doctor": return cmdDoctor(paths, cfg);
    case "spend": return cmdSpend(paths, process.argv.slice(3));
    case "coach": return cmdCoach(paths, cfg, process.argv.slice(3));
    case "output": return cmdOutput(paths, cfg, process.argv.slice(3));
    case "map": return cmdMap(paths, cfg, process.argv.slice(3));
    case "symbols": return cmdSymbols(paths, cfg, process.argv.slice(3));
    case "docs": return cmdDocs(paths, cfg, process.argv.slice(3));
    case "handoff": return cmdHandoff(paths, process.argv.slice(3));
    case "economics": return cmdEconomics(process.argv.slice(3));
    case "memory": return cmdMemory(paths, cfg, process.argv.slice(3));
    case "recall": return cmdRecall(paths, process.argv.slice(3));
    case "import": return cmdImport(paths, cfg, process.argv.slice(3));
    case "fast": return cmdFast(paths, cfg, process.argv[3]);
    case "version": case "--version": case "-v": return say(`snout ${VERSION}`);
    case "status": return cmdStatus(paths, cfg);
    case "help": case "--help": case "-h": return say(process.argv.slice(3).includes("--all") ? HELP_ALL : HELP);
    default: return say(`snout: unknown command "${safeText(command, 30)}".\n\n${HELP}`);
  }
}

/**
 * One line per hook invocation, written before the handler runs.
 *
 * Without this, a decision count of zero has two indistinguishable causes: no hook fired,
 * or hooks fired and found nothing worth classifying. The first is a broken install and
 * the second is a quiet Tuesday, and the user cannot tell them apart — which is how this
 * plugin sat installed for a day with an empty `.snout` directory and no way to notice.
 *
 * Deliberately not gated on mode or config: a heartbeat must be the one thing that still
 * works when everything else is misconfigured.
 */
function recordHeartbeat(paths: Paths, event: string, input: HookInput): void {
  const row: HeartbeatRow = {
    ts: new Date().toISOString(),
    event,
    session: input.session_id ?? "unknown",
  };
  appendRow(paths.hooks, { ...row, ...agentOf(input) });
  rotateIfLarge(paths.hooks);
}

/**
 * Which subagent made the call. Empty for the main loop, so its rows stay unchanged.
 * Stored as given (length-capped) and escaped only when rendered, like paths.
 */
function agentOf(input: HookInput): { agentId?: string; agentType?: string } {
  const out: { agentId?: string; agentType?: string } = {};
  if (typeof input.agent_id === "string" && input.agent_id) out.agentId = input.agent_id.slice(0, 128);
  if (typeof input.agent_type === "string" && input.agent_type) out.agentType = input.agent_type.slice(0, 128);
  return out;
}

/**
 * What was read, precisely enough to spot the same read made twice: which version of the
 * file, and which part of it. A ranged Read of lines 1-50 and one of 51-100 are different
 * reads; so are a read, an edit, and a re-read.
 */
function readShape(input: HookInput, absPath: string, bashBytes?: number): { fp?: string; range?: string } {
  const out: { fp?: string; range?: string } = {};
  const fp = fingerprintOf(absPath);
  if (fp) out.fp = fp;
  if (input.tool_name === "Bash" || input.tool_name === "Grep") {
    out.range = `${input.tool_name.toLowerCase()}:${bashBytes ?? 0}`;
  } else {
    const t = input.tool_input ?? {};
    const part = (k: string) => (typeof t[k] === "number" || typeof t[k] === "string" ? String(t[k]) : "");
    out.range = `${part("offset")}:${part("limit")}${part("pages") ? `:p${part("pages")}` : ""}`;
  }
  return out;
}

interface HeartbeatRow {
  ts: string;
  event: string;
  session: string;
  agentId?: string;
  agentType?: string;
}

/** Most recent timestamp per hook event, from the tail of the heartbeat log. */
function lastSeenByEvent(paths: Paths): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of readRows<HeartbeatRow>(paths.hooks, 500)) {
    if (!r || typeof r.event !== "string") continue;
    const prev = out.get(r.event);
    if (!prev || r.ts > prev) out.set(r.event, r.ts);
  }
  return out;
}

/**
 * The newest session in the log if it ran only the settings-file hooks (pre-tool, squeeze).
 * The project-wide "last seen" view hides this: one fresh session makes every event look
 * alive while the long-running session the user works in has never loaded the plugin.
 */
function sessionWithoutPlugin(paths: Paths): string | null {
  const events = new Map<string, { last: string; recording: boolean }>();
  for (const r of readRows<HeartbeatRow>(paths.hooks, 5000)) {
    if (!r || typeof r.event !== "string" || typeof r.session !== "string") continue;
    const s = events.get(r.session) ?? { last: "", recording: false };
    if (r.ts > s.last) s.last = r.ts;
    if (RECORDING_HOOKS.includes(r.event)) s.recording = true;
    events.set(r.session, s);
  }
  let newest: [string, { last: string; recording: boolean }] | null = null;
  for (const e of events) if (!newest || e[1].last > newest[1].last) newest = e;
  return newest && !newest[1].recording && newest[0] !== "unknown" ? newest[0] : null;
}

/** Set by dispatch when this hook call should tell the user the plugin is not running; emit attaches it. */
let pluginNotice: string | null = null;

const sessionsDir = (paths: Paths) => join(paths.snoutDir, "sessions");
const markerOf = (paths: Paths, session: string) => join(sessionsDir(paths), session.replace(/[^\w.-]/g, "_").slice(0, 80));

/** The plugin's session-start leaves a marker; the gate in .claude/settings looks for it. Keeps the newest 50. */
function markPluginStarted(paths: Paths, session: string): void {
  try {
    mkdirSync(sessionsDir(paths), { recursive: true });
    writeFileSync(markerOf(paths, session), "");
    const all = readdirSync(sessionsDir(paths)).map((f) => ({ f, t: statSync(join(sessionsDir(paths), f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of all.slice(50)) rmSync(join(sessionsDir(paths), f), { force: true });
  } catch (err) {
    recordError("markPluginStarted", err);
  }
}

/**
 * The gate lives in .claude/settings and runs in any session; the plugin's hooks only run in a
 * Claude Code process started after the plugin was installed or updated. Without them nothing
 * records prompts, turns or compactions, and nothing said so. Warns the user once per session.
 * One marker per session, so two Claude Code windows open on the same project don't confuse it.
 */
function pluginMissingNotice(paths: Paths, input: HookInput): string | null {
  const session = input.session_id;
  // Only once the plugin has started here at least once: a gate-only setup is not a fault.
  if (!session || !existsSync(sessionsDir(paths))) return null;
  const marker = markerOf(paths, session);
  if (existsSync(marker) || existsSync(marker + ".warned")) return null;
  try {
    writeFileSync(marker + ".warned", "");
  } catch (err) {
    recordError("pluginMissingNotice", err);
    return null;
  }
  return "Snout's plugin is not running in this session, only its read gate: this Claude Code started before Snout was installed or updated. Restart Claude Code to turn on memory and reporting.";
}

/** "12s ago", "4m ago", "3h ago" — precision the user can act on, and no more. */
function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

// ---------------------------------------------------------------- hook handlers

function onSessionStart(input: HookInput, paths: Paths, cfg: Config): void {
  const session = input.session_id ?? "unknown";
  const state = loadState(paths.state, session);
  state.session = session;
  if (typeof input.model === "string" && input.model) state.model = input.model.slice(0, 64);
  saveState(paths.state, state);
  // Clear prior read windows on compaction startup too, including installs missing PreCompact.
  if ((input.source ?? input.session_start_reason) === "compact") forgetReads(paths.snoutDir, state.session);
  if (!client) markPluginStarted(paths, session);
  if (cfg.mode !== "observe") warmMap(paths, cfg);

  // Only Claude's plugin owns its .claude gate and fast-path server. Other agents
  // must not repair or start Claude hooks when their own session begins.
  if (!client) {
    try {
      if (gateInstalled(paths)) refreshGate(paths.projectDir, BIN);
    } catch (err) {
      recordError("refreshGate", err);
    }
    // The fast path needs `snout serve` up before the first gated Claude call.
    if (cfg.mode !== "observe" && fastGateInstalled(paths)) {
      try {
        spawnSync(process.execPath, [BIN, "serve", "--ensure"], { cwd: paths.projectDir, stdio: "ignore", timeout: 3000 });
      } catch (err) {
        recordError("ensureServer", err);
      }
    }
  }
  // The memory model lives in `snout serve`: start it now (it exits at once if one is already up) and it warms the model.
  if (cfg.mode !== "observe" && cfg.memory !== false && !replayDir && modelReady() && !(!client && fastGateInstalled(paths))) {
    try {
      spawn(process.execPath, [BIN, "serve"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } catch (err) {
      recordError("memoryServe", err);
    }
  }
  startImport(paths, cfg);
  const nudge = importNudge(paths, cfg);
  const brief = startBrief(input, paths, cfg, session);
  const restored = afterCompactNote(input, paths, cfg, session);
  const context = [brief, restored].filter(Boolean).join("\n\n");
  const withBrief = (out: Record<string, unknown>) => {
    if (!context) return out;
    const prev = (out.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext;
    const merged = [prev, context].filter(Boolean).join("\n\n");
    return { ...out, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: merged } };
  };
  const s = summarizeLedger(readDecisions(paths.ledger, 5000));
  if (cfg.mode === "enforce" && !s.reads && !context && cfg.output !== "concise") {
    // Native SessionStart callers can parse a JSON reply even when there is nothing to show.
    return emit(nudge ? { systemMessage: nudge } : {}, !client);
  }
  const report = firstRunReport(paths, cfg, s);
  if (report) return emit(withBrief(withOutputStyle(cfg, { systemMessage: nudge ? `${report}\n${nudge}` : report })));
  const kept = s.today.heldBack ? ` · ~${fmtTokens(s.today.heldBack)} tokens kept out today` : "";
  emit(withBrief(withOutputStyle(cfg, { systemMessage: `Snout is on (${cfg.mode})${kept}${cfg.output === "concise" ? " · concise output on" : ""}${brief ? " · memory brief loaded" : ""}${restored ? " · facts from before the compaction given back" : ""}${nudge ? `\n${nudge}` : ""}` })));
}

/**
 * Right after a compaction (SessionStart with source "compact", in Claude Code and Codex): the session's
 * own facts from its transcript (memory/memory.ts afterCompaction), in either mode, on unless
 * memoryCompact is false. Its record is brought up to date first, so the note's pointer opens it.
 */
function afterCompactNote(input: HookInput, paths: Paths, cfg: Config, session: string): string {
  if ((input.source ?? input.session_start_reason) !== "compact" || cfg.memory === false || cfg.memoryCompact === false || !input.transcript_path || replayDir) return "";
  try {
    if (client === "gemini") return restoreGeminiCompaction(paths, cfg, session);
    const facts = readHookFacts(input.transcript_path, paths)!;
    const card = captureSession(paths.snoutDir, paths.projectDir, session, agentName(), facts) ?? readCard(paths.snoutDir, session);
    checkpointHandoff(paths, cfg, session, input, facts, card?.branch);
    const text = afterCompaction(facts, { session: card ? session : undefined });
    if (text) appendRow(join(paths.snoutDir, "recall.jsonl"), { ts: new Date().toISOString(), session, kind: "after-compact", tokensEst: estimateTokens(Buffer.byteLength(text), "x.md") });
    return text;
  } catch (err) {
    recordError("afterCompact", err);
    return "";
  }
}


/**
 * A new session starts with no memory text: notes are shown on the prompts they fit
 * (promptNotes), never as one block for every task. Session start keeps the store current and, when
 * other sessions of this project or its imported history are on record, says so in one line with how to search them
 * (memoryHint): nothing from the records themselves. In observe mode too (observe only never trims or blocks);
 * `memoryHint: false` turns it off.
 */
function startBrief(input: HookInput, paths: Paths, cfg: Config, session: string): string {
  const source = input.source ?? input.session_start_reason;
  if (cfg.memory === false || (source && source !== "startup" && source !== "clear")) return "";
  try {
    const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
    retireInstalled(stores, installedFor(paths.projectDir));
    retireOneOff(stores);
    retireElsewhere(stores);
    retireUnused(stores, lastUses(paths.snoutDir));
  } catch (err) {
    recordError("memoryRetire", err);
  }
  if (cfg.memoryHint === false) return "";
  try {
    // The newest other session with unfinished work on this branch (or dirty files): named by id, nothing from it.
    let unfinished: string | null = null;
    try {
      const recent = workCards(paths.snoutDir, 10).filter((c) => c.session !== session);
      const ws = workingState(paths.projectDir);
      if (recent.length && leftOff(recent, ws)) {
        const onBranch = ws.branch ? recent.find((c) => !c.branch || c.branch === ws.branch) : recent[0];
        const picked = onBranch && leftOff([onBranch], ws) ? onBranch : recent.find((c) => leftOff([c], ws));
        unfinished = picked?.session ?? null;
      }
    } catch (err) {
      recordError("leftOff", err);
    }
    // How many lessons a person approved here: a count, nothing from them (a search shows them).
    const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
    const approvedHere = recallable(stores, [sessionViewer(paths.projectDir, stores.project)]).filter((o) => approvedLesson(o) && !heldBack(o, paths.projectDir));
    // With automatic notes on (enforce only), the line also names each lesson by where it applies (never what it says).
    const index = cfg.memoryNotes === true && cfg.mode !== "observe" ? approvedHere.map((o) => ({ id: o.id, applies: o.lesson!.applies })) : [];
    // What the project's imported history holds, as counts: the line says it can be searched (nothing from it).
    const history = readImportState(configDir(), stores.project)?.counts ?? null;
    const cards = readCards(paths.snoutDir);
    const hint = memoryHint(cards, session, agentName(), unfinished, approvedHere.length, index, history);
    // Opt-in experiment (memoryRecent): the newest other sessions below the line, picked by recency, as records.
    const recent = hint && cfg.memoryRecent === true ? recentIndex(cards, session, unfinished) : "";
    const text = recent ? `${hint}\n${recent}` : hint;
    if (text) appendRow(join(paths.snoutDir, "recall.jsonl"), { ts: new Date().toISOString(), session, kind: "hint", ...(unfinished ? { unfinished } : {}), ...(recent ? { recent: recent.split("\n").length - 1 } : {}), tokensEst: estimateTokens(Buffer.byteLength(text), "x.txt") });
    return text;
  } catch (err) {
    recordError("memoryHint", err);
    return "";
  }
}

/** Where a note in a prompt came from; for a lesson, also where it applies and that the user approved it. */
const noteCite = (o: Observation) => (o.lesson ? `a lesson the user approved, for when ${safeText(o.lesson.applies.replace(/^when\s+/i, ""), 120)}; ${lessonCite(o)}` : cite(o));

/** The package.json test scripts (test, test:*, check, verify, ci), where a tool the tests need (pnpm, make) may be run. */
function scriptsText(projectDir: string): string {
  try {
    const scripts = (JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return Object.entries(scripts).filter(([k, v]) => typeof v === "string" && /^(?:test(?::.*)?|check|verify|ci)$/.test(k)).map(([, v]) => v).join("\n");
  } catch {
    return "";
  }
}

/**
 * What this prompt gets from memory (memory/facts.ts): on a new session's first prompt that
 * continues unfinished work, where the last session left off (on unless memoryLeftOff is false, in
 * either mode); and, with memoryNotes in enforce, the verified notes that fit the task, each with where
 * it came from, each once per session. Nothing otherwise. Notes that would be shown in observe are
 * recorded (recall.jsonl "inject") and not shown.
 */
function promptNotes(prompt: string, paths: Paths, cfg: Config, state: SessionState): string {
  if (cfg.memory === false || replayDir) return "";
  try {
    let left = "";
    let handoffShown = false;
    const budget = typeof cfg.memoryBudget === "number" && cfg.memoryBudget >= 0 ? Math.min(cfg.memoryBudget, 4000) : MEMORY_BUDGET;
    if (state.turn === 1) {
      try {
        // A session cut off before its last Stop has no card yet, or an old one (catchUpSession).
        if (cfg.memoryLeftOff !== false || cfg.memoryNotes === true) {
          try { catchUpSession(paths.projectDir, paths.snoutDir, state.session); } catch (err) { recordError("catchUp", err); }
        }
        const claims = staleClaims(storesFor(paths.projectDir, paths.snoutDir, configDir()), paths.projectDir);
        const cards = workCards(paths.snoutDir, 10).filter((c) => c.session !== state.session);
        const ws = workingState(paths.projectDir);
        const now = Date.now();
        const newest = Date.parse(cards[0]?.updated ?? "");
        const handoff = (asksToContinue(prompt) || pathsIn(prompt).length) ? loadLatestHandoff(paths.projectDir, paths.snoutDir, {
          branch: ws.branch, cfg,
          select(packet) {
            const at = Date.parse(packet.createdAt);
            // These adapters refresh their card at the end of each turn. A byte-identical checkpoint
            // keeps its original timestamp, so its own card is not evidence of newer work.
            const sameWork = (packet.sourceHarness === "gemini" || packet.sourceHarness === "antigravity") && packet.sessionId === cards[0]?.session;
            if (packet.sessionId === state.session || !Number.isFinite(at) || at > now ||
                now - at > LEFT_OFF_DAYS * 86_400_000 || (at < newest && !sameWork)) return false;
            const files = packet.changedFiles.map((f) => f.path);
            const dirty = files.some((path) => ws.dirty.has(path));
            const branchMatches = !packet.branch || !ws.branch || packet.branch === ws.branch;
            return (branchMatches || dirty) &&
              !!(dirty || packet.openTasks.length || packet.unresolvedErrors.length || packet.testStatus?.passed === false || packet.hardConstraints.length) &&
              continuesWork(prompt, files);
          },
        }) : null;
        if (handoff) {
          const rendered = renderHandoff(handoff.packet, handoff.drift, 1550, { dirty: ws.dirty });
          if (estimateTokens(Buffer.byteLength(rendered), "x.md") <= budget) {
            left = rendered;
            handoffShown = true;
          }
        }
        if (!left) left = leftOff(cards.map((c) => withoutStaleClaims(c, claims)), { ...ws, prompt });
        if ((left || cfg.mode !== "observe") && (cfg.memoryLeftOff !== false || cfg.memoryNotes === true) &&
            (left || asksToContinue(prompt) || pathsIn(prompt).length || /\b(?:implement|fix|build|test|refactor|debug|audit|review|lint|typecheck)\b/i.test(prompt))) {
          left = carryRepoProfile(paths.projectDir, paths.snoutDir, left, cfg, Math.min(budget, 449), !!left || cfg.memoryNotes !== true);
        }
      } catch (err) {
        recordError("leftOff", err);
      }
    }
    const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
    const shown = new Set(state.notesShown ?? []);
    const admitted = recallable(stores, [sessionViewer(paths.projectDir, stores.project)]).filter((o) => !shown.has(factKey(o)) && !heldBack(o, paths.projectDir));
    // One budget for everything this prompt gets: where the last session left off comes first, the notes get the rest.
    const leftTokens = left ? estimateTokens(Buffer.byteLength(left), "x.md") : 0;
    if (leftTokens > budget) left = "";
    // Approved lessons and verified notes that fit, a few at most (facts.ts).
    const fit = [...fittingLessons(prompt, admitted), ...rankedFit(prompt, admitted, { scripts: scriptsText(paths.projectDir), left: !!left })]
      .map((f, i) => ({ ...f, i })).sort((a, b) => b.strength - a.strength || a.i - b.i).slice(0, MAX_PROMPT_NOTES);
    const strength = new Map(fit.map((f) => [f.note, f.strength]));
    // Better-supported notes first; at equal strength the block's kind order decides (what prevents a mistake first).
    const block = memoryBlock(fit.map((f) => f.note), budget - (left ? leftTokens : 0), { head: FACTS_HEAD, cite: noteCite, rank: (o) => strength.get(o) ?? 0 });
    // Shown only in enforce, and only with notes turned on (`snout memory notes on`): off by default.
    const injected = cfg.mode !== "observe" && cfg.memoryNotes === true;
    // Where the last session left off has its own switch, on unless false (`snout memory leftoff off`), in either mode.
    const leftShown = !!left && (injected || cfg.memoryLeftOff !== false);
    if (block.items.length || block.dropped.length || left) {
      appendRow(join(paths.snoutDir, "recall.jsonl"), {
        ts: new Date().toISOString(), session: state.session, turn: state.turn, kind: "inject", items: block.items, dropped: block.dropped,
        tokensEst: block.tokensEst + (left ? estimateTokens(Buffer.byteLength(left), "x.md") : 0), budget, injected,
        ...(left ? { leftOff: estimateTokens(Buffer.byteLength(left), "x.md"), leftShown, ...(handoffShown ? { handoff: true } : {}) } : {}),
      });
    }
    if (!injected) return leftShown ? left : "";
    const byId = new Map(admitted.map((o) => [o.id, o]));
    state.notesShown = [...shown, ...block.items.map((id) => factKey(byId.get(id)!))];
    // Asked to continue: where the last session left off comes first. Otherwise a note that fits the task
    // does, and the left-off text (shown because the prompt names a file with unfinished work) follows.
    return (asksToContinue(prompt) ? [left, block.text] : [block.text, left]).filter(Boolean).join("\n\n");
  } catch (err) {
    recordError("promptNotes", err);
    return "";
  }
}

/**
 * Concise output (opt-in, `snout output concise`): one short instruction at session start.
 * Output tokens cost several times input tokens, and agents spend many of them recapping what
 * they just did and restating code they wrote. This is the only text Snout ever adds to the
 * agent's context, so it is off by default and kept to a few dozen tokens.
 */
const CONCISE_INSTRUCTION =
  "Output style, set by the user through Snout: be concise. Skip recaps of what you just did, don't restate code you wrote or files you read, and prefer short answers and diffs over long explanations unless asked. Keep the quality of the code and its tests unchanged.";

function withOutputStyle(cfg: Config, out: Record<string, unknown>): Record<string, unknown> {
  if (cfg.output !== "concise") return out;
  return { ...out, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: CONCISE_INSTRUCTION } };
}

/**
 * `snout audit [--measure] [--days N] [dir]`: MCP servers this project's agents load, how often
 * each was used, and the ones that only add their tool list to every request.
 */
async function cmdAudit(args: string[]): Promise<void> {
  if (args[0] === "context") return cmdAuditContext(args.slice(1));
  if (args[0] === "ci") return cmdAuditCi(args.slice(1));
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const days = Math.max(1, Number(flag("--days")) || 30);
  const dir = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--days");
  const paths = resolvePaths(dir);
  const measure = args.includes("--measure");
  const reports = await auditServers(paths.projectDir, { days, measure });
  if (!reports.length) return say("No MCP servers are configured for this project, and none appear in its recent sessions. Nothing adds a tool list to your agent's requests.");
  const lines = [`MCP servers for ${paths.projectDir} · usage from the last ${days} days of Claude Code sessions`, ""];
  const unused = reports.filter((r) => r.calls === 0);
  for (const r of reports) {
    const used = r.calls === null ? "usage not tracked" : r.calls === 0 ? "never used" : `${r.calls} call${r.calls === 1 ? "" : "s"}`;
    const cost = r.listTokens === undefined ? (r.measureError ? ` · ${r.measureError}` : "")
      : r.deferred ? ` · ${r.tools} tools, ~${fmtTokens(r.namesTokens ?? 0)} tokens per request (names only; ~${fmtTokens(r.listTokens)} once loaded)`
      : ` · ${r.tools} tools, ~${fmtTokens(r.listTokens)} tokens per request`;
    lines.push(`  ${r.calls === 0 ? "✗" : "·"} ${safeText(r.name, 40).padEnd(22)} ${used.padEnd(18)} ${r.source}${cost}`);
  }
  if (unused.length) {
    const perReq = unused.reduce((a, r) => a + ((r.deferred ? r.namesTokens : r.listTokens) ?? 0), 0);
    lines.push("", `${unused.length} server${unused.length === 1 ? " was" : "s were"} never used, but still send ${unused.length === 1 ? "its" : "their"} tool ${unused.every((r) => r.deferred) ? "names" : "list"} with every request${perReq ? ` (~${fmtTokens(perReq)} tokens each time)` : ""}. To turn ${unused.length === 1 ? "it" : "them"} off:`);
    for (const r of unused) lines.push(`  ${safeText(r.name, 40)}: ${disableHint(r)}`);
  } else lines.push("", "Every configured server was used. Nothing to turn off.");
  // What Snout saved on each server's results (trims and repeat skips), from this project's ledger.
  const saved = summarizeLedger(readDecisions(paths.ledger, 20_000)).byMcpServer.filter((m) => m.reads > 0);
  if (saved.length) {
    const held = saved.reduce((a, m) => a + m.heldBack, 0);
    const all = saved.reduce((a, m) => a + m.heldBack + m.inContext, 0);
    lines.push("", `Results Snout trimmed or skipped as repeats: ~${fmtTokens(held)} tokens saved, ${all ? Math.round((held / all) * 100) : 0}% of what MCP servers returned`);
    for (const m of saved) lines.push(`  ${safeText(m.key, 40).padEnd(22)} ${`${m.reads} result${m.reads === 1 ? "" : "s"}`.padEnd(12)} ~${fmtTokens(m.inContext)} in context · ~${fmtTokens(m.heldBack)} saved`);
  }
  if (!measure) lines.push("", "Add --measure to start each local server once and count what its tool list costs.");
  if (reports.some((r) => r.source === "Claude account connector")) lines.push("Connectors from your Claude account can't be listed from local files, so unused ones don't show here. Claude Code loads large tool sets on demand, which limits their cost; review them at claude.ai → Settings → Connectors.");
  say(lines.join("\n"));
}

/** `snout audit ci [dir] [--json]`: AI agents in GitHub Actions, what triggers them, and what makes them run more than intended. */
function cmdAuditCi(args: string[]): void {
  const dir = args.find((a) => !a.startsWith("-"));
  const a = auditCi(resolvePaths(dir).projectDir);
  say(args.includes("--json") ? JSON.stringify(a, null, 2) : renderCi(a));
}

/**
 * `snout audit context`: instruction files, skills, commands, agents and AI-written docs, what
 * each costs per session, whether it's used, and which are dead weight. Archives only on request,
 * after the user confirms, and every archive can be restored.
 */
async function cmdAuditContext(args: string[]): Promise<void> {
  const valued = new Set(["--days", "--restore", "--max-tokens"]);
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const ai = args.indexOf("--archive");
  const archivePaths = ai >= 0 ? args.slice(ai + 1).filter((a) => !a.startsWith("-")) : [];
  const dir = ai >= 0 ? undefined : args.find((a, i) => !a.startsWith("-") && !valued.has(args[i - 1] ?? ""));
  const paths = resolvePaths(dir, { readOnly: true });
  const projectDir = paths.projectDir;

  if (args.includes("--restore")) {
    const id = flag("--restore");
    if (!id || id.startsWith("-")) {
      const list = listArchives(projectDir);
      if (!list.length) return say("No archives in .snout/archive/.");
      return say(["Archives (restore with: snout audit context --restore <id>)", ...list.map((m) => `  ${m.id}  ${m.files.length} file${m.files.length === 1 ? "" : "s"}: ${m.files.slice(0, 3).map((f) => f.path).join(", ")}${m.files.length > 3 ? ", …" : ""}`)].join("\n"));
    }
    try {
      const r = restoreArchive(projectDir, id);
      return say([`Restored ${r.restored.length} file${r.restored.length === 1 ? "" : "s"} from ${id}.`, ...r.restored.map((p) => `  ${p}`), ...(r.skipped.length ? [`Left in the archive (a file is back at that path, or it's missing): ${r.skipped.join(", ")}`] : [])].join("\n"));
    } catch (err) {
      return say(`snout audit context: ${(err as Error).message}`);
    }
  }

  if (ai >= 0) {
    if (!archivePaths.length) return say("Usage: snout audit context --archive <path> [more paths]");
    const audit = auditContext(projectDir, { days: Math.max(1, Number(flag("--days")) || 30), noGit: true });
    const kinds = new Map(audit.files.map((f) => [f.path, f]));
    const lines = archivePaths.map((p) => { const f = kinds.get(p.replace(/^\.\//, "")); return `  ${p}${f ? `  (${f.kind}${f.kind === "always" ? ", loaded into every session" : ""})` : ""}`; });
    const instructions = archivePaths.some((p) => kinds.get(p.replace(/^\.\//, ""))?.kind === "always");
    say([`Move ${archivePaths.length} file${archivePaths.length === 1 ? "" : "s"} to .snout/archive/ (restorable with --restore):`, ...lines, ...(instructions ? ["Includes instruction files your agents load every session; they will stop seeing them."] : [])].join("\n"));
    if (!args.includes("--yes")) {
      if (!process.stdin.isTTY) return say("Not moved. Confirm by running it again with --yes.");
      const answer = await new Promise<string>((done) => {
        process.stdout.write("Move them? [y/N] ");
        process.stdin.setEncoding("utf8");
        process.stdin.once("data", (d) => { process.stdin.pause(); done(String(d).trim().toLowerCase()); });
      });
      if (answer !== "y" && answer !== "yes") return say("Not moved.");
    }
    try {
      const m = archiveFiles(projectDir, archivePaths);
      return say(`Archived to .snout/archive/${m.id}/. Undo with: snout audit context --restore ${m.id}`);
    } catch (err) {
      return say(`snout audit context: ${(err as Error).message}. Nothing was moved.`);
    }
  }

  const days = Math.max(1, Number(flag("--days")) || 30);
  const max = Number(flag("--max-tokens")) || undefined;
  const storeRoot = process.env.SNOUT_DIR ? paths.snoutDir : projectDir;
  let ledger: { path: string; ts: string }[] = [];
  try {
    ledger = readDecisions(containedPath(storeRoot, paths.ledger), 20_000).map((r) => ({ path: r.path, ts: r.ts }));
  } catch { /* records outside the configured boundary do not count */ }
  const cfg = loadConfig({ ...paths, config: safeProjectConfig(paths, storeRoot) }, { readOnly: true });
  const audit = auditContext(projectDir, { days, ledger, oversizedTokens: max, cfg });
  if (args.includes("--json")) return say(JSON.stringify(toJson(audit), null, 2));
  if (args.includes("--map")) return say(renderMap(audit));
  say(renderAudit(audit, { all: args.includes("--all") }));
}

function safeProjectConfig(paths: Paths, root: string): string {
  try { return containedPath(root, paths.config); } catch { return ""; }
}

function cmdOutput(paths: Paths, cfg: Config, args: string[]): void {
  const v = args[0];
  if (v === "concise" || v === "normal") {
    setConfigKey(paths.config, "output", v);
    return say(v === "concise"
      ? "Concise output on. New sessions start with one short instruction (~60 tokens) to skip recaps and restated code. Turn it off with `snout output normal`."
      : "Concise output off. Snout adds nothing to the agent's context.");
  }
  say(`Output style is "${cfg.output ?? "normal"}". Usage: snout output concise|normal`);
}

/** Reads observed before the one-time report is worth showing. */
const FIRST_RUN_MIN_READS = 3;

/**
 * Observe mode's payoff, said once: what enforce would have kept out of context so far, in
 * tokens and in dollars at the user's own model mix. Shown at the start of the session after
 * Snout has something to report, then never again.
 */
function firstRunReport(paths: Paths, cfg: Config, s: ReturnType<typeof summarizeLedger>): string | null {
  const flag = join(paths.snoutDir, "first-run.json");
  if (cfg.mode !== "observe" || existsSync(flag) || s.reads < FIRST_RUN_MIN_READS || s.couldHoldBack <= 0) return null;
  let usd = "";
  try {
    const cfgDir = configDir();
    const rate = summarizeSpend([...readSpend(paths.projectDir, spendCache(paths), cfgDir).values()].flat(), "", new Date(), cfgDir).inputRate;
    if (rate) usd = ` (~$${((s.couldHoldBack * rate) / 1e6).toFixed(2)} at your model mix, counted once)`;
  } catch {
    // no agent logs: tokens only
  }
  try {
    writeAtomic(flag, JSON.stringify({ shownAt: new Date().toISOString() }) + "\n");
  } catch {
    return null; // without the flag it would repeat every session; better to say nothing
  }
  const junk = s.recent.filter((r) => r.outcome === "would hold back").length;
  return `Snout watched ${s.reads} read${s.reads === 1 ? "" : "s"}${junk ? `; ${junk} of them would have been trimmed` : ""}: in enforce mode it would have kept ~${fmtTokens(s.couldHoldBack)} tokens out of context${usd}. Turn it on with /snout:mode enforce (or snout mode enforce).`;
}

/** Changes mode and installs or removes the blocking gate to match. Shared by CLI and page. */
function setMode(paths: Paths, next: "observe" | "advise" | "enforce"): string {
  return changeMode(paths, next, BIN);
}

/** Full outputs Squeeze replaced, newest kept, so the agent (or you) can read one in full. */
const SQUEEZE_LOGS_KEPT = 30;

/**
 * Squeeze: after a noisy command succeeds, hand the agent a slimmed output (problems and
 * summary kept) and save the full one. Enforce and advise only; observe never changes output.
 */
/**
 * True for the first hook process to handle this tool call. A compound command (`cd x && npm
 * test`) matches several of Squeeze's `if` filters, and Claude Code then runs the hook once per
 * match for the same call. Every run returns the same output; only the first records it.
 */
function firstForCall(paths: Paths, id: string | undefined): boolean {
  if (!id) return true;
  const dir = join(paths.snoutDir, "calls");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, createHash("sha256").update(id).digest("hex").slice(0, 24)), "", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    return true; // can't tell: record rather than lose the row
  }
  try {
    const all = readdirSync(dir);
    if (all.length > 400) for (const f of all.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => a.t - b.t).slice(0, all.length - 200)) rmSync(join(dir, f.f), { force: true });
  } catch {
    // pruning is housekeeping only
  }
  return true;
}

let duplicateCall = false;

/**
 * memoryFileHistory (opt-in experiment): after a read of a source file, the few commits that last
 * changed it (memory/file-history.ts), once per file per session. A foreground PostToolUse hook, so the
 * note is in context before the agent's next step; Claude Code's own async post-tool hook would be too late.
 */
function onFileHistory(input: HookInput, paths: Paths, cfg: Config): void {
  if (cfg.mode === "observe" || cfg.memoryFileHistory !== true || !input.session_id) return emit({});
  try {
    const tool = input.tool_name ?? "";
    const cwd = input.cwd ?? paths.projectDir;
    const read = stringField(input.tool_input, "file_path");
    const files = tool === "Read" && read ? [resolve(cwd, read)] : tool === "Bash" ? commandFiles(stringField(input.tool_input, "command") ?? "", cwd) : [];
    if (!files.length) return emit({});
    const stateFile = fileHistoryStateFile(paths.snoutDir, input.session_id);
    let state: FileHistoryState = { files: [], tokens: 0 };
    try { state = JSON.parse(readFileSync(stateFile, "utf8")) as FileHistoryState; } catch { /* the session's first read */ }
    const r = fileHistoryNotes(paths.projectDir, files, state);
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(r.state));
    if (!r.text) return emit({});
    appendRow(join(paths.snoutDir, "recall.jsonl"), { ts: new Date().toISOString(), session: input.session_id, kind: "file-history", tool, files: r.files, tokensEst: estimateTokens(Buffer.byteLength(r.text), "x.md") });
    emit({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: r.text } });
  } catch (err) {
    recordError("fileHistory", err);
    emit({});
  }
}

function onSqueeze(input: HookInput, paths: Paths, cfg: Config): void {
  const started = Date.now();
  duplicateCall = !firstForCall(paths, input.tool_use_id);
  if ((input.tool_name ?? "").startsWith("mcp__")) return onMcpTrim(input, paths, cfg, started);
  const command = stringField(input.tool_input, "command") ?? "";
  const resp = input.tool_response as Record<string, unknown> | undefined;
  const kind = kindOf(command);
  if (cfg.mode !== "enforce" || !kind || !resp || typeof resp !== "object" || typeof resp.stdout !== "string" || resp.interrupted === true || resp.isImage === true) {
    emit({});
    return;
  }
  // Past its own limit Claude Code saves the output to a file and gives this hook only the first
  // 30,000 characters, so a squeeze would describe part of the output as all of it.
  if (outputSavedAside(resp)) {
    emit({});
    return;
  }
  const stderr = typeof resp.stderr === "string" ? resp.stderr : "";
  const full = stderr ? `${resp.stdout}\n${stderr}` : (resp.stdout as string);
  if (cfg.repeatReads !== false) {
    const state = loadState(paths.state, input.session_id ?? "unknown");
    const prior = repeatOutput(paths.snoutDir, state.session, input.agent_id, `Bash:${command}`, full, state.turn, input.tool_use_id);
    if (prior) {
      const note = `snout: same output as when you ran this command at turn ${prior.turn}, earlier in this conversation. Nothing changed; use that copy.`;
      recordRepeatOutput(input, paths, state, "Bash", `$ ${safeText(command, 80)}`, full.length, note.length, started, cfg);
      return emit({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { ...resp, stdout: note, stderr: "" } } });
    }
  }
  const logName = squeezeLogName(command);
  const s = squeeze(kind, full, savedPath(paths, logName));
  if (!s) {
    emit({});
    return;
  }
  if (!saveSqueezeLog(paths, logName, command, full)) {
    emit({}); // without the saved full output, don't hide anything
    return;
  }
  const state = loadState(paths.state, input.session_id ?? "unknown");
  const before = estimateTokens(s.beforeBytes, "output.txt");
  const after = estimateTokens(s.afterBytes, "output.txt");
  recordRow(paths.ledger, {
    ts: new Date().toISOString(), session: state.session, turn: state.turn, tool: "Bash",
    path: `$ ${safeText(command, 80)}`, tier: 0, rule: "command-output", value: 1, confidence: 1,
    decision: "deny", mode: cfg.mode, reason: `Squeezed ${kind} output: kept ${s.afterLines} of ${s.beforeLines} lines`,
    bytes: s.beforeBytes, tokensAvoidedEst: Math.max(0, before - after), tokensReadEst: after, jevInputTokens: 0,
    latencyMs: Date.now() - started, model: null, reversedByUser: false, trimmed: true,
    ...(input.agent_id ? { agentId: input.agent_id, agentType: input.agent_type } : {}),
  });
  emit({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { ...resp, stdout: s.text, stderr: "" } } });
}

/** Where a full output is saved, absolute and with forward slashes, so any shell or tool can open it from any directory. */
const savedPath = (paths: Paths, logName: string) => join(paths.snoutDir, "squeeze", logName).replace(/\\/g, "/");

const squeezeLogName = (command: string) => `${new Date().toISOString().replace(/[:.]/g, "-")}-${createHash("sha256").update(command).digest("hex").slice(0, 8)}.log`;

/** Saves a command's full output under .snout/squeeze/, keeping the newest few. False if it couldn't. */
function saveSqueezeLog(paths: Paths, logName: string, command: string, full: string): boolean {
  const dir = join(paths.snoutDir, "squeeze");
  try {
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, logName), `$ ${command}\n\n${full}`);
    const logs = readdirSync(dir).filter((f) => f.endsWith(".log")).sort();
    for (const old of logs.slice(0, Math.max(0, logs.length - SQUEEZE_LOGS_KEPT))) rmSync(join(dir, old), { force: true });
    return true;
  } catch (err) {
    recordError("squeeze log", err);
    return false;
  }
}

const mcpPath = (tool: string) => `mcp: ${tool.replace(/^mcp__/, "").replace(/__/g, " › ")}`;

function recordRepeatOutput(input: HookInput, paths: Paths, state: SessionState, tool: string, path: string, beforeChars: number, afterChars: number, started: number, cfg: Config): void {
  const before = estimateTokens(beforeChars, "output.json");
  const after = estimateTokens(afterChars, "output.json");
  recordRow(paths.ledger, {
    ts: new Date().toISOString(), session: state.session, turn: state.turn, tool, path, tier: 0, rule: "repeat-output",
    value: 1, confidence: 1, decision: "deny", mode: cfg.mode, reason: "Identical to a result this agent already received",
    bytes: beforeChars, tokensAvoidedEst: Math.max(0, before - after), tokensReadEst: after, jevInputTokens: 0,
    latencyMs: Date.now() - started, model: null, reversedByUser: false, trimmed: true,
    ...(input.agent_id ? { agentId: input.agent_id, agentType: input.agent_type } : {}),
  });
}

/** Large MCP results, trimmed with the same guarantees as Squeeze: full copy saved, never errors. */
function onMcpTrim(input: HookInput, paths: Paths, cfg: Config, started: number): void {
  const tool = safeText(input.tool_name ?? "mcp", 80);
  if (cfg.mode !== "enforce") return emit({});
  if (cfg.repeatReads !== false) {
    const text = JSON.stringify(input.tool_response ?? null);
    const state = loadState(paths.state, input.session_id ?? "unknown");
    const prior = repeatOutput(paths.snoutDir, state.session, input.agent_id, tool, text, state.turn, input.tool_use_id);
    if (prior) {
      const note = `snout: identical to this tool's result at turn ${prior.turn}, which is earlier in this conversation and still accurate. Use that copy.`;
      recordRepeatOutput(input, paths, state, tool, mcpPath(tool), text.length, note.length, started, cfg);
      const resp = input.tool_response;
      const updatedToolOutput = typeof resp === "string"
        ? note
        : resp && typeof resp === "object" && !Array.isArray(resp) && Array.isArray((resp as Record<string, unknown>).content)
          ? { ...(resp as Record<string, unknown>), content: [{ type: "text", text: note }] }
          : [{ type: "text", text: note }];
      return emit({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput } });
    }
  }
  const hint = issueHint(input, paths, cfg);
  const dir = join(paths.snoutDir, "squeeze");
  const logName = `${new Date().toISOString().replace(/[:.]/g, "-")}-${createHash("sha256").update(tool).digest("hex").slice(0, 8)}.txt`;
  // An issue's own text is the task: it is never shortened.
  const t = isIssueTool(input.tool_name) ? null : trimMcp(input.tool_response, savedPath(paths, logName));
  if (!t) {
    recordToolOutput(input, paths, loadState(paths.state, input.session_id ?? "unknown"), responseBytes(input.tool_response));
    const noted = hint ? withNote(input.tool_response, hint) : null;
    return emit(noted ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: noted } } : {});
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, logName), mcpPlainText(tool, input.tool_input, input.tool_response));
    const logs = readdirSync(dir).sort();
    for (const old of logs.slice(0, Math.max(0, logs.length - SQUEEZE_LOGS_KEPT))) rmSync(join(dir, old), { force: true });
  } catch (err) {
    recordError("mcp trim log", err);
    return emit({});
  }
  const state = loadState(paths.state, input.session_id ?? "unknown");
  const before = estimateTokens(t.beforeChars, "output.json");
  const after = estimateTokens(t.afterChars, "output.json");
  recordRow(paths.ledger, {
    ts: new Date().toISOString(), session: state.session, turn: state.turn, tool,
    path: mcpPath(tool), tier: 0, rule: "mcp-output", value: 1, confidence: 1,
    decision: "deny", mode: cfg.mode, reason: `Trimmed ${tool} result: ${t.beforeChars} → ${t.afterChars} characters`,
    bytes: t.beforeChars, tokensAvoidedEst: Math.max(0, before - after), tokensReadEst: after, jevInputTokens: 0,
    latencyMs: Date.now() - started, model: null, reversedByUser: false, trimmed: true,
    ...(input.agent_id ? { agentId: input.agent_id, agentType: input.agent_type } : {}),
  });
  emit({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: (hint && withNote(t.output, hint)) || t.output } });
}

/**
 * An MCP tool that returns one issue or ticket (GitHub, Linear, Jira and the like). A request like
 * "fix #123" names nothing in the code, so the prompt gives recall and the repo map nothing to go on;
 * the issue's own text does, the moment the agent reads it.
 */
const ISSUE_TOOL = /^(?:get_?issue(?:_comments)?|issue_?read|read_?issue|view_?issue|get_?ticket)$/i;
const ISSUE_FIELDS = new Set(["title", "body", "description", "text"]);

/**
 * The issue's title, body and comments from an MCP result (JSON or plain text), up to 50,000
 * characters: on Hugo #15234 the files the issue names came after the first 8,000.
 */
function issueText(response: unknown): string {
  const blocks = mcpBlocks(response);
  const parts: string[] = [];
  const walk = (v: unknown, key = ""): void => {
    if (typeof v === "string") { if (ISSUE_FIELDS.has(key)) parts.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, key); return; }
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b?.type !== "text" || typeof b.text !== "string") continue;
    try { walk(JSON.parse(b.text)); } catch { parts.push(b.text); }
  }
  return parts.join("\n").slice(0, 50_000);
}

const isIssueTool = (tool: string | undefined) => ISSUE_TOOL.test(String(tool ?? "").split("__").pop() ?? "");

/**
 * Builds the repo map in a background process when it has none yet. A first build of a large repo
 * takes seconds, longer than the blocking hooks may run (measured on Hugo: the MCP hook timed out,
 * and the trim it would have made was lost with it), so a hook never builds it itself.
 */
function warmMap(paths: Paths, cfg: Config): boolean {
  if (existsSync(paths.map)) return true;
  if (!cfg.repoMap || client || capturing) return false;
  const marker = `${paths.map}.building`;
  try {
    if (existsSync(marker) && Date.now() - statSync(marker).mtimeMs < 120_000) return false;
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, String(process.pid));
    spawn(process.execPath, [BIN, "map"], { cwd: paths.projectDir, stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
  } catch (err) {
    recordError("warmMap", err);
  }
  return false;
}

/** The files the repo map ranks for an issue, when the agent reads one (`snout map on`). Earlier sessions' summaries are not added. */
function issueHint(input: HookInput, paths: Paths, cfg: Config): string {
  if (!cfg.repoMap || !isIssueTool(input.tool_name)) return "";
  if (!warmMap(paths, cfg)) return "";
  const text = issueText(input.tool_response);
  if (text.trim().length < 40) return "";
  const state = loadState(paths.state, input.session_id ?? "unknown");
  const files = suggestFiles(text, paths, cfg, state);
  saveState(paths.state, state);
  return files;
}

/** The MCP result with one more text block at the end, in its own shape; null for a shape it can't extend. */
function withNote(response: unknown, text: string): unknown {
  if (typeof response === "string") return `${response}\n\n${text}`;
  const note = { type: "text", text };
  if (Array.isArray(response)) return [...response, note];
  const content = (response as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? { ...(response as object), content: [...content, note] } : null;
}

function onPromptSubmit(input: HookInput, paths: Paths, cfg: Config): void {
  const session = input.session_id ?? "unknown";
  const state = loadState(paths.state, session);
  const hash = promptHash(input.prompt ?? "");
  if (client === "antigravity") {
    if (state.turn && state.goalHash === hash &&
        (!state.antigravityIdle || (input.prompt_id !== undefined && input.prompt_id === state.antigravityInvocation))) return emit({});
    state.antigravityIdle = false;
    state.antigravityInvocation = input.prompt_id;
    if (input.model) state.model = input.model.slice(0, 64);
  }
  reviveServer(paths, cfg);
  state.turn += 1;
  state.goalHash = hash;
  const tip = coachPrompt(input.prompt ?? "", paths, cfg, state);
  const files = cfg.repoMap ? suggestFiles(input.prompt ?? "", paths, cfg, state) : "";
  // Only verified notes that fit (promptNotes). Earlier sessions' summaries are not added on their
  // own: they are records, not verified facts; `snout recall` and snout_memory_search find them on request.
  const restored = client === "gemini" ? restoreGeminiCompaction(paths, cfg, session) : "";
  const notes = restored || promptNotes(input.prompt ?? "", paths, cfg, state);
  saveState(paths.state, state);
  const context = [notes, files].filter(Boolean).join("\n\n");
  emit({
    ...(tip ? { systemMessage: tip } : {}),
    ...(context ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } } : {}),
  });
}

const promptHash = (prompt: string) => createHash("sha256").update(prompt).digest("hex").slice(0, 12);
const antigravityState = (dir: string, session: string) => join(dir, "antigravity", createHash("sha256").update(session).digest("hex") + ".json");
const agentName = (): SessionAgent => client === "gemini" || client === "codex" || client === "antigravity" ? client : "claude";

function readHookFacts(transcript: string, paths: Paths, session?: string, cwd?: string): SessionFacts | null {
  if (client === "gemini" || client === "antigravity") {
    const parsed = client === "antigravity" ? antigravitySessionFacts(transcript, paths.projectDir, session, cwd)
      : geminiSessionFacts(transcript, paths.projectDir, session);
    if (!parsed) return null;
    if (client === "antigravity" && session) {
      const edits = loadState(paths.state, session).antigravityEdits ?? [];
      parsed.facts.changed = [...new Set([...parsed.facts.changed, ...edits])].slice(0, 20);
    }
    return withShellEdits(parsed.facts, paths.projectDir, paths.snoutDir, parsed.startedAt, Date.now());
  }
  return withShellEdits(client === "codex" ? codexSessionFacts(transcript, paths.projectDir) : sessionFacts(transcript, paths.projectDir),
    paths.projectDir, paths.snoutDir, sessionStartedAt(transcript), Date.now());
}


/** Automatic lesson reads and writes stay within the selected local record stores. */
function sessionLessonStores(paths: Paths, cfg: Config) {
  const configRoot = resolve(configDir());
  const stores = storesFor(paths.projectDir, paths.snoutDir, configRoot);
  return { ...stores, fileGuard(file: string, write: boolean): string | null {
    try {
      const root = inside(paths.snoutDir, file) ? paths.snoutDir : configRoot;
      const target = containedPath(root, file);
      if (!existsSync(target)) return write ? target : null;
      if (statSync(target).isDirectory()) return target;
      return projectTextFile(realpathSync(root), relative(root, target), 128 * 1024, cfg, true)?.abs ?? null;
    } catch { return null; }
  } };
}

/** This session's memory card, refreshed from its transcript at each Stop. */
function captureCard(input: HookInput, paths: Paths, cfg: Config, session: string): void {
  if (cfg.memory === false || !input.transcript_path || replayDir) return;
  try {
    containedPath(process.env.SNOUT_DIR ? paths.snoutDir : paths.projectDir, paths.snoutDir);
    // With the files it changed through the shell, which its tool calls don't name (withShellEdits).
    const facts = readHookFacts(input.transcript_path, paths, session, input.cwd);
    if (!facts) return;
    try {
      if (facts.test || facts.verifiedCommands?.length || facts.changed.length || facts.rules.length) {
        updateRepoProfileFromFacts(paths.projectDir, paths.snoutDir, { ...facts, sourceSession: session }, cfg);
      }
    } catch (err) { recordError("repoProfile", err); }
    const card = captureSession(paths.snoutDir, paths.projectDir, session, agentName(), facts);
    checkpointHandoff(paths, cfg, session, input, facts, card?.branch);
    // The card's lasting facts become private observations (memory/distill.ts), for both agents.
    if (card && !(process.env.CI || process.env.SNOUT_TOKEN)) {
      try {
        applyDistilled(storesFor(paths.projectDir, paths.snoutDir, configDir()), userPrincipal(paths.projectDir), card, new Date(), installedFor(paths.projectDir), instructionText(paths.projectDir));
      } catch (err) {
        recordError("memoryDistill", err);
      }
      // Lessons this session proposed, checked against its record (memory/review.ts). A check never approves one.
      try {
        const stores = sessionLessonStores(paths, cfg);
        proposeSessionLesson(stores, userPrincipal(paths.projectDir), facts, session, agentName(), instructionText(paths.projectDir));
        checkProposals(stores, card, facts.said ?? []);
      } catch (err) {
        recordError("lessonCheck", err);
      }
    }
    // Opt-in: one Jev call for the sentences not judged before. Stop is the turn's end, so the
    // agent waits on nothing, and the call has a hard 5 s timeout.
    if (client !== "gemini" && client !== "antigravity" && cfg.memoryJudge === "jev" && process.env.TYPESAFE_API_KEY) {
      try {
        judgeAndSave(paths.snoutDir, session, prefCandidates([...facts.rules, facts.request, facts.goal]));
      } catch (err) {
        recordError("memoryJudge", err);
      }
    }
  } catch (err) {
    recordError("memoryCapture", err);
  }
}

/** `snout memory model [install|remove]`: the optional local embedding model that lets recall match by meaning. */
async function cmdMemoryModel(v: string | undefined): Promise<void> {
  if (v === "install") {
    await installModel((line) => say(line));
    const paths = resolvePaths(process.cwd());
    const t0 = Date.now();
    const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
    const user = userPrincipal(paths.projectDir);
    const viewer = sessionViewer(paths.projectDir, stores.project);
    const notes = recallable(stores, [viewer]).filter(verified).map((o) => o.text);
    if (notes.length) await prepareMeaning(paths.snoutDir, "", notes, true);
    const left = await prepareHistorySearch({ stores, viewer, user, snoutDir: paths.snoutDir, projectDir: paths.projectDir }, null, true);
    return say([
      `Memory model ready: ${MODEL} (q8), local, in ${modelDir()}.`,
      notes.length ? `Embedded ${notes.length} note${notes.length === 1 ? "" : "s"} in ${Date.now() - t0} ms.` : "No verified notes in this repo yet.",
      left === 0 ? "History vectors are up to date." : `${left} history record${left === 1 ? "" : "s"} still pending embedding.`,
      "With memorySemantic on, a prompt no note fits by its words may get the one note closest in meaning. `snout serve` keeps the model loaded; without it a prompt falls back to words.",
    ].join("\n"));
  }
  if (v === "remove") return say(removeModel() ? `Removed ${modelDir()}. Recall is back to words only.` : "No memory model installed.");
  say(modelReady()
    ? `Memory model installed: ${MODEL} in ${modelDir()}. With memorySemantic on, notes may match a prompt by meaning. Remove with: snout memory model remove`
    : "No memory model. Recall ranks past sessions by words, checked against the repo map.\nInstall the optional local model (bge-small, ~34 MB, plus its runtime from npm) with: snout memory model install");
}

/**
 * `snout memory add|list|archive|supersede|drop|migrate`: observations (memory/store.ts), private
 * by default. `list` shows what this machine's user may see here, the admission rule applied.
 */
function cmdObservations(paths: Paths, v: string, args: string[]): void {
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const words = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--kind").join(" ").trim();
  const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
  const user = userPrincipal(paths.projectDir);
  const line = (o: Observation) => `  ${o.id}  ${o.kind.padEnd(10)} ${o.scope === "shared" ? "shared " : o.project === "*" ? "private, all projects" : "private"}${o.status !== "active" ? ` (${o.status})` : heldBack(o, paths.projectDir) ? " (held back: its files changed since it was saved)" : ""} · ${verification(o)}${o.status === "archived" && o.tags.includes("unused") ? ` · archived unused: snout memory restore ${o.id}` : ""}\n      ${safeText(o.text, 160)}`;
  try {
    if (v === "add") {
      const kind = (flag("--kind") ?? "fact") as ObsKind;
      if (!words) return say('Usage: snout memory add "<what to remember>" [--kind convention|decision|gotcha|preference|command|fact] [--shared] [--global]');
      const o = addObservation(stores, user, { kind, text: words, scope: args.includes("--shared") ? "shared" : "private", global: args.includes("--global"), via: "manual", agent: agentName() });
      const replaced = replaceOlder(stores, o);
      // Yours to keep either way; said so a repeat can be dropped (quality.ts).
      const like = nearDuplicate(stores, { text: words, scope: o.scope });
      const warn = coveredBy(o, instructionText(paths.projectDir)) ? `\nNote: an instruction file here (CLAUDE.md or AGENTS.md) already says this, and agents load it themselves. snout memory drop ${o.id} removes the note.`
        : like && like.id !== o.id && !replaced.some((r) => r.id === like.id) ? `\nNote: ${like.id} says nearly the same: "${safeText(like.text, 120)}".` : "";
      return say(`Saved ${o.id} (${o.scope === "shared" ? "shared: everyone with this repository, once .snout/memory is committed" : "private: only you"}).\n${line(o)}${replaced.map((r) => `\nIt replaces ${r.id}, now superseded: "${safeText(r.text, 120)}"`).join("")}${warn}`);
    }
    if (v === "list") {
      const all = listObservations(stores);
      const seen = new Set(recallable(stores, [localViewer(paths.projectDir, stores.project, user)]).map((o) => o.id));
      const shown = args.includes("--all") ? all : all.filter((o) => seen.has(o.id));
      const head = `${seen.size} observation${seen.size === 1 ? "" : "s"} you may see here${all.length > seen.size ? ` · ${all.length - seen.size} more not admitted (other status, project or audience; --all lists them)` : ""}`;
      return say([head, ...shown.slice(0, 40).map(line), ...(shown.length > 40 ? [`  … and ${shown.length - 40} more, not listed`] : [])].join("\n"));
    }
    if (v === "migrate") {
      const added = migratePrefs(paths.snoutDir, stores, user);
      return say(user ? `Moved ${added.length} saved preference${added.length === 1 ? "" : "s"} into your private memory. preferences.json is left as it was.` : "No user identity here (set git user.email), so nothing was moved: private memory needs an owner.");
    }
    const id = words.split(" ")[0] ?? "";
    if (!id) return say(`Usage: snout memory ${v} <id>${v === "supersede" ? ' "<corrected text>"' : ""}`);
    if (v === "restore") {
      const o = restoreObservation(stores, id);
      return say(o ? `Restored ${o.id}: recalled again.\n${line(o)}` : `No note ${safeText(id, 20)} archived as unused.`);
    }
    if (v === "archive") {
      const o = archiveObservation(stores, id);
      return say(o ? `Archived ${o.id}: kept on disk, never recalled.` : `No observation ${safeText(id, 20)}.`);
    }
    if (v === "accept" && listObservations(stores).find((o) => o.id === id || (id.length >= 6 && o.id.startsWith(id)))?.lesson) return cmdLessons(paths, "approve", args);
    if (v === "accept") {
      const o = acceptObservation(stores, id, new Date(), ["accepted"]);
      return say(o ? `Accepted ${o.id}: recalled from now on.\n${line(o)}` : `No proposal ${safeText(id, 20)} (snout memory list --all shows proposals).`);
    }
    if (v === "share") {
      const o = shareObservation(stores, user, id);
      return say(o ? `Shared as ${o.id}: everyone with this repository sees it once .snout/memory is committed (\`snout memory share\` sets git up).\n${line(o)}` : `No active private observation ${safeText(id, 20)}.`);
    }
    if (v === "drop") {
      const o = deleteObservation(stores, id);
      return say(o ? `Deleted ${o.id}.` : `No observation ${safeText(id, 20)}.`);
    }
    const text = words.slice(id.length).trim();
    if (!text) return say('Usage: snout memory supersede <id> "<corrected text>"');
    const o = supersedeObservation(stores, user, id, text);
    return say(o ? `Saved ${o.id}; ${o.supersedes ?? id} is now superseded by it.\n${line(o)}` : `No observation ${safeText(id, 20)}.`);
  } catch (err) {
    return say(`snout memory ${v}: ${safeText((err as Error).message, 200)}`);
  }
}

/**
 * `snout memory review|show|approve|reject|edit|replace|promote`: the person's side of lessons
 * (memory/review.ts). Agents propose; only these commands approve, and promotion into a skill
 * writes only with the code its preview printed (memory/skill.ts).
 */
function cmdLessons(paths: Paths, v: string, args: string[]): void {
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const FLAGS = new Set(["--replaces", "--note", "--when", "--name", "--yes"]);
  const words = args.filter((a, i) => !a.startsWith("--") && !FLAGS.has(args[i - 1] ?? ""));
  const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
  const user = userPrincipal(paths.projectDir);
  const id = words[0] ?? "";
  const rest = words.slice(1).join(" ").trim();
  try {
    if (v === "review") {
      const waiting = proposals(stores);
      const ready = waiting.filter((o) => o.lesson!.check === "verified");
      const said = suggestions(stores);
      const others = args.includes("--all") ? allLessons(stores).filter((o) => o.status !== "proposed") : [];
      const lessonsHead = waiting.length
        ? [`${ready.length} lesson${ready.length === 1 ? "" : "s"} to review${waiting.length > ready.length ? ` · ${waiting.length - ready.length} more whose evidence isn't on record yet (they can't be approved)` : ""}`]
        : said.length ? [] : ["Nothing waiting for review."];
      // What the user said that may hold for later sessions (distill.ts suggestions): theirs to keep or turn down.
      const saidLines = said.length ? [...(waiting.length ? [""] : []),
        `${said.length} thing${said.length === 1 ? "" : "s"} you said that may hold for later sessions. Approve to keep one as a note; reject and it isn't suggested again:`,
        ...said.map((o) => `  ${o.id}  ${o.created.slice(0, 10)}${o.source.agent ? ` · ${o.source.agent}` : ""}\n      ${safeText(o.text, 200)}`)] : [];
      return say([...lessonsHead, ...waiting.map((o) => lessonDetail(o, stores.project)), ...saidLines, ...(others.length ? ["", "Reviewed:", ...others.map((o) => lessonDetail(o, stores.project))] : []), "",
        'snout memory approve <id> [--replaces <id>] · reject <id> ["why"] · edit <id> ["new text"] [--when "where it applies"] · replace <id> "your text" · promote <id>... --name <skill> · review --all'].join("\n"));
    }
    if (!id) return say(`Usage: snout memory ${v} <id>${v === "edit" ? ' ["new text"] [--when "where it applies"]' : v === "replace" ? ' "your text" [--when "where it applies"]' : v === "promote" ? " [<id>...] --name <skill>" : ""}`);
    if (v === "show") {
      const o = listObservations(stores).find((x) => x.id === id || (id.length >= 6 && x.id.startsWith(id)));
      return say(o?.lesson ? lessonDetail(o, stores.project) : o ? `${o.id}  ${o.kind}  ${o.status}\n  ${safeText(o.text, 300)}` : `No observation ${safeText(id, 20)}.`);
    }
    if (v === "approve" || v === "reject") {
      const kept = v === "approve" ? keepSuggestion(stores, id) : rejectSuggestion(stores, id);
      if (kept) return say(v === "approve"
        ? `Kept ${kept.id} as a note: Claude Code and Codex searches here can show it from now on.\n  ${safeText(kept.text, 200)}`
        : `Rejected ${kept.id}: kept on disk as rejected, and not suggested again.`);
    }
    if (v === "approve") {
      const o = approveLesson(stores, id, { replaces: flag("--replaces"), note: flag("--note") });
      return say(`Approved ${o.id}. Claude Code and Codex searches in this project can show it from now on.${o.supersedes ? ` It replaces ${o.supersedes}.` : ""}\n${lessonDetail(o, stores.project)}`);
    }
    if (v === "reject") {
      const o = rejectLesson(stores, id, rest || flag("--note"));
      return say(`Rejected ${o.id}: kept on disk as rejected, never shown to a session.`);
    }
    if (v === "edit") {
      if (!rest && !flag("--when")) return say('Usage: snout memory edit <id> ["new text"] [--when "where it applies"]');
      const o = editLesson(stores, id, { text: rest || undefined, applies: flag("--when") });
      return say(`Edited ${o.id}; still a proposal. Approve it when it reads right.\n${lessonDetail(o, stores.project)}`);
    }
    if (v === "replace") {
      if (!rest) return say('Usage: snout memory replace <id> "your text" [--when "where it applies"]');
      const o = replaceLesson(stores, user, id, rest, flag("--when"));
      return say(`Saved your wording as ${o.id}, approved; ${o.supersedes ?? id} is now replaced.\n${lessonDetail(o, stores.project)}`);
    }
    // promote
    const name = flag("--name");
    if (!name) return say("Usage: snout memory promote <id> [<id>...] --name <skill>   (prints a preview; add --yes <code> to write it)");
    const p = promotionPreview(paths.projectDir, stores, words, name);
    const code = flag("--yes");
    if (code) {
      const written = promote(p, code);
      return say(`Wrote skill ${name}:\n${written.map((f) => `  ${toRel(f, paths.projectDir)}`).join("\n")}\nNew Claude Code and Codex sessions in this project load it. Delete those folders to take it back.`);
    }
    return say([
      `Preview: promoting ${p.lessons.length} approved lesson${p.lessons.length === 1 ? "" : "s"} into skill "${name}". Nothing is written yet.`,
      ...p.files.map((f) => `  ${toRel(f.path, paths.projectDir)}${f.existing === null ? " (new)" : f.existing === f.content ? " (unchanged)" : " (replaces the file there now)"}`),
      "", "----- SKILL.md -----", p.files[0]!.content, "--------------------", "",
      "A skill reaches every later session that loads it, without a search. To write it, run:",
      `  snout memory promote ${p.lessons.map((o) => o.id).join(" ")} --name ${name} --yes ${p.code}`,
    ].join("\n"));
  } catch (err) {
    return say(`snout memory ${v}: ${safeText((err as Error).message, 300)}`);
  }
}

/** `snout memory [on|off|forget <session>]`: list the cards, toggle memory, or drop one card. */
function cmdMemory(paths: Paths, cfg: Config, args: string[]): void {
  const v = args[0];
  if (v && ["review", "show", "approve", "reject", "edit", "replace", "promote"].includes(v)) return cmdLessons(paths, v, args.slice(1));
  if (v && ["add", "list", "archive", "restore", "supersede", "drop", "migrate", "accept"].includes(v)) return cmdObservations(paths, v, args.slice(1));
  if (v === "share" && args[1]) return cmdObservations(paths, "share", args.slice(1));
  if (v === "on" || v === "off") {
    setConfigKey(paths.config, "memory", v === "on");
    return say(v === "on"
      ? "Memory on. Each session leaves a record in .snout/memory: what it was asked, files changed, commits, the test command and result, what failed and what it left open. A new session gets one line saying earlier sessions exist; the agent searches and opens them through Snout's MCP tools when it needs them. Nothing leaves this machine."
      : "Memory off. No new records, no session-start line, and the memory tools say memory is off. Existing records stay in .snout/memory.");
  }
  if (v === "share") {
    const r = shareMemory(paths.projectDir, paths.snoutDir);
    if (!r.ok) return say(`Memory not shared: ${r.reason}`);
    const n = listCards(paths.snoutDir).length;
    return say([
      `${r.changedGitignore ? `Updated .gitignore so git tracks ${r.dir}/ and still ignores the rest of Snout's records.` : `git already tracks ${r.dir}/.`}`,
      `${n} card${n === 1 ? "" : "s"} there now. Each holds the start of a request, files, commits, rules and the git user name: read them first, then`,
      `  git add ${r.dir} && git commit -m "Share agent memory"`,
      "Teammates who pull get your sessions in their recall and repo brief, and theirs reach you the same way.",
    ].join("\n"));
  }
  if (v === "brief") {
    const text = repoBrief(readCards(paths.snoutDir), { projectDir: paths.projectDir, instructions: instructionText(paths.projectDir), installed: onPath });
    return say(text || "No brief yet: a fact needs to show up in two or more sessions first.");
  }
  if (v === "notes") {
    const w = args[1];
    if (w !== "on" && w !== "off") return say(`Automatic notes are ${cfg.memoryNotes ? "on" : "off"}.
Usage: snout memory notes on|off`);
    setConfigKey(paths.config, "memoryNotes", w === "on" ? true : undefined);
    return say(w === "on"
      ? "Automatic notes on. In enforce mode, a prompt gets up to 3 verified notes and lessons you approved that fit it on strong evidence, each with where it came from, and nothing when none does. The session-start line names your approved lessons by where they apply. Words alone don't reach the accuracy bar on every fresh test set (docs/memory-gates.md), so this stays opt-in."
      : "Automatic notes off. Notes are still saved; snout_memory_search and snout recall find them when asked.");
  }
  if (v === "leftoff") {
    const w = args[1];
    if (w !== "on" && w !== "off") return say(`The left-off note is ${cfg.memoryLeftOff !== false || cfg.memoryNotes ? "on" : "off"}${cfg.memoryNotes ? " (automatic notes show it too)" : ""}.
Usage: snout memory leftoff on|off`);
    setConfigKey(paths.config, "memoryLeftOff", w === "on" ? undefined : false);
    return say(w === "on"
      ? "Left-off note on. A new session's first prompt gets a short note on where the last session stopped (what it was asked, its uncommitted changes, open to-dos, a failing test), only when that work is still unfinished here and the prompt asks to continue it or names its files. Other prompts get nothing."
      : `Left-off note off.${cfg.memoryNotes ? " Automatic notes are on and still show it; snout memory notes off turns them off." : " The session-start line still names an unfinished session's id."}`);
  }
  if (v === "lessons") {
    const w = args[1];
    if (w !== "on" && w !== "off") return say(`Lessons are ${cfg.memoryLessons ? "on" : "off"}.\nUsage: snout memory lessons on|off`);
    setConfigKey(paths.config, "memoryLessons", w === "on" ? true : undefined);
    return say(w === "on"
      ? "Lessons on. When a session gets past a failure, the agent is asked once, as it finishes, for a one-line lesson; it's kept as a private note for your next session in Claude Code or Codex. Sessions with no failure are asked nothing."
      : "Lessons off. Lessons already kept stay; see them with: snout memory list");
  }
  if (v === "judge") {
    const w = args[1];
    if (w !== "jev" && w !== "off") return say(`Preference judge is ${cfg.memoryJudge === "jev" ? "jev" : "off"}.\nUsage: snout memory judge jev|off`);
    setConfigKey(paths.config, "memoryJudge", w);
    return say(w === "jev"
      ? `Preference judge on. After each turn, the user's new instruction sentences (up to 6) go to TypeSafe Jev in one call; those it rates 0.8 or higher as lasting preferences are saved to .snout/memory/preferences.json and shown at the start of later sessions.${process.env.TYPESAFE_API_KEY ? "" : "\nSet TYPESAFE_API_KEY first: without it nothing is sent and nothing is judged."}`
      : "Preference judge off. Nothing is sent; saved preferences stay and are still shown. See them with: snout memory prefs");
  }
  if (v === "prefs") {
    if (args[1] === "forget") {
      const gone = forgetPref(paths.snoutDir, Number(args[2]));
      return say(gone ? `Forgot: "${safeText(gone.text, 120)}"` : "Usage: snout memory prefs forget <n> (n from snout memory prefs)");
    }
    const prefs = readPrefs(paths.snoutDir);
    if (!prefs.length) return say(`No saved preferences. ${cfg.memoryJudge === "jev" ? "The judge is on; they appear after a session states one." : "Turn on the judge with: snout memory judge jev"}`);
    return say([`${prefs.length} saved preference${prefs.length === 1 ? "" : "s"} (judge ${cfg.memoryJudge === "jev" ? "on" : "off"}):`, ...prefs.map((p, i) => `  ${String(i + 1).padStart(2)}. ${safeText(p.text, 120)}  (${p.p}, ${p.ts.slice(0, 10)})`), "", "Forget one with: snout memory prefs forget <n>"].join("\n"));
  }
  if (v === "reindex") {
    const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
    const st = rebuildIndex(stores.indexFile!, [[stores.privateDir, OBS_KIND], [stores.globalDir, OBS_KIND], [stores.sharedDir, OBS_KIND], [cardsDir(paths.snoutDir), CARD_KIND], [stores.historyDir!, HIST_KIND]]);
    return say(st.available
      ? `Rebuilt the local index from the files: ${st.records} record${st.records === 1 ? "" : "s"}, ${(st.bytes / 1024).toFixed(0)} KB at ${st.file}. The JSON files are unchanged.`
      : "No local index on this Node (node:sqlite needs Node 22.13 or later), or SNOUT_INDEX=off: memory reads the files directly, with the same results.");
  }
  if (v === "search" || v === "fetch") return cmdMemoryLookup(paths, cfg, v, args.slice(1));
  if (v === "forget") {
    const id = args[1];
    if (!id) return say("Usage: snout memory forget <session>");
    return say(forgetCard(paths.snoutDir, id) ? `Forgot ${safeText(id, 80)}.` : `No card for ${safeText(id, 80)}.`);
  }
  const cards = listCards(paths.snoutDir);
  const head = `Memory is ${cfg.memory === false ? "off" : "on"} · ${cards.length} session record${cards.length === 1 ? "" : "s"} in ${toRel(join(paths.snoutDir, "memory"), paths.projectDir)}`;
  const rows = cards.slice(0, 20).map((c) => `  ${c.updated.slice(0, 10)}  ${c.agent.padEnd(6)} ${safeText(c.session, 36)}  ${safeText(c.task ?? c.commits[0]?.subject ?? "", 70)}${c.commits.length ? `  [${c.commits.map((k) => k.sha.slice(0, 7)).join(" ")}]` : ""}`);
  const ranks = `words${modelReady() ? "; with memorySemantic on, notes may also match a prompt by meaning" : ""}`;
  const index = indexStatus(storesFor(paths.projectDir, paths.snoutDir, configDir()).indexFile!);
  const indexLine = index.available ? `Local index: ${index.records} record${index.records === 1 ? "" : "s"}, ${(index.bytes / 1024).toFixed(0)} KB (SQLite, this machine only; snout memory reindex rebuilds it from the files)` : "Local index: none on this Node; memory reads the files directly";
  say([head, ...memoryUseLines(paths, cfg), `Search ranks by ${ranks}`, indexLine, ...recallStatsLines(paths, cards), ...rows, "", 'Usage: snout memory on|off · snout memory review · snout memory approve|reject|edit|replace <id> · snout memory promote <id> --name <skill> · snout memory notes on|off · snout memory leftoff on|off · snout memory brief · snout memory list [--all] · snout memory add "<note>" · snout memory archive|drop <id> · snout memory share · snout memory judge jev|off · snout memory prefs [forget <n>] · snout memory forget <session> · snout memory search "<q>" [--as-of <date>] · snout memory fetch <id> · snout memory reindex · snout memory model [install|remove] · snout recall "<request>"'].join("\n"));
}

/**
 * How memory reaches agents here, and whether they use it: the session-start line, the searches and
 * fetches they made (logged by `snout mcp`), and the agent-written notes waiting for a person.
 */
function memoryUseLines(paths: Paths, cfg: Config): string[] {
  const since = Date.now() - 30 * 86_400_000;
  const rows = readRows<{ ts?: string; kind?: string; missed?: boolean; shown?: string[] }>(join(paths.snoutDir, "recall.jsonl")).filter((r) => Date.parse(r.ts ?? "") >= since);
  const n = (k: string) => rows.filter((r) => r.kind === k).length;
  const empty = rows.filter((r) => r.kind === "search" && !r.shown?.length).length;
  const opened = rows.filter((r) => r.kind === "fetch" && !r.missed).length;
  const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
  const notes = listObservations(stores).filter((o) => o.project === stores.project);
  const proposed = suggestions(stores).length;
  const waiting = proposals(stores);
  const ready = waiting.filter((o) => o.lesson!.check === "verified").length;
  const live = notes.filter((o) => o.lesson?.review?.verdict === "approved" && o.status === "active").length;
  return [
    `How agents get it: ${cfg.memoryHint === false ? "no session-start line (memoryHint off)" : "one line at session start saying earlier sessions exist"}; they search and open records with Snout's MCP tools. Automatic notes are ${cfg.memoryNotes ? "on" : "off"}${!cfg.memoryNotes ? `; the left-off note is ${cfg.memoryLeftOff !== false ? "on" : "off"}` : ""}.`,
    `Last 30 days: ${n("hint")} session-start line${n("hint") === 1 ? "" : "s"}, ${n("search")} search${n("search") === 1 ? "" : "es"} (${empty} found nothing), ${opened} record${opened === 1 ? "" : "s"} opened, ${n("propose")} lesson${n("propose") === 1 ? "" : "s"} proposed.`,
    `Lessons: ${live} approved${ready ? `, ${ready} waiting for your review (snout memory review)` : ""}${waiting.length > ready ? `, ${waiting.length - ready} whose evidence isn't on record yet` : ""}.`,
    `Saved notes: ${notes.filter((o) => o.status === "active" && !o.lesson).length} in use${proposed ? `, ${proposed} suggested from what you said, waiting for you (snout memory review)` : ""}.`,
  ];
}

/** How recall has done in this repo: when it spoke, whether its files were used; when silent, what it missed. */
function recallStatsLines(paths: Paths, cards: ReturnType<typeof readCards>): string[] {
  const decisions = readRecallDecisions(paths.snoutDir);
  if (!decisions.length) return [];
  const reads = readDecisions(paths.ledger).map((r) => ({ session: r.session, ts: r.ts, path: toRel(r.path, paths.projectDir) }));
  const s = summarizeRecall(recallOutcomes(decisions, cards, reads));
  return [
    `Recall spoke on ${s.spoke} of ${s.prompts} prompts with cards to weigh: its files were opened after ${s.opened}, changed after ${s.changed}.`,
    `Stayed silent on ${s.silent} (no match ${s.byReason["no-match"]}, already shown ${s.byReason["already-recalled"]}, no map agreement ${s.byReason["map-gate"]}); a dropped card named a file the session then changed in ${s.missed}.`,
  ];
}

/** This user in this project, as the MCP tools see them (mcp.ts), for the same search from the command line. */
function cliMemoryContext(paths: Paths, asOf?: string): MemoryContext {
  const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
  const unattended = !!(process.env.CI || process.env.SNOUT_TOKEN);
  return { stores, snoutDir: paths.snoutDir, projectDir: paths.projectDir, viewer: sessionViewer(paths.projectDir, stores.project), user: unattended ? null : userPrincipal(paths.projectDir), agent: "cli", ...(asOf ? { asOf } : {}) };
}

/**
 * `snout memory search "<q>" [--as-of <date>] [--limit n] [--files a.ts,b.ts]` and `snout memory fetch
 * <id>`: what an agent's search would get. `--files`: files the agent is working on, as the MCP tool takes them.
 */
function cmdMemoryLookup(paths: Paths, cfg: Config, v: "search" | "fetch", args: string[]): void {
  const flags = ["--as-of", "--limit", "--files"];
  const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const asOf = opt("--as-of");
  if (asOf && Number.isNaN(Date.parse(asOf))) return say(`snout: --as-of needs a date (2026-10-01 or an ISO time), not "${safeText(asOf, 40)}".`);
  const files = (opt("--files") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  const rest = args.filter((_, j) => !flags.includes(args[j]!) && !flags.includes(args[j - 1]!)).join(" ").trim();
  if (!rest) return say(v === "search" ? 'Usage: snout memory search "<words>" [--as-of 2026-10-01] [--limit 5] [--files a.ts,b.ts]' : "Usage: snout memory fetch <id> [--as-of 2026-10-01]");
  const ctx = cliMemoryContext(paths, asOf);
  const run = () => {
    try {
      say(v === "search" ? memorySearch(ctx, rest, Number(opt("--limit")) || 5, files) : memoryFetch(ctx, rest));
    } catch (err) {
      say((err as Error).message);
      process.exitCode = 1;
    }
  };
  // With meaning on, the question's vector first (and those of history records still without one).
  if (v !== "search" || !semanticOn(cfg)) return run();
  pending = true;
  void prepareHistorySearch(ctx, rest, true).catch((err) => recordError("meaning", err)).finally(() => { run(); process.exit(process.exitCode ?? 0); });
}

/** With meaning on, an import embeds the history records that have no vector yet, so searches don't wait for them. */
function embedHistory(paths: Paths, cfg: Config): void {
  if (!semanticOn(cfg)) return;
  pending = true;
  void prepareHistorySearch(cliMemoryContext(paths), null, true).catch((err) => recordError("meaning", err)).finally(() => process.exit(0));
}

/**
 * `snout import [--since <date>|6m] [--no-gh] [--no-sessions]`: reads the project's history into
 * Snout's memory (history.ts). The first run reads six months; later runs what is new since.
 * `--background`: the run a session start begins (startImport): no output, and `gh` only with
 * `snout import github on`. `snout import github on|off` sets that.
 */
function cmdImport(paths: Paths, cfg: Config, args: string[]): void {
  const background = args.includes("--background");
  const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
  if (args[0] === "github") {
    const w = args[1];
    if (w !== "on" && w !== "off") return say(`Daily GitHub import is ${cfg.importGithub === true ? "on" : "off"}.\nUsage: snout import github on|off`);
    setConfigKey(paths.config, "importGithub", w === "on" ? true : undefined);
    return say(w === "on"
      ? "Daily GitHub import on. Once a day, the session start's background import also reads new PRs and failed CI runs with your gh login (read only). What it reads stays on this machine."
      : "Daily GitHub import off. The background import reads git and past sessions only; snout import still reads GitHub when you run it.");
  }
  if (args[0] === "status") {
    const st = readImportState(configDir(), stores.project);
    const gh = st?.ghRead ? ` · GitHub read ${st.ghRead.slice(0, 10)}` : st?.gh ? ` · GitHub: ${st.gh}` : "";
    return say(st?.last ? `Last import ${st.last.slice(0, 16).replace("T", " ")} UTC · ${Object.keys(st.sessions).length} transcript${Object.keys(st.sessions).length === 1 ? "" : "s"} read${gh} · daily GitHub import ${cfg.importGithub === true ? "on" : "off"}. snout import reads what is new since.` : "Not imported yet. snout import reads git, GitHub (with gh) and past sessions for this project.");
  }
  const i = args.indexOf("--since");
  const sinceArg = i >= 0 ? args[i + 1] : undefined;
  let since: Date | undefined;
  if (sinceArg) {
    const months = /^(\d+)m$/.exec(sinceArg);
    since = months ? new Date(Date.now() - Number(months[1]) * 30.5 * 86_400_000) : new Date(sinceArg);
    if (Number.isNaN(since.getTime())) return say(`snout: --since needs a date (2026-05-01) or months (6m), not "${safeText(sinceArg, 40)}".`);
  }
  let r: ImportResult;
  try {
    r = importHistory({ project: stores.project, projectDir: paths.projectDir, snoutDir: paths.snoutDir, configDir: configDir(), indexFile: stores.indexFile, since, github: background ? cfg.importGithub === true : !args.includes("--no-gh"), sessions: !args.includes("--no-sessions") });
  } catch (err) {
    recordError("import", err);
    if (background) return;
    return say(`snout: import stopped: ${safeText((err as Error).message, 200)}`);
  } finally {
    if (background) try { rmSync(join(configDir(), "history", stores.project, "running"), { force: true }); } catch { /* left; taken over after an hour */ }
  }
  if (background) return embedHistory(paths, cfg);
  const a = r.added;
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  say([
    `${r.first ? "Imported" : "Updated"} this project's history from ${r.since.slice(0, 10)}: ${n(a.commit, "commit")}, ${n(a.pr, "PR")}, ${n(a.run, "failed CI run")}, ${n(a.session, "past session")} new · ${r.total} record${r.total === 1 ? "" : "s"} kept${r.dropped ? ` (${r.dropped} oldest dropped for the ${r.total}-record cap)` : ""}${r.gone ? ` · ${n(r.gone, "commit")} no branch has any more (rebased or amended) removed` : ""}.`,
    r.ghSkipped ? `GitHub: ${r.ghSkipped}${/not installed|auth|login/i.test(r.ghSkipped) ? "; PRs and CI runs are read with gh once it is installed and logged in" : ""}.` : `GitHub: PRs and CI runs read with your gh login (read only).${cfg.importGithub === true ? "" : " To keep them current each day: snout import github on"}`,
    r.redacted ? `${n(r.redacted, "credential")} found in that text and replaced before saving.` : "",
    `Kept on this machine only: ${toRel(r.dir, paths.projectDir)}${a.session ? ` and session records in ${toRel(join(paths.snoutDir, "memory"), paths.projectDir)}` : ""}. Agents find it with snout_memory_search; try: snout memory search "<words>"`,
    cfg.memory === false ? "Memory is off here (snout memory on), so agents are not told it exists." : "",
  ].filter(Boolean).join("\n"));
  embedHistory(paths, cfg);
}

/**
 * A session start begins an import of what this machine already has (git and past sessions) in the
 * background, when there has been none or the last is a day old, so memory is not empty on day one
 * and stays current. GitHub only with `snout import github on`, or when the user runs `snout import`.
 * Off in CI, in replays, with memory off, or SNOUT_IMPORT=off.
 */
function startImport(paths: Paths, cfg: Config): void {
  if (cfg.memory === false || replayDir || process.env.CI || process.env.SNOUT_IMPORT === "off") return;
  try {
    const key = projectKey(paths.projectDir);
    if (!claimImport(configDir(), key)) return;
    spawn(process.execPath, [BIN, "import", "--background"], { cwd: paths.projectDir, detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch (err) {
    recordError("backgroundImport", err);
  }
}

/** The one-time line telling the user `snout import` adds GitHub (history.ts githubNudge). Shown to the user only. */
function importNudge(paths: Paths, cfg: Config): string {
  if (cfg.memory === false || replayDir || cfg.importGithub === true) return "";
  try {
    return githubNudge(configDir(), projectKey(paths.projectDir)) ?? "";
  } catch (err) {
    recordError("importNudge", err);
    return "";
  }
}

/** `snout recall "<request>" [--as-of <date>]`: what a prompt would get from memory. */
function cmdRecall(paths: Paths, args: string[]): void {
  const i = args.indexOf("--as-of");
  const asOf = i >= 0 ? args[i + 1] : undefined;
  const request = args.filter((_, j) => i < 0 || (j !== i && j !== i + 1)).join(" ").trim();
  if (!request) return say('Usage: snout recall "<request>" [--as-of 2026-10-01]');
  const claims = staleClaims(storesFor(paths.projectDir, paths.snoutDir, configDir()), paths.projectDir);
  const cards = readCards(paths.snoutDir).map((c) => withoutStaleClaims(c, claims));
  const opts = { asOf, projectDir: paths.projectDir };
  // Meaning alone never makes a recall (only delivery uses it, facts.ts).
  const text = renderRecall(recall(cards, request, opts), paths.projectDir);
  say(text || "No earlier session bears on that request.");
}

/**
 * Number of candidate files offered per prompt. Every one costs tokens on every later turn, and on
 * short tasks the list cost as much as it saved (PointFive C1), so it stays short.
 */
const MAP_CANDIDATES = 4;

/** Rebuilds the repo map, rereading only files whose size or mtime changed. Snout's own trim rules keep low-value files out. */
function refreshMap(paths: Paths, cfg: Config): RepoMap {
  let prev: RepoMap | null = null;
  try { prev = JSON.parse(readFileSync(paths.map, "utf8")) as RepoMap; } catch { /* first build */ }
  const lowValue = (rel: string) => {
    try { return decide({ absPath: join(paths.projectDir, rel), projectDir: paths.projectDir, cfg }).value === 0; } catch { return false; }
  };
  const { map, read } = buildMap(paths.projectDir, prev, lowValue);
  if (read || !prev) {
    ensureDir(paths.snoutDir);
    writeAtomic(paths.map, JSON.stringify(map));
  }
  return map;
}

/**
 * The candidate-files line for a prompt (opt-in, `snout map on`), or "" when the prompt names
 * nothing the map links to more than one file. Paths only, never contents; names in it come from
 * a strict identifier pattern and paths go through safePath. Each suggestion is logged with its
 * size, so its cost is counted and the benchmark can see which suggested files were opened.
 */
function suggestFiles(prompt: string, paths: Paths, cfg: Config, state: SessionState): string {
  if (!prompt.trim()) return "";
  try {
    const seen = new Set(state.mapShown ?? []);
    const all = candidates(refreshMap(paths, cfg), prompt, MAP_CANDIDATES);
    if (!shouldSuggest(all, prompt)) return "";
    // Never re-inject file paths already suggested earlier in this session (avoids redundant cache writes).
    const cs = all.filter((c) => !seen.has(c.path));
    if (!cs.length) return "";
    state.mapShown = [...seen, ...cs.map((c) => c.path)].slice(-60);
    const line = renderCandidates(cs.map((c) => ({ ...c, path: safePath(c.path) })));
    appendRow(join(paths.snoutDir, "map-suggestions.jsonl"), {
      ts: new Date().toISOString(), session: state.session, turn: state.turn,
      paths: cs.map((c) => c.path), tokensEst: estimateTokens(Buffer.byteLength(line), "x.txt"),
    });
    return line;
  } catch (err) {
    recordError("repoMap", err);
    return "";
  }
}

/** `snout fast on|off`: blocking hooks go through `snout serve` over HTTP, or back to one process per call. */
function cmdFast(paths: Paths, cfg: Config, v?: string): void {
  if (v !== "on" && v !== "off") return say(`Fast hooks are ${cfg.fastHooks !== false ? "on" : "off"}. Usage: snout fast on|off`);
  setConfigKey(paths.config, "fastHooks", v === "on");
  if (cfg.mode !== "observe") installGate(paths.projectDir, BIN, v === "on");
  say(v === "on"
    ? `Fast hooks on. Gated calls go to a local Snout server on 127.0.0.1:${HOOK_PORT} instead of starting Node each time; it starts with the next session, stays up while a project uses it, and comes back on its own if it stops. If it is down, the agent carries on ungated.`
    : "Fast hooks off. Each gated call runs its own Snout process.");
}

/** What this server reports at /health; set once at start. */
let SERVE_BUILD = VERSION;
const SERVE_IDLE_MS = Number(process.env.SNOUT_SERVE_IDLE_MS) || 30 * 60_000; // the override is for tests
const healthUrl = () => `http://127.0.0.1:${HOOK_PORT}/snout/v1/health`;
/** The running `snout serve` writes its pid and shutdown token here, per user like its port. */
const servePidFile = () => join(configDir(), `serve-${HOOK_PORT}.pid`);
const serveTokenFile = () => join(configDir(), `serve-${HOOK_PORT}.token`);
function readServeToken(): string {
  try {
    return readFileSync(serveTokenFile(), "utf8").trim();
  } catch {
    return "";
  }
}
function sameToken(got: string, want: string): boolean {
  if (!got || !want) return false;
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(want, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Brings `snout serve` back when the fast gate needs it and it is gone (the idle exit, a crash, a
 * killed process): otherwise every gated call fails with "connection refused" until the next
 * session. Checks the recorded pid, with no network call; a start takes about 100 ms, so the
 * server is up before the agent's first tool call.
 */
function reviveServer(paths: Paths, cfg: Config): void {
  if (client || capturing || cfg.mode === "observe" || !fastGateInstalled(paths)) return;
  try {
    const pid = Number(readFileSync(servePidFile(), "utf8"));
    if (pid > 0) {
      process.kill(pid, 0); // throws when no such process
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return; // alive, owned by someone else
  }
  try {
    spawn(process.execPath, [BIN, "serve"], { cwd: paths.projectDir, detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch (err) {
    recordError("reviveServer", err);
  }
}

/**
 * This bundle as the fast server reports it: the version, then when the file was built. A rebuild
 * or an update that keeps the version still counts as new, so a server left running old code is
 * replaced instead of answering every hook with it.
 */
function buildId(): string {
  try {
    return `${VERSION}+${Math.floor(statSync(BIN).mtimeMs)}`;
  } catch {
    return VERSION;
  }
}
/** A running server is current when it is this version and its bundle is no older than this one; the newer of two copies wins. */
function isCurrent(id: string | null): boolean {
  if (!id) return false;
  const [v, built] = id.split("+");
  return v === VERSION && Number(built ?? 0) >= Number(buildId().split("+")[1] ?? 0);
}

async function serverVersion(): Promise<string | null> {
  try {
    const r = await fetch(healthUrl(), { signal: AbortSignal.timeout(300) });
    if (!r.ok) return null;
    const j = (await r.json()) as { version?: string; build?: string };
    return j.build ?? j.version ?? null;
  } catch {
    return null;
  }
}

/** Starts `snout serve` unless a current one already answers (this version, a bundle no older than this one), and waits up to 2 s for it. */
async function ensureServer(): Promise<void> {
  if (isCurrent(await serverVersion())) return;
  // windowsHide: without it a detached Node opens a console window on Windows.
  const child = spawn(process.execPath, [BIN, "serve"], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (isCurrent(await serverVersion())) return;
  }
}

/**
 * The fast path's server: each POST to /snout/v1/<event> runs the same handler a hook process
 * would, with its answer captured instead of printed. Local only: it listens on 127.0.0.1,
 * refuses any Host but its own (DNS rebinding) and any body that isn't JSON (a web page can't
 * send that without a preflight it never gets). One request at a time, since handlers are
 * synchronous. An older version answering on the port is asked to step aside.
 */
function startServer(): void {
  SERVE_BUILD = buildId();
  const serveToken = randomBytes(24).toString("hex");
  const hosts = new Set([`127.0.0.1:${HOOK_PORT}`, `localhost:${HOOK_PORT}`]);
  // Projects whose hooks reached this server, starting with the one that started it. After 30
  // idle minutes it exits only if none of them still sends gated calls here: an idle exit under
  // an installed fast gate turns every gated call into "connection refused".
  const served = new Set<string>([resolvePaths(process.cwd()).projectDir]);
  const onIdle = () => ([...served].some(fastGateIn) ? (idle = setTimeout(onIdle, SERVE_IDLE_MS)) : process.exit(0));
  let idle = setTimeout(onIdle, SERVE_IDLE_MS);
  // Loaded here, not imported at the top: see dashboard/server.ts (an ESM import of node:http
  // loads undici into every hook process).
  const { createServer } = createRequire(import.meta.url)("node:http") as typeof import("node:http");
  const server = createServer((req, res) => {
    clearTimeout(idle);
    idle = setTimeout(onIdle, SERVE_IDLE_MS);
    const url = req.url ?? "";
    if (!hosts.has(req.headers.host ?? "")) return void res.writeHead(403).end();
    if (req.method === "GET" && url === "/snout/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ version: VERSION, build: SERVE_BUILD }));
    }
    if (req.method === "POST" && url === "/snout/v1/shutdown") {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) return void res.writeHead(404).end();
      const gotToken = String(req.headers["x-snout-token"] ?? "");
      if (!sameToken(gotToken, serveToken)) return void res.writeHead(403).end();
      res.writeHead(200).end();
      return void setImmediate(() => process.exit(0));
    }
    if (req.method === "POST" && url === "/snout/v1/embed" && String(req.headers["content-type"] ?? "").includes("application/json")) {
      return void serveEmbed(req, res);
    }
    const event = url.startsWith("/snout/v1/") ? url.slice("/snout/v1/".length) : "";
    if (req.method !== "POST" || !HOOK_EVENTS.has(event) || !String(req.headers["content-type"] ?? "").includes("application/json")) {
      return void res.writeHead(404).end();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= 16 * 1024 * 1024) chunks.push(c);
    });
    req.on("end", async () => {
      let body = "";
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as HookInput;
        if (typeof input.cwd === "string" && input.cwd) served.add(resolvePaths(input.cwd).projectDir);
        if (event === "prompt-submit") await prepareMeaningFor(input).catch((err) => recordError("meaning", err));
        requestStart = performance.now();
        capturing = true;
        captured = null;
        client = undefined;
        duplicateCall = false;
        powerShellRead = false;
        dispatch(event, input);
        if (captured) body = JSON.stringify(captured);
      } catch (err) {
        recordError("serve", err); // fail open: an empty 200 lets the call through
      } finally {
        capturing = false;
      }
      res.writeHead(200, body ? { "content-type": "application/json" } : {});
      res.end(body);
    });
  });
  server.on("error", async (err: NodeJS.ErrnoException) => {
    if (err.code !== "EADDRINUSE") return process.exit(0);
    // Something answers on the port: an older Snout steps aside; anything else keeps it.
    const v = await serverVersion();
    if (v && !isCurrent(v)) {
      const tok = readServeToken();
      await fetch(`http://127.0.0.1:${HOOK_PORT}/snout/v1/shutdown`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(tok ? { "x-snout-token": tok } : {}) },
      }).catch(() => {});
      setTimeout(() => server.listen(HOOK_PORT, "127.0.0.1"), 200);
    } else process.exit(0);
  });
  server.on("listening", () => {
    try {
      ensureDir(configDir());
      writeAtomic(servePidFile(), String(process.pid));
      writeFileSync(serveTokenFile(), serveToken, { mode: 0o600 });
    } catch (err) {
      recordError("servePid", err);
    }
  });
  server.listen(HOOK_PORT, "127.0.0.1");
  // Warm the memory model now, so the first prompt doesn't wait for it to load.
  if (modelReady()) void loadEmbedder().catch((err) => recordError("memoryModel", err));
}

/** POST /snout/v1/embed {texts}: vectors from the local memory model, as base64 Float32. */
function serveEmbed(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size <= 4 * 1024 * 1024) chunks.push(c);
  });
  req.on("end", async () => {
    try {
      const { texts } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { texts?: unknown };
      if (!modelReady() || !Array.isArray(texts) || texts.length > 256 || !texts.every((t) => typeof t === "string")) return void res.writeHead(400).end();
      const out = await (await loadEmbedder())(texts.map((t: string) => t.slice(0, 4000)));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ vectors: out.map(packVector) }));
    } catch (err) {
      recordError("serveEmbed", err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

/** `snout map on|off` toggles suggestions; `snout map "<request>"` shows what a prompt would get. */
function cmdMap(paths: Paths, cfg: Config, args: string[]): void {
  const v = args[0];
  if (v === "on" || v === "off") {
    setConfigKey(paths.config, "repoMap", v === "on");
    return say(v === "on"
      ? "Repo map on. Each prompt that names code in this repo gets a short list of the files that define or use it (~300 tokens, paths only). Turn it off with `snout map off`."
      : "Repo map off. Snout adds nothing to your prompts.");
  }
  const t0 = Date.now();
  const map = refreshMap(paths, cfg);
  const n = Object.keys(map.files).length;
  const request = args.join(" ").trim();
  if (!request) return say(`Repo map: ${n} files indexed in ${Date.now() - t0} ms (${cfg.repoMap ? "on" : "off"}). Usage: snout map on|off · snout map "<request>"`);
  const line = renderCandidates(candidates(map, request, MAP_CANDIDATES).map((c) => ({ ...c, path: safePath(c.path) })));
  say(line || "No file in the map is linked to names in that request.");
}

/** `snout symbols "<query>" [--limit N] [--json]`: exact syntax-aware symbol & code-block search. */
function cmdSymbols(paths: Paths, cfg: Config, args: string[]): void {
  const json = args.includes("--json");
  const limIdx = args.indexOf("--limit");
  const limit = limIdx >= 0 ? Math.max(1, Math.min(20, Number(args[limIdx + 1]) || 5)) : 5;
  const query = args.filter((a, i) => a !== "--json" && a !== "--limit" && (limIdx < 0 || i !== limIdx + 1)).join(" ").trim();
  if (!query) return say('Usage: snout symbols "<symbol or query>" [--limit 5] [--json]');
  if (json) {
    return say(JSON.stringify(searchSymbols(paths.projectDir, query, { limit, cfg }), null, 2));
  }
  say(renderCodeSearch(paths.projectDir, query, { limit, cfg }));
}

/** `snout handoff export|load|list`: portable v2 cross-model handoffs with live SHA-256 drift checks. */
function cmdDocs(paths: Paths, cfg: Config, args: string[]): void {
  const limIdx = args.indexOf("--limit");
  const limit = limIdx >= 0 ? Number(args[limIdx + 1]) || 5 : 5;
  const query = args.filter((a, i) => !["--json", "--limit"].includes(a) && (limIdx < 0 || i !== limIdx + 1)).join(" ").trim();
  if (!query) return say('Usage: snout docs "<query>" [--limit 5] [--json]');
  const opts = { limit, cfg };
  return say(args.includes("--json")
    ? JSON.stringify(searchDocSections(paths.projectDir, query, opts), null, 2)
    : renderDocSearch(paths.projectDir, query, opts));
}

/** `snout handoff export|load|list`: portable v2 cross-model handoffs with live drift checks. */
function cmdRoute(args: string[]): void {
  const json = args.includes("--json"), fromAt = args.indexOf("--from");
  const source = fromAt < 0 ? undefined : args[fromAt + 1];
  const task = args.filter((word, i) => word !== "--json" && word !== "--stats" && (fromAt < 0 || (i !== fromAt && i !== fromAt + 1))).join(" ");
  try {
    if (fromAt >= 0 && (!source || source.startsWith("--"))) throw new Error("Expected a harness after --from.");
    const paths = resolvePaths(process.cwd(), { readOnly: true });
    containedPath(process.env.SNOUT_DIR ? paths.snoutDir : paths.projectDir, paths.config);
    if (args.includes("--stats")) {
      const summary = summarizeRouteOutcomes(readRouteOutcomes(paths.projectDir, paths.snoutDir));
      return say(json ? JSON.stringify(summary, null, 2) : Object.entries(summary).map(([shape, s]) =>
        `${shape}: ${s.attempts} attempts · ${s.passes} passes · ${s.failures} failures · ${s.recentFailures} recent failures${s.recommendedFloor ? ` · recommended floor: ${s.recommendedFloor}` : ""}`).join("\n") || "No route outcomes recorded.");
    }
    const route = routeInProject(paths.projectDir, task, source, loadConfig(paths, { readOnly: true }).routeProfiles, undefined, paths.snoutDir);
    say(json ? JSON.stringify(route, null, 2) : renderRoute(route));
  } catch (err) {
    process.exitCode = 1;
    const error = safeText((err as Error).message, 160);
    say(json ? JSON.stringify({ error }) : `snout route: ${error}\nUsage: snout route "<task>" [--from <agent>] [--json] | snout route --stats [--json]`);
  }
}

/** Bypasses mutating config loading, even in a completely fresh project. */
function cmdProfile(args: string[]): void {
  const json = args.includes("--json");
  try {
    const [action = "show", ...rest] = args.filter((arg) => arg !== "--json");
    if (!["show", "refresh", "pin", "clear"].includes(action) || (action === "pin" ? rest.length !== 1 || !rest[0]?.trim() || rest[0].startsWith("--") : rest.length > 0)) {
      throw new Error('Usage: snout profile [show|refresh|pin "<note>"|clear] [--json]');
    }
    const paths = resolvePaths(process.cwd(), { readOnly: true });
    containedPath(process.env.SNOUT_DIR ? paths.snoutDir : paths.projectDir, paths.config);
    const cfg = loadConfig(paths, { readOnly: true });
    if (action === "clear") {
      clearRepoProfile(paths.projectDir, paths.snoutDir);
      return say(json ? JSON.stringify({ cleared: true }) : "Repo profile cleared.");
    }
    const profile = action === "show" ? loadRepoProfile(paths.projectDir, paths.snoutDir, cfg) ?? detectRepoProfile(paths.projectDir, cfg)
      : updateRepoProfileFromFacts(paths.projectDir, paths.snoutDir, action === "pin" ? { pins: rest } : {}, cfg);
    say(json ? JSON.stringify(profile, null, 2) : renderRepoProfile(profile, paths.projectDir, cfg) || "No repo profile facts yet.");
  } catch (err) {
    process.exitCode = 1;
    const error = safeText(scrub((err as Error).message), 240);
    say(json ? JSON.stringify({ error }) : `snout profile: ${error}`);
  }
}

async function cmdSend(args: string[]): Promise<void> {
  const [target = "", ...flags] = args;
  const json = flags.includes("--json");
  try {
    const request: SendRequest = { target, task: "", json };
    const seen = new Set<string>();
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i]!;
      if (!flag.startsWith("--")) {
        if (request.task) throw new Error("Provide one quoted task.");
        request.task = flag;
        continue;
      }
      if (seen.has(flag)) throw new Error("Send options may only be supplied once.");
      seen.add(flag);
      if (flag === "--json") continue;
      if (flag === "--dry-run") { request.dryRun = true; continue; }
      if (flag === "--write") { request.write = true; continue; }
      if (flag === "--no-handoff") { request.noHandoff = true; continue; }
      if (flag !== "--from" && flag !== "--model" && flag !== "--id") throw new Error(request.task ? "Unknown send option. See snout help." : "A standalone task cannot start with a dash. Describe the task before its flags.");
      const value = flags[++i];
      if (!value) throw new Error(`Expected a value after ${flag}.`);
      if (flag === "--from") request.from = value;
      else if (flag === "--model") request.model = value;
      else request.id = value;
    }
    if (!target || !request.task) throw new Error('Usage: snout send <claude|codex|agy|gemini|auto> "<task>" [--write (codex)] [--dry-run] [--json]');
    const result = await sendTask(process.cwd(), request);
    process.exitCode = result.exitCode ?? 0;
    if (json) say(JSON.stringify(result, null, 2));
    else if (result.dryRun) {
      const { command, target, handoffTokensEst, promptTokensEst } = result;
      say(`Would run ${target} · ~${handoffTokensEst} handoff tokens · ~${promptTokensEst} total prompt tokens\n${JSON.stringify([command.file, ...command.args])}`);
    } else if (result.postHandoffError) {
      process.stderr.write(`snout send: could not save a handoff. ${result.postHandoffError}\n`);
    }
  } catch (err) {
    process.exitCode = 1;
    const error = safeText(scrub((err as Error).message), 240);
    if (json) say(JSON.stringify({ error, exitCode: 1 }));
    else process.stderr.write(`snout send: ${error}\n`);
  }
}

function cmdHandoffTo(paths: Paths, args: string[]): void {
  const json = args.includes("--json");
  try {
    const target = projectHarness(args[0]);
    if (!target || target === "vscode") throw new Error('Usage: snout handoff to <claude|codex|agy|gemini|cursor> [--objective "…"] [--from <agent>] [--print] [--json] [--copy]');
    const option = (flag: string) => {
      const i = args.indexOf(flag);
      if (i < 0) return undefined;
      const value = args[i + 1];
      if (!value?.trim() || value.startsWith("--")) throw new Error(`Expected a value after ${flag}.`);
      return value;
    };
    const source = option("--from"), from = projectHarness(source), objective = option("--objective");
    if (source && !from) throw new Error("Unsupported source harness.");
    const result = prepareHandoff(paths, loadConfig(paths, { readOnly: true }), { target, from, objective });
    const copied = args.includes("--copy") ? copyHandoff(result.prompt) : undefined;
    if (json) return say(JSON.stringify({ ...result, ...(copied !== undefined ? { copied } : {}) }, null, 2));
    if (copied !== undefined) process.stderr.write(copied ? "Handoff copied.\n" : "Clipboard unavailable. Copy the prompt below.\n");
    say(result.prompt);
  } catch (err) {
    process.exitCode = 1;
    const error = safeText((err as Error).message, 220);
    say(json ? JSON.stringify({ error }) : `snout handoff: ${error}`);
  }
}

function cmdHandoff(paths: Paths, args: string[]): void {
  const sub = args[0] ?? "load";
  const rest = args.slice(1);
  const json = rest.includes("--json");
  const opt = (flag: string) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };
  const multi = (flag: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < rest.length - 1; i++) if (rest[i] === flag && rest[i + 1]) out.push(rest[i + 1]!);
    return out;
  };

  if (sub === "list") {
    const branch = opt("--branch");
    const packets = listHandoffs(paths.snoutDir, { ...(branch ? { branch } : {}), limit: 20 });
    if (json) return say(JSON.stringify(packets, null, 2));
    if (!packets.length) return say("No v2 handoffs saved for this project yet. Write one with: snout handoff export --objective \"...\"");
    const rows = packets.map((p) => `  ${p.id}  ${p.createdAt.slice(0, 16).replace("T", " ")}Z  ${(p.branch ?? "-").padEnd(16)} ${p.sourceHarness.padEnd(11)} ${safeText(p.objective, 70)}`);
    return say([`${packets.length} handoff${packets.length === 1 ? "" : "s"} in ${toRel(join(paths.snoutDir, "handoffs"), paths.projectDir)}:`, ...rows].join("\n"));
  }

  if (sub === "load") {
    const id = opt("--id");
    const branch = opt("--branch");
    try {
      const loaded = loadLatestHandoff(paths.projectDir, paths.snoutDir, { id, branch, cfg: loadConfig(paths) });
      if (!loaded) return say("No v2 handoff recorded for this project yet.");
      if (json) return say(JSON.stringify(loaded, null, 2));
      return say(renderHandoff(loaded.packet, loaded.drift));
    } catch (err) {
      say((err as Error).message);
      process.exitCode = 1;
      return;
    }
  }

  if (sub === "export" || sub === "write") {
    const objective = opt("--objective") ?? rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--")).join(" ").trim();
    if (!objective) {
      return say('Usage: snout handoff export --objective "..." [--harness antigravity] [--model neon] [--files a.ts,b.ts] [--constraint "..."] [--open "..."] [--decision "..."] [--failed "..."] [--pointer "..."] [--json]');
    }
    const files = (opt("--files") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
    const testCmd = opt("--test-cmd");
    const packet = writeHandoff(paths.projectDir, paths.snoutDir, {
      objective,
      sourceHarness: opt("--harness") ?? "cli",
      ...(opt("--model") ? { sourceModel: opt("--model") } : {}),
      ...(opt("--branch") ? { branch: opt("--branch") } : {}),
      hardConstraints: multi("--constraint"),
      changedFiles: files,
      ...(testCmd ? { testStatus: { command: testCmd, result: opt("--test-result") ?? "", passed: opt("--test-passed") !== "false" } } : {}),
      unresolvedErrors: multi("--error"),
      openTasks: multi("--open"),
      decisions: multi("--decision"),
      triedAndFailed: multi("--failed"),
      nextPointers: multi("--pointer"),
    }, { cfg: loadConfig(paths) });
    if (json) return say(JSON.stringify(packet, null, 2));
    return say(`Saved handoff ${packet.id}${packet.branch ? ` (branch ${packet.branch})` : ""} · ${packet.changedFiles.length} hashed file ref${packet.changedFiles.length === 1 ? "" : "s"}.`);
  }

  say('Usage: snout handoff load [--id <id>] [--branch <branch>] [--json] · snout handoff list [--branch <branch>] · snout handoff export --objective "..."');
}

/** `snout economics <trials.jsonl> [--baseline native] [--json]`: full CPST/TPST ablation accounting. */
function cmdEconomics(args: string[]): void {
  const json = args.includes("--json");
  const baseIdx = args.indexOf("--baseline");
  const baseline = baseIdx >= 0 ? args[baseIdx + 1] : undefined;
  const file = args.find((a, i) => !a.startsWith("--") && (baseIdx < 0 || i !== baseIdx + 1));
  if (!file) return say("Usage: snout economics <trials.jsonl> [--baseline native] [--json]");
  try {
    const trials = readTrialLog(file);
    const comp = compareArms(trials, { ...(baseline ? { baseline } : {}), configDir: configDir() });
    say(json ? JSON.stringify(comp, null, 2) : renderEconomicsReport(comp));
  } catch (err) {
    say(`snout economics: ${safeText((err as Error).message, 200)}`);
    process.exitCode = 1;
  }
}

/** Coaching needs this many turns between tips, so a user iterating on a task is not nagged. */
const COACH_GAP_TURNS = 3;

/**
 * Scores the prompt and records the result (no prompt text, only its signals) so the A/B
 * and the dashboard can relate prompt scope to what the session then read. Returns the tip
 * to show the user, or null.
 */
function coachPrompt(prompt: string, paths: Paths, cfg: Config, state: SessionState): string | null {
  const mode = cfg.coach ?? "tip";
  if (mode === "off" || !prompt) return null;
  try {
    const rules = scorePrompt(prompt);
    const c = mode === "jev" ? scoreWithJev(prompt, rules) : rules;
    const quiet = state.lastCoachTurn !== undefined && state.turn - state.lastCoachTurn < COACH_GAP_TURNS;
    const tip = c.tip && !quiet ? c.tip : null;
    if (tip) state.lastCoachTurn = state.turn;
    if (c.taskLike) {
      appendRow(join(paths.snoutDir, "prompts.jsonl"), {
        ts: new Date().toISOString(), session: state.session, turn: state.turn, words: c.words,
        score: c.score, target: c.target, behavior: c.behavior, verify: c.verify, missing: c.missing, tipped: !!tip, source: c.source,
        ...(client ? { client } : {}),
      });
    }
    return tip;
  } catch (err) {
    recordError("coach", err);
    return null;
  }
}

/** `snout coach "<prompt>"` scores a prompt by hand; `snout coach off|tip|jev` sets the mode. */
function cmdCoach(paths: Paths, cfg: Config, args: string[]): void {
  const first = args[0];
  if (first === "off" || first === "tip" || first === "jev") {
    setConfigKey(paths.config, "coach", first);
    const note = first === "jev"
      ? process.env.TYPESAFE_API_KEY ? " Prompts that look like tasks are now checked by TypeSafe's Jev; their text is sent to api.typesafe.ai." : " Set TYPESAFE_API_KEY first; until then the local rules are used."
      : first === "tip" ? " Local rules only; nothing leaves the machine." : "";
    return say(`Prompt coach: ${first}.${note}`);
  }
  const prompt = args.join(" ").trim();
  if (!prompt) {
    return say(`Prompt coach is "${cfg.coach ?? "tip"}". Usage:\n  snout coach "<prompt>"     score a prompt\n  snout coach off|tip|jev    tip = local rules (default), jev = TypeSafe Jev (sends the prompt)`);
  }
  const rules = scorePrompt(prompt);
  const c = (cfg.coach ?? "tip") === "jev" ? scoreWithJev(prompt, rules) : rules;
  const mark = (ok: boolean) => (ok ? "yes" : "no ");
  say([
    `prompt coach (${c.source}) · score ${c.score.toFixed(2)} · ${c.taskLike ? "task" : "not a task request, so no tip"}`,
    `  target    ${mark(c.target)}  the file, function or error it's about`,
    `  behavior  ${mark(c.behavior)}  what should happen, or what goes wrong now`,
    `  verify    ${mark(c.verify)}  the test or command that proves it`,
    c.tip ? `\n  ${c.tip}` : c.taskLike ? "\n  Scoped well: the agent can go straight to the work." : "",
  ].join("\n"));
}

function onPreTool(input: HookInput, paths: Paths, cfg: Config): void {
  const tool = input.tool_name ?? "";

  // A Bash command that prints a whole flagged file is the same read as the Read tool, and
  // the route a denied agent takes around the gate. Only whole-file dumps are gated (see
  // dumpTargets); targeted reads — grep, head, jq, a pipe — are what the deny points to.
  if (tool === "Bash") {
    const command = stringField(input.tool_input, "command");
    const cwd = client === "antigravity" ? input.cwd ?? paths.projectDir : paths.projectDir;
    const targets = command ? shellDumpTargets(command, cwd) : [];
    const state = loadState(paths.state, input.session_id ?? "unknown");
    // A ranged print (`sed -n '40,80p' f`, `head -n 40 f`, Get-Content -TotalCount) of lines
    // already in this agent's context, the file unchanged since: no agent answers that itself.
    const range = command && cfg.repeatReads !== false && cfg.mode === "enforce" ? shellRangeRead(command, cwd) : null;
    if (range) {
      const rel = toRel(range.abs, paths.projectDir);
      const prior = repeatOf(paths.snoutDir, state.session, agentOf(input).agentId, range.abs, rel, range.window);
      if (prior) return repeatDumpResponse(input, paths, state, [{ abs: range.abs, rel, prior, window: range.window }]);
    }
    if (targets.length && cfg.repeatReads !== false && cfg.mode === "enforce") {
      const agentId = agentOf(input).agentId;
      const seen = targets.map((a) => ({ abs: a, rel: toRel(a, paths.projectDir) })).map((t) => ({ ...t, prior: repeatOf(paths.snoutDir, state.session, agentId, t.abs, t.rel, "full") }));
      if (seen.every((t) => t.prior)) return repeatDumpResponse(input, paths, state, seen as { abs: string; rel: string; prior: { turn: number } }[]);
    }
    for (const absPath of targets) {
      const g = classifyForGate(input, paths, cfg, state, absPath);
      if (g.d.trim && nativePowerShell() && targets.length === 1 && command) {
        const head = headWindow(absPath);
        const bounded = head && boundedPowerShellRead(command, cwd, absPath, head.lines);
        if (head && bounded) return trimShellResponse(input, paths, g, head, bounded);
      }
      // Allowed files are recorded by PostToolUse from what the command actually printed.
      if (g.d.verdict === "allow") continue;
      if (nativePowerShell() && cfg.mode === "enforce" && g.d.verdict === "deny" && (g.d.rule === "generated" || g.d.rule === "vendored") && targets.length === 1 && command) {
        const head = headWindow(absPath);
        const bounded = head && boundedPowerShellRead(command, cwd, absPath, head.lines);
        if (head && bounded) return trimShellResponse(input, paths, g, head, bounded);
      }
      recordRow(paths.ledger, g.row);
      return gateResponse(input, paths, state, g, "Printing it whole with Bash is gated like a Read.");
    }
    emit({});
    return;
  }

  const filePath = stringField(input.tool_input, "file_path") ?? stringField(input.tool_input, "notebook_path");

  // Grep and Glob carry no single path. They are observed in PostToolUse, never gated here.
  if (!GATED_TOOLS.has(tool) || !filePath) {
    emit({});
    return;
  }

  const absPath = isAbsolute(filePath) ? filePath : join(paths.projectDir, filePath);
  const state = loadState(paths.state, input.session_id ?? "unknown");

  // The same window of an unchanged file is already in this agent's context.
  if (tool === "Read" && cfg.mode === "enforce" && cfg.repeatReads !== false) {
    const rel = toRel(absPath, paths.projectDir);
    const window = requestedWindow(input.tool_input);
    // Claude Code answers an exact repeat itself; other agents (client set) get every case.
    // Claude Code answers an exact repeat of its own Read, but not of an image, and not of lines a shell printed.
    const image = READ_IMAGE.test(absPath);
    const prior = repeatOf(paths.snoutDir, state.session, agentOf(input).agentId, absPath, rel, window, !client && !image);
    if (prior && image) return repeatDumpResponse(input, paths, state, [{ abs: absPath, rel, prior, window: "full" }]);
    if (prior) return repeatResponse(input, paths, state, absPath, rel, window, prior);
  }

  const windowBytes = readWindowBytes(input, absPath);
  const g = classifyForGate(input, paths, cfg, state, absPath, windowBytes);

  // Claude Code refuses a whole-file Read over 256 KB with a one-line "use offset and
  // limit, or search" note, which is cheaper than any window Snout could return. Step aside, and
  // record no saving: none of that file was ever going to reach the context.
  if (!client && tool === "Read" && windowBytes === undefined && overNativeReadLimit(absPath)) {
    recordRow(paths.ledger, { ...g.row, decision: "allow", tokensAvoidedEst: 0, tokensReadEst: 0, reason: "Over Claude Code's 256 KB read limit, which refuses this read itself" });
    emit({});
    return;
  }

  // Trim rather than deny when the file has a useful head: the read goes ahead, cut to its
  // first lines, with the outline attached. A deny costs the agent a turn to re-plan; a trim
  // costs nothing, and the head plus the outline is usually what it wanted.
  if ((g.d.verdict === "deny" || g.d.trim) && windowBytes === undefined && tool === "Read") {
    const head = headWindow(absPath);
    if (head) return trimResponse(input, paths, g, head);
  }

  // A long doc or log read whole: its opening and section map (or its tail), not all of it.
  if ((g.d.verdict === "allow" || g.d.rule === "oversized") && tool === "Read" && windowBytes === undefined && cfg.mode === "enforce" && cfg.longDocs !== false && g.d.rule !== "always-allow") {
    const doc = longDocOf(absPath, g.rel);
    if (doc) return docResponse(input, paths, g, doc);
  }

  recordRow(paths.ledger, g.row);

  if (g.d.verdict === "allow") {
    // Nothing to say. Staying silent on the common path is most of the latency budget.
    emit({});
    return;
  }
  gateResponse(input, paths, state, g, "");
}

/** The gated read was a PowerShell command, so the agent's search hint is PowerShell too, on any OS. */
let powerShellRead = false;
const nativePowerShell = () => client === "codex" || client === "antigravity";

function shellDumpTargets(command: string, cwd: string): string[] {
  const bash = dumpTargets(command, cwd);
  return nativePowerShell() && bash.length === 0 ? powerShellTargets(command, cwd) : bash;
}

/** A ranged print of one file's lines, in Bash or (for Codex on Windows) PowerShell. */
function shellRangeRead(command: string, cwd: string): { abs: string; window: string } | null {
  return rangeRead(command, cwd) ?? (nativePowerShell() ? powerShellRangeRead(command, cwd) : null);
}

function shellReadTargets(command: string, cwd: string): string[] {
  const bash = readTargets(command, cwd);
  return nativePowerShell() && bash.length === 0 ? powerShellTargets(command, cwd) : bash;
}

function powerShellTargets(command: string, cwd: string): string[] {
  const targets = powerShellDumpTargets(command, cwd);
  if (targets.length) powerShellRead = true;
  return targets;
}

/** Claude Code's Read refuses a whole file over 256 KB ("exceeds maximum allowed size"). */
const NATIVE_READ_MAX_BYTES = 256 * 1024;
const overNativeReadLimit = (absPath: string): boolean => sizeOf(absPath) > NATIVE_READ_MAX_BYTES;

function isRegularFile(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

/**
 * Bytes a Read with `limit` would return, or undefined for a whole-file read. Only computed
 * when a limit is present, so the common path never reads the file here.
 */
function readWindowBytes(input: HookInput, absPath: string): number | undefined {
  const t = input.tool_input ?? {};
  const limit = typeof t.limit === "number" ? t.limit : Number(t.limit);
  if (!Number.isFinite(limit) || limit <= 0) return undefined;
  const offset = Math.max(1, typeof t.offset === "number" ? t.offset : Number(t.offset) || 1);
  try {
    if (sizeOf(absPath) > 16 * 1024 * 1024) return undefined;
    const lines = readFileSync(absPath, "utf8").split("\n").slice(offset - 1, offset - 1 + limit);
    return Buffer.byteLength(lines.join("\n"));
  } catch {
    return undefined; // unreadable: judge it as a whole-file read, as before
  }
}

/**
 * What the deny reason says about the withheld file's contents: its outline, and whether it
 * is effectively one line. Reads at most 4 MB, only on the deny path, and never throws.
 */
function contentsOf(absPath: string, rel: string, rule: string): { outline: string; oneLine: boolean } {
  try {
    const size = sizeOf(absPath);
    if (size > 4 * 1024 * 1024) return { outline: "", oneLine: false };
    const text = readFileSync(absPath, "utf8");
    const lines = text.split("\n").length;
    return { outline: outline(rel, rule, text), oneLine: size / lines > 1000 };
  } catch {
    return { outline: "", oneLine: false };
  }
}

/** A trimmed read: the first ~60 lines, capped at TRIM_BYTES. */
const TRIM_LINES = 60;
const TRIM_BYTES = 6 * 1024;

/**
 * The head a trimmed read returns, or null when the file has no useful head: one huge line
 * (a bundle), where any line-based limit still returns the whole thing, or an unreadable file.
 */
function headWindow(absPath: string): { lines: number; bytes: number; totalLines: number } | null {
  try {
    if (sizeOf(absPath) > 16 * 1024 * 1024) return null;
    const all = readFileSync(absPath, "utf8").split("\n");
    let bytes = 0, lines = 0;
    for (const line of all.slice(0, TRIM_LINES)) {
      const b = Buffer.byteLength(line) + 1;
      if (bytes + b > TRIM_BYTES) break;
      bytes += b;
      lines++;
    }
    return lines >= 5 ? { lines, bytes, totalLines: all.length } : null;
  } catch {
    return null;
  }
}

function trimResponse(input: HookInput, paths: Paths, g: Gated, head: { lines: number; bytes: number; totalLines: number }): void {
  const { absPath, rel, d, estimated } = g;
  const headTokens = estimateTokens(head.bytes, rel);
  recordRow(paths.ledger, {
    ...g.row,
    tokensAvoidedEst: Math.max(0, estimated - headTokens),
    tokensReadEst: headTokens,
    trimmed: true,
    range: `1:${head.lines}`,
  });
  const contents = contentsOf(absPath, rel, d.rule);
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...(input.tool_input ?? {}), offset: 1, limit: head.lines },
      // Model-visible. Everything from the file went through outline()'s allow-list, and
      // the path through safePath (inside withOverride and d.reason).
      additionalContext: withAgentOverride(
        `snout trimmed this read: ${d.reason} (~${fmtTokens(estimated)} tokens), so only lines 1–${head.lines} of ${head.totalLines} were returned.${contents.outline} Read other ranges with offset and limit.${searchHint(d.rule, rel, { oneLine: contents.oneLine })}`,
        rel,
      ),
    },
    systemMessage: `snout trimmed: ${safePath(rel)} · ${d.rule} · lines 1–${head.lines} of ${head.totalLines}, ~${fmtTokens(Math.max(0, estimated - headTokens))} tokens withheld`,
  });
}

/** Codex's Bash hook can rewrite an unambiguous native PowerShell whole-file read. */
function trimShellResponse(input: HookInput, paths: Paths, g: Gated, head: { lines: number; bytes: number; totalLines: number }, command: string): void {
  const { absPath, rel, d, estimated } = g;
  const headTokens = estimateTokens(head.bytes, rel);
  recordRow(paths.ledger, {
    ...g.row,
    tokensAvoidedEst: Math.max(0, estimated - headTokens),
    tokensReadEst: headTokens,
    trimmed: true,
    range: `1:${head.lines}`,
  });
  const contents = contentsOf(absPath, rel, d.rule);
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...(input.tool_input ?? {}), command },
      additionalContext: withAgentOverride(
        `snout trimmed this read: ${d.reason} (~${fmtTokens(estimated)} tokens), so only lines 1–${head.lines} of ${head.totalLines} were returned.${contents.outline} For another range, pipe Get-Content to Select-Object -Skip N -First M.${agentSearchHint(d.rule, rel, contents.oneLine)}`,
        rel,
      ),
    },
    systemMessage: `snout trimmed: ${safePath(rel)} · ${d.rule} · lines 1–${head.lines} of ${head.totalLines}, ~${fmtTokens(Math.max(0, estimated - headTokens))} tokens withheld`,
  });
}

function longDocOf(absPath: string, rel: string): DocWindow | null {
  try {
    const size = sizeOf(absPath);
    if (size > 16 * 1024 * 1024) return null;
    return docWindow(rel, size >= 32 * 1024 ? readFileSync(absPath, "utf8") : "", size);
  } catch {
    return null;
  }
}

/** Section read: the doc's opening plus a map of its headings, or a log's tail plus where errors are. */
function docResponse(input: HookInput, paths: Paths, g: Gated, doc: DocWindow): void {
  const { rel, estimated } = g;
  const got = estimateTokens(doc.bytes, rel);
  const end = doc.start + doc.lines - 1;
  const rule = doc.kind === "doc" ? "long-doc" : "long-log";
  const what = doc.kind === "doc" ? `a long document (~${fmtTokens(estimated)} tokens)` : `a long log (~${fmtTokens(estimated)} tokens)`;
  recordRow(paths.ledger, {
    ...g.row,
    rule,
    value: 1,
    confidence: 1,
    decision: "deny",
    reason: doc.kind === "doc" ? "Long document: opening and section map returned" : "Long log: last lines and error locations returned",
    tokensAvoidedEst: Math.max(0, estimated - got),
    tokensReadEst: got,
    trimmed: true,
    range: `${doc.start}:${doc.lines}`,
  });
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...(input.tool_input ?? {}), offset: doc.start, limit: doc.lines },
      additionalContext: withAgentOverride(
        `snout: ${safePath(rel)} is ${what}, so only lines ${doc.start}–${end} of ${doc.totalLines} were returned.${doc.map} Read the part you need with offset and limit; any ranged read comes back in full.`,
        rel,
      ),
    },
    systemMessage: `snout section read: ${safePath(rel)} · lines ${doc.start}–${end} of ${doc.totalLines}, ~${fmtTokens(Math.max(0, estimated - got))} tokens not loaded`,
  });
}

/** A `cat` of files this agent already read whole, unchanged: blocked with a pointer, not re-sent. */
function repeatDumpResponse(input: HookInput, paths: Paths, state: SessionState, files: { abs: string; rel: string; prior: { turn: number; window?: string }; window?: string }[]): void {
  for (const f of files) {
    const bytes = f.window && f.window !== "full" ? windowBytes(f.abs, f.window) : sizeOf(f.abs);
    recordRow(paths.ledger, {
      ts: new Date().toISOString(), session: state.session, turn: state.turn, tool: "Bash", path: f.rel, tier: 0,
      rule: "repeat-read", value: 1, confidence: 1, decision: "deny", mode: "enforce",
      reason: "Unchanged since this agent last read it, so the full text is already in context.",
      bytes, tokensAvoidedEst: Math.max(0, estimateTokens(bytes, f.rel) - 30), tokensReadEst: 30, jevInputTokens: 0,
      latencyMs: elapsedMs(), model: null, reversedByUser: false, trimmed: true, ...agentOf(input),
    });
  }
  const names = files.map((f) => safePath(f.rel)).join(", ");
  const one = files[0]!;
  // Some lines of one file: say which are in context, and which earlier read holds them.
  const lines = files.length === 1 && one.window && one.window !== "full";
  const held = one.prior.window && one.prior.window !== "full" ? describeWindow(one.prior.window) : "in full";
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: lines
        ? held === "in full"
          ? `snout: ${names} is unchanged since turn ${one.prior.turn}, when you read it in full, so ${describeWindow(one.window!)} are already in this conversation and still accurate. Use that copy instead of printing them again.`
          : `snout: ${names} is unchanged since turn ${one.prior.turn}, when you read ${held} of it, which include ${describeWindow(one.window!)}. That copy is still in this conversation and accurate; use it instead of printing them again.`
        : `snout: ${names} ${files.length > 1 ? "are" : "is"} unchanged since you read ${files.length > 1 ? "them" : "it"} in full earlier in this conversation (turn ${one.prior.turn}). That copy is still accurate; use it instead of ${READ_IMAGE.test(one.rel) ? "reading it" : `printing ${files.length > 1 ? "them" : "it"}`} again.`,
    },
  });
}

/** Bytes of one "start:count" window of a file; the whole file's size when it can't be read. */
function windowBytes(absPath: string, window: string): number {
  const [start, count] = window.split(":").map(Number);
  try {
    return Buffer.byteLength(readFileSync(absPath, "utf8").split("\n").slice(start! - 1, start! - 1 + count!).join("\n"));
  } catch {
    return sizeOf(absPath);
  }
}

const describeWindow = (w: string) => {
  if (w === "full") return "the whole file";
  const [start, count] = w.split(":").map(Number);
  return `lines ${start}–${start! + count! - 1}`;
};

/**
 * A repeat read goes ahead as a one-line read, so the agent's flow is unchanged (no error to
 * route around), and the note says where the full text already is.
 */
function repeatResponse(input: HookInput, paths: Paths, state: SessionState, absPath: string, rel: string, window: string, prior: { turn: number; window: string }): void {
  const bytes = window === "full" ? sizeOf(absPath) : readWindowBytes(input, absPath) ?? sizeOf(absPath);
  const estimated = estimateTokens(bytes, rel);
  recordRow(paths.ledger, {
    ts: new Date().toISOString(),
    session: state.session,
    turn: state.turn,
    tool: input.tool_name ?? "",
    path: rel,
    tier: 0,
    rule: "repeat-read",
    value: 1,
    confidence: 1,
    decision: "allow",
    mode: "enforce",
    reason: "Unchanged since this agent last read it, so the full text is already in context.",
    bytes,
    tokensAvoidedEst: Math.max(0, estimated - 20),
    tokensReadEst: 20,
    jevInputTokens: 0,
    latencyMs: elapsedMs(),
    model: null,
    reversedByUser: false,
    trimmed: true,
    range: "1:1",
    ...readShape(input, absPath),
    ...agentOf(input),
  });
  const t = input.tool_input ?? {};
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...t, offset: Number(t.offset) || 1, limit: 1 },
      additionalContext: withAgentOverride(
        `snout: ${safePath(rel)} is unchanged since you read ${describeWindow(prior.window)} earlier in this conversation${prior.turn ? ` (turn ${prior.turn})` : ""}${window === prior.window ? "" : `, which includes ${describeWindow(window)}`}, so only its first line was returned. Use that earlier copy; it is still accurate.`,
        rel,
      ),
    },
  });
}

interface Gated { absPath: string; rel: string; d: Decision; estimated: number; row: DecisionRow }

/** File types Claude Code's Read renders for the model instead of returning raw bytes. */
const READ_VIEWABLE = /\.(png|jpe?g|gif|webp|pdf)$/i;
/** Images among them: a Read returns all of one, whatever its offset and limit. */
const READ_IMAGE = /\.(png|jpe?g|gif|webp)$/i;

function classifyForGate(input: HookInput, paths: Paths, cfg: Config, state: SessionState, absPath: string, windowBytes?: number): Gated {
  const rel = toRel(absPath, paths.projectDir);
  // A ranged Read is judged by the lines it asks for, not the whole file: reading 40 lines
  // of a generated client is the targeted read a deny points the agent toward.
  const bytes = windowBytes ?? sizeOf(absPath);
  const estimated = estimateTokens(bytes, rel);
  let d = decide({ absPath, projectDir: paths.projectDir, cfg });
  if (client === "codex" && d.verdict === "ask") {
    // Codex PreToolUse cannot ask for approval: that response fails open. Preserve the
    // credential and crafted-path boundary, while letting uncertain value calls through.
    const sensitive = d.rule === "secret" || d.rule === "crafted-path";
    d = {
      ...d,
      verdict: sensitive ? "deny" : "allow",
      ...(sensitive ? {} : { suppressedByMode: true }),
      reason: sensitive
        ? `${d.reason} Codex cannot prompt for this read from PreToolUse; allow it explicitly in Snout if intended.`
        : `${d.reason} Codex cannot prompt from PreToolUse, so this uncertain read was allowed.`,
    };
  }
  // The size cap is about the whole file crowding out the conversation. A ranged read is the
  // narrow read the cap points the agent toward, so it is judged by its window, not the file
  // (PointFive C1: a 400-line read of a 1.4 MB log was asked about, which headless runs treat
  // as a refusal, and the agent spent 34 turns working around it).
  if (d.rule === "oversized" && windowBytes !== undefined && windowBytes <= cfg.sizeCapBytes) {
    d = { ...d, verdict: "allow", suppressedByMode: true };
  }
  // Claude Code's Read shows images and PDFs to the model (a screenshot, a spec): useful input,
  // unlike the same bytes printed by `cat`. Codex has no such Read, so the rule stands there.
  if (d.rule === "binary" && !client && input.tool_name === "Read" && READ_VIEWABLE.test(absPath)) {
    d = { ...d, verdict: "allow", suppressedByMode: true };
  }
  // Too small to be worth the turn a deny costs, or not a file at all: record, don't block.
  if ((d.verdict !== "allow" || d.trim) && !worthGating(d, isRegularFile(absPath), estimated)) {
    d = { ...d, verdict: "allow", trim: false, suppressedByMode: true };
  }
  const flagged = d.value <= 1;

  const row: DecisionRow = {
    ts: new Date().toISOString(),
    session: state.session,
    turn: state.turn,
    tool: input.tool_name ?? "",
    path: rel,
    tier: d.tier,
    rule: d.rule,
    value: d.value,
    confidence: d.confidence,
    decision: d.verdict,
    mode: cfg.mode,
    reason: d.reason,
    bytes,
    tokensAvoidedEst: flagged ? estimated : 0,
    tokensReadEst: d.verdict === "allow" ? estimated : 0,
    jevInputTokens: 0,
    latencyMs: elapsedMs(),
    model: null,
    reversedByUser: false,
    ...readShape(input, absPath),
    ...agentOf(input),
  };
  return { absPath, rel, d, estimated, row };
}

function gateResponse(input: HookInput, paths: Paths, state: SessionState, g: Gated, lead: string): void {
  const { absPath, rel, d, estimated } = g;
  const contents = contentsOf(absPath, rel, d.rule);
  // Remember the decision so PostToolUse can spot a user override — our false-deny signal.
  rememberPending(paths, state, input.tool_use_id, rel, d.verdict);

  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: d.verdict,
      permissionDecisionReason: withAgentOverride(
        `${d.reason} (~${fmtTokens(estimated)} tokens, confidence ${d.confidence.toFixed(2)})${lead ? " " + lead : ""}${contents.outline}${agentSearchHint(d.rule, rel, contents.oneLine)}`,
        rel,
      ),
    },
    // `rel` is attacker-controlled in any repository the user did not write, and this
    // string is shown to the user while the reason above is read by the model. Both go
    // through safePath.
    systemMessage: `snout ${d.verdict}: ${safePath(rel)} · ${d.rule} · ~${fmtTokens(estimated)} tokens`,
  });
}

function withAgentOverride(reason: string, rel: string): string {
  return client === "codex"
    ? `${reason} Continue with a bounded read or search. If the whole file is essential, ask the user to add ${safePath(rel)} to Snout's allow list.`
    : withOverride(reason, rel);
}

function agentSearchHint(rule: string, rel: string, oneLine: boolean): string {
  const hint = searchHint(rule, rel, { oneLine });
  return nativePowerShell() && powerShellRead && hint ? powerShellSearchHint(rel) : hint;
}

/**
 * Claude's PostToolUse runs with `async: true`, so it never blocks that agent. Codex
 * invokes its PostToolUse synchronously but this handler still observes only: the
 * tested replacement response surfaced a tool error. In observe mode this is the
 * only tool hook that needs to run; adding a blocking PreToolUse just to record reads
 * would pay process start-up on the critical path without changing their result.
 *
 * It also has something PreToolUse does not — the real size of what the read returned —
 * so `tokensReadEst` here is derived from the actual result rather than from a `stat`.
 */
function onPostTool(input: HookInput, paths: Paths, cfg: Config): void {
  // A server gone mid-turn (crash, killed, a reboot of its process) comes back after one call,
  // not at the next prompt: this hook runs as its own process after every tool call.
  reviveServer(paths, cfg);
  const state = loadState(paths.state, input.session_id ?? "unknown");
  const pending = state as SessionState & { pending?: Record<string, { path: string; decision: Verdict }> };
  const id = input.tool_use_id;

  const filePath = stringField(input.tool_input, "file_path") ?? stringField(input.tool_input, "notebook_path");
  const alreadyGated = Boolean(id && pending.pending?.[id]);
  if (client === "antigravity") {
    if (input.tool_error) {
      // A failed execution is neither a read nor evidence that the user overrode a denial.
      if (id && alreadyGated) {
        delete pending.pending![id];
        saveState(paths.state, pending);
      }
      return emit({});
    }
    if (input.tool_name === "Edit" || input.tool_name === "Write") {
      const path = cfg.memory !== false && editPath(filePath, realpathSync(paths.projectDir), input.cwd ?? paths.projectDir, paths.projectDir);
      if (path) {
        state.antigravityEdits = [path, ...(state.antigravityEdits ?? []).filter((prior) => prior !== path)].slice(0, 20);
        saveState(paths.state, state);
      }
      return emit({});
    }
  }

  // Remember what a completed Read returned, for the repeat-read skip.
  if (input.tool_name === "Read" && filePath) {
    // An image has no lines: a Read that returned one holds all of it.
    const window = returnedWindow(input.tool_response) ?? ((input.tool_response as { type?: unknown } | undefined)?.type === "image" ? "full" : null);
    if (window) {
      const abs = isAbsolute(filePath) ? filePath : join(paths.projectDir, filePath);
      rememberRead(paths.snoutDir, state.session, agentOf(input).agentId, abs, toRel(abs, paths.projectDir), window, state.turn);
    }
  } else if (input.tool_name === "Bash") {
    const resp = input.tool_response as Record<string, unknown> | undefined;
    const command = stringField(input.tool_input, "command");
    if (command && COMMITS.test(command) && cfg.memory !== false && !replayDir) {
      try { linkCommit(paths.snoutDir, paths.projectDir, state.session, agentName()); } catch (err) { recordError("memoryCommit", err); }
    }
    // An output Claude Code saved to a file reached the agent as a 2 KB preview: nothing it printed counts as read.
    if (command && resp && typeof resp.stdout === "string" && resp.interrupted !== true && !outputSavedAside(resp)) {
      const cwd = client === "antigravity" ? input.cwd ?? paths.projectDir : paths.projectDir;
      for (const abs of shellDumpTargets(command, cwd)) {
        rememberRead(paths.snoutDir, state.session, agentOf(input).agentId, abs, toRel(abs, paths.projectDir), "full", state.turn, true);
      }
      const range = shellRangeRead(command, cwd);
      if (range) rememberRead(paths.snoutDir, state.session, agentOf(input).agentId, range.abs, toRel(range.abs, paths.projectDir), range.window, state.turn, true);
    }
  }

  // When the blocking hook is not installed, this is where classification happens. When it
  // is, PreToolUse has already recorded the decision and we must not double-count.
  if (filePath && !alreadyGated && !hasPreToolRow(paths, state, filePath, agentOf(input).agentId)) {
    recordObservation(input, paths, cfg, filePath, state);
  } else if (!filePath && input.tool_name === "Bash") {
    recordBashReads(input, paths, cfg, state, alreadyGated ? pending.pending![id!]!.path : undefined);
  } else if (!filePath && input.tool_name === "Grep") {
    recordGrep(input, paths, cfg, state);
  } else if (!filePath && isToolOutput(input.tool_name)) {
    // Claude's separate Squeeze hook records MCP results in enforce mode. Codex does not
    // install that hook, so its PostToolUse observation must still account for the result.
    if (!(cfg.mode === "enforce" && client !== "codex" && (input.tool_name ?? "").startsWith("mcp__"))) recordToolOutput(input, paths, state, responseBytes(input.tool_response));
  }

  // The tool ran despite an ask/deny, which means the user overrode us. That is the
  // strongest false-positive signal we get in production, so it is recorded explicitly
  // and folded back into the always-allow list rather than just counted.
  if (id && pending.pending?.[id]) {
    const { path, decision } = pending.pending[id]!;
    recordRow(paths.ledger, {
      ts: new Date().toISOString(),
      session: state.session,
      turn: state.turn,
      tool: input.tool_name ?? "",
      path,
      tier: 0,
      rule: "reversal",
      value: 3,
      confidence: 1,
      decision: "allow",
      mode: "observe",
      reason: `You overrode a ${decision} decision for this file.`,
      bytes: 0,
      tokensAvoidedEst: 0,
      tokensReadEst: 0,
      jevInputTokens: 0,
      latencyMs: 0,
      model: null,
      reversedByUser: true,
      ...agentOf(input),
    } satisfies DecisionRow);
    debug("reversal", path, decision);
    delete pending.pending[id];
    saveState(paths.state, pending);
  }
  emit({});
}

function checkpointHandoff(paths: Paths, cfg: Config, session: string, input: HookInput, facts?: SessionFacts, branch?: string): void {
  if (cfg.memory === false || replayDir || !input.session_id || !input.transcript_path || client === "cursor") return;
  try {
    const transcript = input.transcript_path;
    const snapshot = facts ?? readHookFacts(transcript, paths, session, input.cwd);
    if (snapshot) handoffFromFacts(paths.projectDir, paths.snoutDir, snapshot, { agent: agentName(), session, model: input.model, branch, cfg });
  } catch (err) {
    recordError("autoHandoff", err);
  }
}

function geminiCompactFile(paths: Paths, session: string): string {
  const id = createHash("sha256").update(session).digest("hex");
  return join(paths.snoutDir, "gemini-compact", id + ".txt");
}

/** Gemini offers PreCompress, then the next prompt is the first of these hooks that can inject. */
function saveGeminiCompaction(input: HookInput, paths: Paths, cfg: Config): void {
  const session = input.session_id;
  if (cfg.memory === false || !session || !input.transcript_path || replayDir) return;
  try {
    const facts = readHookFacts(input.transcript_path, paths, session);
    if (!facts) return;
    const card = captureSession(paths.snoutDir, paths.projectDir, session, "gemini", facts);
    checkpointHandoff(paths, cfg, session, input, facts, card?.branch);
    if (cfg.memoryCompact === false) return;
    const context = afterCompaction(facts, { session: card ? session : undefined });
    const file = geminiCompactFile(paths, session);
    if (context) {
      mkdirSync(dirname(file), { recursive: true });
      writeAtomic(file, context);
    } else rmSync(file, { force: true });
  } catch (err) {
    recordError("geminiPreCompress", err);
  }
}

function restoreGeminiCompaction(paths: Paths, cfg: Config, session: string): string {
  if (cfg.memory === false || cfg.memoryCompact === false || replayDir || session === "unknown") return "";
  const file = geminiCompactFile(paths, session);
  if (!existsSync(file)) return "";
  const claimed = file + "." + process.pid;
  try {
    renameSync(file, claimed);
  } catch {
    return ""; // Another prompt hook already claimed it.
  }
  try {
    const stat = lstatSync(claimed);
    if (!stat.isFile() || stat.size > 12_000) return "";
    const context = readFileSync(claimed, "utf8");
    const tokensEst = estimateTokens(Buffer.byteLength(context), "x.md");
    const budget = typeof cfg.memoryBudget === "number" && cfg.memoryBudget >= 0 ? Math.min(cfg.memoryBudget, 4000) : MEMORY_BUDGET;
    if (!context || tokensEst > budget) return "";
    appendRow(join(paths.snoutDir, "recall.jsonl"), { ts: new Date().toISOString(), session, kind: "after-compact", tokensEst });
    return context;
  } catch (err) {
    recordError("geminiAfterCompress", err);
    return "";
  } finally {
    try { rmSync(claimed, { force: true }); } catch (err) { recordError("geminiAfterCompressCleanup", err); }
  }
}

function onPreCompact(input: HookInput, paths: Paths, cfg: Config): void {
  // Compaction is the outcome this plugin exists to postpone, so we record every one.
  const state = loadState(paths.state, input.session_id ?? "unknown");
  if (client === "gemini") saveGeminiCompaction(input, paths, cfg);
  else checkpointHandoff(paths, cfg, state.session, input);
  forgetReads(paths.snoutDir, state.session);
  appendRow(paths.turns, {
    ts: new Date().toISOString(),
    session: state.session,
    turn: state.turn,
    goalHash: state.goalHash,
    decisions: { allow: 0, ask: 0, deny: 0 },
    tokensReadEst: 0,
    tokensAvoidedEst: 0,
    jevRequests: 0,
    jevInputTokens: 0,
    jevCostUsd: 0,
    latency: { p50: 0, p95: 0, max: 0 },
    compacted: true,
  } satisfies TurnRow);
  emit({});
}

/**
 * The lesson step (memory/lessons.ts), opt-in: the first Stop of a session that got past a failure
 * asks the agent for one `Lesson:` line (Stop's "block" makes it answer before it ends); the Stop
 * after that answer keeps the line as a private note. Asked once per session, saved once.
 */
function lessonStep(paths: Paths, cfg: Config, session: string): Record<string, unknown> | null {
  if (!cfg.memoryLessons || cfg.memory === false || cfg.mode === "observe" || replayDir || process.env.CI || process.env.SNOUT_TOKEN) return null;
  try {
    const card = readCard(paths.snoutDir, session);
    if (!card) return null;
    const log = join(paths.snoutDir, "recall.jsonl");
    const mine = readRows<{ session?: string; kind?: string }>(log, 2000).filter((r) => r.session === session);
    if (mine.some((r) => r.kind === "lesson")) return null;
    const stores = storesFor(paths.projectDir, paths.snoutDir, configDir());
    if (mine.some((r) => r.kind === "lesson-ask")) {
      const user = userPrincipal(paths.projectDir);
      // Proposals, as any agent's lesson: the record already shows the failure and the passing run, so each is checked, never approved.
      const kept = user && card.recovered ? parseLessons(card.outcome ?? "").flatMap((line) => {
        const [text, when] = line.split(/\s+When:\s*/i);
        try {
          return [proposeLesson(stores, user, { text: text!, basis: "test", applies: when || `running ${card.recovered!.command}`, evidence: card.test?.command ?? card.recovered!.command, session, agent: card.agent, instructions: instructionText(paths.projectDir) })];
        } catch { return []; }
      }) : [];
      if (kept.length) checkProposals(stores, card, []);
      appendRow(log, { ts: new Date().toISOString(), session, turn: 0, kind: "lesson", items: kept.map((o) => o.id) });
      return null;
    }
    const known = listObservations(stores).filter((o) => o.status === "active" && o.project === stores.project).map((o) => o.text);
    const question = lessonQuestion(card, known);
    if (!question) return null;
    appendRow(log, { ts: new Date().toISOString(), session, turn: 0, kind: "lesson-ask", tokensEst: estimateTokens(Buffer.byteLength(question), "x.txt") });
    return { decision: "block", reason: question };
  } catch (err) {
    recordError("lessonStep", err);
    return null;
  }
}

function onStop(input: HookInput, paths: Paths, cfg: Config): void {
  const state = loadState(paths.state, input.session_id ?? "unknown");
  if (client === "antigravity" && input.antigravityIdle && (!input.prompt || state.goalHash === promptHash(input.prompt))) {
    state.antigravityIdle = true;
    saveState(paths.state, state);
  }
  captureCard(input, paths, cfg, input.session_id ?? state.session);
  const ask = client === "gemini" || client === "antigravity" ? null : lessonStep(paths, cfg, input.session_id ?? state.session);
  if (ask) {
    emit(ask);
    return;
  }
  const rows = readDecisions(paths.ledger, 2000).filter(
    (r) => r.session === state.session && r.turn === state.turn && r.rule !== "reversal",
  );
  // One row per completed turn, including turns with no reads, so per-turn numbers have the right
  // denominator. A second Stop for the same turn (a hook that made the agent continue) adds nothing.
  const recorded = readTurns(paths.turns, 50).some((r) => r.session === state.session && r.turn === state.turn);
  if ((state.turn === 0 && rows.length === 0) || recorded || replayDir) {
    emit({});
    return;
  }
  const t = totalsOf(rows);
  // Stop is the natural moment to trim: the turn is over and nothing is waiting on us.
  rotateIfLarge(paths.ledger);
  rotateIfLarge(paths.turns);
  appendRow(paths.turns, {
    ts: new Date().toISOString(),
    session: state.session,
    agent: agentName(),
    turn: state.turn,
    goalHash: state.goalHash,
    decisions: { allow: t.allow, ask: t.ask, deny: t.deny },
    tokensReadEst: t.tokensReadEst,
    tokensAvoidedEst: t.tokensAvoidedEst,
    jevRequests: 0,
    jevInputTokens: t.jevInputTokens,
    jevCostUsd: (t.jevInputTokens / 1_000_000) * JEV_USD_PER_MTOK,
    latency: {
      p50: percentile(t.latencies, 50),
      p95: percentile(t.latencies, 95),
      max: Math.max(0, ...t.latencies),
    },
    compacted: false,
  } satisfies TurnRow);
  debug("turn", state.turn, "flagged", t.tokensAvoidedEst, "mode", cfg.mode);
  emit({});
}

/**
 * Classifies a file and records it without ever producing a permission decision. Used by
 * the non-blocking PostToolUse path, which is the default and the only path in observe
 * mode.
 */
/**
 * Files a Bash command printed into the transcript.
 *
 * Reading through Bash is not an edge case — auto mode instructs it — so a ledger that
 * counts only the Read tool measures a minority of context and reports it as the total.
 */
function recordBashReads(input: HookInput, paths: Paths, cfg: Config, state: SessionState, gatedRel?: string): void {
  const command = stringField(input.tool_input, "command");
  if (!command) return;
  // A file PreToolUse gated and the user then let through already has its row, plus the
  // override row below; recording it again would count it twice.
  const cwd = client === "antigravity" ? input.cwd ?? paths.projectDir : paths.projectDir;
  const targets = shellReadTargets(command, cwd).filter((p) => toRel(p, paths.projectDir) !== gatedRel);
  if (targets.length === 0) return;

  // The result is the concatenation of everything the command printed, so no single file's
  // share of it is knowable. Splitting it by on-disk size is the closest honest
  // approximation, and it keeps `head -c 100 big.lock` from being billed as the whole file.
  const returned = responseBytes(input.tool_response);
  const sizes = targets.map((p) => sizeOf(p));
  const total = sizes.reduce((a, b) => a + b, 0);

  targets.forEach((abs, i) => {
    const share = returned <= 0
      ? sizes[i]!
      : total > 0
        ? Math.round(returned * (sizes[i]! / total))
        : Math.round(returned / targets.length);
    recordObservation(input, paths, cfg, abs, state, share);
  });
}

/**
 * Grep in content mode prints lines from many files; each file's share is classified like
 * a read, so a search that drags in a lockfile shows up as lockfile waste. What cannot be
 * pinned on a file — and the whole output of files or count mode — is tool output.
 */
function recordGrep(input: HookInput, paths: Paths, cfg: Config, state: SessionState): void {
  const text = responseText(input.tool_response);
  if (!text) return;
  if (stringField(input.tool_input, "output_mode") !== "content") {
    recordToolOutput(input, paths, state, Buffer.byteLength(text));
    return;
  }
  const { files, rest } = splitGrepOutput(text, input.cwd ?? paths.projectDir, stringField(input.tool_input, "path") ?? undefined);
  for (const [abs, bytes] of files) recordObservation(input, paths, cfg, abs, state, bytes);
  if (rest > 0) recordToolOutput(input, paths, state, rest);
}

/** Tools whose output enters context but names no file to classify. */
function isToolOutput(tool: string | undefined): boolean {
  return tool === "Glob" || tool === "Grep" || tool === "WebFetch" || tool === "WebSearch" || (tool ?? "").startsWith("mcp__");
}

/**
 * Glob listings, web fetches, MCP payloads: measured so the report's total is honest, never
 * judged — there is no file to classify, so they are never flagged.
 */
function recordToolOutput(input: HookInput, paths: Paths, state: SessionState, bytes: number): void {
  if (bytes <= 0) return;
  const tool = input.tool_name ?? "";
  const t = input.tool_input ?? {};
  const label =
    tool === "WebFetch" ? stringField(t, "url") ?? "web"
    : tool === "WebSearch" ? `search: ${stringField(t, "query") ?? ""}`
    : tool === "Glob" || tool === "Grep" ? `${tool.toLowerCase()}: ${stringField(t, "pattern") ?? ""}`
    : tool;
  // Fetched pages come back as markdown; MCP payloads are mostly JSON; listings are paths.
  const shape = tool === "WebFetch" || tool === "WebSearch" ? "x.md" : tool.startsWith("mcp__") ? "x.json" : "x";
  const tokens = estimateTokens(bytes, shape);
  recordRow(paths.ledger, {
    ts: new Date().toISOString(),
    session: state.session,
    turn: state.turn,
    tool,
    path: label.slice(0, 300),
    tier: 0,
    rule: "tool-output",
    value: 2,
    confidence: 0,
    decision: "allow",
    mode: "observe",
    reason: "Tool output with no file to classify; measured, not judged.",
    bytes,
    tokensAvoidedEst: 0,
    tokensReadEst: tokens,
    jevInputTokens: 0,
    latencyMs: elapsedMs(),
    model: null,
    reversedByUser: false,
    observedOnly: true,
    ...agentOf(input),
  } satisfies DecisionRow);
}

function recordObservation(
  input: HookInput,
  paths: Paths,
  cfg: Config,
  filePath: string,
  state: SessionState,
  bytesHint?: number,
): void {
  const absPath = isAbsolute(filePath) ? filePath : join(paths.projectDir, filePath);
  const rel = toRel(absPath, paths.projectDir);
  const d = decide({ absPath, projectDir: paths.projectDir, cfg });

  // The real result length, which a pre-read `stat` cannot know: a ranged Read returns far
  // less than the file holds, and counting the whole file would inflate every total.
  const returned = bytesHint ?? responseBytes(input.tool_response);
  const bytes = returned > 0 ? returned : sizeOf(absPath);
  const estimated = estimateTokens(bytes, rel);
  const flagged = d.value <= 1;

  recordRow(paths.ledger, {
    ts: new Date().toISOString(),
    session: state.session,
    turn: state.turn,
    tool: input.tool_name ?? "",
    path: rel,
    tier: d.tier,
    rule: d.rule,
    value: d.value,
    confidence: d.confidence,
    // Nothing was gated: the read already happened. `decision` records what we would have
    // done, and `observedOnly` marks that we did not do it.
    decision: "allow",
    mode: cfg.mode,
    reason: d.reason,
    bytes,
    tokensAvoidedEst: flagged ? estimated : 0,
    tokensReadEst: estimated,
    jevInputTokens: 0,
    latencyMs: elapsedMs(),
    model: null,
    reversedByUser: false,
    observedOnly: true,
    ...readShape(input, absPath, bytesHint),
    ...agentOf(input),
  } satisfies DecisionRow);
}

/**
 * True when PreToolUse already wrote a row for this path in this turn, from this agent.
 * Matching on agent matters in an orchestration: two subagents reading the same file in
 * the same turn are two reads, and without it the second one was silently dropped.
 */
function hasPreToolRow(paths: Paths, state: SessionState, filePath: string, agentId: string | undefined): boolean {
  const rel = toRel(isAbsolute(filePath) ? filePath : join(paths.projectDir, filePath), paths.projectDir);
  return readDecisions(paths.ledger, 12).some(
    (r) => r.path === rel && r.turn === state.turn && r.session === state.session && r.agentId === agentId && !r.observedOnly,
  );
}

// ---------------------------------------------------------------- commands

function cmdReport(paths: Paths, cfg: Config, args: string[]): void {
  const all = readDecisions(paths.ledger, 5000);
  const allTurns = readTurns(paths.turns, 500);
  const session = currentSession(paths);
  const scoped = !args.includes("--all") && session !== null;
  const rows = scoped ? all.filter((r) => r.session === session) : all;
  const turns = scoped ? allTurns.filter((t) => t.session === session) : allTurns;

  let out = renderReport(rows, turns.filter((t) => !t.compacted), cfg.mode, {
    scope: scoped ? "this session" : "all sessions",
    gateInstalled: gateInstalled(paths),
    byAgent: args.includes("--by-agent"),
  });

  const earlier = all.length - rows.length;
  if (scoped && earlier > 0) {
    out += `\n\n  ${earlier} more row(s) from earlier sessions: snout report --all`;
  }
  try {
    const cfgDir = configDir();
    const since = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
    const sp = summarizeSpend([...readSpend(paths.projectDir, spendCache(paths), cfgDir).values()].flat(), since, new Date(), cfgDir);
    if (sp.requests) {
      const held = dailyAggregates(rows, since).reduce((a, d) => a + d.heldBack, 0);
      out += `\n\n  SPEND (last 30 days of this project, every session, API list prices, from the agents' own logs)\n    $${sp.costUsd.toFixed(2)} across ${sp.requests.toLocaleString()} requests · top model ${sp.byModel[0]?.key ?? "?"}`;
      if (held) out += `\n    Snout kept an estimated ~${fmtTokens(held)} tokens out: about $${((held * sp.inputRate) / 1e6).toFixed(2)} at your blended input rate, if each would have been billed once`;
      out += "\n    Every project on this machine: snout spend --all";
    }
  } catch (err) {
    recordError("report spend", err);
  }
  const tips = currentTips(paths, cfg);
  if (tips.length > 0) {
    out += `\n\n  ${tips.length} suggested change(s), each with a preview and undo: snout apply`;
  }
  const compactions = turns.filter((t) => t.compacted).length;
  if (compactions > 0) {
    out += `\n\n  Compacted ${compactions} time(s) — the outcome this plugin exists to postpone.`;
  }
  say(out);
}

/** The session the hooks last saw, or null before any hook has run. */
function currentSession(paths: Paths): string | null {
  return recordedSession(paths.state);
}

function cmdStatusline(paths: Paths, cfg: Config): void {
  say(renderStatusline(readDecisions(paths.ledger, 500), cfg.mode));
}

function cmdMode(paths: Paths, cfg: Config, next?: string): void {
  if (!next || !isValidMode(next)) {
    say(`mode is "${cfg.mode}". Usage: /snout:mode observe|advise|enforce\n\n  observe  classify and report, block nothing (default)\n  advise   ask before a read that would crowd context\n  enforce  gate context: trim bulky reads and results, long docs by section, skip repeats`);
    return;
  }
  say(setMode(paths, next));
  if (next !== "observe") say("If Snout trims a file you need, `snout allow <file>` keeps it whole.");
}

/**
 * `snout compact [on|off|<size>|note on|off]`: where Claude Code and Codex compact in this project
 * (gate/compact.ts), and the facts given back after each compaction (afterCompactNote).
 */
function cmdCompact(paths: Paths, cfg: Config, args: string[]): void {
  const [what, arg] = args;
  if (what === "note") {
    if (arg !== "on" && arg !== "off") return say(`The note after a compaction is ${cfg.memoryCompact !== false ? "on" : "off"}. Usage: snout compact note on|off`);
    setConfigKey(paths.config, "memoryCompact", arg === "on" ? undefined : false);
    return say(arg === "on" ? "After each compaction, the agent gets this session's exact facts back: the task, your instructions as typed, the test command, files changed, open to-dos." : "No note after a compaction.");
  }
  if (what === "off") {
    const removed = clearCompactPoint(paths.projectDir, cfg.compactAt);
    setConfigKey(paths.config, "compactAt", undefined);
    return say(removed ? "Removed the compaction point Snout set. The agents compact at their defaults again (Claude Code: near the model's context limit)." : "Snout had set no compaction point here; nothing changed.");
  }
  const at = what === "on" ? DEFAULT_COMPACT_AT : what ? parseCompactAt(what) : undefined;
  if (what && at === undefined) return say("Usage: snout compact on|off, snout compact <size> (e.g. 250k), snout compact note on|off");
  if (at !== undefined) {
    if (at < MIN_COMPACT_AT) return say(`Claude Code compacts no earlier than ${fmtCompactAt(MIN_COMPACT_AT)} tokens. Pick ${fmtCompactAt(MIN_COMPACT_AT)} or more.`);
    const change = setCompactPoint(paths.projectDir, at, cfg.compactAt);
    if (change.claude === "written" || change.codex === "written") setConfigKey(paths.config, "compactAt", change.at);
    const point = compactPoint(paths.projectDir, change.at);
    const lines = [
      change.claude === "written" ? `Claude Code compacts this project's sessions at about ${fmtCompactAt(change.at)} tokens (autoCompactWindow ${point.claude?.value} in .claude/settings.local.json: Claude Code compacts about ${fmtCompactAt(CLAUDE_COMPACT_RESERVE)} below it; takes effect in new sessions).`
        : change.claude === "kept" ? `Claude Code: kept your own autoCompactWindow (${String(point.claude?.value)}${point.claude?.point ? `, compacting at about ${fmtCompactAt(point.claude.point)}` : ""}) in .claude/settings.local.json. Remove it there to let Snout set one.`
        : "Claude Code: .claude/settings.local.json isn't valid JSON, so Snout left it alone.",
      ...(change.codex === "written" ? [`Codex compacts at ${fmtCompactAt(change.at)} tokens too (model_auto_compact_token_limit in .codex/config.toml; Codex reads it in a trusted project).`]
        : change.codex === "kept" ? [`Codex: kept your own model_auto_compact_token_limit (${point.codex?.value}) in .codex/config.toml.`] : []),
      ...(point.env ? [`Note: CLAUDE_CODE_AUTO_COMPACT_WINDOW=${point.env} is set in this environment and wins over the setting.`] : []),
      cfg.memoryCompact === false ? "The note after a compaction is off (snout compact note on)." : "After each compaction the agent gets this session's exact facts back. Undo with: snout compact off",
    ];
    return say(lines.join("\n"));
  }
  const point = compactPoint(paths.projectDir, cfg.compactAt);
  const where = (p?: { value: unknown; point?: number; mine: boolean }) => (p ? `${p.point !== undefined ? `about ${fmtCompactAt(p.point)} tokens (autoCompactWindow ${fmtCompactAt(p.point + CLAUDE_COMPACT_RESERVE)})` : typeof p.value === "number" ? `${fmtCompactAt(p.value)} tokens` : String(p.value)}${p.mine ? " (set by Snout)" : " (your setting)"}` : "the agent's default");
  const envWindow = Number(point.env);
  say([
    `Claude Code compacts at: ${point.env ? `${envWindow > CLAUDE_COMPACT_RESERVE ? `about ${fmtCompactAt(envWindow - CLAUDE_COMPACT_RESERVE)} tokens` : point.env} (CLAUDE_CODE_AUTO_COMPACT_WINDOW=${point.env}, wins over settings)` : point.claude ? where(point.claude) : "its default (near the model's context limit; about 967K on 1M-context models), unless your user settings set autoCompactWindow"}`,
    ...(point.codex || cfg.compactAt ? [`Codex compacts at: ${where(point.codex)}`] : []),
    `Note after a compaction: ${cfg.memoryCompact !== false ? "on" : "off"}`,
    "Usage: snout compact on (300k) | <size> | off · snout compact note on|off",
  ].join("\n"));
}

function cmdAllow(paths: Paths, cfg: Config, target?: string): void {
  if (!target) {
    say("Usage: snout allow <path-or-glob>");
    return;
  }
  const alreadyAllowed = cfg.alwaysAllow.includes(target);
  if (!alreadyAllowed) {
    setConfigKey(paths.config, "alwaysAllow", [...cfg.alwaysAllow, target]);
  }
  const label = safePath(target);
  say(alreadyAllowed ? `${label} is already on the always-allow list.` : `Added ${label} to always-allow.`);
  if (target.includes("**")) {
    say("Warning: this recursive glob can allow reads across many directories. Credential and crafted-path checks still apply.");
  }
}

// ---------------------------------------------------------------- apply

/** One applied change, with what it replaced, so `--undo` restores it exactly. */
interface AppliedRow {
  ts: string;
  id: string;
  kind: Tip["kind"];
  target: string;
  file: string;
  /** Config key changed, and its previous value in that layer (undefined = key was absent). */
  key?: "mode" | "alwaysAllow";
  before?: unknown;
  /** CLAUDE.md: the exact line appended, and whether the file existed before. */
  line?: string;
  created?: boolean;
  undone?: string;
}

const appliedPath = (paths: Paths) => join(paths.snoutDir, "applied.jsonl");

function currentTips(paths: Paths, cfg: Config): Tip[] {
  let claudeMd = "";
  try {
    claudeMd = readFileSync(join(paths.projectDir, "CLAUDE.md"), "utf8");
  } catch {
    // absent is fine
  }
  return tipsOf(readDecisions(paths.ledger, 5000), {
    mode: cfg.mode,
    alwaysAllow: cfg.alwaysAllow,
    claudeMd,
    gateInstalled: gateInstalled(paths),
  });
}

/**
 * `apply`            list tips, and what earlier changes measurably did
 * `apply N`          preview tip N: evidence, exact change, expected effect
 * `apply N --yes`    make the change; `--user` writes a config tip to ~/.snout instead
 * `apply --undo`     revert the most recent change
 *
 * Nothing is written without `--yes`, and the command file tells the model never to add it.
 */
function cmdApply(paths: Paths, cfg: Config, args: string[]): void {
  if (args.includes("--undo")) return undoApply(paths);
  const n = Number(args.find((a) => /^\d+$/.test(a)));
  const tips = currentTips(paths, cfg);

  if (!n) {
    const out = ["snout apply — changes worth making, from your own history. Nothing changes until you confirm.", ""];
    if (tips.length === 0) out.push("  No tips yet. They appear once the same bulky file is read a few times.");
    tips.forEach((t, i) => {
      out.push(`  ${i + 1}. ${safeText(t.title, 90)}`);
      out.push(`     seen      ${safeText(t.evidence, 110)}`);
      out.push(`     effect    ${safeText(t.effect, 110)}`);
    });
    if (tips.length > 0) out.push("", "  Preview one: snout apply <n>");
    const results = appliedResults(paths);
    if (results.length > 0) out.push("", "  APPLIED", ...results);
    return say(out.join("\n"));
  }

  const tip = tips[n - 1];
  if (!tip) return say(`No tip ${n}. Run snout apply to list them.`);
  const toUser = args.includes("--user") && tip.kind !== "claude-md";
  const file = tip.kind === "claude-md" ? join(paths.projectDir, "CLAUDE.md") : toUser ? userConfigPath() : paths.config;

  if (!args.includes("--yes")) {
    const lines = [
      `${n}. ${safeText(tip.title, 90)}`,
      `  seen      ${safeText(tip.evidence, 110)}`,
      // Shown exactly as it will be written: tipsOf only offers paths that need no escaping.
      `  change    ${tip.change}`,
      `  file      ${safeText(file, 140)}`,
      `  effect    ${safeText(tip.effect, 110)}`,
      `  undo      snout apply --undo`,
      "",
      `  To apply: snout apply ${n} --yes${tip.kind === "claude-md" ? "" : "   (add --user to make it a default for every project)"}`,
    ];
    return say(lines.join("\n"));
  }

  const row: AppliedRow = { ts: new Date().toISOString(), id: tip.id, kind: tip.kind, target: tip.target, file };
  if (tip.kind === "claude-md") {
    const line = claudeMdLine(tip.target, tip.rule ?? "");
    const existed = existsSync(file);
    const prev = existed ? readFileSync(file, "utf8") : "";
    writeAtomic(file, prev + (prev === "" || prev.endsWith("\n") ? "" : "\n") + line + "\n");
    Object.assign(row, { line, created: !existed });
  } else {
    const key = tip.kind === "mode" ? "mode" : "alwaysAllow";
    const before = readLayer(file)[key];
    const value = key === "mode" ? tip.target : [...cfg.alwaysAllow, tip.target];
    setConfigKey(file, key, value as never);
    Object.assign(row, { key, before });
  }
  appendRow(appliedPath(paths), row);
  say(`Applied: ${safeText(tip.title, 90)}\n  ${safeText(tip.change, 140)}\n  Undo any time: snout apply --undo. Results show under snout apply once new sessions run.`);
}

function undoApply(paths: Paths): void {
  const rows = readRows<AppliedRow>(appliedPath(paths), 500);
  const undone = new Set(rows.filter((r) => r.undone).map((r) => r.undone));
  const last = [...rows].reverse().find((r) => !r.undone && !undone.has(r.ts));
  if (!last) return say("Nothing to undo.");
  if (last.kind === "claude-md" && last.line) {
    const text = existsSync(last.file) ? readFileSync(last.file, "utf8") : "";
    const i = text.lastIndexOf(last.line + "\n");
    if (i < 0) return say(`The line snout added to ${safeText(last.file, 120)} is no longer there; nothing changed.`);
    const next = text.slice(0, i) + text.slice(i + last.line.length + 1);
    if (last.created && next.trim() === "") rmSync(last.file, { force: true });
    else writeAtomic(last.file, next);
  } else if (last.key) {
    setConfigKey(last.file, last.key, last.before as never);
  }
  appendRow(appliedPath(paths), { ts: new Date().toISOString(), undone: last.ts, id: last.id });
  say(`Undone: ${safeText(last.id, 120)}`);
}

/**
 * What each applied change measurably did: bulky tokens per session for its target,
 * before vs after. Only sessions that started after the change count as "after".
 */
function appliedResults(paths: Paths): string[] {
  const rows = readRows<AppliedRow>(appliedPath(paths), 500);
  const undone = new Set(rows.filter((r) => r.undone).map((r) => r.undone));
  const live = rows.filter((r) => !r.undone && !undone.has(r.ts));
  if (live.length === 0) return [];
  const ledger = readDecisions(paths.ledger, 5000);
  return live.map((a) => {
    const relevant = a.kind === "mode" ? ledger : ledger.filter((r) => r.path === a.target);
    const split = (after: boolean) => {
      const inScope = ledger.filter((r) => (r.ts >= a.ts) === after);
      const sessions = new Set(inScope.map((r) => r.session)).size;
      const tokens = relevant.filter((r) => (r.ts >= a.ts) === after && r.value <= 1 && r.rule !== "unclassified").reduce((x, r) => x + (r.tokensAvoidedEst || 0), 0);
      return { sessions, per: sessions > 0 ? Math.round(tokens / sessions) : 0 };
    };
    const b = split(false);
    const f = split(true);
    const result = f.sessions === 0 ? "no sessions since — results appear after the next one" : `~${fmtTokens(b.per)} → ~${fmtTokens(f.per)} bulky tokens per session (${f.sessions} session(s) since)`;
    return `    ${safeText(a.id, 70)}  ·  ${a.ts.slice(0, 10)}  ·  ${result}`;
  });
}

function cmdExplain(paths: Paths, cfg: Config, args: string[]): void {
  const json = args.includes("--json");
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) {
    say("Usage: snout explain <path> [--json]");
    return;
  }
  const absPath = isAbsolute(target) ? target : join(paths.projectDir, target);
  const rel = toRel(absPath, paths.projectDir);
  const bytes = sizeOf(absPath);
  const tokens = estimateTokens(bytes, rel);
  const input = { absPath, projectDir: paths.projectDir, cfg };
  const d = decide(input);
  const raw = tier0(input);
  const scores = scoreFile(input);
  const band = bandOf(raw);
  const label = labelOf(raw);
  const enforce = raw ? applyMode(raw, "enforce").verdict : "allow";
  const history = readDecisions(paths.ledger, 5000).filter((r) => r.path === rel);

  if (json) {
    say(JSON.stringify({
      path: rel, bytes, tokensEst: tokens, label, rule: d.rule, tier: d.tier, value: d.value,
      confidence: d.confidence, band, thresholds: THRESHOLDS, mode: cfg.mode, verdict: d.verdict,
      enforceVerdict: enforce, reason: d.reason, scores, seen: history.length,
    }, null, 2));
    return;
  }

  const lines = [
    `${safePath(rel)}`,
    `  size            ${bytes} bytes (~${fmtTokens(tokens)} tokens estimated)`,
    `  label           ${label}  ·  confidence ${d.confidence.toFixed(2)}  ·  rule ${d.rule} (tier ${d.tier})`,
    `  band            ${band.padEnd(5)} ${BAND_TEXT[band]}`,
    `  thresholds      act ≥ ${THRESHOLDS.denyMinConfidence.toFixed(2)}  ·  ask ≥ ${THRESHOLDS.askMinConfidence.toFixed(2)}  ·  below that, always read`,
    `  context value   ${d.value}/3`,
    `  verdict         ${d.verdict}${d.suppressedByMode ? ` in ${cfg.mode} mode (enforce would ${enforce})` : ""}`,
    `  why             ${d.reason}`,
  ];
  if (history.length > 0) {
    lines.push(`  seen            ${history.length} time(s); last ${history[history.length - 1]!.ts}`);
  }
  lines.push("", "  SCORES          independent per label; read = 1 − the strongest flag");
  for (const x of scores) {
    const note = x.hint ? `near miss (${x.rule}), below the ask threshold: never acted on` : x.label === "read" ? "" : x.rule;
    lines.push(`    ${x.label.padEnd(13)} ${x.score.toFixed(2)}  ${bar(x.score, 20)}  ${note}`.trimEnd());
  }
  if (d.value <= 1) {
    lines.push("", `  Disagree? snout allow ${rel}`);
  }
  say(lines.join("\n"));
}

const BAND_TEXT: Record<Band, string> = {
  act: "enforce withholds it; advise asks; observe records it",
  ask: "enforce and advise ask first; observe records it",
  read: "every mode reads it",
};

function bar(frac: number, width: number): string {
  const n = Math.round(Math.max(0, Math.min(1, frac)) * width);
  return "█".repeat(n) + "·".repeat(width - n);
}

/** Directories never descended by scan. `.git` is object storage no agent reads. */
const SCAN_SKIP = new Set([".git", ".hg", ".svn"]);

/** Tracked plus untracked-but-not-ignored files under `root`, or null outside a git repo. */
function gitListed(root: string): string[] | null {
  try {
    const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0 || typeof r.stdout !== "string") return null;
    return r.stdout.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}
const SCAN_MAX_FILES = 100_000;

/**
 * `snout scan [dir]` — the per-label distribution for a whole tree, before an agent reads
 * any of it: what each label would cost, and which threshold band it falls in. The same
 * rules the hooks run; nothing is recorded.
 */
function cmdScan(paths: Paths, cfg: Config, args: string[]): void {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const json = args.includes("--json");
  const t = { ...THRESHOLDS };
  for (const [name, key] of [["--deny", "denyMinConfidence"], ["--ask", "askMinConfidence"]] as const) {
    const v = flag(name);
    if (v === undefined) continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) return say(`${name} takes a number from 0 to 1.`);
    t[key] = n;
  }
  if (t.askMinConfidence > t.denyMinConfidence) return say("--ask must not be above --deny.");
  const modeArg = flag("--mode");
  if (modeArg !== undefined && !isValidMode(modeArg)) return say("--mode takes observe, advise or enforce.");
  const mode = (modeArg as Config["mode"] | undefined) ?? "enforce";
  const topN = Math.max(0, Math.min(100, Number(flag("--top") ?? 10) || 10));

  const valued = new Set(["--deny", "--ask", "--mode", "--top"]);
  const target = args.find((a, i) => !a.startsWith("--") && !valued.has(args[i - 1] ?? ""));
  const root = target ? (isAbsolute(target) ? target : join(paths.projectDir, target)) : paths.projectDir;

  const started = Date.now();
  const files: ScannedFile[] = [];
  let truncated = false;
  const add = (abs: string) => {
    const input = { absPath: abs, projectDir: paths.projectDir, cfg };
    files.push({ rel: toRel(abs, paths.projectDir), bytes: sizeOf(abs), raw: tier0(input) });
  };
  // In a git repo, count what an agent would browse: tracked files plus new ones git does not
  // ignore. `--all` counts everything on disk, node_modules and build output included.
  const listed = args.includes("--all") ? null : gitListed(root);
  if (listed) {
    for (const rel of listed) {
      if (files.length >= SCAN_MAX_FILES) { truncated = true; break; }
      const abs = join(root, rel);
      if (isRegularFile(abs)) add(abs);
    }
  }
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.length >= SCAN_MAX_FILES) {
        truncated = true;
        return;
      }
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SCAN_SKIP.has(e.name)) walk(abs);
      } else if (e.isFile()) {
        add(abs);
      }
    }
  };
  if (!listed) walk(root);
  const ms = Date.now() - started;
  const sum = summarize(files, mode, t, topN);

  if (json) {
    say(JSON.stringify({ root: toRel(root, paths.projectDir) || ".", truncated, ms, ...sum }, null, 2));
    return;
  }
  say(renderScan(sum, toRel(root, paths.projectDir) || ".", truncated, ms));
}

function renderScan(sum: Summary, root: string, truncated: boolean, ms: number): string {
  const pct = (n: number) => (sum.tokens > 0 ? `${Math.round((n / sum.tokens) * 100)}%` : "0%");
  const t = sum.thresholds;
  const lines = [
    `snout scan — ${safePath(root)} · ${sum.files} file(s) · ~${fmtTokens(sum.tokens)} tokens if every file were read whole · ${ms} ms`,
    `  thresholds: act ≥ ${t.denyMinConfidence.toFixed(2)} · ask ≥ ${t.askMinConfidence.toFixed(2)} · below that, always read`,
    "",
    "  BY LABEL          files      ~tokens   share",
  ];
  for (const r of sum.labels) {
    const share = sum.tokens > 0 ? r.tokens / sum.tokens : 0;
    lines.push(`    ${r.label.padEnd(13)} ${String(r.files).padStart(7)}  ${("~" + fmtTokens(r.tokens)).padStart(10)}  ${pct(r.tokens).padStart(5)}  ${bar(share, 20)}`);
  }
  lines.push(
    "",
    "  BY BAND           files      ~tokens   share",
    `    act             ${String(sum.bands.act.files).padStart(7)}  ${("~" + fmtTokens(sum.bands.act.tokens)).padStart(10)}  ${pct(sum.bands.act.tokens).padStart(5)}   enforce withholds`,
    `    ask             ${String(sum.bands.ask.files).padStart(7)}  ${("~" + fmtTokens(sum.bands.ask.tokens)).padStart(10)}  ${pct(sum.bands.ask.tokens).padStart(5)}   asks first`,
    `    read            ${String(sum.bands.read.files).padStart(7)}  ${("~" + fmtTokens(sum.bands.read.tokens)).padStart(10)}  ${pct(sum.bands.read.tokens).padStart(5)}   always read`,
  );
  if (sum.top.length > 0) {
    lines.push("", "  LARGEST FLAGGED");
    for (const f of sum.top) {
      lines.push(`    ${("~" + fmtTokens(f.tokens)).padStart(8)}  ${f.label.padEnd(11)} ${f.confidence.toFixed(2)}  ${f.band.padEnd(4)}  ${safePath(f.rel)}`);
    }
  }
  lines.push(
    "",
    `  An agent pays only for what it reads, so this is the exposure, not a session's cost —`,
    `  /snout:report shows what was actually read. What-if: --deny 0.95 --ask 0.6 · --json for scripts.`,
  );
  if (truncated) lines.push(`  Stopped at ${SCAN_MAX_FILES} files; pass a subdirectory to scan the rest.`);
  return lines.join("\n");
}

function cmdReset(paths: Paths): void {
  for (const p of [paths.ledger, paths.turns, paths.errors, paths.hooks, paths.state]) {
    try {
      if (existsSync(p)) writeAtomic(p, "");
    } catch (err) {
      recordError("reset", err);
    }
  }
  say("Cleared .snout/ledger.jsonl, turns.jsonl, errors.jsonl, hooks.jsonl and state.json.");
}

/** The local SQLite index of notes and session records, for doctor: where it is and how much it holds. */
function memoryIndexLine(paths: Paths): string {
  if (process.env.SNOUT_INDEX === "off") return "off (SNOUT_INDEX=off): memory reads the files";
  const st = indexStatus(storesFor(paths.projectDir, paths.snoutDir, configDir()).indexFile!);
  return st.available ? `${st.records} records, ${(st.bytes / 1024).toFixed(0)} KB, ${st.file}` : "none: node:sqlite needs Node 22.13 or later; memory reads the files";
}

function cmdDoctor(paths: Paths, cfg: Config): void {
  const rows = readDecisions(paths.ledger, 5000);
  const t = totalsOf(rows.filter((r) => r.rule !== "reversal"));
  const errors = existsSync(paths.errors) ? readFileSync(paths.errors, "utf8").trim().split("\n").filter(Boolean) : [];

  const lines = [
    `snout ${VERSION}`,
    `  node            ${process.version}`,
    `  bundle          ${runningBundle()}`,
    `  project         ${paths.projectDir}`,
    `  .snout            ${existsSync(paths.snoutDir) ? "present" : "MISSING"}`,
    `  config          ${existsSync(paths.config) ? paths.config : "no project file"}`,
    `  user defaults   ${existsSync(userConfigPath()) ? userConfigPath() : "none (~/.snout/config.json)"}`,
    `  mode from       ${configSource(paths, "mode")}`,
    `  mode            ${cfg.mode}`,
    `  decisions       ${rows.length}`,
    `  p95 latency     ${percentile(t.latencies, 95)} ms`,
    `  errors logged   ${errors.length}`,
    `  blocking hook   ${blockingHookLine(gateMatcher(paths))}`,
    `  memory index    ${memoryIndexLine(paths)}`,
  ];

  // Registration is the first question doctor must answer, because every other number on
  // this screen is meaningless if no hook ever ran. A zero decision count reads as "nothing
  // was worth flagging" when the truth may be "the plugin is not wired in at all".
  const seen = lastSeenByEvent(paths);
  lines.push("", "  HOOKS SEEN");
  if (seen.size === 0) {
    lines.push(
      "    none — no hook has ever run in this project.",
      "",
      "    That is an installation problem, not a quiet session. Check that /plugin lists",
      "    snout as enabled, then restart Claude Code: hooks are registered when",
      "    the session starts, so a plugin enabled mid-session does nothing until then.",
    );
  } else {
    for (const event of RECORDING_HOOKS) {
      const ts = seen.get(event);
      lines.push(`    ${event.padEnd(14)} ${ts ? ago(ts) : "never"}`);
    }
    const orphan = sessionWithoutPlugin(paths);
    if (orphan) {
      lines.push(
        "",
        `    Session ${safeText(orphan.slice(0, 8), 8)} ran the gate in .claude/settings but none of the plugin's`,
        "    hooks, so its prompts, turns and compactions go unrecorded. Its Claude Code process",
        "    started before the plugin was enabled: plugins load at process start, and /clear",
        "    does not reload them. Quit that Claude Code and start it again.",
      );
    }
    if (!seen.has("post-tool")) {
      // A missing post-tool has two causes that look identical in the log: the session is
      // too young to have read anything, or it reads through Bash. A stop heartbeat newer
      // than the latest session start means a turn has finished, which separates them.
      // ISO timestamps compare correctly as strings.
      const started = seen.get("session-start") ?? "";
      const stopped = seen.get("stop");
      const turnFinished = stopped !== undefined && stopped > started;
      lines.push(
        "",
        "    Hooks are firing, but post-tool has never run — that is the one that classifies",
        ...(turnFinished
          ? [
              "    reads. It matches Read, Bash, Grep, Glob, web and MCP tools. A turn has finished without one",
              "    firing, so either this session read nothing, or the running plugin predates the",
              "    Bash matcher — check the bundle line above, reinstall, and restart.",
            ]
          : [
              "    reads. No turn has finished since the session started, so the likeliest reason",
              "    is that nothing has used the Read tool yet. Read one file and run doctor again;",
              "    if post-tool is still never, the installed copy may be stale: check its version",
              "    with /plugin and restart Claude Code after updating.",
            ]),
      );
    }
  }

  // The one inconsistency a user can create: asking for enforcement without the hook that
  // enforces. Nothing will be blocked, and nothing will say why.
  if (cfg.mode !== "observe" && !gateInstalled(paths)) {
    lines.push(
      "",
      `  Mode is "${cfg.mode}" but the blocking hook is not installed, so nothing can be`,
      "  blocked. Run /snout:mode " + cfg.mode + " again to install it.",
    );
  }
  if (cfg.mode === "observe" && gateInstalled(paths)) {
    lines.push(
      "",
      "  The blocking hook is installed but mode is \"observe\", so it allows every read",
      "  and still costs a process per read. Run /snout:mode observe to remove it.",
    );
  }
  if (errors.length > 0) lines.push("", "  Most recent error:", `  ${errors[errors.length - 1]}`);

  // A transcript read is the only place we get real numbers, so doctor proves it works.
  const tp = process.env.SNOUT_TRANSCRIPT;
  if (tp && existsSync(tp)) {
    const u = readTranscriptUsage(readFileSync(tp, "utf8"));
    lines.push(
      "",
      "  MEASURED FROM TRANSCRIPT",
      `    requests      ${u.requests}`,
      `    input (new)   ${fmtTokens(u.inputUncached)}`,
      `    cache create  ${fmtTokens(u.cacheCreate)}`,
      `    cache read    ${fmtTokens(u.cacheRead)}`,
      `    output        ${fmtTokens(u.output)}`,
    );
  }
  say(lines.join("\n"));
}

// ---------------------------------------------------------------- plumbing

const HELP = `snout ${VERSION} · context for coding agents

  snout                             status and context savings
  snout init [agent|--all|desktop]    set up project harnesses [--dry-run] [--json] [--remove]
  snout ui                          local dashboard [--port <n>] [--no-open] [--json]
  snout send <agent|auto> "<task>"    run a CLI with the latest handoff [--dry-run] [--json]
  snout handoff to <agent>           prepare a resume prompt [--print] [--copy]
  snout handoff [load|list|export]   manage drift-checked checkpoints
  snout route "<task>"               recommend a model profile [--from <agent>] [--json]
  snout memory · snout recall "<q>"   inspect or look up earlier work
  snout mode observe|advise|enforce  set context gating
  snout compact on|off              set automatic compaction
  snout audit context               check loaded context [--map] [--json]
  snout spend · snout report         usage and context savings

  snout help --all                   full command reference`;

const HELP_ALL = `${HELP}

Setup and relay
  snout init desktop [--desktop-config <file>] [--remove]
  snout init <agent> [--mcp] [--remove]
  snout mcp [dir] [--tools <names>]  start the local MCP server
  snout send <claude|codex|agy|gemini|auto> "<task>"
    [--from <agent>] [--model <name>] [--id <handoffId>] [--no-handoff] [--write (codex)] [--dry-run] [--json]
  snout handoff to <agent> [--from <agent>] [--objective "..."] [--print] [--json] [--copy]
  snout profile [show|refresh|pin "<note>"|clear] [--json]

Diagnostics and controls
  snout replay [files]              offline savings estimate [--last N] [--compact-at 300k] [--json]
  snout scan                        inventory low-value context [--deny 0.95] [--ask 0.6] [--json]
  snout explain <file> [--json]      show the file decision
  snout allow <path-or-glob>        exempt an ordinary file from gating
  snout doctor                      check hook setup and activity
  snout economics <file.jsonl>      compare cost and tokens per solved task
  snout symbols "<q>"                find cited code
  snout docs "<q>"                   find cited documents
  snout map "<q>"                    find related project files [on|off]
  snout import [github on|off]       import local history or opt in to GitHub imports
  snout coach [off|tip|jev]           configure prompt coaching
  snout output concise|normal       set response style
  snout apply [N] [--yes|--undo]      review or apply suggestions
  snout fast on|off                  switch between server and command hooks
  snout statusline                  print the status-line counter
  snout reset                       clear local logs and session state
  snout audit [--measure] [--days N] audit MCP overhead
  snout audit ci                    audit CI context
  snout version                     print the installed version

  More options: https://github.com/biffbuster/snout-context#cli`;

/**
 * Reads the hook payload from stdin.
 *
 * `readFileSync(0)` is the obvious implementation and it is wrong: when stdin is a pipe
 * whose writer has not yet written, the read fails with EAGAIN. Measured on macOS, that
 * happened on roughly 57% of invocations — the hook silently did nothing, and because the
 * payload carries `cwd`, the ones that failed also resolved the project directory to
 * wherever the process happened to start. Both failures are invisible: the hook still
 * exits 0 and the agent proceeds.
 *
 * So we read in a loop, treat EAGAIN as "not ready yet" rather than as end of input, and
 * give up after a bounded wait.
 */
function readStdin(timeoutMs = 1000): string {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  const buf = Buffer.allocUnsafe(65_536);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let n: number;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") {
        sleepSync(2);
        continue;
      }
      if (code === "EOF" || code === "EBADF" || code === "ENXIO") break;
      throw err;
    }
    if (n === 0) break; // genuine end of input
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A synchronous sleep. The hook has no event loop to yield to before its work is done. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readHookInput(): HookInput {
  try {
    const raw = readStdin();
    if (!raw.trim()) return {};
    return JSON.parse(raw) as HookInput;
  } catch (err) {
    recordError("readHookInput", err);
    return {};
  }
}

/** Set while another agent's hook runs through the gate: its response is translated, not printed. */
let capturing = false;
let captured: Record<string, unknown> | null = null;
/** The agent whose hook is being translated, stamped on its ledger rows. Absent for Claude Code. */
let client: string | undefined;

/**
 * A ledger row, tagged with the agent that made the read, and with the session's model when
 * the row doesn't name one, so the dashboards can split savings by model.
 */
function recordRow(path: string, row: object): void {
  if (duplicateCall) return;
  const r = row as { model?: string | null; session?: string };
  let model = r.model;
  if (!model) {
    try {
      const stateFile = client === "antigravity" && r.session ? antigravityState(dirname(path), r.session) : join(dirname(path), "state.json");
      const st = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<SessionState>;
      if (st.model && st.session === r.session) model = st.model;
    } catch {
      // no state yet: the row goes out without a model
    }
  }
  appendRow(path, { ...row, ...(model ? { model } : {}), ...(client ? { client } : {}) });
}

/** Set while `snout replay` runs: handlers write here instead of the project's .snout. */
let replayDir: string | null = null;

function rebase(p: Paths, dir: string): Paths {
  return { ...p, snoutDir: dir, config: join(dir, "config.json"), thresholds: join(dir, "thresholds.json"), ledger: join(dir, "ledger.jsonl"), turns: join(dir, "turns.jsonl"), errors: join(dir, "errors.jsonl"), hooks: join(dir, "hooks.jsonl"), state: join(dir, "state.json"), map: join(dir, "map.json") };
}

/** One hook event through the real handler, answer captured instead of printed. */
function runHook(command: string, input: Record<string, unknown>): Record<string, any> | null {
  captured = null;
  capturing = true;
  client = undefined;
  try {
    dispatch(command, input as HookInput);
  } catch (err) {
    recordError(`replay ${command}`, err);
  } finally {
    capturing = false;
  }
  debug("replay", command, String(input.tool_name), JSON.stringify(captured)?.slice(0, 160));
  return captured as Record<string, any> | null;
}

/**
 * `snout replay [transcript.jsonl ...] [--last N] [--json]`: this project's recent Claude Code
 * sessions (or the given transcripts) through Snout's handlers, offline (replay/replay.ts).
 */
function cmdReplay(paths: Paths, args: string[]): void {
  const json = args.includes("--json");
  const lastAt = args.indexOf("--last");
  const last = lastAt >= 0 ? Math.max(1, Number(args[lastAt + 1]) || 20) : 20;
  let files = args.filter((a, i) => a.endsWith(".jsonl") && args[i - 1] !== "--last");
  if (!files.length) {
    const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", resolve(paths.projectDir).replace(/[^A-Za-z0-9]/g, "-"));
    files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(0, last) : [];
  }
  if (!files.length) return say("snout replay: no Claude Code sessions found for this project. Pass transcript files (.jsonl) to replay others.");
  const rows = [];
  const run: HookRunner = {
    pre: (input) => runHook("pre-tool", input),
    squeeze: (input) => runHook("squeeze", input),
    post: (input) => void runHook("post-tool", input),
  };
  for (const file of files) {
    const dir = mkdtempSync(join(tmpdir(), "snout-replay-"));
    // The project's own policy (allow lists, thresholds) applies; its ledger is never touched.
    for (const name of ["config.json", "thresholds.json"]) {
      const from = join(paths.snoutDir, name);
      if (existsSync(from)) copyFileSync(from, join(dir, name));
    }
    replayDir = dir;
    try {
      rows.push(replaySession(file, run));
    } catch (err) {
      recordError("replay", err);
    } finally {
      replayDir = null;
      closeReadsDb(dir);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore transient Windows lock */ }
    }
  }
  // --compact-at 300k[,400k]: what compacting whenever the context passes that size would have cost.
  const capAt = args.indexOf("--compact-at");
  const caps = capAt >= 0 ? String(args[capAt + 1] ?? "").split(",").map((c) => Math.round(parseFloat(c) * (/k$/i.test(c) ? 1000 : 1))).filter((c) => c > 0) : [];
  const whatIf = caps.map((cap) => {
    const sum = (k: "usual" | "harsh") => files.reduce((a, f) => { const w = compactionWhatIf(f, cap, COMPACTION_COSTS[k]); return { base: a.base + w.baseCost, cap: a.cap + w.capCost }; }, { base: 0, cap: 0 });
    const u = sum("usual"), h = sum("harsh");
    return { cap, usual: u.base ? u.cap / u.base - 1 : 0, harsh: h.base ? h.cap / h.base - 1 : 0 };
  });
  if (json) return say(JSON.stringify({ totals: totals(rows), sessions: rows, compactAt: whatIf }, null, 2));
  const lines = whatIf.map((w) => `  compacting at ${Math.round(w.cap / 1000)}k tokens        ${(w.usual * 100).toFixed(1)}% cost (calibrated) · ${(w.harsh * 100).toFixed(1)}% if each compaction loses a lot`);
  say(renderReplay(rows) + (lines.length ? `\n\n${lines.join("\n")}\n  From the sessions' own token counts, flat prices; calibrated on two runs measured both ways, where live savings were larger.` : ""));
}

function emit(payload: Record<string, unknown>, allowEmpty = false): void {
  if (pluginNotice) {
    if (!payload.systemMessage) payload = { ...payload, systemMessage: pluginNotice };
    pluginNotice = null;
  }
  if (!allowEmpty && Object.keys(payload).length === 0) return; // silence is a valid hook response
  if (capturing) {
    captured = payload;
    return;
  }
  writeOut(JSON.stringify(payload));
}

function say(text: string): void {
  writeOut(text + "\n");
}

/**
 * Writes to stdout synchronously.
 *
 * `process.stdout.write` is asynchronous when stdout is a pipe, and this process ends with
 * `process.exit(0)`, which does not flush pending writes. For a short hook response that
 * never bites; for a long report it is a truncated answer with no error. writeSync removes
 * the question, and handles the partial-write case a pipe can return.
 */
function writeOut(text: string): void {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) {
    try {
      off += writeSync(1, buf, off, buf.length - off);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") continue; // a full pipe; the reader will drain it
      if (code === "EPIPE") return; // the reader went away, which is not our error
      throw err;
    }
  }
}

function stringField(obj: Record<string, unknown> | undefined, key: string): string | null {
  const v = obj?.[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function rememberPending(paths: Paths, state: SessionState, id: string | undefined, path: string, decision: Verdict): void {
  if (!id) return;
  const s = state as SessionState & { pending?: Record<string, { path: string; decision: Verdict }> };
  s.pending ??= {};
  s.pending[id] = { path, decision };
  // Cap the map: a long session would otherwise grow state.json without bound.
  const keys = Object.keys(s.pending);
  if (keys.length > 20) for (const k of keys.slice(0, keys.length - 20)) delete s.pending[k];
  saveState(paths.state, s);
}

/**
 * Is the opt-in PreToolUse hook present in the project's settings? Recording runs through
 * a non-blocking PostToolUse hook that the plugin ships; only enforcement needs the
 * blocking one, and only /snout:mode installs it.
 */
/**
 * Which copy of the plugin is executing.
 *
 * `claude plugin install` takes a snapshot into its own cache, so a repo checkout and the
 * running plugin can silently diverge — editing `src/` then wondering why nothing changed
 * costs an afternoon exactly once. Naming the path makes that visible.
 */
function runningBundle(): string {
  const self = process.argv[1] ?? "unknown";
  const kind = self.includes("/.claude/plugins/cache/") ? "plugin" : /node_modules|\/bin\/snout$/.test(self) ? "npm" : "local checkout";
  return `${self}  (${kind})`;
}

/** True when the installed gate is the fast path: HTTP hooks to `snout serve`. */
function fastGateInstalled(paths: Paths): boolean {
  return fastGateIn(paths.projectDir);
}

function fastGateIn(projectDir: string): boolean {
  for (const f of ["settings.json", "settings.local.json"]) {
    try {
      const pre = (JSON.parse(readFileSync(join(projectDir, ".claude", f), "utf8")) as { hooks?: { PreToolUse?: Array<{ hooks?: Array<{ url?: string }> }> } }).hooks?.PreToolUse ?? [];
      if (pre.some((e) => (e.hooks ?? []).some((h) => isSnoutUrl(h.url)))) return true;
    } catch {
      // no file or not JSON: not ours to judge here
    }
  }
  return false;
}

function gateInstalled(paths: Paths): boolean {
  return gateMatcher(paths) !== null;
}

function blockingHookLine(matcher: string | null): string {
  if (matcher === null) return "not installed — recording only";
  if (!matcher.split("|").includes("Bash")) {
    return `installed (PreToolUse: ${matcher}) — Bash is not gated, so a denied file can still be cat'd; run /snout:mode again to update`;
  }
  return "installed (PreToolUse)";
}

/**
 * The tools Snout's PreToolUse entries gate, joined like a matcher ("Read|NotebookRead|Bash"),
 * or null when none is installed. /snout:mode now installs Read and Bash as separate entries
 * (Bash split into one `if`-filtered handler per printing command), so every entry counts.
 */
function gateMatcher(paths: Paths): string | null {
  const tools = new Set<string>();
  let found = false;
  for (const f of ["settings.json", "settings.local.json"]) {
    const p = join(paths.projectDir, ".claude", f);
    if (!existsSync(p)) continue;
    try {
      // Parsed, not grepped: the previous regex matched the two strings anywhere in the
      // file, so an unrelated PreToolUse hook plus any mention of snout.mjs read as "ours".
      const settings = JSON.parse(readFileSync(p, "utf8")) as {
        hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string; url?: string }> }>>;
      };
      const entries = settings.hooks?.PreToolUse ?? [];
      for (const entry of entries) {
        if (!(entry.hooks ?? []).some((h) => (typeof h.command === "string" && h.command.includes("snout.mjs")) || isSnoutUrl(h.url))) continue;
        found = true;
        for (const t of (entry.matcher ?? "").split("|")) if (t) tools.add(t);
      }
    } catch (err) {
      // A settings file we cannot parse is the user's problem to see, not ours to guess at.
      recordError("gateInstalled", err);
    }
  }
  return found ? [...tools].join("|") : null;
}

/**
 * Sets one key in one layer's file, leaving every other key as written. Previously the
 * whole merged config was persisted, so running `snout allow` with `SNOUT_MODE=enforce` set
 * silently made enforce permanent, and user-level defaults would have been copied into
 * every project. `undefined` removes the key, handing it back to the layer below.
 */
function setConfigKey<K extends keyof Config>(file: string, key: K, value: Config[K] | undefined): void {
  try {
    writeConfigKey(file, key, value);
  } catch (err) {
    recordError("writeConfig", err);
  }
}

try {
  main();
} catch (err) {
  // The last line of defence. A classifier must never be the reason a session fails.
  recordError("main", err);
}
// The MCP server keeps running until its client closes stdin; everything else is one-shot.
if (!pending && !["mcp", "audit", "serve"].includes(process.argv[2] ?? "")) {
  const command = process.argv[2];
  process.exit(command === "init" || command === "route" || command === "profile" || (command === "handoff" && process.argv[3] === "to") ? process.exitCode ?? 0 : 0);
}
