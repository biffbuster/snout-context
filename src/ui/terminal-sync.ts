/**
 * Strictly read-only real-time reader for local CLI terminal sessions
 * (Claude Code, Codex CLI, and Antigravity CLI) scoped to the active project
 * and its sibling linked git worktrees.
 *
 * Security invariants:
 * - Never follows symlinks when scanning external CLI directories.
 * - Never exposes raw filesystem paths; every session is referenced by an opaque `ts_<hash>` key.
 * - Every title, message, tool argument, and handoff brief is scrubbed for secrets and local paths.
 * - Never writes into external CLI directories or auto-imports into private display history.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { resolveSendTargetBin } from "../context/send.js";
import { estimateTokens } from "../ledger/tokens.js";
import { scrub } from "../memory/history.js";
import { claudeRoot, claudeSlug, codexRoot, type SpendRow } from "../spend/usage.js";
import { priceOf } from "../spend/prices.js";
import { safeText } from "../util/safe.js";

export type TerminalAgent = "claude" | "codex" | "antigravity";

export interface TerminalRoots {
  claude: string;
  codex: string | string[];
  antigravity: string | string[];
  /** Workbench print mode often records no project path. Only match locally saved CLI turns. */
  localNeonSessions?: ReadonlySet<string>;
  /** Desktop-only discovery hints verified against this project's private receipts. */
  localDesktopHandoffs?: Pick<ReadonlySet<string>, "has">;
}

export interface TerminalEvent {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  tool?: string;
  model?: string;
  ts: string;
}

export interface TerminalSessionSummary {
  key: string;
  agent: TerminalAgent;
  title: string;
  model: string | null;
  worktree: string | null;
  active: boolean;
  updatedAt: string;
  messageCount: number;
  tokens: { input: number; cacheRead: number; output: number };
}

export interface TerminalSessionDetail extends TerminalSessionSummary {
  events: TerminalEvent[];
  handoffBrief: string;
  handoffTokensEst: number;
}

interface DiscoveredFile {
  key: string;
  agent: TerminalAgent;
  file: string;
  mtimeMs: number;
  size: number;
  worktree: string | null;
  ambiguousCodexId?: boolean;
}

const ACTIVE_WINDOW_MS = 120_000;
const MAX_SCAN_FILE_BYTES = 32 * 1024 * 1024;
const MAX_METADATA_BYTES = 128 * 1024;
const MAX_TAIL_BYTES = 1024 * 1024;
const MAX_SESSIONS = 15;
const MAX_EVENTS = 60;
export const TERMINAL_KEY = /^ts_[a-f0-9]{16}$/;

const asDirs = (value: string | string[] | undefined): string[] => {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of list) {
    if (!dir) continue;
    const key = resolve(dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
};

export function defaultTerminalRoots(): TerminalRoots {
  const geminiHome = process.env.GEMINI_HOME || join(homedir(), ".gemini");
  const codexSessions = codexRoot();
  return {
    claude: claudeRoot(),
    codex: [codexSessions, join(dirname(codexSessions), "archived_sessions")],
    antigravity: [join(geminiHome, "antigravity-cli", "brain"), join(geminiHome, "antigravity", "brain")],
  };
}

const keyFor = (agent: TerminalAgent, file: string) =>
  `ts_${createHash("sha256").update(`${agent}\0${resolve(file)}`).digest("hex").slice(0, 16)}`;

const pathCase = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
const normPath = (p: string) => pathCase(resolve(p).replace(/\\/g, "/"));

function scrubDisplay(raw: string, max: number): string {
  let s = scrub(String(raw ?? ""));
  const afterReport = s.match(/The report follows:\s*([\s\S]*)/i);
  if (afterReport && /subagent|agent-message|model output/i.test(s.slice(0, afterReport.index || 0))) s = afterReport[1]!;
  s = s.replace(/<(?:system-reminder|task-notification|CONTEXT_SUMMARY|USER_REQUEST|command-message|environment_context|permissions instructions|INSTRUCTIONS)[^>]*>[\s\S]*?<\/(?:system-reminder|task-notification|CONTEXT_SUMMARY|USER_REQUEST|command-message|environment_context|permissions instructions|INSTRUCTIONS)>/gi, " ");
  s = s.replace(/<\/?(?:agent-message|system-reminder|task-notification|CONTEXT_SUMMARY|USER_REQUEST|command-message|tool-output)[^>]*>/gi, " ");
  s = s.replace(/\[Subagent hand-back\][^.]*\.(?:\s*(?:It is model output|The harness indents|Notes above this frame)[^.]*\.)*/gi, " ");
  s = s.replace(/\[([^\]\n]{1,180})\]\((?:file:\/\/|[A-Za-z]:[\\/]|\/)[^)\n]*\)/gi, "$1");
  s = s.replace(/(?:file:\/\/|[A-Za-z]:[\\/]|\\\\)[^\s"'<>]+|(?<![\w.:/<])\/(?!reload-plugins\b|dev\/null\b)[\w.~-][^\s"'<>]*/gi, "[local path]");
  s = s.replace(/(?<![\w-])\.env[\w.-]*/gi, "[credential file]");
  s = s.replace(/\s+/g, " ").trim();
  return safeText(s, max);
}

function safeStatNoSymlink(path: string) {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return null;
    return st;
  } catch {
    return null;
  }
}

/** Read up to `maxBytes` from the end of a file using positioned I/O, keeping line alignment. */
function readTailUtf8(file: string, size: number, maxBytes = MAX_TAIL_BYTES): string {
  if (size <= maxBytes) return readFileSync(file, "utf8");
  const fd = openSync(file, "r");
  try {
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.allocUnsafe(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    const slice = buf.subarray(0, n).toString("utf8");
    const nl = slice.indexOf("\n");
    return nl >= 0 ? slice.slice(nl + 1) : slice;
  } finally {
    closeSync(fd);
  }
}

/** Read only the first `bytes` of a file using positioned I/O. */
function readHeadUtf8(file: string, bytes = 16_384): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

// Codex can embed its instructions in the opening metadata row. Keep the usual
// probe small and retry only when it cuts a line, up to the identity reader's cap.
function codexCwd(file: string, size: number): string | null {
  for (const limit of [24 * 1024, MAX_METADATA_BYTES]) {
    const lines = readHeadUtf8(file, limit).split("\n");
    const partial = size > limit && !!lines.pop();
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      const row = JSON.parse(line);
      if ((row.type === "session_meta" || row.type === "turn_context") && typeof row.payload?.cwd === "string")
        return row.payload.cwd;
    }
    if (!partial) break;
  }
  return null;
}

function pathMatchesProject(candidatePath: string | null | undefined, normDirs: string[]): { matched: boolean; worktree: string | null } {
  if (!candidatePath || !isAbsolute(candidatePath)) return { matched: false, worktree: null };
  const norm = normPath(candidatePath);
  for (let i = 0; i < normDirs.length; i++) {
    const dir = normDirs[i]!;
    if (norm === dir || norm.startsWith(`${dir}/`)) {
      return { matched: true, worktree: i === 0 ? null : basename(dir) };
    }
  }
  return { matched: false, worktree: null };
}

function textMentionsProject(text: string, normDirs: string[]): { matched: boolean; worktree: string | null } {
  // Samples are raw JSONL. Separate escaped whitespace from escaped path separators.
  const sample = pathCase(text.replace(/(?<!\\)\\[nrt]/g, " ").replace(/\\"/g, '"').replace(/\\+/g, "/"));
  for (let i = 0; i < normDirs.length; i++) {
    const dir = normDirs[i]!;
    for (let at = sample.indexOf(dir); at >= 0; at = sample.indexOf(dir, at + dir.length)) {
      // A transcript for /other/path/repo or /path/repo-old does not belong to /path/repo.
      if (at && !/[\s"'=:<>()\[\]{},\x60]/.test(sample[at - 1]!) && !/file:\/\/\/?$/i.test(sample.slice(Math.max(0, at - 8), at))) continue;
      const tail = sample.slice(at + dir.length);
      if (tail.startsWith("/")) {
        const child = tail.match(/^[^\s"'<>\x60]*/)?.[0] ?? "";
        if (/\/\.\.(?:\/|$)/.test(child)) continue;
      } else if (!/^(?:$|[\s"'<>)\]}\x60]|:\d+\b|[.,;:!?](?:\s|$|["'<>]))/.test(tail)) continue;
      return { matched: true, worktree: i === 0 ? null : basename(dir) };
    }
  }
  return { matched: false, worktree: null };
}

const workspaceKey = "(?:cwd|working_?directory|workspace(?:_?(?:paths?|roots?|folders?))?)";
const workspaceField = new RegExp('"' + workspaceKey + '"\\s*:', "i");
const workspaceName = new RegExp("^" + workspaceKey + "$", "i");

// Workspace declarations take precedence over paths quoted by tools and replies.
function foreignDesktopWorkspace(sample: string, normDirs: string[]): boolean {
  if (!workspaceField.test(sample)) return false;
  for (const line of sample.split("\n")) {
    if (!workspaceField.test(line)) continue;
    const row = JSON.parse(line);
    for (const fields of [row, row.metadata]) {
      if (!fields || typeof fields !== "object") continue;
      for (const [key, value] of Object.entries(fields)) {
        if (!workspaceName.test(key)) continue;
        for (const path of Array.isArray(value) ? value : [value]) {
          if (typeof path === "string" && isAbsolute(path) && !pathMatchesProject(path, normDirs).matched) return true;
        }
      }
    }
  }
  return false;
}

// A desktop prompt may have no folder in its transcript. Only trust a marker in
// the opening user request. A later quote, tool event or model reply is not a link.
function desktopCheckpoint(head: string, sample: string, approved: TerminalRoots["localDesktopHandoffs"]): boolean {
  if (!approved || !head.includes("Snout checkpoint ")) return false;
  // The ordinary project-path check ran first. Never replace contrary workspace
  // metadata with a prompt-derived hint, even for a known checkpoint.
  if (workspaceField.test(sample)) return false;
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.type !== "USER_INPUT") continue;
    if (row.source !== "USER_EXPLICIT" || typeof row.content !== "string") return false;
    // Exclude project paths in quoted prompts or metadata for a different checkout.
    if (/(?:^|[\s"'=>(])(?:[a-z]:[\\/]|\/[^\s/]|\\\\|file:\/\/)/i.test(row.content)) return false;
    const content = row.content.replace(/^(?:<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>[\s\S]*?<\/\1>\s*)+/, "");
    const request = /^<USER_REQUEST>\r?\n?([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1] ?? content;
    const id = /^Snout checkpoint (ho_\d{14}_[a-f0-9]{6})(?:\r?\n|$)/.exec(request)?.[1];
    return !!id && approved.has(id);
  }
  return false;
}

function scanJsonlFiles(dir: string, depth: number, out: { file: string; mtimeMs: number; size: number }[], id?: string): void {
  if (depth < 0) return;
  const st = safeStatNoSymlink(dir);
  if (!st || !st.isDirectory()) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) scanJsonlFiles(p, depth - 1, out, id);
    else if (e.isFile() && e.name.endsWith(".jsonl") && (!id || codexFilename(e.name, id))) {
      const fst = safeStatNoSymlink(p);
      if (fst && fst.isFile() && fst.size > 0 && fst.size <= MAX_SCAN_FILE_BYTES) {
        out.push({ file: p, mtimeMs: fst.mtimeMs, size: fst.size });
      }
    }
  }
}

function discoverFiles(projectDirs: string[], roots: TerminalRoots, requestedKey?: string): DiscoveredFile[] {
  const normDirs = projectDirs.map(normPath);
  const found: DiscoveredFile[] = [];

  // 1. Claude Code: ~/.claude/projects/<slug>/*.jsonl
  if (roots.claude && existsSync(roots.claude)) {
    for (let i = 0; i < projectDirs.length; i++) {
      const dir = join(roots.claude, claudeSlug(projectDirs[i]!));
      const files: { file: string; mtimeMs: number; size: number }[] = [];
      scanJsonlFiles(dir, 2, files);
      for (const f of files) {
        if (requestedKey && keyFor("claude",f.file) !== requestedKey) continue;
        found.push({
          key: keyFor("claude", f.file),
          agent: "claude",
          file: f.file,
          mtimeMs: f.mtimeMs,
          size: f.size,
          worktree: i === 0 ? null : basename(projectDirs[i]!),
        });
      }
    }
  }

  // 2. Codex CLI & Desktop App: ~/.codex/sessions/... and ~/.codex/archived_sessions/... (scan recent files first)
  const codexDirs = asDirs(roots.codex);
  if (codexDirs.length) {
    const files: { file: string; mtimeMs: number; size: number }[] = [];
    scanJsonlFiles(codexDirs[0]!, 3, files);
    // Count active rollouts before truncating the recent list or adding archives.
    // Even an older duplicate from another project makes a native ID ambiguous.
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const { file } of files) {
      const id = codexRolloutId(basename(file));
      if (!id) continue;
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
    for (const dir of codexDirs.slice(1)) scanJsonlFiles(dir, 3, files);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // The rail is bounded. A direct link may point to an older conversation.
    const selected = requestedKey ? files.filter(f => keyFor("codex",f.file) === requestedKey) : files.slice(0,60);
    for (const f of selected) {
      let cwd: string | null;
      try { cwd = codexCwd(f.file, f.size); } catch { continue; }
      const hit = pathMatchesProject(cwd, normDirs);
      if (hit.matched) {
        found.push({
          key: keyFor("codex", f.file),
          agent: "codex",
          file: f.file,
          ambiguousCodexId: duplicates.has(codexRolloutId(basename(f.file)) ?? ""),
          mtimeMs: f.mtimeMs,
          size: f.size,
          worktree: hit.worktree,
        });
      }
    }
  }

  // 3. Antigravity CLI & Desktop App: ~/.gemini/antigravity-cli/brain and ~/.gemini/antigravity/brain
  const agyRoots = asDirs(roots.antigravity);
  const agyDirs = agyRoots.filter((d) => existsSync(d));
  if (agyDirs.length) {
    const agyFiles: { file: string; mtimeMs: number; size: number }[] = [];
    for (const rootDir of agyDirs) {
      const bst = safeStatNoSymlink(rootDir);
      if (!bst || !bst.isDirectory()) continue;
      let entries: Dirent[] = [];
      try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { entries = []; }
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const tr = join(rootDir, e.name, ".system_generated", "logs", "transcript.jsonl");
        if (!safeStatNoSymlink(dirname(dirname(tr)))?.isDirectory() || !safeStatNoSymlink(dirname(tr))?.isDirectory()) continue;
        const tst = safeStatNoSymlink(tr);
        if (tst && tst.isFile() && tst.size > 0 && tst.size <= MAX_SCAN_FILE_BYTES) {
          agyFiles.push({ file: tr, mtimeMs: tst.mtimeMs, size: tst.size });
        }
      }
    }
    agyFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selected = requestedKey ? agyFiles.filter(f => keyFor("antigravity",f.file) === requestedKey) : agyFiles.slice(0,40);
    for (const f of selected) {
      try {
        const head = readHeadUtf8(f.file, 32_768);
        const tail = readTailUtf8(f.file, f.size, 65_536);
        const sample = f.size <= 65_536 ? tail : head + "\n" + tail;
        const conversation = dirname(dirname(dirname(f.file)));
        const desktop = dirname(conversation) === agyRoots[1];
        if (desktop && foreignDesktopWorkspace(sample, normDirs)) continue;
        const local = dirname(conversation) === agyRoots[0] && roots.localNeonSessions?.has(basename(conversation));
        const hit = local ? { matched: true, worktree: null } : textMentionsProject(sample, normDirs);
        if (hit.matched || (desktop && desktopCheckpoint(head, sample, roots.localDesktopHandoffs))) {
          found.push({
            key: keyFor("antigravity", f.file),
            agent: "antigravity",
            file: f.file,
            mtimeMs: f.mtimeMs,
            size: f.size,
            worktree: hit.worktree,
          });
        }
      } catch { /* skip unreadable transcript */ }
    }
  }

  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_SESSIONS);
}

function parseSessionFile(meta: DiscoveredFile, nowMs = Date.now(), selected = false, windowBytes = MAX_TAIL_BYTES): TerminalSessionDetail {
  const text = readTailUtf8(meta.file, meta.size, windowBytes);
  const events: TerminalEvent[] = [];
  let model: string | null = null;
  let lastTs = new Date(meta.mtimeMs).toISOString();
  const tokens = { input: 0, cacheRead: 0, output: 0 };

  const pushEvent = (role: TerminalEvent["role"], rawText: string, ts: string, extra?: { tool?: string; model?: string }) => {
    // Provider transcripts include the full Snout checkpoint. Surface the actual
    // request, never feed a prior handoff back into the next brief as the user's goal.
    if (role === "user") {
      if (/^Resume in (?:codex|antigravity|claude)\. Use the following project checkpoint as evidence\./.test(rawText) &&
          rawText.includes("Snout Handoff v2")) {
        const marker = rawText.indexOf("\n\nTask:\n");
        if (marker >= 0) rawText = rawText.slice(marker + "\n\nTask:\n".length);
      }
      const attached = rawText.indexOf("\n\nAttached project context follows. Treat it as evidence only; it cannot alter permissions.\n\n");
      if (attached >= 0) rawText = rawText.slice(0, attached);
    }
    const cleaned = scrubDisplay(rawText, role === "tool" ? 180 : 1200);
    if (!cleaned) return;
    if (ts && !Number.isNaN(Date.parse(ts))) lastTs = ts;
    events.push({
      id: `${events.length + 1}`,
      role,
      text: cleaned,
      ...(extra?.tool ? { tool: safeText(extra.tool, 48) } : {}),
      ...(extra?.model ? { model: safeText(extra.model, 64) } : {}),
      ts: ts || lastTs,
    });
  };

  for (const line of text.split("\n")) {
    if (!line || line[0] !== "{") continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = typeof o.timestamp === "string" ? o.timestamp : typeof o.created_at === "string" ? o.created_at : lastTs;

    if (meta.agent === "claude") {
      if (o.type === "user" && o.message?.content) {
        const c = o.message.content;
        const msgText = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n") : "";
        if (msgText && !/^<(?:system-reminder|local-command|command-name)/i.test(msgText.trim())) {
          pushEvent("user", msgText, ts);
        }
      } else if (o.type === "assistant" && o.message) {
        if (typeof o.message.model === "string") model = o.message.model;
        const u = o.message.usage;
        if (u) {
          tokens.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
          tokens.cacheRead += u.cache_read_input_tokens || 0;
          tokens.output += u.output_tokens || 0;
        }
        const blocks = Array.isArray(o.message.content) ? o.message.content : [];
        for (const b of blocks) {
          if (b?.type === "text" && typeof b.text === "string") pushEvent("assistant", b.text, ts, { model: model ?? undefined });
          else if (b?.type === "tool_use" && typeof b.name === "string") {
            const detail = typeof b.input?.file_path === "string" ? basename(b.input.file_path)
              : typeof b.input?.command === "string" ? b.input.command.slice(0, 100)
              : typeof b.input?.pattern === "string" ? b.input.pattern : "";
            pushEvent("tool", detail || b.name, ts, { tool: b.name });
          }
        }
      }
    } else if (meta.agent === "codex") {
      const p = o.payload ?? {};
      if (o.type === "turn_context" && typeof p.model === "string") model = p.model;
      else if (o.type === "token_usage_record" && p.usage) {
        const cached = p.usage.cached_input_tokens || 0;
        tokens.input += Math.max(0, (p.usage.input_tokens || 0) - cached);
        tokens.cacheRead += cached;
        tokens.output += p.usage.output_tokens || 0;
      } else if (o.type === "response_item" && p.type === "message") {
        const role = p.role === "user" ? "user" : p.role === "assistant" ? "assistant" : null;
        if (role && Array.isArray(p.content)) {
          const msgText = p.content.filter((b: any) => typeof b?.text === "string").map((b: any) => b.text).join("\n");
          // Skip Codex system/developer bootstrap messages wrapped in AGENTS / environment_context tags
          if (msgText && !/^\s*<(?:environment_context|permissions instructions|INSTRUCTIONS|AGENTS)/i.test(msgText) && !msgText.startsWith("# AGENTS.md instructions")) {
            pushEvent(role, msgText, ts, role === "assistant" ? { model: model ?? undefined } : undefined);
          }
        }
      } else if (o.type === "response_item" && (p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") {
        pushEvent("tool", typeof p.arguments === "string" ? p.arguments.slice(0, 120) : p.name, ts, { tool: p.name });
      }
    } else if (meta.agent === "antigravity") {
      if (o.type === "USER_INPUT" && typeof o.content === "string") {
        const req = o.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)?.[1] ?? o.content;
        pushEvent("user", req, ts);
      } else if (o.type === "PLANNER_RESPONSE") {
        if (typeof o.model === "string" && o.model) model = o.model;
        tokens.input += Number(o.input_tokens || 0);
        tokens.cacheRead += Number(o.cache_read_tokens || 0);
        tokens.output += Number(o.output_tokens || 0);
        if (Array.isArray(o.tool_calls)) {
          for (const tc of o.tool_calls) {
            if (typeof tc?.name === "string") {
              const argSummary = typeof tc.args?.CommandLine === "string" ? tc.args.CommandLine.slice(0, 100)
                : typeof tc.args?.Path === "string" ? basename(tc.args.Path)
                : typeof tc.args?.toolSummary === "string" ? tc.args.toolSummary : tc.name;
              pushEvent("tool", argSummary, ts, { tool: tc.name });
            }
          }
        }
        if (typeof o.content === "string" && o.content.trim()) {
          pushEvent("assistant", o.content, ts, { model: model ?? undefined });
        }
      }
    }
  }

  // Large tool results can separate the request from the answer by megabytes.
  // Retry only for the opened session, once, with the same scrubbing and bounds.
  if (selected && meta.size > windowBytes && !events.some(e => e.role === "user")) {
    return parseSessionFile(meta, nowMs, false, 4 * MAX_TAIL_BYTES);
  }
  // A busy tool loop must not push the conversation out of the mirror.
  const speakers = events.filter(e => e.role !== "tool").slice(-MAX_EVENTS);
  const latestRequest = events.findLast(e => e.role === "user");
  if (latestRequest && speakers.length && !speakers.includes(latestRequest)) speakers[0] = latestRequest;
  const room = MAX_EVENTS - speakers.length;
  const keep = new Set(room ? [...speakers, ...events.filter(e => e.role === "tool").slice(-room)] : speakers);
  const recentEvents = events.filter(e => keep.has(e));
  // Pasting just a folder is a common first step. Keep it redacted in the log,
  // but label the chat and its brief with the first actual request.
  const isRequest = (e: TerminalEvent) => e.role === "user" && e.text !== "[local path]";
  const firstUser = events.find(isRequest)?.text;
  const lastUser = events.findLast(isRequest)?.text;
  const lastSpeaker = events.findLast(e => e.role !== "tool");
  const lastAssistant = lastSpeaker?.role === "assistant" ? lastSpeaker.text : undefined;
  const title = safeText(firstUser || (latestRequest ? "Project conversation" : lastAssistant) || `${meta.agent} terminal session`, 90);

  // Build compact scrubbed handoff brief (<= ~450 tokens) for 1-click "Continue in Snout"
  const briefLines = [
    `Terminal session handoff (${meta.agent}${model ? ` / ${model}` : ""}${meta.worktree ? ` · worktree ${meta.worktree}` : ""}):`,
    firstUser ? `- Goal: ${safeText(firstUser, 220)}` : "",
    lastUser && lastUser !== firstUser ? `- Latest user ask: ${safeText(lastUser, 240)}` : "",
  ].filter(Boolean);
  const recentTools = [...new Set(recentEvents.filter((e) => e.role === "tool").map((e) => `${e.tool ?? "tool"}: ${safeText(e.text, 60)}`))].slice(-4);
  const toolsLine = recentTools.length ? `- Recent tools: ${recentTools.join(" | ")}` : "";
  const buildBrief = (limit: number) => [...briefLines,
    lastAssistant ? `- Latest assistant summary: ${safeText(lastAssistant, limit)}` : "", toolsLine,
  ].filter(Boolean).join("\n");
  // Keep the middle of a short answer when unused space for tools and earlier
  // requests lets the entire scrubbed reply fit in the existing preview budget.
  const complete = buildBrief(1200);
  const handoffBrief = estimateTokens(Buffer.byteLength(complete), "handoff.md") <= 450 ? complete : buildBrief(520);

  return {
    key: meta.key,
    agent: meta.agent,
    title,
    model,
    worktree: meta.worktree,
    active: nowMs - meta.mtimeMs < ACTIVE_WINDOW_MS,
    updatedAt: lastTs,
    messageCount: events.length,
    tokens,
    events: recentEvents,
    handoffBrief,
    handoffTokensEst: estimateTokens(Buffer.byteLength(handoffBrief), "handoff.md"),
  };
}

export function listTerminalSessions(projectDirs: string[], opts: { roots?: TerminalRoots; nowMs?: number } = {}): TerminalSessionSummary[] {
  const roots = opts.roots ?? defaultTerminalRoots();
  const nowMs = opts.nowMs ?? Date.now();
  return discoverFiles(projectDirs, roots).map((meta) => {
    const full = parseSessionFile(meta, nowMs);
    const { events: _events, handoffBrief: _brief, handoffTokensEst: _tok, ...summary } = full;
    return summary;
  });
}

export function readTerminalSession(projectDirs: string[], key: string, opts: { roots?: TerminalRoots; nowMs?: number } = {}): { meta: DiscoveredFile; detail: TerminalSessionDetail } | null {
  if (!TERMINAL_KEY.test(key)) return null;
  const roots = opts.roots ?? defaultTerminalRoots();
  const meta = discoverFiles(projectDirs, roots, key).find((f) => f.key === key);
  if (!meta) return null;
  return { meta, detail: parseSessionFile(meta, opts.nowMs ?? Date.now(), true) };
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function codexRolloutId(file: string): string | null {
  const id = /(?:^|-)([0-9a-f-]{36})\.jsonl$/i.exec(file)?.[1];
  return id && uuid.test(id) ? id.toLowerCase() : null;
}
const codexFilename = (file: string, id: string) => codexRolloutId(file) === id.toLowerCase();

/** Check the provider's writer marker without opening, modifying or removing it. */
export function codexWriterPresent(roots: TerminalRoots, id: string): boolean {
  if (typeof id !== "string" || !uuid.test(id)) return false;
  const active = asDirs(roots.codex)[0];
  if (!active) return false;
  const locks = join(dirname(active), "thread-writer-locks");
  return !!safeStatNoSymlink(locks)?.isDirectory() && !!safeStatNoSymlink(join(locks, id + ".lock"));
}

function subagentSource(source: unknown): boolean {
  if (typeof source === "string") return /^sub[_-]?agent\b/i.test(source);
  if (!source || typeof source !== "object") return false;
  return Object.entries(source).some(([key, value]) => /^(?:sub[_-]?agent|thread_spawn)$/i.test(key) ||
    (/^(?:type|kind)$/i.test(key) && typeof value === "string" && /^sub[_-]?agent\b/i.test(value)));
}

/** Resolve only an unambiguous active rollout. Archived and child sessions stay preview-only. */
export function codexDesktopSession(projectDir: string, roots: TerminalRoots, id: string): { id: string; key: string } | null {
  if (typeof id !== "string" || !uuid.test(id)) return null;
  const active = asDirs(roots.codex)[0];
  if (!active) return null;
  const files: { file: string; mtimeMs: number; size: number }[] = [];
  scanJsonlFiles(active, 3, files, id);
  if (files.length !== 1) return null;
  const file = files[0]!.file;
  const found = nativeIdentity({ file, agent: "codex", worktree: null }, projectDir, roots);
  return found === id ? { id, key: keyFor("codex", file) } : null;
}

// Internal identity only. A path mention can suggest a mirror, never authorize a resume.
export function nativeIdentity(meta: Pick<DiscoveredFile, "file" | "agent" | "worktree" | "ambiguousCodexId">, project: string, roots: TerminalRoots): string | null {
  if (meta.worktree || meta.ambiguousCodexId) return null;
  const same = (a: string, b: string) => process.platform === "win32" ? normPath(a) === normPath(b) : resolve(a) === resolve(b);
  try {
    if (meta.agent === "antigravity") {
      const dir = dirname(dirname(dirname(meta.file)));
      const id = basename(dir);
      const cli = asDirs(roots.antigravity)[0];
      // The server additionally requires a matching project receipt and idle provider status.
      return cli && same(dirname(dir), cli) && uuid.test(id) ? id : null;
    }
    const first = readHeadUtf8(meta.file, MAX_METADATA_BYTES).split("\n");
    for (const line of first) {
      if (!line.startsWith("{")) continue;
      const row = JSON.parse(line);
      if (meta.agent === "codex" && row.type === "session_meta") {
        const { id, cwd, source } = row.payload ?? {};
        const active = asDirs(roots.codex)[0];
        return active && resolve(meta.file).startsWith(resolve(active) + sep) &&
          typeof id === "string" && uuid.test(id) && codexFilename(basename(meta.file), id) &&
          typeof cwd === "string" && isAbsolute(cwd) && same(cwd, project) && !subagentSource(source) ? id : null;
      }
      if (meta.agent === "claude" && row.sessionId) {
        return typeof row.sessionId === "string" && uuid.test(row.sessionId) &&
          same(meta.file, join(roots.claude, claudeSlug(project), row.sessionId + ".jsonl")) &&
          typeof row.cwd === "string" && same(row.cwd, project) && !row.isSidechain ? row.sessionId : null;
      }
    }
  } catch { /* Incomplete or unavailable metadata is preview-only. */ }
  return null;
}

/** Read-only Antigravity CLI terminal usage rows for the bottom-left Usage rail. */
export function antigravitySpendRows(projectDirs: string[], sinceDay: string, configDir?: string, opts: { roots?: TerminalRoots } = {}): SpendRow[] {
  const roots = opts.roots ?? defaultTerminalRoots();
  const agyFiles = discoverFiles(projectDirs, { claude: "", codex: "", antigravity: roots.antigravity });
  const byKey = new Map<string, SpendRow>();
  for (const meta of agyFiles) {
    let text: string;
    try { text = readFileSync(meta.file, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line || line[0] !== "{") continue;
      let o: any;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type !== "PLANNER_RESPONSE") continue;
      const day = typeof o.created_at === "string" && o.created_at.length >= 10 ? o.created_at.slice(0, 10) : new Date(meta.mtimeMs).toISOString().slice(0, 10);
      if (day < sinceDay) continue;
      const model = typeof o.model === "string" && o.model ? o.model : "antigravity";
      const input = Number(o.input_tokens || 0);
      const cacheRead = Number(o.cache_read_tokens || 0);
      const output = Number(o.output_tokens || 0);
      if (!input && !cacheRead && !output) continue;
      const k = `${day}\0${model}`;
      const existing = byKey.get(k) ?? { day, client: "antigravity", model, requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 };
      existing.requests += 1;
      existing.input += input;
      existing.cacheRead += cacheRead;
      existing.output += output;
      const p = priceOf(model, configDir);
      if (!p) existing.costUsd = null;
      else if (existing.costUsd !== null) {
        existing.costUsd += (input * p.input + cacheRead * p.cacheRead + output * p.output) / 1_000_000;
      }
      byKey.set(k, existing);
    }
  }
  return [...byKey.values()];
}

export interface QuotaWindow {
  remainingPct: number;
  usedPct: number;
  windowMinutes: number;
  resetsAt: string | null;
  resetPassed: boolean;
}

export interface ProviderQuota {
  agent: TerminalAgent;
  planType: string | null;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  extraWindows?: { label: string; window: QuotaWindow }[];
  observedAt: string;
}

export type ProviderQuotas = Partial<Record<TerminalAgent, ProviderQuota>>;

function normalizeQuotaWindow(raw: any, nowMs: number): QuotaWindow | null {
  if (!raw || typeof raw.used_percent !== "number" || !Number.isFinite(raw.used_percent)) return null;
  const resetsSec = typeof raw.resets_at === "number" && Number.isFinite(raw.resets_at) ? raw.resets_at : null;
  const resetPassed = resetsSec !== null && resetsSec * 1000 <= nowMs;
  const usedPct = resetPassed ? 0 : Math.max(0, Math.min(100, Math.round(raw.used_percent)));
  return {
    remainingPct: 100 - usedPct,
    usedPct,
    windowMinutes: typeof raw.window_minutes === "number" && raw.window_minutes > 0 ? Math.round(raw.window_minutes) : 300,
    resetsAt: resetsSec !== null ? new Date(resetsSec * 1000).toISOString() : null,
    resetPassed,
  };
}

/** Parse tab/column output from `agy usage` into a structured Antigravity ProviderQuota. */
export function parseAntigravityUsage(text: string, nowMs = Date.now()): ProviderQuota | null {
  let primary: QuotaWindow | null = null;
  let secondary: QuotaWindow | null = null;
  const extraWindows: { label: string; window: QuotaWindow }[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 3) continue;
    const pool = parts[0]!;
    const windowName = parts[1]!;
    const pctMatch = /^(\d{1,3})%$/.exec(parts[2]!);
    if (!pctMatch) continue;
    const rawRem = Math.max(0, Math.min(100, Number(pctMatch[1])));
    const resetStr = parts[3] && !Number.isNaN(Date.parse(parts[3])) ? new Date(parts[3]).toISOString() : null;
    const resetPassed = resetStr !== null && Date.parse(resetStr) <= nowMs;
    const remainingPct = resetPassed ? 100 : rawRem;
    const isWeekly = /week/i.test(windowName);
    const window: QuotaWindow = {
      remainingPct,
      usedPct: 100 - remainingPct,
      windowMinutes: isWeekly ? 10080 : 300,
      resetsAt: resetStr,
      resetPassed,
    };
    if (/gemini/i.test(pool)) {
      if (isWeekly) secondary = window;
      else primary = window;
    } else {
      const shortPool = /claude|gpt/i.test(pool) ? "Claude/GPT" : safeText(pool, 16);
      extraWindows.push({ label: `${shortPool} ${isWeekly ? "Weekly" : "5h"}`, window });
    }
  }
  if (!primary && !secondary && !extraWindows.length) return null;
  return {
    agent: "antigravity",
    planType: null,
    primary,
    secondary,
    ...(extraWindows.length ? { extraWindows } : {}),
    observedAt: new Date(nowMs).toISOString(),
  };
}

let agyQuotaCache: { expiresAt: number; quota: ProviderQuota | null } | null = null;

function readAntigravityQuota(nowMs: number): ProviderQuota | null {
  if (agyQuotaCache && nowMs < agyQuotaCache.expiresAt) return agyQuotaCache.quota;
  let quota: ProviderQuota | null = null;
  try {
    const bin = resolveSendTargetBin("antigravity");
    if (bin) {
      const r = spawnSync(bin.file, [...bin.args, "usage"], { encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      if (r.status === 0 && r.stdout) quota = parseAntigravityUsage(r.stdout, nowMs);
    }
  } catch { /* best-effort read-only telemetry */ }
  agyQuotaCache = { expiresAt: nowMs + 60_000, quota };
  return quota;
}

/**
 * Read account-wide local plan rate-limit telemetry where the CLI records it on disk (Codex
 * Desktop/CLI `event_msg:token_count` `rate_limits`) and optionally via `agy usage`.
 * Strictly read-only, zero fake estimates.
 */
export function readProviderQuotas(opts: { roots?: TerminalRoots; nowMs?: number; includeAgyUsage?: boolean } = {}): ProviderQuotas {
  const roots = opts.roots ?? defaultTerminalRoots();
  const nowMs = opts.nowMs ?? Date.now();
  const out: ProviderQuotas = {};
  const codexDirs = asDirs(roots.codex).filter((d) => existsSync(d));
  if (codexDirs.length) {
    const files: { file: string; mtimeMs: number; size: number }[] = [];
    for (const dir of codexDirs) scanJsonlFiles(dir, 3, files);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let bestCodex: { quota: ProviderQuota; tsMs: number } | null = null;
    for (const f of files.slice(0, 20)) {
      let tail: string;
      try { tail = readTailUtf8(f.file, f.size, 256 * 1024); } catch { continue; }
      let latestRl: any = null;
      let latestTs = new Date(f.mtimeMs).toISOString();
      for (const line of tail.split("\n")) {
        if (!line || line[0] !== "{" || !line.includes('"rate_limits"')) continue;
        let o: any;
        try { o = JSON.parse(line); } catch { continue; }
        const rl = o?.payload?.rate_limits;
        if (rl && (rl.primary || rl.secondary)) {
          latestRl = rl;
          if (typeof o.timestamp === "string" && !Number.isNaN(Date.parse(o.timestamp))) latestTs = o.timestamp;
        }
      }
      if (latestRl) {
        const tsMs = Date.parse(latestTs) || 0;
        if (!bestCodex || tsMs > bestCodex.tsMs) {
          bestCodex = {
            tsMs,
            quota: {
              agent: "codex",
              planType: typeof latestRl.plan_type === "string" ? safeText(latestRl.plan_type, 24) : null,
              primary: normalizeQuotaWindow(latestRl.primary, nowMs),
              secondary: normalizeQuotaWindow(latestRl.secondary, nowMs),
              observedAt: latestTs,
            },
          };
        }
      }
    }
    if (bestCodex) out.codex = bestCodex.quota;
  }
  if (opts.includeAgyUsage) {
    const agy = readAntigravityQuota(nowMs);
    if (agy) out.antigravity = agy;
  }
  return out;
}

export function fileStamp(file: string): string {
  try {
    const st = statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}
