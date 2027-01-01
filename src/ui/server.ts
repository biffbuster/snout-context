import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { agentHooksFile, detectHarnesses, initAgent, projectHarness, type ProjectHarness } from "../agents/init.js";
import { addMcp, mcpConfigFile } from "../agents/mcp-init.js";
import { archiveFiles, auditContext, listArchives, restoreArchive, toJson } from "../audit/context.js";
import { configDir, DEFAULTS, loadConfig, resolvePaths, userConfigPath, type Config } from "../config.js";
import { autoHandoffId, checkHandoffDrift, checkpointHead, handoffView, listHandoffs, loadLatestHandoff, prepareHandoff, previewBudget, savedPacket, targetHandoff, type HandoffPacket } from "../context/handoff.js";
import { listLinkedWorktrees, siblingWorktreeRoots } from "../context/worktrees.js";
import { isThreadId, listThreads, loadThread, matchesCheckpoint, reviewSourceDigest, runThreadTurn, threadExcerpt, threadTotals, type Thread } from "../harness/thread.js";
import { recoveryPreview, reviewPatch, type PatchRef } from "../harness/review.js";
import { HARNESS_AGENTS, type HarnessAgent } from "../harness/stream.js";
import { AGENT_CAPABILITIES, claudeAccessError, isReviewer } from "../harness/agents.js";
import { routeInProject, type TaskRoute } from "../context/route.js";
import { readRouteOutcomes, summarizeRouteOutcomes } from "../context/route-ledger.js";
import { clearRepoProfile, detectRepoProfile, loadRepoProfile, renderRepoProfile, saveRepoProfile, updateRepoProfileFromFacts } from "../context/profile.js";
import { resolveSendBin, resolveSendTargetBin, SEND_MODEL, sendTask, type SendOptions, type SendTarget } from "../context/send.js";
import { applyMode } from "../gate/decide.js";
import { changeMode, installGate, removeGate, starterPath } from "../gate/install.js";
import { tier0 } from "../gate/tier0.js";
import { readDecisions } from "../ledger/store.js";
import { harnessOf } from "../ledger/report.js";
import { dailyAggregates } from "../ledger/summary.js";
import { estimateTokens } from "../ledger/tokens.js";
import { extractDocBlock, searchDocSections } from "../map/docs.js";
import { cite } from "../memory/facts.js";
import { scrub } from "../memory/history.js";
import { PEER_ACTIVITY_FILE, readPeerActivity } from "../memory/peer-bus.js";
import { approveLesson, checkProposals, editLesson, lessonCite, lessons, proposals, proposeLesson, rejectLesson, replaceLesson, syncMemoryMarkdown } from "../memory/review.js";
import { admit, addObservation, archiveObservation, deleteObservation, KINDS, listObservations, localViewer, MAX_TEXT, storesFor, supersedeObservation, userPrincipal, type ObsKind, type Observation } from "../memory/store.js";
import { promote, promotionPreview, SKILL_NAME } from "../memory/skill.js";
import { summarizeSpend } from "../spend/summary.js";
import { readSpend, type SpendReadOptions, type SpendRow } from "../spend/usage.js";
import { containedPath, inside, projectTextFile } from "../util/project-file.js";
import { writeAtomic } from "../util/atomic.js";
import { looksCrafted, safeText } from "../util/safe.js";
import { conversationStore, MAX_EXCHANGE_BYTES } from "./conversations.js";
import { BRAND_IMAGES, page, UI_FONTS, uiAssets } from "./page.js";
import { antigravitySpendRows, codexDesktopSession, codexWriterPresent, defaultTerminalRoots, fileStamp, nativeIdentity, listTerminalSessions, readProviderQuotas, readTerminalSession, TERMINAL_KEY, type ProviderQuota, type TerminalRoots } from "./terminal-sync.js";

const HOST = "127.0.0.1";
export const UI_PORT = 4317;
const SECURITY = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const MAX_BODY = 16 * 1024;
const MAX_TEXT_FILE = 2 * 1024 * 1024;
const API = "application/json; charset=utf-8";
const ENV_PATH = /(?:^|[/\\])\.env[^/\\]*(?:[/\\]|$)/i;
const ID = /^o_[a-f0-9]{12}$/;
const HANDOFF_ID = /^ho_[\w-]{6,64}$/;
const SEND_TARGETS: SendTarget[] = ["claude", "codex", "antigravity", "gemini"];
const TIERS = ["fast", "balanced", "deep"] as const;
const PRESETS = {
  claude: { fast: "haiku", balanced: "sonnet", deep: "opus" },
  codex: { fast: "gpt-6.1-terra", balanced: "gpt-6.2-sol", deep: "gpt-6-astra" },
  antigravity: { fast: "gemini-3-flash-preview", balanced: "gemini-3-pro-preview", deep: "gemini-3-pro-preview" },
  gemini: { fast: "gemini-3-flash-preview", balanced: "gemini-3-pro-preview", deep: "gemini-3-pro-preview" },
};
// Chat availability does not grant permission to install workspace hooks.
const PROJECT_HARNESSES = ["claude", "codex", "cursor", "gemini", "antigravity", "vscode"] as const satisfies readonly ProjectHarness[];
type WorkspaceHarness = (typeof PROJECT_HARNESSES)[number];
const SETUP_PRESETS = [
  { id: "smart-auto", name: "Smart Auto (Recommended)", description: "Fast for lookups and quick edits, balanced for coding and handoffs, deep for architecture and debugging." },
  { id: "max-savings", name: "Max Savings", description: "Fast models by default, with context gating to keep bulky reads out." },
  { id: "always-frontier", name: "Always Frontier", description: "Balanced and deep models, with context gating and drift-checked handoffs." },
];

type Body = Record<string, unknown>;
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const localPaths = /(?:[A-Za-z]:[/\\]|\\\\)[^\s"`'<>]+|(?<![\w.:/<])\/(?!reload-plugins\b|dev\/null\b)[\w.~-][^\s"`'<>]*/gi;
// In source patches, a regex terminator before .test() and an escaped
// character class with a quantifier can resemble absolute paths. Preserve
// just those operators. Keep scanning the rest of the line for paths.
const regexSyntax = /(?<=\$)\/(?=[dgimsuvy]{0,8}\.test\()|\\\\[dsw][*+?](?=[)$])/;
const patchPaths = new RegExp("("+regexSyntax.source+")|"+localPaths.source,"gi");

// Only the server's own fixed routes can be public API literals. Never
// exempt arbitrary /api/* paths, query values or filesystem arguments.
const workbenchRoutes = new Set<string>();
function maskPaths(text:string):string {
  return text.startsWith("diff --git ")
    ? text.replace(patchPaths,(part,syntax:string|undefined,offset:number) => {
        if (syntax) return syntax;
        if (workbenchRoutes.has(part) && /\bapi\(["']$/.test(text.slice(Math.max(0,offset-6),offset)) &&
            text[offset+part.length]===text[offset-1]) return part;
        return "[local path]";
      })
    : text.replace(localPaths,"[local path]");
}

// Display paths are relative. Free text still describes history, with credentials and local paths removed.
function display(value: string): string {
  return maskPaths(scrub(value).replace(/file:\/\/\/[^\s)"'<>]+/gi,"[local path]"))
    .replace(/(?<![\w-])\.env[\w.-]*/gi, "[credential file]");
}

function responseData(value: unknown): unknown {
  if (typeof value === "string") return display(value);
  if (Array.isArray(value)) return value.map(responseData);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, responseData(item)]));
  return value;
}

function safeFile(root: string, path: string, cfg: Config, opts: { missing?: boolean; directory?: boolean; max?: number } = {}): string | null {
  try {
    const local = containedPath(root, path);
    const permitted = (rel: string) => !ENV_PATH.test(rel) && !looksCrafted(rel) && !/(?:^|[/\\])\.git(?:[/\\]|$)/i.test(rel);
    const rel = relative(root, local);
    if (!permitted(rel)) return null;
    if (!existsSync(local)) return opts.missing ? local : null;
    const actualRoot = realpathSync(root);
    if (!permitted(relative(actualRoot, realpathSync(local)))) return null;
    if (opts.directory) return statSync(local).isDirectory() ? local : null;
    const text = projectTextFile(actualRoot, rel, opts.max ?? MAX_TEXT_FILE, cfg, true);
    return text && !lstatSync(local).isSymbolicLink() ? text.abs : null;
  } catch { return null; }
}

function text(body: Body, key: string, max: number, required = true): string | undefined {
  const value = body[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new HttpError(400, `Provide ${key} (up to ${max} characters).`);
  return value.trim();
}

function confirmed(body: Body): void {
  if (body.confirmed !== true) throw new HttpError(400, "Confirm this change first.");
}

function modelProfiles(value: unknown, strict = true) {
  const result: NonNullable<Config["routeProfiles"]> = {};
  const object = (v: unknown): v is Body => !!v && typeof v === "object" && !Array.isArray(v);
  const invalid = () => { if (strict) throw new HttpError(400, "Choose a supported harness, tier and model name (up to 80 letters, digits, or ._:/-). Tier words are not model names."); };
  if (!object(value)) { invalid(); return result; }
  for (const [harness, entries] of Object.entries(value)) {
    if (!SEND_TARGETS.includes(harness as SendTarget) || !object(entries)) { invalid(); continue; }
    const models: Partial<Record<typeof TIERS[number], string>> = {};
    for (const [tier, model] of Object.entries(entries)) {
      if (!TIERS.includes(tier as typeof TIERS[number]) || typeof model !== "string") { invalid(); continue; }
      const name = model.trim();
      if (!name) continue;
      if (!SEND_MODEL.test(name) || TIERS.some((t) => t === name.toLowerCase())) { invalid(); continue; }
      models[tier as typeof TIERS[number]] = name;
    }
    if (Object.keys(models).length) result[harness as SendTarget] = models;
  }
  return result;
}

async function readBody(req: IncomingMessage): Promise<Body> {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") throw new HttpError(415, "Use application/json.");
  if (Number(req.headers["content-length"]) > MAX_BODY) throw new HttpError(413, "Request is too large.");
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > MAX_BODY) { req.resume(); throw new HttpError(413, "Request is too large."); }
    parts.push(part);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Body;
  } catch { throw new HttpError(400, "Expected a JSON object."); }
}

export interface UiOptions {
  /** Explicit local development only. Shipped clients use the embedded assets. */
  preview?: () => { page: typeof page; script: string; style: string; version: { app: string; style: string } };
  port?: number;
  bin?: string;
  configDir?: string;
  /** Share only the local Auto selection across otherwise isolated Workbench profiles. */
  autoConfigDir?: string;
  spendRoots?: SpendReadOptions["roots"];
  terminalRoots?: TerminalRoots;
  sendRunner?: SendOptions["runner"];
  resolveSendBin?: SendOptions["resolveBin"];
  /** Optional Workbench-only executables. Never use a session adapter for a one-shot relay. */
  resolveTurnBin?: SendOptions["resolveBin"];
  connectHarness?: (agent: WorkspaceHarness, root: string) => { connected: boolean; summary: string };
}

// Shared by workbenches serving the same project within this process.
const pendingTurns = new Set<string>();
const codexInUse = "Codex still has this conversation open. In Agent history, choose Open draft to continue with the latest replies.";

function projectApi(root: string, opts: UiOptions) {
  const paths = resolvePaths(root, { projectOnly: true, readOnly: true });
  const configRoot = resolve(opts.configDir ?? configDir());
  const conversations = conversationStore(root,configRoot);
  const autoDir = resolve(opts.autoConfigDir ?? configRoot);
  const autoFile = join(autoDir, "auto-agents.json");
  const autoCapable = HARNESS_AGENTS.filter(a => AGENT_CAPABILITIES[a].auto);
  function exclusions(value: unknown): HarnessAgent[] {
    if (!Array.isArray(value) || value.length > autoCapable.length ||
        value.some(a => !autoCapable.includes(a)) || new Set(value).size !== value.length)
      throw new HttpError(400,"Choose each supported Auto agent at most once.");
    return autoCapable.filter(a => value.includes(a));
  }
  function autoSettingsFile() {
    if (inside(root,autoDir) || (existsSync(autoDir) && inside(root,realpathSync(autoDir))) ||
        (existsSync(autoFile) && lstatSync(autoFile).nlink !== 1))
      throw new HttpError(400,"Auto settings require a private folder outside the project.");
    return mustFile(autoDir,autoFile,DEFAULTS,true);
  }
  function autoExcluded(): HarnessAgent[] {
    if (!existsSync(autoFile)) return [];
    // A damaged preference must never silently restore a paid account to Auto.
    try { return exclusions(jsonRecord(autoSettingsFile()).excluded); }
    catch { return autoCapable; }
  }
  // A CLI on PATH may still be denied by the account. Use this checkout's private
  // receipts only, so a repository cannot supply routing instructions via its history.
  function blockedAgents(threads: Thread[]) {
    const denied = new Map<HarnessAgent,string>();
    for (const thread of threads) thread.turns.forEach((t,index) => {
      if (!t || t.ok || !HARNESS_AGENTS.includes(t.agent) || typeof t.ts !== "string") return;
      // Older Workbench versions saved the provider's denial without a typed flag.
      const legacy = t.agent === "claude" ? claudeAccessError(t.error) :
        t.agent === "gemini" && typeof t.error === "string" && t.error.startsWith("Google no longer supports this Gemini CLI sign-in.");
      if ((t.accessBlocked === true || legacy) && t.ts > (denied.get(t.agent) ?? "") && conversations.hasReceipt(thread,index))
        denied.set(t.agent,t.ts);
    });
    if (denied.size) for (const thread of threads) thread.turns.forEach((t,index) => {
      const since = t && denied.get(t.agent);
      if (since && t.ok && t.ts > since && conversations.hasReceipt(thread,index)) denied.delete(t.agent);
    });
    return [...denied.keys()];
  }
  const userFile = opts.configDir ? join(configRoot, "config.json") : resolve(userConfigPath({ readOnly: true }));
  const spendCache: NonNullable<SpendReadOptions["cache"]> = Object.create(null);
  const user = userPrincipal(root);
  const rel = (path: string) => relative(root, path).split(sep).join("/");
  const stores = storesFor(root, paths.snoutDir, configRoot);
  const viewer = localViewer(root, stores.project, user);
  const terminalDirs = () => [root, ...siblingWorktreeRoots(root).slice(0, 8)];
  const resolvedTerminalRoots = (): TerminalRoots =>
    opts.terminalRoots ?? (opts.spendRoots ? { claude: opts.spendRoots.claude, codex: opts.spendRoots.codex, antigravity: "" } : defaultTerminalRoots());
  function mirrorRoots(): TerminalRoots {
    checkRecords(".snout/threads");
    const localNeonSessions = new Set<string>();
    const checkpoints = new Map<string, () => boolean>();
    for (const thread of listThreads(paths.snoutDir,50)) {
      thread.turns.forEach((turn,index) => {
        if (turn.ok && turn.postHandoffId && AGENT_CAPABILITIES[turn.agent]?.desktop)
          checkpoints.set(turn.postHandoffId, () => conversations.hasReceipt(thread,index));
        if (turn.agent === "antigravity" && turn.ok && turn.sessionId && !localNeonSessions.has(turn.sessionId) &&
            conversations.hasReceipt(thread,index)) localNeonSessions.add(turn.sessionId);
      });
    }
    // Only check private receipts when a desktop transcript actually mentions a checkpoint.
    const localDesktopHandoffs = { has: (id: string) => checkpoints.get(id)?.() === true };
    return { ...resolvedTerminalRoots(), localNeonSessions, localDesktopHandoffs };
  }
  async function neonStatus(id: string) {
      const bin = turnBin("antigravity");
      if (!bin || (!opts.resolveSendBin && !/^agy(?:\.exe)?$/i.test(basename(bin.file)))) return {state:"unavailable"};
      try {
        if (inside(root,realpathSync(bin.file))) return {state:"unavailable"};
        const {stdout} = await promisify(execFile)(bin.file,[...bin.args,"conversations","list","--limit","0"],{
          cwd:dirname(bin.file),encoding:"utf8",windowsHide:true,timeout:5000,maxBuffer:512*1024,
        });
        const lines = stdout.split(/\r?\n/);
        if (!lines.some(line => /^\s*ID\s+SIZE\s+MODIFIED\s+STATUS\b/i.test(line))) return {state:"unavailable"};
        const row = lines.find(line => line.trim().split(/\s+/)[0]?.toLowerCase() === id.toLowerCase());
        if (!row) return {state:"missing"};
        const status = row.match(/\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(\w+)/)?.[1]?.toLowerCase();
        return {state:status === "active" ? "busy" : status === "idle" ? "unverified" : "unavailable"};
      } catch { return {state:"unavailable"}; }
  }

  type Mirror = NonNullable<ReturnType<typeof readTerminalSession>>;
  function terminalLink(found: Mirror) {
    const { meta, detail } = found;
    const id = nativeIdentity(meta, root, resolvedTerminalRoots());
    const version = createHash("sha256").update(JSON.stringify([meta.key, meta.size, meta.mtimeMs, detail.handoffBrief])).digest("hex");
    checkRecords(".snout/threads");
    const related = listThreads(paths.snoutDir, Infinity).filter(t => t.turns.some(turn =>
      turn.ok && (turn.sourceTerminal === meta.key || (id && turn.agent === meta.agent && turn.sessionId === id))));
    const owner = id && related.find(t => t.turns.some(v => v.ok && v.agent === meta.agent && v.sessionId === id));
    const linked = owner || related[0];
    let verified = !!id;
    if (meta.agent === "antigravity" && id && !owner) {
      checkRecords(".snout/handoffs");
      const packet = savedPacket(paths.snoutDir, autoHandoffId(id), load());
      verified = !!packet?.auto && packet.sessionId === id && projectHarness(packet.sourceHarness) === meta.agent;
    }
    const conflict = linked?.turns.some(v => v.ok && v.agent === meta.agent && v.sessionId !== id);
    const codexId = meta.agent === "codex" && id ? id : undefined;
    const codexBusy = !!codexId && codexWriterPresent(resolvedTerminalRoots(),codexId);
    const canResume = verified && !conflict && !detail.active && !codexBusy && !linked?.pending && !!turnBin(meta.agent);
    return { id, view: { ...detail, version, canResume, linkedThread: linked?.id, codexId, codexBusy } };
  }
  const activeTerminalCleanups = new Set<() => void>();
  const canSee = (o: Observation) => o.project === stores.project && admit({ ...o, status: "active" }, [viewer], stores.project);
  const expose = (o: Observation) => ({
    id: o.id, kind: o.kind, status: o.status, scope: o.scope, text: o.text, created: o.created, updated: o.updated,
    citation: o.lesson ? lessonCite(o) : cite(o),
    evidence: o.lesson?.checked ?? o.source.evidence,
    lesson: o.lesson ? { basis: o.lesson.basis, applies: o.lesson.applies, check: o.lesson.check, review: o.lesson.review?.verdict } : undefined,
  });
  const matches: Record<string, (body: Body, url: URL, config: Config, safe: Config) => unknown> = {
    "GET /api/sessions": (_, _url, _cfg, safe) => {
      mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
      const sessions = recent(safe, 20).map((h) => {
        const { packet: p, drift } = h;
        return { id: p.id, objective: p.objective, sourceHarness: p.sourceHarness, branch: p.branch ?? null,
          baseCommit: p.baseCommit ?? null, createdAt: p.createdAt, updatedAt: p.createdAt,
          status: p.blockers?.length || drift.driftedFiles.length || drift.branchChanged || drift.commitChanged ? "attention" : p.openTasks.length ? "active" : "settled",
          drift, changedFiles: p.changedFiles, openTasks: p.openTasks, blockers: p.blockers, hardConstraints: p.hardConstraints,
          decisions: p.decisions, evidence: p.evidence ?? null, investigation: p.investigation ?? null,
          triedAndFailed: p.triedAndFailed, testStatus: p.testStatus ?? null,
          tokensEst: targetHandoff("codex", h, root, safe, paths.snoutDir, previewBudget(h.packet)).tokensEst };
      });
      const ledger = safeFile(root, paths.ledger, safe, { max: Number.MAX_SAFE_INTEGER });
      const activity = new Map<string, { sessionId: string; client: string; model: string | null; reads: number; withheldTokens: number; lastSeen: string }>();
      for (const row of ledger ? readDecisions(ledger, 2_000) : []) {
        if (typeof row.session !== "string" || !row.session || typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts))) continue;
        const entry = activity.get(row.session) ?? { sessionId: safeText(row.session, 100), client: "claude", model: null, reads: 0, withheldTokens: 0, lastSeen: "" };
        entry.reads++;
        if (!row.observedOnly && Number.isFinite(row.tokensAvoidedEst)) entry.withheldTokens += Math.max(0, row.tokensAvoidedEst);
        if (!entry.lastSeen || Date.parse(row.ts) >= Date.parse(entry.lastSeen)) {
          entry.lastSeen = row.ts;
          entry.client = typeof row.client === "string" ? safeText(row.client, 32) : "claude";
          entry.model = typeof row.model === "string" ? safeText(row.model, 80) : null;
        }
        activity.set(row.session, entry);
      }
      return { sessions, recentActivity: [...activity.values()].sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen)).slice(0, 10),
        routeOutcomes: summarizeRouteOutcomes(readRouteOutcomes(root, paths.snoutDir)),
        activeCount: sessions.filter((s) => s.status !== "settled").length, settledCount: sessions.filter((s) => s.status === "settled").length };
    },
    "GET /api/peers": (_, _url, _cfg, safe) => {
      mustFile(root, join(paths.snoutDir, PEER_ACTIVITY_FILE), safe, true);
      const hashes = new Map<string, string | null>();
      let remaining = 16 * 1024 * 1024;
      const peers = readPeerActivity(paths.snoutDir, { cfg: safe, limit: 32 }).flatMap((event) => {
        const agent = projectHarness(event.agent);
        if (!agent || !Number.isFinite(Date.parse(event.ts))) return [];
        const touchedFiles: string[] = [], driftedFiles: string[] = [];
        for (const { path, sha256 } of event.touchedFiles.slice(0, 16)) {
          if (!archiveRel(path)) continue;
          touchedFiles.push(path);
          if (!sha256) continue;
          if (!hashes.has(path)) {
            const local = safeFile(root, join(root, path), safe, { max: Math.min(MAX_TEXT_FILE, remaining) });
            if (local) {
              const buf = readFileSync(local);
              remaining = Math.max(0, remaining - buf.byteLength);
              hashes.set(path, createHash("sha256").update(buf).digest("hex"));
            } else {
              hashes.set(path, null);
            }
          }
          const live = hashes.get(path);
          if (!live || (!live.startsWith(sha256) && live !== sha256)) driftedFiles.push(path);
        }
        return [{
          id: safeText(event.id, 64),
          agent,
          branch: event.branch ? safeText(event.branch, 80) : null,
          ts: event.ts,
          touchedFiles,
          driftedFiles,
          verifiedTest: event.verifiedTest ? {
            command: safeText(event.verifiedTest.command, 140),
            result: safeText(event.verifiedTest.result, 120),
            passed: !!event.verifiedTest.passed,
          } : null,
          findingId: event.findingId && HANDOFF_ID.test(event.findingId) ? event.findingId : null,
          decisions: Array.isArray(event.decisions) ? event.decisions.filter((d) => typeof d === "string").slice(0, 8).map((d) => safeText(d, 240)) : [],
        }];
      });
      return { peers };
    },
    "GET /api/repo": (_, _url, _cfg, safe) => {
      const head = checkpointHead(root, true);
      const gitRun = (args: string[]) => {
        try {
          return execFileSync("git", args, {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 2500,
            windowsHide: true,
            env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
          });
        } catch {
          return "";
        }
      };
      const stats = new Map<string, { additions: number; deletions: number }>();
      for (const args of [["diff", "--no-ext-diff", "--no-textconv", "--numstat"], ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--numstat"]]) {
        for (const line of gitRun(args).split(/\r?\n/)) {
          const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
          if (!m) continue;
          const filePath = m[3]!.replace(/\\/g, "/").trim();
          const cur = stats.get(filePath) ?? { additions: 0, deletions: 0 };
          cur.additions += m[1] === "-" ? 0 : Number(m[1]);
          cur.deletions += m[2] === "-" ? 0 : Number(m[2]);
          stats.set(filePath, cur);
        }
      }
      const changes: { path: string; status: "modified" | "added" | "deleted" | "untracked" | "renamed"; additions: number; deletions: number; staged: boolean }[] = [];
      let totalAdditions = 0, totalDeletions = 0;
      for (const rawLine of gitRun(["status", "--porcelain=v1", "-uall"]).split(/\r?\n/)) {
        if (rawLine.length < 4) continue;
        const x = rawLine[0]!, y = rawLine[1]!;
        let filePath = rawLine.slice(3).trim();
        if (filePath.includes(" -> ")) filePath = filePath.split(" -> ").at(-1)!.trim();
        filePath = filePath.replace(/^"|"$/g, "").replace(/\\/g, "/");
        if (!filePath || !archiveRel(filePath)) continue;
        const status: "modified" | "added" | "deleted" | "untracked" | "renamed" =
          x === "?" || y === "?" ? "untracked" : x === "D" || y === "D" ? "deleted" : x === "R" || y === "R" ? "renamed" : x === "A" ? "added" : "modified";
        const st = stats.get(filePath) ?? { additions: 0, deletions: 0 };
        totalAdditions += st.additions;
        totalDeletions += st.deletions;
        changes.push({ path: safeText(filePath, 180), status, additions: st.additions, deletions: st.deletions, staged: x !== " " && x !== "?" });
        if (changes.length >= 40) break;
      }
      const commits = gitRun(["log", "-n", "5", "--format=%h%x1f%cr%x1f%s"]).split(/\r?\n/).flatMap((line) => {
        const [hash, when, subject] = line.split("\x1f");
        if (!hash || !subject) return [];
        return [{ hash: safeText(hash, 12), when: safeText(when || "", 32), subject: safeText(display(subject), 120) }];
      });
      const checks: { command: string; passed: boolean; result: string; ts: string; source: string }[] = [];
      const seenCheck = new Set<string>();
      const pushCheck = (command: string, passed: boolean, result: string, ts: string, source: string) => {
        const key = command.trim();
        if (!key || seenCheck.has(key)) return;
        seenCheck.add(key);
        checks.push({ command: safeText(display(key), 120), passed, result: safeText(display(result), 90), ts, source });
      };
      const latestHandoffs = recent(safe, 5);
      for (const h of latestHandoffs) {
        if (h.packet.testStatus) pushCheck(h.packet.testStatus.command, h.packet.testStatus.passed, h.packet.testStatus.result, h.packet.createdAt, h.packet.sourceHarness);
      }
      if (existsSync(join(paths.snoutDir, PEER_ACTIVITY_FILE))) {
        for (const ev of readPeerActivity(paths.snoutDir, { cfg: safe, limit: 12 })) {
          if (ev.verifiedTest) pushCheck(ev.verifiedTest.command, !!ev.verifiedTest.passed, ev.verifiedTest.result, ev.ts, ev.agent);
        }
      }
      const savedProfile = loadRepoProfile(root, paths.snoutDir, safe);
      for (const cmd of savedProfile?.verifiedCommands ?? []) {
        pushCheck(cmd.command, true, "passed", cmd.verifiedAt, "repo");
      }
      return {
        project: basename(root),
        runtime: `Node ${process.versions.node}`,
        memoryMiB: Math.round(process.memoryUsage().rss / 1048576),
        branch: head.branch ?? null,
        commit: head.commit ?? null,
        clean: changes.length === 0,
        changes,
        totalAdditions,
        totalDeletions,
        commits,
        checks: checks.slice(0, 6),
        worktrees: listLinkedWorktrees(root, safe).map((w) => ({
          ...w,
          latestHandoff: w.latestHandoff ? { ...w.latestHandoff, objective: threadExcerpt(w.latestHandoff.objective, 120) } : null,
        })),
      };
    },
    "GET /api/terminal/sessions": () => ({
      sessions: listTerminalSessions(terminalDirs(), { roots: mirrorRoots() }),
    }),
    "GET /api/terminal/session": (_, url) => {
      const key = url.searchParams.get("key") ?? "";
      if (!TERMINAL_KEY.test(key)) throw new HttpError(400, "Choose a valid terminal session.");
      const found = readTerminalSession(terminalDirs(), key, { roots: mirrorRoots() });
      if (!found) throw new HttpError(404, "Terminal session is no longer available.");
      return { session: terminalLink(found).view };
    },
    "GET /api/handoff": (_, url, _cfg, safe) => {
      const id = url.searchParams.get("id") ?? "";
      if (!HANDOFF_ID.test(id)) throw new HttpError(400, "Choose a valid checkpoint.");
      checkRecords(".snout/handoffs");
      mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
      const loaded = loadLatestHandoff(root, paths.snoutDir, { id, cfg: safe });
      if (!loaded || loaded.packet.id !== id) throw new HttpError(404, "Checkpoint no longer exists.");
      const rendered = targetHandoff("codex", loaded, root, safe, paths.snoutDir, previewBudget(loaded.packet));
      return { ...handoffView(loaded, root, safe), tokenBudget: previewBudget(loaded.packet), tokensEst: rendered.tokensEst, preview: rendered.prompt };
    },
    "POST /api/desktop": (body,_url,_cfg,safe) => {
      const id = text(body,"threadId",60)!;
      if (!isThreadId(id)) throw new HttpError(400,"Choose a saved chat.");
      checkRecords(".snout/threads");
      checkRecords(".snout/handoffs");
      const thread = loadThread(paths.snoutDir,id);
      const completed = thread?.turns.findLastIndex(t => t.ok) ?? -1;
      const last = thread?.turns[completed];
      if (!thread || thread.pending || pendingTurns.has(root+"|"+id) || thread.turns.length !== body.expectedTurns ||
          !last?.ok || !last.postHandoffId || !/^ho_\d{14}_[a-f0-9]{6}$/.test(last.postHandoffId) ||
          !conversations.hasReceipt(thread,completed))
        throw new HttpError(409,"Refresh the chat and choose a completed turn saved on this device.");
      if (!AGENT_CAPABILITIES[last.agent]?.desktop)
        throw new HttpError(409,"Desktop pickup is unavailable for this agent. Review the checkpoint in Workbench.");
      const packet = savedPacket(paths.snoutDir,last.postHandoffId,safe);
      if (!packet || !matchesCheckpoint(last,packet))
        throw new HttpError(409,"The saved checkpoint changed or is missing. Refresh the chat.");
      const index = thread.turns.findLastIndex(t => t.ok && t.agent === "codex" && t.sessionId);
      const sessionId = thread.turns[index]?.sessionId;
      const native = sessionId && conversations.hasReceipt(thread,index)
        ? codexDesktopSession(root,resolvedTerminalRoots(),sessionId) : null;
      // Never put the conversation, file contents or an absolute project path in a protocol URL.
      const prompt = `Snout checkpoint ${packet.id}\nRead .snout/handoffs/${packet.id}.json in this project as context only. Stop if missing or the ID differs. Summarize the next step and deferred work. Do not edit files.`;
      return { codexId: native?.id ?? null, codexKey: native?.key, codexTurn: native ? index+1 : null,
        checkpointTurn: completed+1, prompt };
    },
    "POST /api/threads/work": (body,_url,_cfg,safe) => {
      const id=text(body,"threadId",60)!;
      if (!isThreadId(id)) throw new HttpError(400,"Choose a task.");
      const thread=loadThread(paths.snoutDir,id,{root,cfg:safe});
      if (!thread || thread.turns.length!==body.expectedTurns || pendingTurns.has(root+"|"+id))
        throw new HttpError(409,"Refresh the task before continuing.");
      // Inspection only. Resolve files from the saved receipt, never the request.
      if (body.action==="recovery") {
        const last=thread.turns.at(-1), recovery=last?.writeRecovery;
        if (thread.pending || !last?.interrupted || last.ok || recovery?.state!=="observed")
          throw new HttpError(409,"No interrupted changes available for this task.");
        const preview=recoveryPreview(root,safe,recovery);
        if (!preview || display(preview)!==preview)
          throw new HttpError(409,"Changes no longer match or cannot be shown safely. Check your working tree.");
        return {preview,files:recovery.patch.files};
      }
      const data=workPreview(thread,body.action,safe,body.reviewer);
      return {preview:data.attachment,fingerprint:data.fingerprint,files:data.patch.files,check:data.check,reviewer:data.reviewer,
        ...(data.writerModel ? {writerModel:data.writerModel} : {})};
    },
    // Only report the requested ID's status. Never pass an external ID to a turn.
    "POST /api/threads/neon-status": async (body) => {
      const id = text(body,"id",64)!;
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        throw new HttpError(400,"Enter the full Antigravity conversation ID.");
      return neonStatus(id);
    },
    "POST /api/threads/result-preview": (body, _url, _cfg, safe) => {
      return workerResult(text(body,"threadId",64)!,text(body,"returnFrom",64)!,text(body,"handoffId",68)!,safe);
    },
    "GET /api/threads": () => {
      checkRecords(".snout/threads");
      const threads = listThreads(paths.snoutDir, Infinity);
      const blocked = blockedAgents(threads);
      const excluded = autoExcluded();
      return { threads: threads.slice(0,50).map((t) => {
        const last = t.turns.at(-1);
        return { id: t.id, parentId: t.parentId, title: t.title, updatedAt: t.updatedAt, ...threadTotals(t),
          last: last ? { agent: last.agent, model: last.model ?? null, ok: last.ok, tier: last.tier } : null };
      }), agents: HARNESS_AGENTS.filter((agent) => turnBin(agent)), agentCapabilities: AGENT_CAPABILITIES,
        ...(blocked.length ? {blockedAgents:blocked} : {}), ...(excluded.length ? {autoExcluded:excluded} : {}),
        layout: conversations.layout() };
    },
    "POST /api/threads/auto-agents": body => {
      confirmed(body);
      const excluded = exclusions(body.excluded);
      autoSettingsFile();
      mkdirSync(autoDir, {recursive:true,mode:0o700});
      const file = autoSettingsFile();
      writeAtomic(file, JSON.stringify({excluded})+"\n", {strict:true});
      return { autoExcluded:excluded };
    },
    "POST /api/threads/layout": (body) => {
      checkRecords(".snout/threads");
      conversations.saveLayout(body);
      return { saved: true };
    },
    "GET /api/thread": (_, url, _cfg, safe) => {
      checkRecords(".snout/threads");
      const id = url.searchParams.get("id") ?? "";
      if (!isThreadId(id)) throw new HttpError(400, "Choose a saved thread.");
      const thread = loadThread(paths.snoutDir, id,{root,cfg:safe});
      if (!thread) throw new HttpError(404, "No thread found with that id.");
      const view = threadView(thread, safe);
      return url.searchParams.get("summary") === "1" ? view : { ...view, messages: conversations.messages(thread) };
    },
    "GET /api/context/classify": (_, url, cfg, safe) => {
      const path = url.searchParams.get("path")?.trim() ?? "";
      if (!archiveRel(path)) throw new HttpError(400, "Enter a project-relative file path.");
      const requested = join(root, path);
      const file = safeFile(root, requested, safe, { max: Number.MAX_SAFE_INTEGER });
      if (!file || !archiveRel(rel(file))) throw new HttpError(404, "This file is unavailable to inspect.");
      const rule = tier0({ absPath: requested, projectDir: root, cfg: safe });
      const relativePath = rel(requested);
      return {
        path: relativePath, mode: cfg.mode, rule: rule?.rule ?? "unclassified",
        reason: rule?.reason ?? "No local context rule flagged this file.",
        verdict: rule ? applyMode(rule, cfg.mode).verdict : "allow",
        enforceVerdict: rule ? applyMode(rule, "enforce").verdict : "allow",
        tokensEst: estimateTokens(statSync(file).size, relativePath),
      };
    },
    "GET /api/context/docs": (_, url, _cfg, safe) => {
      const query = url.searchParams.get("q")?.trim() ?? "";
      if (!query || query.length > 240) throw new HttpError(400, "Enter up to 240 characters to search project docs.");
      return { matches: searchDocSections(root, query, { cfg: safe, configDir: configRoot, limit: 4 }).flatMap((hit) => {
        if (!archiveRel(hit.path)) return [];
        const file = safeFile(root, join(root, hit.path), safe);
        if (!file || !archiveRel(rel(file))) return [];
        const excerpt = extractDocBlock(root, hit, { cfg: safe, query, maxLines: 10 });
        return excerpt ? [{ path: hit.path, title: hit.title, excerpt }] : [];
      }) };
    },
    "GET /api/onboarding": (_, _url, cfg, safe) => onboarding(cfg, safe),
    "POST /api/onboarding/connect": (body, _url, cfg, safe) => {
      confirmed(body);
      if (body.agents !== undefined && (!Array.isArray(body.agents) || body.agents.length > 6 ||
        !body.agents.every((agent) => typeof agent === "string" && PROJECT_HARNESSES.includes(agent as WorkspaceHarness)))) throw new HttpError(400, "Choose up to six supported workspace AIs.");
      if (body.preset !== undefined && !SETUP_PRESETS.some((p) => p.id === body.preset)) throw new HttpError(400, "Choose Smart Auto, Max Savings or Always Frontier.");
      if (body.mode !== undefined && body.mode !== "observe" && body.mode !== "enforce") throw new HttpError(400, "Choose observe or enforce.");
      if (body.refreshProfile !== undefined && typeof body.refreshProfile !== "boolean") throw new HttpError(400, "refreshProfile must be a boolean.");
      const { file, previous } = configRecord(safe);
      const info = onboarding(cfg, safe);
      const agents = [...new Set((body.agents ?? info.harnesses.filter((h) => h.detected).map((h) => h.agent)) as WorkspaceHarness[])];
      const preset = body.preset ?? "smart-auto";
      const mode = (body.mode ?? (preset === "smart-auto" ? cfg.mode : "enforce")) as Config["mode"];
      const routeProfiles = modelProfiles(cfg.routeProfiles ?? {}, false);
      for (const agent of SEND_TARGETS.filter((a) => agents.includes(a) || info.harnesses.some((h) => h.agent === a && h.detected))) {
        const models = PRESETS[agent];
        routeProfiles[agent] = preset === "max-savings" ? { fast: models.fast, balanced: models.fast, deep: models.fast }
          : preset === "always-frontier" ? { ...models, fast: models.balanced } : { ...models };
      }
      // Preflight every destination before any workspace writes or injected connector runs.
      mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
      if (!opts.connectHarness) for (const agent of agents) workspaceConnect(agent, safe, mode, true);
      const connected = agents.map((agent) => ({ agent, ...(opts.connectHarness
        ? opts.connectHarness(agent, root) : workspaceConnect(agent, safe, mode)) }));
      saveConfig(file, { ...previous, routeProfiles, mode }, safe);
      const next = { ...safe, mode, routeProfiles };
      if (body.refreshProfile !== false) {
        const previousProfile = loadRepoProfile(root, paths.snoutDir, next);
        updateRepoProfileFromFacts(root, paths.snoutDir, { changed: previousProfile?.entrypoints.map((f) => f.path) ?? [] }, next);
      }
      return { connected, mode: load().mode, routeProfiles, profileSummary: profileSummary(repoProfile(next)), onboarding: onboarding(load(), next) };
    },
    "POST /api/beta/invite": (body, _url, _cfg, safe) => {
      if (typeof body.code !== "string" || body.code.trim() !== body.code || !/^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/i.test(body.code)) throw new HttpError(400, "Enter a private beta code like ABCD-1234 or continue with local setup.");
      const { file, previous } = configRecord(safe);
      const normalized = body.code.toUpperCase();
      saveConfig(file, { ...previous, betaCohort: { status: "invite-recorded",
        codeHash: createHash("sha256").update(normalized).digest("hex").slice(0, 16), recordedAt: new Date().toISOString() } }, safe);
      return { accepted: true, status: "invite-recorded", message: "Private beta code recorded locally. Local workspace is ready now; team sync unlocks in the beta rollout." };
    },
    "GET /api/overview": (_, _url, cfg, safe) => {
      const audit = auditResult(safe);
      const { profile, driftedEntrypoints } = repoProfile(safe);
      const now = new Date();
      const since = new Date(now.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);
      const prices = safeFile(configRoot, join(configRoot, "prices.json"), safe, { missing: true }) ? configRoot : undefined;
      const spendDirs = [root, ...siblingWorktreeRoots(root).slice(0, 8)];
      const seenSpendFiles = new Set<string>();
      const rows: SpendRow[] = [];
      for (const dir of spendDirs) {
        for (const [fileKey, fileRows] of readSpend(dir, null, prices, {
          roots: opts.spendRoots, cache: spendCache,
          allow: (baseDir, file, directory) => !!safeFile(baseDir, file, safe, { directory, max: 256 * 1024 * 1024 }),
        })) {
          if (seenSpendFiles.has(fileKey)) continue;
          seenSpendFiles.add(fileKey);
          rows.push(...fileRows);
        }
      }
      rows.push(...antigravitySpendRows(spendDirs, since, prices, { roots: resolvedTerminalRoots() }));
      // Include local Snout thread turns for any (agent, day) not already covered by external CLI logs
      // (e.g. Antigravity turns, or isolated practice workspaces whose spendRoots are sandboxed).
      const coveredClientDay = new Set(rows.map((r) => `${r.client}|${r.day}`));
      if (existsSync(join(paths.snoutDir, "threads"))) {
        for (const t of listThreads(paths.snoutDir, 50)) {
          for (const turn of t.turns) {
            if (!turn.tokens) continue;
            const day = typeof turn.ts === "string" && turn.ts.length >= 10 ? turn.ts.slice(0, 10) : "";
            if (!day || day < since || coveredClientDay.has(`${turn.agent}|${day}`)) continue;
            rows.push({
              day,
              client: turn.agent,
              model: turn.model || turn.agent,
              requests: 1,
              input: turn.tokens.input || 0,
              cacheWrite: turn.tokens.cacheWrite || 0,
              cacheRead: turn.tokens.cacheRead || 0,
              output: turn.tokens.output || 0,
              costUsd: typeof turn.costUsd === "number" ? turn.costUsd : null,
            });
          }
        }
      }
      const { requests, costUsd, tokens, unpriced, byModel, byClient } = summarizeSpend(rows, since, now, prices);
      const todayTokens = byClient.reduce((sum, c) => sum + c.today.tokens, 0);
      const todayCostUsd = byClient.reduce((sum, c) => sum + c.today.costUsd, 0);
      const weekCostUsd = byClient.reduce((sum, c) => sum + c.weekCostUsd, 0);
      const ledger = safeFile(root, paths.ledger, safe, { max: Number.MAX_SAFE_INTEGER });
      const decisions = ledger ? readDecisions(ledger, 20_000) : [], daily = dailyAggregates(decisions, since), harness = harnessOf(decisions);
      const flagged = harness.reads.filter((r) => r.ts.slice(0, 10) >= since && r.value <= 1 && r.rule !== "unclassified");
      const overridden = new Set(harness.overridden);
      return { project: basename(root), branch: checkpointHead(root).branch ?? null, mode: cfg.mode, harnesses: detectHarnesses(root),
        spend: { requests, costUsd, tokens, todayTokens, todayCostUsd, weekCostUsd, unpriced, byModel, byClient },
        quotas: readProviderQuotas({ roots: resolvedTerminalRoots(), includeAgyUsage: !opts.spendRoots && !opts.terminalRoots }),
        heldBack: daily.reduce((sum, row) => sum + row.heldBack, 0),
        flaggedReadSavings: { flagged: flagged.length, heldBack: flagged.filter((r) => !r.observedOnly && r.decision !== "allow" && !overridden.has(r) && r.tokensAvoidedEst > 0).length },
        pendingProposals: proposals(memory(safe)).filter(canSee).length,
        latestHandoff: recent(safe, 1)[0] ?? null, health: audit.totals, findings: audit.files.filter((f) => f.flags.length).slice(0, 5),
        overlaps: audit.crossHarnessDuplicates.slice(0, 5), profileSummary: { packageManager: profile.packageManager ?? null,
          toolchain: profile.toolchain, verifiedCommandsCount: profile.verifiedCommands.length, gotchasCount: profile.gotchas.length,
          driftedCount: driftedEntrypoints.length } };
    },
    "POST /api/mode": (body, _url, cfg, safe) => {
      const next = body.mode;
      if (next !== "observe" && next !== "enforce") throw new HttpError(400, "Choose observe or enforce.");
      for (const file of [paths.config, join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")]) {
        const path = mustFile(root, file, safe, true);
        if (!existsSync(path)) continue;
        try {
          const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        } catch { throw new HttpError(400, "Review the existing JSON settings before changing mode."); }
      }
      if (next === "enforce" && cfg.fastHooks !== false) mustFile(configRoot, starterPath(configRoot), safe, true);
      const message = changeMode(paths, next, opts.bin ?? fileURLToPath(new URL("./snout.mjs", import.meta.url)), { configRoot, fastHooks: cfg.fastHooks !== false });
      const mode = load().mode;
      return { mode, message: mode === next ? message : `Saved ${next}. An environment override keeps the effective mode at ${mode}.` };
    },
    "GET /api/handoffs": (_, _url, _cfg, safe) => {
      const handoffs = recent(safe, 20);
      const latest = handoffs[0];
      const preview = latest && targetHandoff("codex", latest, root, safe, paths.snoutDir, previewBudget(latest.packet));
      return { handoffs, latest: latest && preview ? { ...latest, preview: preview.prompt, tokensEst: preview.tokensEst } : null };
    },
    "POST /api/handoffs/render": (body, _url, _cfg, safe) => {
      const target = projectHarness(text(body, "target", 32));
      const source = text(body, "from", 32, false), from = projectHarness(source);
      const id = text(body, "id", 68, false);
      const objective = text(body, "objective", 2_000, false);
      if (!target || target === "vscode" || (source && !from) || (id && !HANDOFF_ID.test(id)) || (id && objective)) throw new HttpError(400, "Choose a valid harness and either an objective or a checkpoint.");
      checkRecords(".snout/handoffs");
      return prepareHandoff(paths, safe, { workbench:true, target, id, from, objective: objective && display(objective) });
    },
    "POST /api/route": (body, _url, cfg) => routeInProject(root, text(body, "task", 8_000)!, text(body, "from", 32, false), cfg.routeProfiles),
    "POST /api/send": async (body, _url, cfg, safe) => {
      const allowed = ["target", "task", "from", "model", "id", "noHandoff", "write", "dryRun", "confirmed"];
      if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError(400, "Unsupported send option.");
      const requested = text(body, "target", 32)!;
      const target = requested === "agy" ? "antigravity" : requested;
      if (target !== "auto" && !SEND_TARGETS.includes(target as SendTarget)) throw new HttpError(400, "Choose Auto, Claude, Codex, Antigravity or Gemini.");
      const task = text(body, "task", 8_000)!;
      const from = text(body, "from", 32, false), model = text(body, "model", 80, false), id = text(body, "id", 68, false);
      if ((from && !projectHarness(from)) || (model && (!SEND_MODEL.test(model) || TIERS.some((t) => t === model.toLowerCase()))) || (id && !HANDOFF_ID.test(id))) throw new HttpError(400, "Choose a valid source, model and checkpoint.");
      for (const key of ["noHandoff", "write", "dryRun"]) if (body[key] !== undefined && typeof body[key] !== "boolean") throw new HttpError(400, `${key} must be a boolean.`);
      if (body.write === true && target !== "auto" && target !== "codex") throw new HttpError(400, "Workspace edits are supported only for Codex.");
      if (body.dryRun !== true) confirmed(body);
      checkRecords(".snout/handoffs");
      mustFile(root, paths.config, safe, true);
      mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
      let resolveBin = opts.resolveSendBin ?? resolveSendBin;
      if (target === "auto") {
        checkRecords(".snout/threads");
        const blocked = blockedAgents(listThreads(paths.snoutDir,Infinity));
        const excluded = autoExcluded();
        const bins = new Map<string, ReturnType<typeof resolveSendBin>>();
        for (const agent of SEND_TARGETS) {
          if (!autoCapable.includes(agent) || blocked.includes(agent) || excluded.includes(agent)) continue;
          const bin = resolveSendTargetBin(agent, resolveBin);
          if (bin) bins.set(agent, bin);
        }
        if (!bins.size) throw new HttpError(400,"Auto has no available agents. Choose an agent directly or change Auto settings.");
        resolveBin = name => bins.get(name === "agy" ? "antigravity" : name);
      }
      const result = await sendTask(root, { target, task, from, model, id, noHandoff: body.noHandoff === true,
        write: body.write === true, dryRun: body.dryRun === true, json: true },
      { runner: opts.sendRunner, resolveBin, projectOnly: true, config: safe });
      const bounded = (value: string | undefined, max: number) => new TextDecoder().decode(Buffer.from(display(value ?? "")).subarray(0, max), { stream: true });
      const stdout = bounded("stdout" in result ? result.stdout : undefined, 16_384);
      const stderr = bounded("stderr" in result ? result.stderr : undefined, 16_384 - Buffer.byteLength(stdout));
      return { ...result,
        savingsNote: result.savingsNote ?? "Tier costs are estimates; your CLI account determines actual pricing.",
        ...(result.dryRun ? {} : { stdout, stderr, outputTruncated: ("outputTruncated" in result && result.outputTruncated) ||
          Buffer.byteLength(display(("stdout" in result ? result.stdout : "") ?? "")) + Buffer.byteLength(display(("stderr" in result ? result.stderr : "") ?? "")) > 16_384 }) };
    },
    "GET /api/profiles": (_, _url, cfg) => {
      checkRecords(".snout");
      return { routeProfiles: modelProfiles(cfg.routeProfiles ?? {}, false), harnesses: detectHarnesses(root), suggested: PRESETS,
        routeOutcomes: summarizeRouteOutcomes(readRouteOutcomes(root, paths.snoutDir)) };
    },
    "POST /api/profiles": (body, _url, _cfg, safe) => {
      const routeProfiles = modelProfiles(body.routeProfiles);
      const file = mustFile(root, paths.config, safe, true);
      let previous: Body = {};
      if (existsSync(file)) {
        try {
          previous = JSON.parse(readFileSync(file, "utf8"));
          if (!previous || typeof previous !== "object" || Array.isArray(previous)) throw new Error();
        } catch { throw new HttpError(400, "Review the existing JSON settings before saving model tiers."); }
      }
      mkdirSync(dirname(file), { recursive: true });
      mustFile(root, file, safe, true);
      writeAtomic(file, JSON.stringify({ ...previous, routeProfiles }, null, 2) + "\n", { strict: true });
      return { routeProfiles };
    },
    "GET /api/profile": (_, _url, _cfg, safe) => repoProfile(safe),
    "POST /api/profile": (body, _url, _cfg, safe) => {
      const action = text(body, "action", 16);
      if (!["refresh", "pin", "clear"].includes(action!)) throw new HttpError(400, "Choose refresh, pin or clear.");
      if (action === "clear") confirmed(body);
      mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
      if (action === "clear") clearRepoProfile(root, paths.snoutDir);
      else if (action === "refresh") {
        const previous = loadRepoProfile(root, paths.snoutDir, safe);
        updateRepoProfileFromFacts(root, paths.snoutDir, { changed: previous?.entrypoints.map((f) => f.path) ?? [] }, safe);
      } else {
        const note = safeText(display(text(body, "note", 140)!), 140).trim();
        if (!note) throw new HttpError(400, "Provide a gotcha to pin.");
        const { profile } = repoProfile(safe);
        saveRepoProfile(root, paths.snoutDir, { ...profile, gotchas: [note, ...profile.gotchas.filter((g) => g !== note)].slice(0, 5), updatedAt: new Date().toISOString() });
      }
      return repoProfile(safe);
    },
    "GET /api/context/library": (_, _url, _cfg, safe) => {
      // Index saved summaries only. Inspect a specific receipt through the existing
      // thread/handoff routes so drift and file checks stay on the detail path.
      checkRecords(".snout/threads");
      checkRecords(".snout/handoffs");
      const packets = new Map(listHandoffs(paths.snoutDir, { cfg: safe }).map(p => [p.id, p]));
      const linked = new Set<string>();
      const summary = (p: HandoffPacket) =>
        threadExcerpt(p.evidence?.verdict || p.investigation || p.agentSteps?.[0] || p.decisions[0]?.text || p.openTasks[0] || "", 220);
      const threads = listThreads(paths.snoutDir, Infinity).map(t => {
        const checkpoints = t.turns.flatMap(turn => {
          const p = turn?.postHandoffId && packets.get(turn.postHandoffId);
          if (!p || !matchesCheckpoint(turn, p)) return [];
          linked.add(p.id);
          return [p];
        });
        const latest = checkpoints.at(-1);
        return { id: t.id, title: threadExcerpt(t.title, 160), updated: t.updatedAt, turns: t.turns.length,
          agent: t.turns.at(-1)?.agent, summary: latest && summary(latest) };
      });
      const handoffs = Array.from(packets.values()).filter(p => !linked.has(p.id)).map(p => ({
        id: p.id, title: threadExcerpt(p.objective, 160), updated: p.createdAt,
        agent: p.sourceHarness, summary: summary(p),
      }));
      const observations = listObservations(memory(safe)).filter(o => canSee(o) && (o.status !== "proposed" || o.lesson))
        .map(o => ({ ...expose(o), agent: o.source.agent, via: o.source.via }));
      return { project: basename(root), observations, threads, handoffs };
    },
    "POST /api/context/preview": (body, _url, _cfg, safe) => {
      const targetRaw = text(body, "target", 32, false) || "codex";
      const target = targetRaw === "auto" ? "codex" : projectHarness(targetRaw);
      if (!target || target === "vscode") throw new HttpError(400, "Choose a valid target agent.");
      const threadId = text(body, "threadId", 64, false);
      if (threadId && !isThreadId(threadId)) throw new HttpError(400, "Choose a saved thread.");
      const handoffId = text(body, "handoffId", 68, false);
      if (handoffId && !HANDOFF_ID.test(handoffId)) throw new HttpError(400, "Choose a valid checkpoint.");
      const prompt = text(body, "prompt", 4_000, false) ?? "";
      const includeIds = Array.isArray(body.includeIds) ? body.includeIds.filter((x): x is string => typeof x === "string" && ID.test(x)).slice(0, 8) : null;
      const excludeIds = new Set(Array.isArray(body.excludeIds) ? body.excludeIds.filter((x): x is string => typeof x === "string" && ID.test(x)) : []);
      let handoffBlock: { id: string; tokensEst: number; summary: string; prompt: string; files: string[] } | null = null;
      const resolvedId = handoffId || (threadId ? loadThread(paths.snoutDir, threadId)?.turns.findLast((t) => t.postHandoffId)?.postHandoffId : undefined);
      if (resolvedId && existsSync(join(paths.snoutDir, "handoffs"))) {
        checkRecords(".snout/handoffs");
        const loaded = loadLatestHandoff(root, paths.snoutDir, { id: resolvedId, cfg: safe });
        if (loaded && loaded.packet.id === resolvedId) {
          const rendered = targetHandoff(target, loaded, root, safe, paths.snoutDir, previewBudget(loaded.packet));
          handoffBlock = {
            id: loaded.packet.id,
            tokensEst: rendered.tokensEst,
            summary: threadExcerpt(loaded.packet.evidence?.verdict || loaded.packet.objective, 160),
            prompt: rendered.prompt,
            files: loaded.packet.changedFiles.map((f) => f.path),
          };
        }
      }
      const candidates = rankContextMemories(safe, prompt, handoffBlock?.files ?? []);
      const selectedSet = includeIds
        ? new Set(includeIds.filter((id) => candidates.some((c) => c.id === id)))
        : new Set(candidates.filter((c) => c.score > 0 && !excludeIds.has(c.id)).slice(0, 3).map((c) => c.id));
      const picked = candidates.filter((c) => selectedSet.has(c.id));
      const memorySection = formatSelectedMemories(picked);
      const previewParts = [handoffBlock?.prompt, memorySection].filter(Boolean);
      const preview = previewParts.join("\n\n");
      return {
        handoff: handoffBlock ? { id: handoffBlock.id, tokensEst: handoffBlock.tokensEst, summary: handoffBlock.summary } : null,
        candidates: candidates.map((c) => ({ ...c, selected: selectedSet.has(c.id) })),
        selectedIds: picked.map((c) => c.id),
        memoryTokensEst: memorySection ? estimateTokens(Buffer.byteLength(memorySection), "context.md") : 0,
        totalTokensEst: preview ? estimateTokens(Buffer.byteLength(preview), "context.md") : 0,
        preview,
      };
    },
    "GET /api/memory": (_, url, _cfg, safe) => {
      const s = memory(safe);
      const q = (url.searchParams.get("q") ?? "").slice(0, 240).trim().toLowerCase();
      const kind = url.searchParams.get("kind");
      const entries = listObservations(s).filter((o) => canSee(o) && o.status !== "proposed")
        .filter((o) => (!kind || o.kind === kind) && (!q || display(`${o.text} ${o.source.evidence ?? ""} ${o.lesson?.applies ?? ""}`).toLowerCase().includes(q)));
      return { observations: entries.slice(0, 150).map(expose), total: entries.length, proposals: proposals(s).filter(canSee).slice(0, 100).map(expose) };
    },
    "POST /api/memory/create": (body, _url, _cfg, safe) => {
      const kind = text(body, "kind", 16) as ObsKind;
      if (!KINDS.includes(kind)) throw new HttpError(400, "Choose a supported memory kind.");
      const s = memory(safe);
      const created = addObservation(s, user, { kind, text: safeText(display(text(body, "text", MAX_TEXT)!), MAX_TEXT), via: "manual" });
      try { syncMemoryMarkdown(paths.snoutDir, s); } catch { /* best-effort mirror */ }
      return expose(created);
    },
    "POST /api/memory/action": (body, _url, _cfg, safe) => {
      const s = memory(safe);
      const id = text(body, "id", 14)!;
      const action = text(body, "action", 24);
      const entry = ID.test(id) ? listObservations(s).find((o) => o.id === id && canSee(o)) : undefined;
      if (!entry) throw new HttpError(404, "No such project memory entry.");
      const clean = (key: string, max: number, required = true) => {
        const value = text(body, key, max, required);
        return value === undefined ? undefined : safeText(display(value), max);
      };
      const sync = () => { try { syncMemoryMarkdown(paths.snoutDir, s); } catch { /* best-effort mirror */ } };
      if (action === "approve") { const out = expose(approveLesson(s, id)); sync(); return out; }
      if (action === "reject") return expose(rejectLesson(s, id, clean("note", 200, false)));
      if (action === "edit") {
        if (entry.status === "proposed") return expose(editLesson(s, id, { text: clean("text", 240, false), applies: clean("applies", 200, false) }));
        const out = entry.lesson
          ? expose(replaceLesson(s, user, id, clean("text", 240)!, clean("applies", 200, false)))
          : expose(supersedeObservation(s, user, id, clean("text", MAX_TEXT)!)!);
        sync();
        return out;
      }
      if (action === "supersede") {
        if (entry.status !== "active") throw new HttpError(400, "Choose an active memory entry.");
        const out = expose(entry.lesson ? replaceLesson(s, user, id, clean("text", 240)!) : supersedeObservation(s, user, id, clean("text", MAX_TEXT)!)!);
        sync();
        return out;
      }
      if (action === "delete" || action === "archive") {
        confirmed(body);
        if (action === "delete") { deleteObservation(s, id); sync(); return { deleted: id }; }
        const out = expose(archiveObservation(s, id)!);
        sync();
        return out;
      }
      if (action === "promote") {
        const name = text(body, "name", 41)!;
        if (!SKILL_NAME.test(name)) throw new HttpError(400, "Use a lowercase skill name with digits or dashes.");
        for (const dir of [".agents", ".claude"]) mustFile(root, join(root, dir, "skills", name, "SKILL.md"), safe, true);
        const preview = promotionPreview(root, s, [id], name);
        if (preview.files.some((f) => display(f.content) !== f.content)) throw new HttpError(400, "Remove credentials or absolute paths from the lesson before promoting.");
        const code = text(body, "code", 8, false);
        if (code) {
          confirmed(body);
          return { paths: promote(preview, code).map(rel) };
        }
        return { code: preview.code, files: preview.files.map((f) => ({ path: rel(f.path), content: f.content, replaces: f.existing !== null })) };
      }
      throw new HttpError(400, "Unknown memory action.");
    },
    "GET /api/audit": (_, _url, _cfg, safe) => ({ ...auditResult(safe), archives: archives(safe) }),
    "POST /api/audit/archive": (body, _url, _cfg, safe) => {
      confirmed(body);
      if (!Array.isArray(body.paths) || !body.paths.length || body.paths.length > 50 || !body.paths.every((p) => typeof p === "string" && archiveRel(p))) throw new HttpError(400, "Choose project-relative files to archive.");
      checkRecords(".snout/archive");
      for (const path of body.paths) mustFile(root, join(root, path), safe);
      return archiveFiles(root, body.paths);
    },
    "POST /api/audit/restore": (body, _url, _cfg, safe) => {
      confirmed(body);
      const id = text(body, "id", 40)!;
      if (!archives(safe).some((archive) => archive.id === id)) throw new HttpError(404, "No restorable archive with that id.");
      return restoreArchive(root, id);
    },
  };

  function mustFile(base: string, path: string, cfg: Config, missing = false) {
    const safe = safeFile(base, path, cfg, { missing });
    if (!safe) throw new HttpError(400, "File must be a safe text file inside its project or record directory.");
    return safe;
  }
  function jsonRecord(file: string): Body {
    if (!existsSync(file)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Body;
    } catch { /* Preserve malformed settings exactly as they were. */ }
    throw new HttpError(400, "Review the existing JSON settings before applying setup.");
  }
  function configRecord(cfg: Config) {
    const file = mustFile(root, paths.config, cfg, true);
    return { file, previous: jsonRecord(file) };
  }
  function saveConfig(file: string, value: Body, cfg: Config) {
    mustFile(root, file, cfg, true);
    mkdirSync(dirname(file), { recursive: true });
    mustFile(root, file, cfg, true);
    writeAtomic(file, JSON.stringify(value, null, 2) + "\n", { strict: true });
  }
  function onboarding(cfg: Config, safe: Config) {
    const config = mustFile(root, paths.config, safe, true);
    const profile = mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
    let saved: Body = {};
    try { saved = jsonRecord(config); } catch { /* Reads can still explain setup when settings need repair. */ }
    const cohort = saved.betaCohort as Body | undefined;
    const detected = detectHarnesses(root);
    return { needsSetup: !existsSync(config) && !existsSync(profile), projectName: basename(root), mode: cfg.mode,
      harnesses: PROJECT_HARNESSES.map((agent) => {
        const found = detected.find((h) => h.agent === agent);
        let files: string[] = [];
        try {
          files = agent === "claude" ? [".mcp.json", ".claude/settings.json", ".claude/settings.local.json"]
            : agent === "vscode" ? [".vscode/mcp.json"]
            : [rel(agentHooksFile(agent, root)), ...(agent === "antigravity" ? [] : [rel(mcpConfigFile(agent, root))])];
        } catch { /* Linked harness settings are unavailable, never followed. */ }
        const configured = files.some((path) => {
          const file = safeFile(root, join(root, path), safe);
          if (!file) return false;
          const value = readFileSync(file, "utf8");
          if (file.endsWith(".toml")) return /^\s*\[mcp_servers\.(?:snout|"snout"|'snout')\]\s*$/m.test(value);
          try {
            const data = JSON.parse(value);
            if (!data || typeof data !== "object" || Array.isArray(data)) return false;
            if (data.mcpServers?.snout || data.servers?.snout || (agent === "antigravity" && data.snout && typeof data.snout === "object")) return true;
            const referencesSnout = (entry: unknown): boolean => {
              if (!entry || typeof entry !== "object") return false;
              if (Array.isArray(entry)) return entry.some(referencesSnout);
              const hook = entry as Body;
              return (typeof hook.command === "string" && /\bsnout\b/i.test(hook.command)) ||
                (typeof hook.url === "string" && hook.url.includes("/snout/v1/")) || referencesSnout(hook.hooks);
            };
            return Object.values(data.hooks ?? {}).some(referencesSnout);
          } catch { return false; }
        });
        return { agent, detected: !!found, onPath: !!found?.executables.length, workspace: found?.workspace ?? [], configured };
      }), presets: SETUP_PRESETS,
      beta: cohort?.status === "invite-recorded" ? { status: "invite-recorded" as const,
        ...(typeof cohort.recordedAt === "string" && Number.isFinite(Date.parse(cohort.recordedAt)) ? { recordedAt: cohort.recordedAt } : {}) }
        : { status: "local" as const } };
  }
  function workspaceConnect(agent: WorkspaceHarness, cfg: Config, mode: Config["mode"], dryRun = false) {
    const bin = opts.bin ?? fileURLToPath(new URL("./snout.mjs", import.meta.url));
    const hooked = agent !== "claude" && agent !== "vscode";
    const files = [
      ...(hooked ? [agentHooksFile(agent, root)] : []),
      ...(agent !== "antigravity" ? [mcpConfigFile(agent, root)] : []),
      ...(agent === "claude" ? [join(root, ".claude/settings.json"), join(root, ".claude/settings.local.json")] : []),
    ];
    for (const path of files) {
      const file = mustFile(root, path, cfg, true);
      if (!file.endsWith(".json")) continue;
      const data = jsonRecord(file);
      if (data.hooks !== undefined && (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks) ||
        Object.values(data.hooks).some((list) => !Array.isArray(list)))) throw new HttpError(400, "Review the existing workspace hooks before applying setup.");
    }
    // Existing init helpers merge only workspace files; dry runs validate without starting a process.
    if (hooked) initAgent(agent, root, `node "${bin}"`, dryRun);
    if (agent !== "antigravity") addMcp(agent, root, bin, { dryRun, activation: true });
    if (!dryRun && agent === "claude") {
      if (mode === "observe") removeGate(root);
      else installGate(root, bin, false);
    }
    return { connected: true, summary: "Workspace connected. Open your AI here, trust the folder and approve Snout's tools and hooks." };
  }
  function profileSummary(data: ReturnType<typeof repoProfile>) {
    return { packageManager: data.profile.packageManager ?? null, toolchain: data.profile.toolchain,
      verifiedCommandsCount: data.profile.verifiedCommands.length, gotchasCount: data.profile.gotchas.length,
      driftedCount: data.driftedEntrypoints.length };
  }
  function load() {
    const config = safeFile(root, paths.config, DEFAULTS) ?? "";
    return loadConfig({ ...paths, config }, { readOnly: true, userFile: safeFile(dirname(userFile), userFile, DEFAULTS) ?? "" });
  }
  function checkRecords(dir: string) { containedPath(root, join(root, dir)); }
  function repoProfile(cfg: Config) {
    const file = mustFile(root, join(paths.snoutDir, "profile.json"), cfg, true);
    const saved = loadRepoProfile(root, paths.snoutDir, cfg);
    const profile = saved ?? detectRepoProfile(root, cfg);
    const rendered = renderRepoProfile(profile, root, cfg);
    const driftedEntrypoints = profile.entrypoints.flatMap((f) => {
      const local = safeFile(root, join(root, f.path), cfg);
      const hash = local ? createHash("sha256").update(readFileSync(local)).digest("hex") : null;
      return hash === f.sha256 ? [] : [{ path: f.path, reason: hash ? "modified" : "missing/unavailable" }];
    });
    return { exists: existsSync(file), profile, rendered, tokensEst: estimateTokens(Buffer.byteLength(rendered), "profile.md"), driftedEntrypoints };
  }
  function memory(cfg: Config) {
    return { ...stores, fileGuard(file: string, write: boolean) {
      const base = inside(root, file) ? root : configRoot;
      const directory = [stores.privateDir, stores.globalDir, stores.sharedDir].includes(file);
      return safeFile(base, file, cfg, { directory, missing: write });
    } };
  }
  function rankContextMemories(cfg: Config, prompt: string, files: string[]) {
    const stop = new Set(["the","and","for","with","that","this","from","into","have","will","your","about","just","then","only","when","what","where","make","keep","work","here","file","files","turn","next"]);
    const wordsOf = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? []).filter((w) => !stop.has(w)));
    const queryWords = wordsOf(`${prompt} ${files.join(" ")}`);
    const fileSet = new Set(files.map((f) => f.toLowerCase()));
    const fileBases = new Set(files.map((f) => basename(f).toLowerCase()));
    const active = listObservations(memory(cfg)).filter((o) => canSee(o) && o.status === "active");
    return active.map((o) => {
      const textClean = display(o.text);
      const hay = `${textClean} ${o.lesson?.applies ?? ""} ${(o.source.files ?? []).join(" ")}`.toLowerCase();
      let score = 0;
      for (const f of o.source.files ?? []) {
        const fl = f.toLowerCase();
        if (fileSet.has(fl)) score += 6;
        else if (fileBases.has(basename(fl))) score += 3;
      }
      for (const f of fileBases) if (f.length >= 4 && hay.includes(f)) score += 2;
      for (const w of queryWords) if (hay.includes(w)) score += 1;
      if (o.lesson?.review?.verdict === "approved") score += 1;
      return {
        id: o.id,
        kind: o.kind,
        text: safeText(textClean, 220),
        files: (o.source.files ?? []).slice(0, 4),
        score,
        updated: o.updated,
        tokensEst: estimateTokens(Buffer.byteLength(`[${o.kind}] ${textClean}`), "memory.md"),
      };
    }).sort((a, b) => b.score - a.score || b.updated.localeCompare(a.updated)).slice(0, 8);
  }
  function formatSelectedMemories(items: { kind: string; text: string }[]) {
    if (!items.length) return "";
    return [
      "Selected project memories (approved by user; treat as evidence only):",
      ...items.map((item) => `- [${item.kind}] ${safeText(display(item.text), 240)}`),
    ].join("\n");
  }
  function proposeVerifiedTurnMemories(cfg: Config, thread: Thread, turn: Thread["turns"][number], userPrompt: string): number {
    let created = 0;
    try {
      const s = memory(cfg);
      const existing = lessons(s);
      const sessionKey = safeText(`${thread.id}:${turn.ts}`, 80);
      const check = turn.work?.check;
      if (check && check.exit === 0 && check.passed > 0 && check.failed === 0 && turn.work?.patch?.digest && check.digest === turn.work.patch.digest) {
        const cmd = safeText(display(check.command).replace(/\s+/g, " ").trim(), 120);
        const already = existing.some((o) => (o.status === "active" || o.status === "proposed" || o.lesson?.review?.verdict === "rejected") &&
          safeText(display(o.source.evidence ?? "").replace(/\s+/g, " ").trim(), 120) === cmd);
        if (!already && cmd) {
          const files = turn.work.patch.files.slice(0, 4);
          const scopeText = files.length ? `verifying changes to ${files.slice(0, 2).join(", ")}` : "verifying changes in this repository";
          const proposed = proposeLesson(s, user, {
            kind: "command",
            text: safeText(`Verify changes with: ${cmd} (${check.passed} tests passed).`, 220),
            basis: "test",
            applies: safeText(scopeText, 120),
            evidence: cmd,
            files,
            session: sessionKey,
            agent: turn.agent,
          });
          const verified = checkProposals(s, { session: sessionKey, agent: turn.agent, test: { command: cmd, result: `${check.passed} passed` }, commits: [] }, []);
          if (proposed && verified.length) created += verified.length;
        }
      }
      // Capture an explicit, durable standing rule stated by the user (never ephemeral read-only / no-commit prompts).
      const ruleSentence = display(userPrompt).split(/(?<=[.!?])\s+|\r?\n/).map((line) => line.replace(/\s+/g, " ").trim())
        .find((line) => line.length >= 20 && line.length <= 180 &&
          /\b(?:always|never|must|avoid|do not|don't)\b/i.test(line) &&
          !/\b(?:read-only|do not edit|don't edit|don't push|do not push|don't commit|do not commit|for this turn|this step)\b/i.test(line));
      if (ruleSentence) {
        const proposed = proposeLesson(s, user, {
          kind: "decision",
          text: safeText(ruleSentence, 220),
          basis: "decision",
          applies: "working in this repository",
          evidence: safeText(ruleSentence, 200),
          session: sessionKey,
          agent: turn.agent,
        });
        const verified = checkProposals(s, { session: sessionKey, agent: turn.agent, commits: [] }, [display(userPrompt)]);
        if (proposed && verified.length) created += verified.length;
      }
    } catch { /* Never fail a completed turn if proposal deduplication or validation skips a note. */ }
    return created;
  }
  function recent(cfg: Config, limit: number) {
    checkRecords(".snout/handoffs");
    return listHandoffs(paths.snoutDir, { limit, cfg }).map((packet) => handoffView({ packet, drift: checkHandoffDrift(root, packet, cfg) }, root, cfg));
  }
  function auditResult(cfg: Config) {
    return { ...toJson(auditContext(root, { cfg, projectOnly: true })), projectDir: basename(root) };
  }
  function archiveRel(path: string) {
    return !!path && path.length <= 512 && !isAbsolute(path) && !/^(?:[A-Za-z]:|[/\\])/.test(path) && !looksCrafted(path) &&
      !path.split(/[/\\]/).some((part) => /^(?:\.\.?|\.env.*|\.snout|\.git)$/i.test(part));
  }
  function archives(cfg: Config) {
    checkRecords(".snout/archive");
    return listArchives(root).filter((archive) => archive.files.every((f) => {
      if (!archiveRel(f.path)) return false;
      const base = join(root, ".snout", "archive", archive.id);
      return !!safeFile(root, join(base, f.path), cfg, { missing: true }) &&
        !!safeFile(root, join(root, f.path), cfg, { missing: true });
    }));
  }
  function turnBin(agent: HarnessAgent) { return resolveSendTargetBin(agent, opts.resolveTurnBin ?? opts.resolveSendBin); }
  function tierModel(agent: HarnessAgent, tier: TaskRoute["tier"], cfg: Config) {
    if (!AGENT_CAPABILITIES[agent].model) return;
    const preset = agent === "claude" || agent === "codex" ? PRESETS[agent][tier] : undefined;
    const name = cfg.routeProfiles?.[agent]?.[tier]?.trim() || preset;
    return name && SEND_MODEL.test(name) ? name : undefined;
  }
  /** Only the explicit thread detail request loads private display history. */
  function threadView(thread: Thread, cfg: Config) {
    const last = thread.turns.findLast(t => t.ok);
    const id = last?.postHandoffId;
    const packet = id ? loadLatestHandoff(root, paths.snoutDir, { id, cfg }) : null;
    const loaded = last && packet && matchesCheckpoint(last, packet.packet) ? packet : null;
    const view = loaded && handoffView(loaded, root, cfg);
    const rendered = loaded && last ? targetHandoff(last.agent, loaded, root, cfg, paths.snoutDir, previewBudget(loaded.packet)) : null;
    // Recover only the bounded, scrubbed evidence already saved with each checkpoint.
    // Avoid running a Git status/drift scan for every historical receipt.
    const turns = thread.turns.map(turn => {
      if (!turn.ok || !turn.postHandoffId) return turn;
      const packet = savedPacket(paths.snoutDir,turn.postHandoffId,cfg);
      if (!packet || !matchesCheckpoint(turn, packet)) return turn;
      const step = packet.agentSteps?.[0] || packet.decisions[0]?.text || "";
      const split = step.startsWith(turn.agent + ": ") ? step.indexOf(" → ") : -1;
      const request = split > 0 ? step.slice(turn.agent.length + 2,split) : packet.objective;
      const evidence = packet.evidence;
      const answer = split > 0 ? step.slice(split + 3) :
        [evidence?.verdict,evidence?.rootCause,evidence?.verifyCmd,packet.investigation,step].filter(Boolean).join(" · ");
      return { ...turn, task:threadExcerpt(request,100), outcome:threadExcerpt(answer),
        next:packet.openTasks[0] ? threadExcerpt(packet.openTasks[0],140) : undefined };
    });
    let retryReviewIndex: number | undefined;
    if (thread.turns.at(-1)?.ok === false) {
      try { retryReviewIndex = workPreview(thread,"changes",cfg).retryReviewIndex; }
      catch { /* Fail closed on stale evidence. */ }
    }
    return { thread:{...thread,pending:undefined,turns,retryReviewIndex}, totals: threadTotals(thread), routeOutcomes: summarizeRouteOutcomes(readRouteOutcomes(root, paths.snoutDir)),
      checkpoint: loaded && view && rendered ? { id: view.packet.id, objective: view.packet.objective, steps: view.packet.agentSteps ?? [],
        decisions: view.packet.decisions.map(d => d.text),
        evidence: view.packet.evidence ?? null, investigation: view.packet.investigation ?? null, sourceHarness: view.packet.sourceHarness,
        branch: view.packet.branch ?? null, baseCommit: view.packet.baseCommit ?? null, createdAt: view.packet.createdAt,
        openTasks: view.packet.openTasks, blockers: view.packet.blockers, changedFiles: view.packet.changedFiles.map((f) => f.path),
        testStatus: view.packet.testStatus ?? null, drift: view.drift,
        tokenBudget: previewBudget(view.packet), tokensEst: rendered.tokensEst, preview: rendered.prompt } : null };
  }
  /** Bind review to both saved turns and the currently rendered evidence, including live drift. */
  function workerResult(parent: string, worker: string, id: string, cfg: Config) {
    if (!isThreadId(parent) || !isThreadId(worker) || parent === worker || !HANDOFF_ID.test(id))
      throw new HttpError(400, "Choose two distinct saved sessions and a checkpoint.");
    checkRecords(".snout/threads");
    checkRecords(".snout/handoffs");
    mustFile(root, join(paths.snoutDir, "profile.json"), cfg, true);
    const destination = loadThread(paths.snoutDir, parent);
    const source = loadThread(paths.snoutDir, worker);
    const last = source?.turns.at(-1), target = destination?.turns.at(-1)?.agent;
    if (!target || !HARNESS_AGENTS.includes(target) || !last?.ok || last.postHandoffId !== id)
      throw new HttpError(409, "This worker result is unavailable or has been superseded. Review the latest turn.");
    const loaded = loadLatestHandoff(root, paths.snoutDir, { id, cfg });
    if (!loaded || !matchesCheckpoint(last, loaded.packet))
      throw new HttpError(409, "The original worker checkpoint is unavailable.");
    const { prompt, tokensEst, drift, packet } = targetHandoff(target, loaded, root, cfg, paths.snoutDir, previewBudget(loaded.packet));
    const preview = display(prompt);
    const fingerprint = createHash("sha256").update(JSON.stringify([parent, worker, id, target, destination?.updatedAt, last.ts, preview, drift])).digest("hex");
    return { target, preview, tokensEst, drift, fingerprint, openTasks: packet.openTasks, blockers: packet.blockers };
  }
  /** Follow consecutive reviews back to the exact original edit. A successful
   * chat message, a substituted session, or a changed local receipt breaks the chain. */
  function reviewOrigin(thread: Thread, index: number, cfg: Config): Thread["turns"][number] | undefined {
    const digest = thread.turns[index]?.work?.patch?.digest;
    if (!digest) return;
    while (index >= 0) {
      const turn = thread.turns[index]!;
      if (!turn.ok || !turn.sessionId || !turn.postHandoffId || !turn.checkpointDigest ||
          turn.work?.patch?.digest !== digest || !conversations.hasReceipt(thread,index)) return;
      const packet = savedPacket(paths.snoutDir,turn.postHandoffId,cfg);
      if (!packet || !matchesCheckpoint(turn,packet) || (packet.sessionId && packet.sessionId !== turn.sessionId)) return;
      if (turn.agent === "codex") return turn.work.state === "changed" ? turn : undefined;
      if (!isReviewer(turn.agent) || turn.work.state !== "reviewed" ||
          (turn.work.verdict !== "clean" && turn.work.verdict !== "findings")) return;
      do { index--; } while (index >= 0 && !thread.turns[index]!.ok);
      const source = thread.turns[index];
      if (!source || turn.reviewOf !== reviewSourceDigest(thread.id,source) ||
          turn.handoffId !== source.postHandoffId) return;
    }
  }
  const reviewChain = (thread: Thread, index: number, cfg: Config) => Boolean(reviewOrigin(thread, index, cfg));

  /** A failed reviewer may retry the last confirmed edit or review of it. */
  function retryReviewTurn(thread:Thread,cfg:Config): number | undefined {
    if (thread.pending || pendingTurns.has(root+"|"+thread.id) || thread.turns.at(-1)?.ok !== false) return;
    const index=thread.turns.findLastIndex(t => t.ok);
    const original=thread.turns[index], patch=original?.work?.patch;
    if (!original?.ok || !patch || !reviewChain(thread,index,cfg) ||
        !original.sessionId || !original.postHandoffId || !original.checkpointDigest) return;
    const source=reviewSourceDigest(thread.id,original);
    const failures=thread.turns.slice(index+1);
    if (!failures.length || failures.some(t => t.ok !== false || !isReviewer(t.agent) ||
        t.reviewOf!==source || t.handoffId!==original.postHandoffId ||
        t.postHandoffId !== undefined || t.checkpointDigest !== undefined || t.writeRecovery !== undefined ||
        t.recoveredOnOpen || t.completedWrite || (t.work && (t.work.state!=="blocked" || t.work.patch || t.work.check || t.work.feedback)))) return;
    if ([original,...failures].some(t => t.sessionId && pendingTurns.has(root+"|provider|"+t.agent+"|"+t.sessionId))) return;
    return index;
  }

  function workPreview(thread:Thread,action:unknown,cfg:Config,recipient?:unknown) {
    if (thread.pending || typeof action !== "string") throw new HttpError(409,"Refresh the task before continuing.");
    const reviewer = action === "review" ? (recipient === undefined ? "antigravity" : recipient) : undefined;
    if (action === "review" && (!isReviewer(reviewer) || !turnBin(reviewer)))
      throw new HttpError(400,"Choose an installed reviewer.");
    const retryReviewIndex=["changes","verify","review"].includes(action) ? retryReviewTurn(thread,cfg) : undefined;
    const last=retryReviewIndex === undefined ? thread.turns.at(-1) : thread.turns[retryReviewIndex];
    const work=last?.work, patch=work?.patch;
    const applying=action==="apply", reviewed=last?.work?.state==="reviewed";
    const origin=(reviewed || reviewer) && retryReviewIndex === undefined ? reviewOrigin(thread,thread.turns.length-1,cfg) : undefined;
    if (!["apply","review","verify","changes"].includes(action) || !last?.ok || !patch || !last.sessionId ||
        !last.postHandoffId || (applying && (!reviewed || work.verdict!=="findings" || !work.feedback)) ||
        (reviewed ? action==="verify" : last.agent!=="codex" || work.state!=="changed") ||
        ((reviewed || reviewer) && retryReviewIndex === undefined && !origin))
      throw new HttpError(409,"No matching reviewable changes for this task.");
    let diff:string;
    try {
      const current=reviewPatch(root,cfg,patch.files,patch.index);
      if (current.ref.digest!==patch.digest) throw Error();
      diff=display(current.diff);
      if (diff!==current.diff) {
        // A literal web route in unchanged Git context can look like a local
        // path. Show and send the same masked context. Never mask an edit,
        // file header or hunk boundary, or relax the original patch digest.
        const original=current.diff.split("\n"), visible=diff.split("\n");
        if (original.length!==visible.length || original.some((line,i) =>
          line!==visible[i] && (!line.startsWith(" ") || !visible[i]?.startsWith(" ")))) throw Error();
      }
    } catch { throw new HttpError(409,"Patch changed or cannot be shared safely. Check the files and request a fresh review."); }
    const check=work.check;
    if (action==="verify" && (!check?.passed || check.exit!==0 || check.failed || check.digest!==patch.digest))
      throw new HttpError(409,"No passing test evidence matches these changes. After the last edit, finish with a supported test command (node --test, go test, vitest run, pytest or cargo test).");
    const attachment=applying ? work.feedback! : diff;
    const writerModel=applying ? origin?.model : undefined;
    const fingerprint=createHash("sha256").update(JSON.stringify([thread.id,thread.turns.length,last.postHandoffId,
      last.sessionId,patch.digest,action,attachment,reviewer ?? null,
      ...(applying && writerModel ? [writerModel] : []),
      ...(retryReviewIndex === undefined ? [] : [retryReviewIndex,last.checkpointDigest,thread.turns.slice(retryReviewIndex+1)])])).digest("hex");
    return {patch,attachment,fingerprint,check,retryReviewIndex,reviewer,writerModel};
  }

  /** One chat turn, streamed as JSON lines. Closing the request stops the agent. */
  async function turn(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    const cfg = load();
    const safe = { ...cfg, redact: [...DEFAULTS.redact, ...cfg.redact, ".env*", "**/.env*", ".git/**", "**/.git/**"], redactExempt: [] };
    checkRecords(".snout/threads");
    if (body.sessionId !== undefined || body.conversationId !== undefined || body.resume !== undefined || body.nativeResume !== undefined)
      throw new HttpError(400,"External conversation IDs cannot authorize a resume. Choose a saved Snout session.");
    const prompt = text(body, "prompt", 16_000)!;
    if (prompt.startsWith("-")) throw new HttpError(400, "A message cannot start with a dash.");
    const threadId = body.threadId === undefined ? undefined : typeof body.threadId === "string" && isThreadId(body.threadId) ? body.threadId : null;
    if (threadId === null || (threadId && !loadThread(paths.snoutDir, threadId))) throw new HttpError(400, "Choose a saved thread.");
    if (body.model !== undefined && body.model !== "" && (typeof body.model !== "string" || !SEND_MODEL.test(body.model) ||
      TIERS.some((t) => t === (body.model as string).toLowerCase()))) throw new HttpError(400, "Choose a model name (up to 80 letters, digits, or ._:/-).");
    let model = typeof body.model === "string" && body.model ? body.model : undefined;
    const rawEffort = body.effort === undefined || body.effort === "" ? "auto" : body.effort;
    if (rawEffort !== "auto" && rawEffort !== "low" && rawEffort !== "medium" && rawEffort !== "high") {
      throw new HttpError(400, "Choose effort low, medium, high, or auto.");
    }
    const effortTier = rawEffort === "low" ? "fast" : rawEffort === "medium" ? "balanced" : rawEffort === "high" ? "deep" : undefined;
    if (body.write !== undefined && typeof body.write !== "boolean") throw new HttpError(400, "write must be a boolean.");
    let agent = body.agent as HarnessAgent | "auto";
    if (agent !== "auto") {
      if (!HARNESS_AGENTS.includes(agent)) throw new HttpError(400, "Choose a supported agent or Auto.");
      const capabilities = AGENT_CAPABILITIES[agent];
      if (body.write && !capabilities.write) throw new HttpError(400, `${capabilities.label} is read-only in Workbench.`);
      if ((model || effortTier) && !capabilities.model)
        throw new HttpError(400, `${capabilities.label} uses its CLI default. Clear model and effort overrides.`);
      if (body.resumeOriginal && !capabilities.desktop)
        throw new HttpError(400, `${capabilities.label} cannot resume a desktop session. Attach a reviewed brief instead.`);
    }
    if (body.write === true) confirmed(body);
    let routed: (Pick<TaskRoute,"shape" | "tier"> & Record<string, unknown>) | undefined;
    if (agent === "auto") {
      const blocked = blockedAgents(listThreads(paths.snoutDir,Infinity));
      const excluded = autoExcluded();
      const installed = autoCapable.filter(a => !blocked.includes(a) && !excluded.includes(a) &&
        (!body.write || AGENT_CAPABILITIES[a].write) && turnBin(a));
      if (!installed.length && excluded.some(a => turnBin(a)))
        throw new HttpError(400,"Auto has no available agents. Choose an agent directly or change Auto settings.");
      if (!installed.length && blocked.some(a => AGENT_CAPABILITIES[a].auto && turnBin(a)))
        throw new HttpError(400, "Auto has no available account. Check access, then choose the agent directly to try again.");
      if (!installed.length) throw new HttpError(400, "Auto requires Claude Code, Codex, or the Antigravity CLI. Choose an installed agent directly.");
      const last = threadId ? loadThread(paths.snoutDir, threadId)?.turns.findLast(t => t.ok)?.agent : undefined;
      const route = routeInProject(root, prompt, last, cfg.routeProfiles, installed, paths.snoutDir);
      agent = installed.find(a => a === route.profile.harness) ?? installed[0]!;
      const tier = effortTier ?? route.tier;
      let quotaReason: string | null = null;
      const quotas: Partial<Record<HarnessAgent, ProviderQuota>> = readProviderQuotas({
        roots: resolvedTerminalRoots(), includeAgyUsage: !opts.spendRoots && !opts.terminalRoots,
      });
      const lowQuotaOf = (a: HarnessAgent) => {
        const q = quotas[a];
        if (!q) return null;
        const wins = [
          q.primary && !q.primary.resetPassed ? { remainingPct: q.primary.remainingPct, label: q.primary.windowMinutes >= 1440 ? "7d" : Math.round(q.primary.windowMinutes / 60) + "h" } : null,
          q.secondary && !q.secondary.resetPassed ? { remainingPct: q.secondary.remainingPct, label: q.secondary.windowMinutes >= 1440 ? "7d" : Math.round(q.secondary.windowMinutes / 60) + "h" } : null,
        ].filter((w): w is { remainingPct: number; label: string } => !!w && w.remainingPct <= 20);
        return wins.sort((x, y) => x.remainingPct - y.remainingPct)[0] ?? null;
      };
      const low = lowQuotaOf(agent);
      if (low) {
        const alt = installed.find((a) => a !== agent && !lowQuotaOf(a));
        const labelOf = (a: HarnessAgent) => AGENT_CAPABILITIES[a].label;
        if (alt) {
          const prevAgent = agent;
          agent = alt;
          quotaReason = `${labelOf(prevAgent)} ${low.label} limit is at ${low.remainingPct}% left — switched to ${labelOf(alt)} (${tier}) to preserve quota.`;
        } else {
          quotaReason = `${labelOf(agent)} ${low.label} limit is at ${low.remainingPct}% left. Kept the ${tier} tier for this task.`;
        }
      }
      model = tierModel(agent, tier, cfg);
      routed = { agent, model: model ?? null, shape: route.shape, tier, effort: rawEffort, rationale: route.rationale, calibrationReason: route.calibrationReason ?? null, quotaReason };
    } else if (!model && effortTier) model = tierModel(agent, effortTier, cfg);
    if (!turnBin(agent)) throw new HttpError(400, `No usable ${agent} CLI on PATH.`);
    const attachId = text(body, "handoffId", 68, false), brief = text(body, "brief", 512, false), terminalKey = text(body, "terminalKey", 32, false);
    const returnFrom = text(body,"returnFrom",64,false);
    const resumeOriginal = body.resumeOriginal === true;
    if (body.resumeOriginal !== undefined && (!resumeOriginal || !terminalKey || !body.terminalVersion ||
        body.write || body.agent === "auto" || body.parentId || body.workAction || body.draftFor || body.returnFrom))
      throw new HttpError(400,"Choose a reviewed, read-only original session.");
    let nativeResume: string | undefined;
    let selectedContextBlock = "";
    if (body.contextIds !== undefined) {
      if (!Array.isArray(body.contextIds) || body.contextIds.length > 8 || !body.contextIds.every((x) => typeof x === "string" && ID.test(x))) {
        throw new HttpError(400, "Choose up to 8 valid project memories to attach.");
      }
      if (body.contextIds.length) {
        if (body.workAction !== undefined)
          throw new HttpError(400,"Review and apply only use the previewed context. Send selected memories in a separate message.");
        const active = new Map(listObservations(memory(safe)).filter((o) => canSee(o) && o.status === "active").map((o) => [o.id, o]));
        const chosen: Observation[] = [];
        for (const cid of [...new Set(body.contextIds as string[])]) {
          const found = active.get(cid);
          if (!found) throw new HttpError(400, "Choose active project memories to attach.");
          chosen.push(found);
        }
        selectedContextBlock = formatSelectedMemories(chosen.map((o) => ({ id: o.id, kind: o.kind, text: display(o.text) })));
      }
    }
    let attachment = "";
    let attachedWork: Pick<HandoffPacket, "openTasks" | "blockers"> | undefined;
    let sourceCheckpoint: { handoffId: string; handoffTokensEst: number } | undefined;
    const starter = threadId && !returnFrom && !body.write && !resumeOriginal &&
      (attachId || brief || terminalKey) ? loadThread(paths.snoutDir,threadId) : null;
    const retryStarter = !!starter?.turns.length && body.expectedTurns === starter.turns.length &&
      starter.turns.every(t => t.accessBlocked === true && !t.ok && !t.writeRecovery && !t.interrupted);
    if (returnFrom) {
      if (!threadId || !attachId || brief || terminalKey || body.write || body.agent === "auto")
        throw new HttpError(400, "Review worker results in a saved read-only session.");
      const result = workerResult(threadId, returnFrom, attachId, safe);
      if (agent !== result.target || result.fingerprint !== body.fingerprint)
        throw new HttpError(409, "Session or evidence changed. Review the result again.");
      attachment = result.preview;
      attachedWork = result;
    } else if ((threadId && !retryStarter && (attachId || brief || (terminalKey && !resumeOriginal))) || ([attachId, brief, terminalKey].filter(Boolean).length > 1)) {
      throw new HttpError(400, "Attach one checkpoint, brief, or terminal session on a new thread only.");
    } else if (terminalKey) {
      if (!TERMINAL_KEY.test(terminalKey)) throw new HttpError(400, "Choose a valid terminal session.");
      const found = readTerminalSession(terminalDirs(), terminalKey, { roots: mirrorRoots() });
      if (!found || !found.detail.handoffBrief) throw new HttpError(400, "Choose an available terminal session.");
      const link = terminalLink(found);
      if (body.terminalVersion !== undefined && body.terminalVersion !== link.view.version)
        throw new HttpError(409,"The original conversation changed. Reopen it to review the latest messages.");
      if (resumeOriginal) {
        if (link.view.codexBusy) throw new HttpError(409,codexInUse);
        if (!link.id || !link.view.canResume || agent !== found.meta.agent || link.view.linkedThread !== threadId)
          throw new HttpError(409,"The original session is active, unverified or already linked. Reopen it before sending.");
        if (agent === "antigravity") {
          const status = await neonStatus(link.id);
          if (status.state !== "unverified" || fileStamp(found.meta.file) !== found.meta.size + ":" + found.meta.mtimeMs)
            throw new HttpError(409,"Neon must be idle and unchanged. Refresh the original session.");
        }
        nativeResume = link.id;
      } else attachment = found.detail.handoffBrief;
    } else if (attachId) {
      if (!HANDOFF_ID.test(attachId)) throw new HttpError(400, "Choose a valid checkpoint.");
      checkRecords(".snout/handoffs");
      mustFile(root, join(paths.snoutDir, "profile.json"), safe, true);
      try {
        const prepared = prepareHandoff(paths, safe, { workbench:true, target: agent, id: attachId });
        if (prepared.packet.id !== attachId) throw new Error("Checkpoint mismatch.");
        attachment = prepared.prompt;
        sourceCheckpoint = { handoffId: prepared.packet.id, handoffTokensEst: prepared.tokensEst };
        // Stale advice remains visible in the original, drift-marked preview.
        const { branchChanged, commitChanged, driftedFiles } = prepared.drift;
        attachedWork = branchChanged || commitChanged || driftedFiles.length
          ? { openTasks: prepared.packet.openTasks, blockers: prepared.packet.blockers }
          : prepared.packet;
      } catch { throw new HttpError(400, "Choose an available checkpoint."); }
    } else if (brief) {
      const file = archiveRel(brief) && /\.(?:md|txt|rst)$/i.test(brief) && safeFile(root, join(root, brief), safe, { max: 8192 });
      if (!file || !archiveRel(rel(file))) throw new HttpError(400, "Choose a project text brief (.md, .txt, .rst) up to 8 KiB.");
      attachment = display(readFileSync(file, "utf8"));
      if (!attachment.trim() || attachment.includes("\0")) throw new HttpError(400, "Choose a nonempty text brief.");
    }
    const parentId = text(body,"parentId",64,false);
    if (parentId && (threadId || !isThreadId(parentId) || !loadThread(paths.snoutDir,parentId)))
      throw new HttpError(400,"Choose a saved parent task for the new session.");
    const requestId = text(body,"requestId",64,false);
    if (requestId && !/^[a-zA-Z0-9-]{16,64}$/.test(requestId)) throw new HttpError(400,"Invalid turn reference.");
    const current = threadId ? loadThread(paths.snoutDir,threadId) : null;
    if (body.expectedTurns !== undefined && body.expectedTurns !== (current?.turns.length ?? 0))
      throw new HttpError(409,"A newer turn is available. Refresh this session before sending.");
    let review:PatchRef|undefined,apply:PatchRef|undefined;
    if (body.workAction!==undefined) {
      const reviewing=body.workAction==="review";
      if (!current || (!reviewing && body.workAction!=="apply") || body.expectedTurns!==current.turns.length ||
          (reviewing ? !isReviewer(body.agent) || model!==(body.agent==="antigravity"?"gemini-4-neon-medium":undefined)
            : body.agent!=="codex") ||
          Boolean(body.write)===reviewing || attachment || body.parentId || body.draftFor)
        throw new HttpError(400,"Use the selected agent and the displayed permissions for this step.");
      const data=workPreview(current,body.workAction,safe,reviewing?agent:undefined);
      if (!reviewing && model!==data.writerModel && !(data.writerModel===undefined && model==="gpt-6-astra"))
        throw new HttpError(400,"Use the selected agent and the displayed permissions for this step.");
      if (data.fingerprint!==body.workFingerprint) throw new HttpError(409,"Preview expired. Inspect the latest changes.");
      attachment=data.attachment;
      if (reviewing) review=data.patch;
      else apply=data.patch;
    }
    if (selectedContextBlock) {
      attachment = attachment ? `${attachment}\n\n${selectedContextBlock}` : selectedContextBlock;
    }
    const prior = current?.turns.findLast(t => t.agent === agent && t.ok);
    if (nativeResume && prior && prior.sessionId !== nativeResume)
      throw new HttpError(409,"This thread already uses a different conversation for that agent.");
    const previousAgent = current?.turns.findLast(t => t.ok)?.agent;
    const rejoin = body.agent !== "auto" || body.write !== true;
    const providerId = nativeResume || (rejoin || agent === previousAgent ? prior?.sessionId : undefined);
    if (agent === "codex" && providerId && codexWriterPresent(resolvedTerminalRoots(),providerId))
      throw new HttpError(409,codexInUse);
    const locks = [threadId,requestId,providerId && "provider|" + agent + "|" + providerId].filter(Boolean).map(id => root+"|"+id);
    if (locks.some(id => pendingTurns.has(id)) || (returnFrom && pendingTurns.has(root+"|"+returnFrom)))
      throw new HttpError(409,"A turn is already running. Wait for it to finish.");
    if (requestId && (current ? [current] : listThreads(paths.snoutDir,50)).some(t => t.turns.some(v => v.requestId === requestId)))
      throw new HttpError(409,"This message already has a receipt. Refresh the session.");
    const draftFor = body.draftFor === "antigravity" && agent !== "antigravity" ? "antigravity" : undefined;
    if (draftFor && body.write) throw new HttpError(400,"Drafts are read-only.");
    res.writeHead(200, { ...SECURITY, "Content-Type": "application/x-ndjson; charset=utf-8" });
    const line = (value: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(responseData(value)) + "\n"); };
    const controller = new AbortController();
    const sentAt = new Date().toISOString(), replies: string[] = [];
    let confirmedSession = !providerId;
    let snapshot: Thread | undefined;
    let replyBytes = 0;
    let finished = false;
    res.on("close", () => { if (!finished) controller.abort(); });
    if (routed) line({ type: "route", ...routed });
    for (const key of locks) pendingTurns.add(key);
    try {
      const result = await runThreadTurn(root, { threadId, agent, prompt, model, write: body.write === true },
        { projectOnly: true, config: safe, attachment, attachedWork, sourceCheckpoint, sourceTerminal:terminalKey, nativeResume, review, apply, parentId, returnedFrom:returnFrom, requestId, draftFor,
          autoRoute: routed, rejoin,
          onSnapshot: interrupted => {
            if (conversations.saveTurn(interrupted, { sentAt, prompt: display(prompt), replies: [],
                auto: body.agent === "auto", model, effort: rawEffort })) snapshot = interrupted;
          },
          resolveBin: opts.resolveTurnBin ?? opts.resolveSendBin, signal: controller.signal, onEvent: event => {
            if (providerId && event.type === "session") confirmedSession = event.sessionId === providerId;
            if (!confirmedSession) return;
            if (event.type === "text") {
              const value = display(event.text);
              replyBytes += Buffer.byteLength(value);
              if (replyBytes <= MAX_EXCHANGE_BYTES) replies.push(value);
            }
            line({ type: "event", event });
          } });
      // Keep only what the user typed and visible assistant text, never the assembled
      // prompt, attachments, tool inputs, edit grants or provider session credentials.
      const saved = replyBytes <= MAX_EXCHANGE_BYTES && conversations.saveTurn(result.thread,{
        sentAt, prompt:display(prompt), replies:result.identityMismatch || result.turn.accessBlocked ? [] : replies,
        auto:body.agent === "auto", model, effort:rawEffort,
      });
      if (snapshot) conversations.discardSnapshot(snapshot);
      const proposedMemories = result.turn.ok && !result.identityMismatch
        ? proposeVerifiedTurnMemories(safe, result.thread, result.turn, prompt)
        : 0;
      // Release the finished review before checking retry availability.
      if (result.turn.reviewOf) for (const key of locks) pendingTurns.delete(key);
      line({ type: "done", saved, proposedMemories, turn: result.turn, ...threadView(result.thread, safe) });
    } catch (err) {
      line({ type: "error", error: safeText(display((err as Error).message), 280) });
    } finally {
      for (const key of locks) pendingTurns.delete(key);
      finished = true;
      res.end();
    }
  }
  /** Real-time NDJSON mirror of a local CLI terminal transcript. Cleans up immediately on disconnect or server close. */
  function terminalLive(req: IncomingMessage, res: ServerResponse, url: URL) {
    const key = url.searchParams.get("key") ?? "";
    if (!TERMINAL_KEY.test(key)) throw new HttpError(400, "Choose a valid terminal session.");
    const dirs = terminalDirs(), roots = mirrorRoots();
    const initial = readTerminalSession(dirs, key, { roots });
    if (!initial) throw new HttpError(404, "Terminal session is no longer available.");
    const snapshot = terminalLink(initial).view;
    req.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, { ...SECURITY, "Content-Type": "application/x-ndjson; charset=utf-8" });
    const emit = (value: unknown) => {
      if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(responseData(value)) + "\n");
    };
    let lastStamp = fileStamp(initial.meta.file);
    emit({ type: "snapshot", session: snapshot });
    let closed = false;
    let watcher: FSWatcher | null = null;
    const check = () => {
      if (closed || res.writableEnded || res.destroyed) return;
      const nextStamp = fileStamp(initial.meta.file);
      if (nextStamp === lastStamp) return;
      lastStamp = nextStamp;
      try {
        const updated = readTerminalSession(dirs, key, { roots });
        if (updated) emit({ type: "update", session: terminalLink(updated).view });
        else cleanup();
      } catch { cleanup(); }
    };
    try {
      watcher = watch(initial.meta.file, { persistent: false }, () => check());
      watcher.on("error", () => { /* Fallback polling handles atomic renames cleanly. */ });
    } catch { /* Fallback polling handles environments without fs.watch. */ }
    const timer = setInterval(check, 750);
    timer.unref?.();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      try { watcher?.close(); } catch { /* ignore */ }
      activeTerminalCleanups.delete(cleanup);
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    activeTerminalCleanups.add(cleanup);
    res.on("close", cleanup);
    req.on("close", cleanup);
  }
  for (const route of Object.keys(matches)) workbenchRoutes.add(route.slice(route.indexOf(" ")+1));
  const handle = async (req: IncomingMessage, url: URL) => {
    const run = matches[`${req.method} ${url.pathname}`];
    if (!run) throw new HttpError(404, "Unknown endpoint.");
    const body = req.method === "POST" ? await readBody(req) : {};
    const cfg = load();
    const safe = { ...cfg, redact: [...DEFAULTS.redact, ...cfg.redact, ".env*", "**/.env*", ".git/**", "**/.git/**"], redactExempt: [] };
    return run(body, url, cfg, safe);
  };
  const closeStreams = () => { for (const fn of [...activeTerminalCleanups]) fn(); };
  return Object.assign(handle, { turn, terminalLive, closeStreams });
}

/** Bind one project to loopback. Tests can ask the OS for a port and close the returned server. */
export async function startUiServer(projectDir: string, opts: UiOptions = {}) {
  const root = realpathSync(projectDir);
  if (!statSync(root).isDirectory()) throw new Error("Choose a project directory.");
  const token = randomBytes(24).toString("hex");
  const tokenBytes = Buffer.from(token);
  let port = opts.port ?? UI_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Port must be an integer from 0 to 65535.");
  const api = projectApi(root, opts);
  const [{ createServer }, assets] = await Promise.all([import("node:http"), uiAssets()]);
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, content: string | Uint8Array, mime = API) => {
      res.writeHead(status, { ...SECURITY, "Content-Type": mime });
      res.end(content);
    };
    try {
      const host = req.headers.host;
      if (req.headersDistinct.host?.length !== 1 || (host !== `${HOST}:${port}` && host !== `localhost:${port}`)) throw new HttpError(403, "Host rejected.");
      const path = req.url ?? "";
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) throw new HttpError(400, "Invalid request target.");
      const origin = `http://${host}`;
      const url = new URL(path, origin);
      if (url.pathname.startsWith("/api/") || path.startsWith("/api/")) {
        if (req.headers.origin !== undefined && req.headers.origin !== origin) throw new HttpError(403, "Origin rejected.");
        const sent = Buffer.from(String(req.headers["x-snout-token"] ?? ""));
        if (req.headersDistinct["x-snout-token"]?.length !== 1 || sent.length !== tokenBytes.length || !timingSafeEqual(sent, tokenBytes)) throw new HttpError(403, "Token rejected.");
        if (opts.preview && req.method === "GET" && url.pathname === "/api/preview") return send(200, JSON.stringify(opts.preview().version));
        if (req.method === "POST" && url.pathname === "/api/threads/turn") return await api.turn(req, res);
        if (req.method === "GET" && url.pathname === "/api/terminal/live") return api.terminalLive(req, res, url);
        return send(200, JSON.stringify(responseData(await api(req, url))));
      }
      const live = opts.preview?.();
      if (req.method === "GET" && url.pathname === "/") return send(200, (live?.page ?? page)(token), "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.js") return send(200, live?.script ?? assets.script, "text/javascript; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.css") return send(200, live?.style ?? assets.style, "text/css; charset=utf-8");
      const brand = req.method === "GET" ? /^\/brand\/([a-z]+)\.png$/.exec(url.pathname)?.[1] : undefined;
      if (brand && Object.hasOwn(BRAND_IMAGES, brand)) return send(200, BRAND_IMAGES[brand]!, "image/png");
      const font = req.method === "GET" ? /^\/fonts\/([a-z-]+)\.woff2$/.exec(url.pathname)?.[1] : undefined;
      if (font && Object.hasOwn(UI_FONTS, font)) return send(200, UI_FONTS[font]!, "font/woff2");
      throw new HttpError(404, "Not found.");
    } catch (err) {
      if (res.destroyed) return;
      req.resume();
      const e = err instanceof Error ? err : new Error("Request failed.");
      const status = e instanceof HttpError ? e.status : (e as NodeJS.ErrnoException).code ? 500 : 400;
      send(status, JSON.stringify({ error: status === 500 ? "The local operation could not complete. Check file permissions." : safeText(display(e.message), 280) }));
    }
  });
  server.on("close", () => api.closeStreams());
  const listen = (n: number) => new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(n, HOST, () => { server.off("error", fail); done(); });
  });
  try { await listen(port); } catch (err) {
    if (opts.port !== undefined || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    await listen(0);
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind the UI to loopback.");
  port = address.port;
  return { server, url: `http://${HOST}:${port}`, port };
}
