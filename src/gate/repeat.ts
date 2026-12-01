/**
 * Repeat skip: an agent that reads something it already has, unchanged, pays for the same
 * tokens twice, and again on every later turn because both copies stay in the conversation.
 *
 * Files: PostToolUse records each successful read by what it actually returned (the whole
 * file, or an exact line window) along with the file's size and mtime at that moment. Shell
 * reads count too: a whole-file dump (`cat file`) as the whole file, and a ranged print
 * (`sed -n '40,80p' file`, `head -n 40 file`, `Get-Content file -TotalCount 40`) as its lines;
 * an image Read as the whole image. PreToolUse then spots a request already covered by an
 * earlier read of the unchanged file: the same window, a window inside one already read, or
 * any window of a file read whole, whichever way each was read.
 *
 * Tool results: an MCP call or command whose result is byte-identical to one this agent
 * already received is replaced with a pointer to the earlier copy.
 *
 * Claude Code already answers an exact repeat of a Read itself ("file unchanged"), so for it
 * only the cases it misses fire here (a narrower window, a Read after a shell print, a shell
 * print after a Read, an image read again); agents without that, such as Codex, Cursor and
 * Gemini CLI, get every case.
 *
 * Safety, in order of importance:
 *  - per agent: a subagent has its own context and never inherits the main agent's reads;
 *  - any change resets: size, mtime (so the agent's own edits);
 *  - compaction resets: after a summary the earlier text is gone, so the next read is full;
 *  - only reads that completed are recorded, so a failed read is never "already seen".
 * State lives in one small file per project; a lost write only means a full re-read.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { writeAtomic } from "../util/atomic.js";

/** `shell`: the windows of `windows` that a shell command printed, not a Read (Claude Code's own repeat check knows only its Reads). */
type Entry = { size: number; mtimeMs: number; turn: number; windows: string[]; shell?: string[] };
type Output = { turn: number; chars: number; call?: string };
type Store = { session: string; reads: Record<string, Entry>; outputs?: Record<string, Output> };

const MAX_ENTRIES = 2000;
const MAX_WINDOWS = 20;
const storePath = (snoutDir: string) => join(snoutDir, "reads.json");
const dbPath = (snoutDir: string) => join(snoutDir, "reads.sqlite");

type Sqlite = typeof import("node:sqlite");
let sqliteMod: Sqlite | null | undefined;
function getSqlite(): Sqlite | null {
  if (process.env.SNOUT_INDEX === "off") return null;
  if (sqliteMod !== undefined) return sqliteMod;
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (/sqlite/i.test(typeof w === "string" ? w : w?.message ?? "")) return;
    return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqliteMod = createRequire(import.meta.url)("node:sqlite") as Sqlite;
  } catch {
    sqliteMod = null;
  } finally {
    process.emitWarning = emit;
  }
  return sqliteMod;
}

const dbs = new Map<string, DatabaseSync>();
function openReadsDb(snoutDir: string): DatabaseSync | null {
  const mod = getSqlite();
  if (!mod || !existsSync(snoutDir)) return null;
  const file = dbPath(snoutDir);
  const hit = dbs.get(file);
  if (hit) return hit;
  try {
    const db = new mod.DatabaseSync(file);
    db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS reads (
        session TEXT NOT NULL, k TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
        turn INTEGER NOT NULL, windows TEXT NOT NULL, shell TEXT NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY (session, k)
      );
      CREATE TABLE IF NOT EXISTS outputs (
        session TEXT NOT NULL, k TEXT NOT NULL, turn INTEGER NOT NULL, chars INTEGER NOT NULL,
        call_id TEXT, seq INTEGER NOT NULL,
        PRIMARY KEY (session, k)
      );
    `);
    dbs.set(file, db);
    return db;
  } catch {
    return null;
  }
}

export function closeReadsDb(snoutDir: string): void {
  const file = dbPath(snoutDir);
  const db = dbs.get(file);
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    dbs.delete(file);
  }
}

function withTx<R>(snoutDir: string, fn: (db: DatabaseSync) => R): R | undefined {
  const db = openReadsDb(snoutDir);
  if (!db) return undefined;
  try {
    db.exec("BEGIN IMMEDIATE");
    const out = fn(db);
    db.exec("COMMIT");
    return out;
  } catch {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    closeReadsDb(snoutDir);
    return undefined;
  }
}

function load(snoutDir: string, session: string): Store {
  try {
    const s = JSON.parse(readFileSync(storePath(snoutDir), "utf8")) as Store;
    if (s.session === session && s.reads && typeof s.reads === "object") return s;
  } catch {
    // missing or unreadable: start fresh
  }
  return { session, reads: {} };
}

function trim<T>(map: Record<string, T>): void {
  const keys = Object.keys(map);
  if (keys.length > MAX_ENTRIES) for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[k];
}

function save(snoutDir: string, store: Store): void {
  try {
    trim(store.reads);
    if (store.outputs) trim(store.outputs);
    writeAtomic(storePath(snoutDir), JSON.stringify(store));
  } catch {
    // best effort: without the record the next read is simply full
  }
}

/** The window a Read asks for: "full", or "start:count" for an offset/limit read. */
export function requestedWindow(toolInput: Record<string, unknown> | undefined): string {
  const t = toolInput ?? {};
  const limit = Number(t.limit);
  if (!Number.isFinite(limit) || limit <= 0) return "full";
  const offset = Math.max(1, Number(t.offset) || 1);
  return `${offset}:${limit}`;
}

/** The window a Read actually returned, from its tool_response; null when it did not succeed. */
export function returnedWindow(toolResponse: unknown): string | null {
  const file = (toolResponse as { file?: { startLine?: number; numLines?: number; totalLines?: number } } | undefined)?.file;
  if (!file || typeof file.numLines !== "number") return null;
  const start = Number(file.startLine) || 1;
  const total = Number(file.totalLines) || file.numLines;
  if (start <= 1 && file.numLines >= total) return "full";
  return `${start}:${file.numLines}`;
}

const span = (w: string): [number, number] => {
  const [s, n] = w.split(":").map(Number);
  return [s!, s! + n! - 1];
};

/** The recorded window that already holds everything `want` would return, if any. */
export function coveringWindow(have: string[], want: string): string | null {
  if (have.includes(want)) return want;
  if (have.includes("full")) return "full";
  if (want === "full") return null;
  const [a, b] = span(want);
  return have.find((w) => w !== "full" && span(w)[0] <= a && span(w)[1] >= b) ?? null;
}

const keyOf = (agentId: string | undefined, rel: string) => `${agentId || "main"}\u0000${rel}`;

function statOf(absPath: string): { size: number; mtimeMs: number } | null {
  try {
    const s = statSync(absPath);
    return s.isFile() ? { size: s.size, mtimeMs: Math.round(s.mtimeMs) } : null;
  } catch {
    return null;
  }
}

/** Called from PostToolUse after a Read, or a shell command that printed a file or some of its lines, completed. */
export function rememberRead(snoutDir: string, session: string, agentId: string | undefined, absPath: string, rel: string, window: string, turn: number, viaShell = false): void {
  const st = statOf(absPath);
  if (!st || !existsSync(snoutDir)) return;
  const key = keyOf(agentId, rel);
  const done = withTx(snoutDir, (db) => {
    const row = db.prepare("SELECT size, mtime_ms, windows, shell FROM reads WHERE session = ? AND k = ?").get(session, key) as
      { size: number; mtime_ms: number; windows: string; shell: string } | undefined;
    const same = !!row && row.size === st.size && row.mtime_ms === st.mtimeMs;
    const prevWindows: string[] = same ? JSON.parse(row.windows) : [];
    const prevShell: string[] = same ? JSON.parse(row.shell) : [];
    const windows = prevWindows.filter((w) => w !== window).concat([window]).slice(-MAX_WINDOWS);
    const shell = prevShell.filter((w) => w !== window).concat(viaShell ? [window] : []).slice(-MAX_WINDOWS);
    db.prepare(
      "INSERT OR REPLACE INTO reads (session, k, size, mtime_ms, turn, windows, shell, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(session, key, st.size, st.mtimeMs, turn, JSON.stringify(windows), JSON.stringify(shell), Date.now());
    db.prepare(
      "DELETE FROM reads WHERE session = ? AND k NOT IN (SELECT k FROM reads WHERE session = ? ORDER BY seq DESC LIMIT ?)",
    ).run(session, session, MAX_ENTRIES);
    return true;
  });
  if (done) return;
  const store = load(snoutDir, session);
  const prior = store.reads[key];
  const same = prior && prior.size === st.size && prior.mtimeMs === st.mtimeMs;
  const windows = same ? prior.windows.filter((w) => w !== window) : [];
  windows.push(window);
  // A window Read last returned is Claude Code's to answer again; one only a shell printed is not.
  const shell = (same ? (prior.shell ?? []).filter((w) => w !== window) : []).concat(viaShell ? [window] : []);
  delete store.reads[key]; // re-insert so the newest reads survive trimming
  store.reads[key] = { ...st, turn, windows: windows.slice(-MAX_WINDOWS), ...(shell.length ? { shell: shell.slice(-MAX_WINDOWS) } : {}) };
  save(snoutDir, store);
}

/**
 * The earlier read that already holds what this request would return, if the file is
 * unchanged since. `native` is true for agents that answer exact repeats themselves, so only
 * a request covered by a different window counts.
 */
export function repeatOf(snoutDir: string, session: string, agentId: string | undefined, absPath: string, rel: string, window: string, native = false): { turn: number; window: string; viaShell: boolean } | null {
  const key = keyOf(agentId, rel);
  let prior: Entry | undefined;
  const db = openReadsDb(snoutDir);
  if (db) {
    try {
      const row = db.prepare("SELECT size, mtime_ms, turn, windows, shell FROM reads WHERE session = ? AND k = ?").get(session, key) as
        { size: number; mtime_ms: number; turn: number; windows: string; shell: string } | undefined;
      if (row) prior = { size: row.size, mtimeMs: row.mtime_ms, turn: row.turn, windows: JSON.parse(row.windows), shell: JSON.parse(row.shell) };
    } catch {
      closeReadsDb(snoutDir);
      prior = load(snoutDir, session).reads[key];
    }
  } else {
    prior = load(snoutDir, session).reads[key];
  }
  if (!prior || !Array.isArray(prior.windows)) return null;
  const st = statOf(absPath);
  if (!st || st.size !== prior.size || st.mtimeMs !== prior.mtimeMs) return null;
  const covering = coveringWindow(prior.windows, window);
  const viaShell = !!covering && (prior.shell ?? []).includes(covering);
  // The agent answers an exact repeat of its own Read itself; not one of a window only a shell printed.
  if (!covering || (native && covering === window && !viaShell)) return null;
  return { turn: prior.turn, window: covering, viaShell };
}

/** Results shorter than this are cheaper to repeat than to point at. */
export const MIN_REPEAT_CHARS = 800;

const outputKey = (agentId: string | undefined, tool: string, text: string) =>
  `${agentId || "main"}\u0000${tool}\u0000${createHash("sha256").update(text).digest("hex").slice(0, 32)}`;

/**
 * Records a tool result and returns the earlier identical one this agent already received, if
 * any. Identical bytes, same tool, same agent, no compaction since: the copy is in context.
 * `call` is the tool_use_id: when several hook entries match one command, Claude Code runs the
 * hook once per entry for the same call, and that is not a repeat.
 */
export function repeatOutput(snoutDir: string, session: string, agentId: string | undefined, tool: string, text: string, turn: number, call?: string): Output | null {
  if (text.length < MIN_REPEAT_CHARS || !existsSync(snoutDir)) return null;
  const key = outputKey(agentId, tool, text);
  const res = withTx<Output | null>(snoutDir, (db) => {
    const row = db.prepare("SELECT turn, chars, call_id FROM outputs WHERE session = ? AND k = ?").get(session, key) as
      { turn: number; chars: number; call_id: string | null } | undefined;
    if (row) return row.call_id && row.call_id === call ? null : { turn: row.turn, chars: row.chars, ...(row.call_id ? { call: row.call_id } : {}) };
    db.prepare(
      "INSERT OR REPLACE INTO outputs (session, k, turn, chars, call_id, seq) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(session, key, turn, text.length, call ?? null, Date.now());
    db.prepare(
      "DELETE FROM outputs WHERE session = ? AND k NOT IN (SELECT k FROM outputs WHERE session = ? ORDER BY seq DESC LIMIT ?)",
    ).run(session, session, MAX_ENTRIES);
    return null;
  });
  if (res !== undefined) return res;
  const store = load(snoutDir, session);
  store.outputs ??= {};
  const prior = store.outputs[key];
  if (prior) return prior.call && prior.call === call ? null : prior;
  store.outputs[key] = { turn, chars: text.length, ...(call ? { call } : {}) };
  save(snoutDir, store);
  return null;
}

/** Compaction replaced the conversation with a summary: nothing earlier can be relied on. */
export function forgetReads(snoutDir: string, session: string): void {
  if (!existsSync(snoutDir)) return;
  const done = withTx(snoutDir, (db) => {
    db.prepare("DELETE FROM reads WHERE session = ?").run(session);
    db.prepare("DELETE FROM outputs WHERE session = ?").run(session);
    return true;
  });
  if (!done || existsSync(storePath(snoutDir))) save(snoutDir, { session, reads: {}, outputs: {} });
}
