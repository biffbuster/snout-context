import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { agentHooksFile, detectHarnesses, initAgent, projectHarness, type ProjectHarness } from "../agents/init.js";
import { addMcp, mcpConfigFile } from "../agents/mcp-init.js";
import { archiveFiles, auditContext, listArchives, restoreArchive, toJson } from "../audit/context.js";
import { configDir, DEFAULTS, loadConfig, resolvePaths, userConfigPath, type Config } from "../config.js";
import { checkHandoffDrift, checkpointHead, handoffView, listHandoffs, loadLatestHandoff, prepareHandoff, targetHandoff } from "../context/handoff.js";
import { isThreadId, listThreads, loadThread, runThreadTurn, threadTotals, type Thread } from "../harness/thread.js";
import { HARNESS_AGENTS, type HarnessAgent } from "../harness/stream.js";
import { routeInProject } from "../context/route.js";
import { readRouteOutcomes, summarizeRouteOutcomes } from "../context/route-ledger.js";
import { clearRepoProfile, detectRepoProfile, loadRepoProfile, renderRepoProfile, saveRepoProfile, updateRepoProfileFromFacts } from "../context/profile.js";
import { resolveSendTargetBin, SEND_MODEL, sendTask, type SendOptions, type SendTarget } from "../context/send.js";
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
import { approveLesson, editLesson, lessonCite, proposals, rejectLesson, replaceLesson } from "../memory/review.js";
import { admit, addObservation, archiveObservation, deleteObservation, KINDS, listObservations, localViewer, MAX_TEXT, storesFor, supersedeObservation, userPrincipal, type ObsKind, type Observation } from "../memory/store.js";
import { promote, promotionPreview, SKILL_NAME } from "../memory/skill.js";
import { summarizeSpend } from "../spend/summary.js";
import { readSpend, type SpendReadOptions } from "../spend/usage.js";
import { containedPath, inside, projectTextFile } from "../util/project-file.js";
import { writeAtomic } from "../util/atomic.js";
import { looksCrafted, safeText } from "../util/safe.js";
import { BRAND_IMAGES, page, uiAssets } from "./page.js";

const HOST = "127.0.0.1";
export const UI_PORT = 4317;
const SECURITY = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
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
const PROJECT_HARNESSES: ProjectHarness[] = ["claude", "codex", "cursor", "gemini", "antigravity", "vscode"];
const SETUP_PRESETS = [
  { id: "smart-auto", name: "Smart Auto (Recommended)", description: "Fast for lookups and quick edits, balanced for coding and handoffs, deep for architecture and debugging." },
  { id: "max-savings", name: "Max Savings", description: "Fast models by default, with context gating to keep bulky reads out." },
  { id: "always-frontier", name: "Always Frontier", description: "Balanced and deep models, with context gating and drift-checked handoffs." },
];

type Body = Record<string, unknown>;
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Display paths are relative. Free text still describes history, with credentials and local paths removed.
function display(value: string): string {
  return scrub(value)
    .replace(/(?:[A-Za-z]:[/\\]|\\\\)[^\s"`'<>]+|(?<![\w.:/<])\/(?!reload-plugins\b)[\w.~-][^\s"`'<>]*/gi, "[local path]")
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
  port?: number;
  bin?: string;
  configDir?: string;
  spendRoots?: SpendReadOptions["roots"];
  sendRunner?: SendOptions["runner"];
  resolveSendBin?: SendOptions["resolveBin"];
  connectHarness?: (agent: ProjectHarness, root: string) => { connected: boolean; summary: string };
}

function projectApi(root: string, opts: UiOptions) {
  const paths = resolvePaths(root, { projectOnly: true, readOnly: true });
  const configRoot = resolve(opts.configDir ?? configDir());
  const userFile = opts.configDir ? join(configRoot, "config.json") : resolve(userConfigPath({ readOnly: true }));
  const spendCache: NonNullable<SpendReadOptions["cache"]> = Object.create(null);
  const user = userPrincipal(root);
  const rel = (path: string) => relative(root, path).split(sep).join("/");
  const stores = storesFor(root, paths.snoutDir, configRoot);
  const viewer = localViewer(root, stores.project, user);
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
          createdAt: p.createdAt, updatedAt: p.createdAt,
          status: drift.driftedFiles.length || drift.branchChanged || drift.commitChanged ? "attention" : p.openTasks.length ? "active" : "settled",
          drift, changedFiles: p.changedFiles, openTasks: p.openTasks, hardConstraints: p.hardConstraints,
          triedAndFailed: p.triedAndFailed, testStatus: p.testStatus ?? null,
          tokensEst: targetHandoff("codex", h, root, safe, paths.snoutDir).tokensEst };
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
    "GET /api/threads": () => {
      checkRecords(".snout/threads");
      return { threads: listThreads(paths.snoutDir, 50).map((t) => {
        const last = t.turns.at(-1);
        return { id: t.id, title: t.title, updatedAt: t.updatedAt, ...threadTotals(t),
          last: last ? { agent: last.agent, model: last.model ?? null, ok: last.ok, tier: last.tier } : null };
      }), agents: HARNESS_AGENTS.filter((agent) => turnBin(agent)) };
    },
    "GET /api/thread": (_, url, _cfg, safe) => {
      checkRecords(".snout/threads");
      const id = url.searchParams.get("id") ?? "";
      if (!isThreadId(id)) throw new HttpError(400, "Choose a saved thread.");
      const thread = loadThread(paths.snoutDir, id);
      if (!thread) throw new HttpError(404, "No thread found with that id.");
      return threadView(thread, safe);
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
        !body.agents.every((agent) => typeof agent === "string" && PROJECT_HARNESSES.includes(agent as ProjectHarness)))) throw new HttpError(400, "Choose up to six supported workspace AIs.");
      if (body.preset !== undefined && !SETUP_PRESETS.some((p) => p.id === body.preset)) throw new HttpError(400, "Choose Smart Auto, Max Savings or Always Frontier.");
      if (body.mode !== undefined && body.mode !== "observe" && body.mode !== "enforce") throw new HttpError(400, "Choose observe or enforce.");
      if (body.refreshProfile !== undefined && typeof body.refreshProfile !== "boolean") throw new HttpError(400, "refreshProfile must be a boolean.");
      const { file, previous } = configRecord(safe);
      const info = onboarding(cfg, safe);
      const agents = [...new Set((body.agents ?? info.harnesses.filter((h) => h.detected).map((h) => h.agent)) as ProjectHarness[])];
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
      if (typeof body.code !== "string" || body.code.trim() !== body.code || !/^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/i.test(body.code)) throw new HttpError(400, "Enter a private beta code like ABCD-1234, or continue 100% local.");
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
      const rows = [...readSpend(root, null, prices, {
        roots: opts.spendRoots, cache: spendCache,
        allow: (dir, file, directory) => !!safeFile(dir, file, safe, { directory, max: 256 * 1024 * 1024 }),
      }).values()].flat();
      const { requests, costUsd, tokens, unpriced, byModel } = summarizeSpend(rows, since, now, prices);
      const ledger = safeFile(root, paths.ledger, safe, { max: Number.MAX_SAFE_INTEGER });
      const decisions = ledger ? readDecisions(ledger, 20_000) : [], daily = dailyAggregates(decisions, since), harness = harnessOf(decisions);
      const flagged = harness.reads.filter((r) => r.ts.slice(0, 10) >= since && r.value <= 1 && r.rule !== "unclassified");
      const overridden = new Set(harness.overridden);
      return { project: basename(root), branch: checkpointHead(root).branch ?? null, mode: cfg.mode, harnesses: detectHarnesses(root),
        spend: { requests, costUsd, tokens, unpriced, byModel }, heldBack: daily.reduce((sum, row) => sum + row.heldBack, 0),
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
      const preview = latest && targetHandoff("codex", latest, root, safe);
      return { handoffs, latest: latest && preview ? { ...latest, preview: preview.prompt, tokensEst: preview.tokensEst } : null };
    },
    "POST /api/handoffs/render": (body, _url, _cfg, safe) => {
      const target = projectHarness(text(body, "target", 32));
      const source = text(body, "from", 32, false), from = projectHarness(source);
      const id = text(body, "id", 68, false);
      const objective = text(body, "objective", 2_000, false);
      if (!target || target === "vscode" || (source && !from) || (id && !HANDOFF_ID.test(id)) || (id && objective)) throw new HttpError(400, "Choose a valid harness and either an objective or a checkpoint.");
      checkRecords(".snout/handoffs");
      return prepareHandoff(paths, safe, { target, id, from, objective: objective && display(objective) });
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
      const result = await sendTask(root, { target, task, from, model, id, noHandoff: body.noHandoff === true,
        write: body.write === true, dryRun: body.dryRun === true, json: true },
      { runner: opts.sendRunner, resolveBin: opts.resolveSendBin, projectOnly: true, config: safe });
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
      return expose(addObservation(memory(safe), user, { kind, text: safeText(display(text(body, "text", MAX_TEXT)!), MAX_TEXT), via: "manual" }));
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
      if (action === "approve") return expose(approveLesson(s, id));
      if (action === "reject") return expose(rejectLesson(s, id, clean("note", 200, false)));
      if (action === "edit") {
        if (entry.status === "proposed") return expose(editLesson(s, id, { text: clean("text", 240, false), applies: clean("applies", 200, false) }));
        if (entry.lesson) return expose(replaceLesson(s, user, id, clean("text", 240)!, clean("applies", 200, false)));
        return expose(supersedeObservation(s, user, id, clean("text", MAX_TEXT)!)!);
      }
      if (action === "supersede") {
        if (entry.status !== "active") throw new HttpError(400, "Choose an active memory entry.");
        return expose(entry.lesson ? replaceLesson(s, user, id, clean("text", 240)!) : supersedeObservation(s, user, id, clean("text", MAX_TEXT)!)!);
      }
      if (action === "delete" || action === "archive") {
        confirmed(body);
        if (action === "delete") { deleteObservation(s, id); return { deleted: id }; }
        return expose(archiveObservation(s, id)!);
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
  function workspaceConnect(agent: ProjectHarness, cfg: Config, mode: Config["mode"], dryRun = false) {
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
  function turnBin(agent: HarnessAgent) { return resolveSendTargetBin(agent, opts.resolveSendBin); }
  /** A thread's receipts plus the checkpoint the next agent would open with. Prompts and replies stay in the agents' transcripts. */
  function threadView(thread: Thread, cfg: Config) {
    const id = thread.turns.findLast((t) => t.postHandoffId)?.postHandoffId;
    const loaded = id ? loadLatestHandoff(root, paths.snoutDir, { id, cfg }) : null;
    const view = loaded && handoffView(loaded, root, cfg);
    return { thread, totals: threadTotals(thread), routeOutcomes: summarizeRouteOutcomes(readRouteOutcomes(root, paths.snoutDir)),
      checkpoint: loaded && view ? { id: view.packet.id, objective: view.packet.objective, steps: view.packet.decisions.map((d) => d.text),
        changedFiles: view.packet.changedFiles.map((f) => f.path), testStatus: view.packet.testStatus ?? null, drift: view.drift,
        tokensEst: targetHandoff("codex", loaded, root, cfg, paths.snoutDir).tokensEst } : null };
  }
  /** One chat turn, streamed as JSON lines. Closing the request stops the agent. */
  async function turn(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    const cfg = load();
    const safe = { ...cfg, redact: [...DEFAULTS.redact, ...cfg.redact, ".env*", "**/.env*", ".git/**", "**/.git/**"], redactExempt: [] };
    checkRecords(".snout/threads");
    const prompt = text(body, "prompt", 16_000)!;
    if (prompt.startsWith("-")) throw new HttpError(400, "A message cannot start with a dash.");
    const threadId = body.threadId === undefined ? undefined : typeof body.threadId === "string" && isThreadId(body.threadId) ? body.threadId : null;
    if (threadId === null || (threadId && !loadThread(paths.snoutDir, threadId))) throw new HttpError(400, "Choose a saved thread.");
    if (body.model !== undefined && body.model !== "" && (typeof body.model !== "string" || !SEND_MODEL.test(body.model) ||
      TIERS.some((t) => t === (body.model as string).toLowerCase()))) throw new HttpError(400, "Choose a model name (up to 80 letters, digits, or ._:/-).");
    let model = typeof body.model === "string" && body.model ? body.model : undefined;
    if (body.write !== undefined && typeof body.write !== "boolean") throw new HttpError(400, "write must be a boolean.");
    if (body.write === true) confirmed(body);
    let agent = body.agent as HarnessAgent | "auto";
    let routed: Record<string, unknown> | undefined;
    if (agent === "auto") {
      const installed = HARNESS_AGENTS.filter((a) => turnBin(a));
      if (!installed.length) throw new HttpError(400, "Install Claude Code, Codex, or the Antigravity CLI to chat.");
      const established = installed.filter((a) => a !== "antigravity");
      const available = established.length ? established : installed;
      const last = threadId ? loadThread(paths.snoutDir, threadId)?.turns.at(-1)?.agent : undefined;
      const route = routeInProject(root, prompt, last, cfg.routeProfiles, available, paths.snoutDir);
      agent = available.find((a) => a === route.profile.harness) ?? available[0]!;
      const configured = cfg.routeProfiles?.[agent]?.[route.tier]?.trim() || (agent === "antigravity" ? undefined : PRESETS[agent][route.tier]);
      model = configured && SEND_MODEL.test(configured) ? configured : undefined;
      routed = { agent, model: model ?? null, shape: route.shape, tier: route.tier, rationale: route.rationale, calibrationReason: route.calibrationReason ?? null };
    } else if (!HARNESS_AGENTS.includes(agent)) throw new HttpError(400, "Choose Claude, Codex, Antigravity, or Auto.");
    if (!turnBin(agent)) throw new HttpError(400, `No usable ${agent} CLI on PATH.`);
    res.writeHead(200, { ...SECURITY, "Content-Type": "application/x-ndjson; charset=utf-8" });
    const line = (value: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(responseData(value)) + "\n"); };
    const controller = new AbortController();
    let finished = false;
    res.on("close", () => { if (!finished) controller.abort(); });
    if (routed) line({ type: "route", ...routed });
    try {
      const result = await runThreadTurn(root, { threadId, agent, prompt, model, write: body.write === true },
        { projectOnly: true, config: safe, resolveBin: opts.resolveSendBin, signal: controller.signal, onEvent: (event) => line({ type: "event", event }) });
      line({ type: "done", turn: result.turn, ...threadView(result.thread, safe) });
    } catch (err) {
      line({ type: "error", error: safeText(display((err as Error).message), 280) });
    }
    finished = true;
    res.end();
  }
  const handle = async (req: IncomingMessage, url: URL) => {
    const run = matches[`${req.method} ${url.pathname}`];
    if (!run) throw new HttpError(404, "Unknown endpoint.");
    const body = req.method === "POST" ? await readBody(req) : {};
    const cfg = load();
    const safe = { ...cfg, redact: [...DEFAULTS.redact, ...cfg.redact, ".env*", "**/.env*", ".git/**", "**/.git/**"], redactExempt: [] };
    return run(body, url, cfg, safe);
  };
  return Object.assign(handle, { turn });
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
        if (req.method === "POST" && url.pathname === "/api/threads/turn") return await api.turn(req, res);
        return send(200, JSON.stringify(responseData(await api(req, url))));
      }
      if (req.method === "GET" && url.pathname === "/") return send(200, page(token), "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.js") return send(200, assets.script, "text/javascript; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/ui.css") return send(200, assets.style, "text/css; charset=utf-8");
      const brand = req.method === "GET" ? /^\/brand\/([a-z]+)\.png$/.exec(url.pathname)?.[1] : undefined;
      if (brand && Object.hasOwn(BRAND_IMAGES, brand)) return send(200, BRAND_IMAGES[brand]!, "image/png");
      throw new HttpError(404, "Not found.");
    } catch (err) {
      if (res.destroyed) return;
      req.resume();
      const e = err instanceof Error ? err : new Error("Request failed.");
      const status = e instanceof HttpError ? e.status : (e as NodeJS.ErrnoException).code ? 500 : 400;
      send(status, JSON.stringify({ error: status === 500 ? "The local operation could not complete. Check file permissions." : safeText(display(e.message), 280) }));
    }
  });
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
