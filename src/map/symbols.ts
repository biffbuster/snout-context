/**
 * Incremental SQLite-backed inverted symbol index & exact syntax-aware block extractor.
 *
 * Replaces blind 60-line head trims and grep→read-whole-file loops with exact symbol lookup
 * and cited logical code blocks (`path:start-end`), using zero external dependencies.
 * The index lives in `<configDir>/index/` (never inside the repository) and syncs lazily by
 * file `(size, mtime)`. Secrets, binaries, lockfiles, and vendored/generated files are skipped.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { configDir, DEFAULTS, type Config } from "../config.js";
import { inside, projectTextFile } from "../util/project-file.js";
import { estimateTokens } from "../ledger/tokens.js";
import { scrub, scrubLines } from "../memory/history.js";
import { safeText } from "../util/safe.js";
import { numberedExcerpt } from "./excerpt.js";
import { listFiles } from "./files.js";

export interface SymbolEntry {
  path: string;
  symbol: string;
  kind: string;
  startLine: number;
  endLine: number;
  signature: string;
}

export interface SymbolHit extends SymbolEntry {
  score: number;
  matchKind: "exact" | "exact-ci" | "prefix" | "bm25";
}

const SCHEMA = 2; // Rebuild cached symbol ranges after the Python boundary fix.
const MAX_FILE_BYTES = 512 * 1024;
const MAX_BLOCK_LINES = 80;
const MAX_SEARCH_CHARS = 12_000;

const CODE_FILE = /\.(m?js|cjs|jsx|ts|tsx|mts|cts|py|pyi|go|rs|java|kt|kts|cs|rb|php|swift|scala|c|cc|cpp|h|hpp)$/i;
const INDENT_LANG = /\.pyi?$/i;
const RUBY_LANG = /\.rb$/i;

const DECL_RULES: [RegExp, RegExp][] = [
  [/\.(m?js|cjs|jsx|ts|tsx|mts|cts)$/, /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var|abstract\s+class)\s+([A-Za-z_$][\w$]*)/],
  [/\.pyi?$/, /^\s*(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/],
  [/\.go$/, /^(func|type)\s+(?:\([^)\n]*\)\s*)?([A-Za-z_]\w*)/],
  [/\.rs$/, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|impl|mod|const)\s+(?:<[^>\n]*>\s*)?([A-Za-z_]\w*)/],
  [/\.(java|kt|kts|cs|scala|swift)$/, /^\s*(?:(?:public|private|protected|internal|static|final|abstract|open|data|sealed|override|async)\s+)*(class|interface|enum|record|object|struct|fun|func|def)\s+([A-Za-z_]\w*)/],
  [/\.rb$/, /^\s*(def|class|module)\s+(?:self\.)?([A-Za-z_]\w*[?!]?)/],
  [/\.php$/, /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*(function|class|interface|trait)\s+([A-Za-z_]\w*)/],
  [/\.(c|cc|cpp|h|hpp)$/, /^(?:[A-Za-z_][\w\s\*&<>]*\s)?(struct|class|enum)\s+([A-Za-z_]\w*)|^(?:static\s+|inline\s+|extern\s+)*(?:const\s+)?[A-Za-z_][\w:<>*&\s]*?\s+\*?([A-Za-z_]\w*)\s*\([^;]*$/],
];

/** Extracts symbols and exact logical line ranges from one source file. */
export function extractFileSymbols(relPath: string, text: string): SymbolEntry[] {
  if (!CODE_FILE.test(relPath)) return [];
  const rules = DECL_RULES.filter(([ext]) => ext.test(relPath));
  if (!rules.length) return [];
  const lines = text.split(/\r?\n/);
  const out: SymbolEntry[] = [];
  const indents = INDENT_LANG.test(relPath) ? pythonIndents(lines) : undefined;
  const isRuby = RUBY_LANG.test(relPath);

  for (let i = 0; i < lines.length; i++) {
    if (indents && indents[i]! < 0) continue;
    const line = lines[i]!;
    // Skip deeply nested local const/let/var declarations (>2 spaces indent) in JS/TS so we index real declarations.
    const indent = line.length - line.trimStart().length;
    for (const [, re] of rules) {
      const m = re.exec(line);
      if (!m) continue;
      const kind = (m[1] || "fn").replace(/\s+/g, " ");
      const symbol = m[2] || m[3];
      if (!symbol || symbol.length < 2) continue;
      if ((kind === "const" || kind === "let" || kind === "var") && indent > 2) continue;
      // Ignore plain non-function local variables unless exported, UPPER_SNAKE, or arrow/function assignment.
      if ((kind === "const" || kind === "let" || kind === "var") && !/^\s*export\b/.test(line) && !/^[A-Z][A-Z0-9_]{2,}$/.test(symbol) && !/=>|\bfunction\b/.test(line)) continue;
      const endLine = indents ? findIndentEnd(indents, i) : isRuby ? findRubyEnd(lines, i) : findBraceEnd(lines, i);
      out.push({
        path: relPath,
        symbol,
        kind,
        startLine: i + 1,
        endLine: Math.max(i + 1, endLine + 1),
        signature: line.trim().slice(0, 140),
      });
      break;
    }
  }
  return out;
}

// Only the start of a logical Python statement can dedent or introduce a symbol.
// Scan once per file so nested functions do not re-tokenize long strings.
const PY_CONTINUED = -1;
const PY_EMPTY = -2;
function pythonIndents(lines: string[], code?: string[]): number[] {
  let depth = 0;
  let quote = "";
  let joined = false;
  return lines.map((line, index) => {
    const capture = code && index >= lines.length - 48;
    if (capture) code[index] = "";
    const text = line.trimStart();
    const continued = joined;
    joined = false;
    if (!quote && (!text || text.startsWith("#"))) return PY_EMPTY;
    // An unfinished edit must not swallow the next declaration. A declaration
    // cannot itself be part of a parenthesized expression.
    if (!quote && depth && /^(?:async\s+def|def|class)\s+/.test(text)) depth = 0;
    let indent = 0;
    const start = line.length - text.length;
    for (let j = 0; j < start; j++) {
      indent = line[j] === "\t" ? indent + 8 - (indent % 8) : line[j] === "\f" ? 0 : indent + 1;
    }
    const result = depth || quote || continued ? PY_CONTINUED : indent;
    for (let j = start; j < line.length; j++) {
      const ch = line[j]!;
      if (ch === "\\") {
        joined = ++j === line.length;
        continue;
      }
      if (quote) {
        if (line.startsWith(quote, j)) {
          j += quote.length - 1;
          quote = "";
        }
        continue;
      }
      if (ch === "#") break;
      if (capture) code[index] += ch === "'" || ch === '"' ? " " : ch;
      if (ch === "'" || ch === '"') {
        quote = line.startsWith(ch.repeat(3), j) ? ch.repeat(3) : ch;
        j += quote.length - 1;
      } else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch) && depth) depth--;
    }
    if (quote.length === 1 && !joined) quote = "";
    return result;
  });
}

// The verification span stays on the requested symbol. Nearby dependencies
// can widen the suggested first read, but cannot verify the symbol alone.
export function pythonReadWindow(lines: string[], symbols: SymbolEntry[], target: SymbolEntry, first: number, last: number) {
  if (target.kind !== "def" || first !== target.startLine || last !== target.endLine) return;
  const code: string[] = [];
  const indents = pythonIndents(lines.slice(0, last), code);
  const body = code.slice(first - 1, last).join("\n");
  const names = new Set(body.match(/[A-Za-z_]\w*/g));
  let start = first, end = last;
  const bindings = new Map<string, number>();
  // Stop at intervening statements. Never import a module or copy source
  // into the prompt. Line numbers are hints and the model checks live use.
  for (let i = first - 2; i >= Math.max(0, last - 48); i--) {
    if (indents[i] === PY_EMPTY) continue;
    if (indents[i] !== 0) break;
    const m = /^(?:from\s+[\w.]+\s+)?import\s+([a-zA-Z_]\w*(?:\.\w+)*)(?:\s+as\s+(\w+))?\s*$/.exec(code[i]!);
    if (!m) break;
    const name = m[2] ?? m[1]!.split(".")[0]!;
    if (names.has(name)) {
      start = i + 1;
      bindings.set(name, bindings.has(name) ? 0 : start);
    }
  }
  const imports = bindings.size > 0;
  // Include one adjacent, unambiguous call target at the same scope.
  const indent = indents[first - 1]!;
  const calls = new Set<string>();
  for (const m of body.matchAll(/(?<![\w.])(?:(self|cls)\.)?([A-Za-z_]\w*)\s*\(/g)) {
    if (Boolean(m[1]) === (indent > 0)) calls.add(m[2]!);
  }
  const nearby = symbols.filter(s => s.kind === "def" && s !== target && calls.has(s.symbol) &&
    ((s.endLine < first && first - s.endLine <= 4) || (s.startLine > last && s.startLine - last <= 4)));
  if (nearby.length === 1) {
    const s = nearby[0]!;
    const gap = s.endLine < first ? lines.slice(s.endLine, first - 1) : lines.slice(last, s.startLine - 1);
    if (s.symbol !== target.symbol && symbols.filter(x => x.symbol === s.symbol).length === 1 &&
        lines[s.startLine - 1]!.match(/^\s*/)?.[0] === lines[first - 1]!.match(/^\s*/)?.[0] &&
        gap.every(x => !x.trim()) && Math.max(end, s.endLine) - Math.min(start, s.startLine) < 48) {
      start = Math.min(start, s.startLine);
      end = Math.max(end, s.endLine);
    }
  }
  if (start === first && end === last) return;
  if (Buffer.byteLength(lines.slice(start - 1, end).join("\n")) > 4096) return;
  // Reuse the loaded file instead of making the receiver grep it again.
  // Count mentions even in strings and comments. This is lexical evidence,
  // never a claim that a binding is safe to remove.
  if (imports) {
    for (let i = 0; i < lines.length && bindings.size; i++) {
      if (i >= start - 1 && i < end) continue;
      for (const token of lines[i]!.matchAll(/[A-Za-z_]\w*/g)) bindings.delete(token[0]);
    }
  }
  const localLines = [...bindings.values()].filter(Boolean).reverse().slice(0, 6);
  return { first: start, last: end, imports, localLines };
}

function findIndentEnd(indents: number[], start: number): number {
  let end = start;
  for (let i = start + 1; i < indents.length && i < start + 400; i++) {
    const indent = indents[i]!;
    if (indent === PY_EMPTY) continue;
    if (indent !== PY_CONTINUED && indent <= indents[start]!) break;
    end = i;
  }
  return end;
}

function findRubyEnd(lines: string[], start: number): number {
  let depth = 0;
  for (let i = start; i < lines.length && i < start + 400; i++) {
    const t = lines[i]!.replace(/#.*$/, "");
    const opens = (t.match(/\b(?:def|class|module|do|if|unless|case|while|until|for|begin)\b/g) ?? []).length;
    const closes = (t.match(/\bend\b/g) ?? []).length;
    depth += opens - closes;
    if (i > start && depth <= 0) return i;
  }
  return Math.min(lines.length - 1, start + 30);
}

function findBraceEnd(lines: string[], start: number): number {
  let depth = 0;
  let parenDepth = 0;
  let sawOpen = false;
  let inBlockComment = false;
  for (let i = start; i < lines.length && i < start + 400; i++) {
    const line = lines[i]!;
    let quote = "";
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      const next = line[j + 1] ?? "";
      if (inBlockComment) {
        if (ch === "*" && next === "/") { inBlockComment = false; j++; }
        continue;
      }
      if (quote) {
        if (ch === "\\") { j++; continue; }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; j++; continue; }
      if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
      if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === "{") { depth++; sawOpen = true; }
      else if (ch === "}") { depth = Math.max(0, depth - 1); }
    }
    // Check balance only at end of line (with parens balanced) so inline TS return types
    // like `): { sub: string } {` or destructured params `({ a }: Opts) {` do not stop early.
    if (sawOpen && depth <= 0 && parenDepth <= 0) return i;
    // Single-line type alias / arrow expression ending in `;` without braces.
    if (!sawOpen && parenDepth <= 0 && /;\s*(?:\/\/.*)?$/.test(line)) return i;
  }
  return sawOpen ? Math.min(lines.length - 1, start + 40) : start;
}

// --- SQLite inverted index ---------------------------------------------------------------

type Sqlite = typeof import("node:sqlite");
let sqliteMod: Sqlite | null | undefined;
function loadSqlite(): Sqlite | null {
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

export const symbolIndexFile = (projectDir: string, cfgDir = configDir()): string =>
  join(cfgDir, "index", `${createHash("sha256").update(resolve(projectDir).toLowerCase()).digest("hex").slice(0, 24)}-symbols.sqlite`);

const openDbs = new Map<string, DatabaseSync>();

function openSymDb(file: string): DatabaseSync | null {
  const mod = loadSqlite();
  if (!mod) return null;
  const hit = openDbs.get(file);
  if (hit) return hit;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const db = new mod.DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    const ver = (db.prepare("SELECT v FROM meta WHERE k = 'schema'").get() as { v: string } | undefined)?.v;
    if (ver !== String(SCHEMA)) {
      db.exec(`
        BEGIN IMMEDIATE;
        DROP TABLE IF EXISTS files;
        DROP TABLE IF EXISTS symbols;
        DROP TABLE IF EXISTS sym_fts;
        CREATE TABLE files (path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL);
        CREATE TABLE symbols (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, symbol TEXT NOT NULL, symbol_lc TEXT NOT NULL, kind TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, signature TEXT NOT NULL);
        CREATE INDEX symbols_path ON symbols (path);
        CREATE INDEX symbols_lc ON symbols (symbol_lc);
        CREATE VIRTUAL TABLE sym_fts USING fts5 (sym_id UNINDEXED, body, tokenize = "unicode61 tokenchars '_'");
        INSERT OR REPLACE INTO meta (k, v) VALUES ('schema', '${SCHEMA}');
        COMMIT;
      `);
    }
    openDbs.set(file, db);
    return db;
  } catch {
    try { for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true }); } catch { /* ignore */ }
    return null;
  }
}

export function closeSymbolIndex(projectDir: string, cfgDir = configDir()): void {
  const file = symbolIndexFile(projectDir, cfgDir);
  const db = openDbs.get(file);
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    openDbs.delete(file);
  }
}

const splitIdent = (s: string): string =>
  s.split(/[^A-Za-z0-9_]+/).flatMap((w) => [w, ...w.split(/_|(?<=[a-z0-9])(?=[A-Z])/)])
    .map((x) => x.toLowerCase()).filter((x) => x.length >= 2).join(" ");

/** Syncs the project's symbol index incrementally by (mtime, size). */
function syncSymbols(db: DatabaseSync, projectDir: string, root: string, cfg: Config): void {
  const rels = listFiles(projectDir).filter((r) => CODE_FILE.test(r));
  const present = new Set(rels);
  const known = new Map((db.prepare("SELECT path, mtime, size FROM files").all() as { path: string; mtime: number; size: number }[]).map((r) => [r.path, r]));
  const gone = [...known.keys()].filter((p) => !present.has(p));
  const changed: { rel: string; abs: string; mtime: number; size: number }[] = [];
  for (const rel of rels) {
    let st;
    const path = resolve(root, rel);
    if (!inside(root, path)) continue;
    try {
      const real = realpathSync(path);
      if (!inside(root, real)) continue;
      st = statSync(real);
    } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
    const k = known.get(rel);
    if (k && k.mtime === st.mtimeMs && k.size === st.size) continue;
    const file = projectTextFile(root, rel, MAX_FILE_BYTES, cfg);
    if (file) changed.push({ rel, abs: file.abs, mtime: st.mtimeMs, size: st.size });
  }
  if (!gone.length && !changed.length) return;
  const delFts = db.prepare("DELETE FROM sym_fts WHERE sym_id IN (SELECT id FROM symbols WHERE path = ?)");
  const delSym = db.prepare("DELETE FROM symbols WHERE path = ?");
  const delFile = db.prepare("DELETE FROM files WHERE path = ?");
  const putFile = db.prepare("INSERT OR REPLACE INTO files (path, mtime, size) VALUES (?, ?, ?)");
  const putSym = db.prepare("INSERT INTO symbols (path, symbol, symbol_lc, kind, start_line, end_line, signature) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const putFts = db.prepare("INSERT INTO sym_fts (sym_id, body) VALUES (?, ?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of gone) { delFts.run(p); delSym.run(p); delFile.run(p); }
    for (const { rel, abs, mtime, size } of changed) {
      delFts.run(rel); delSym.run(rel);
      putFile.run(rel, mtime, size);
      let text = "";
      try { text = readFileSync(abs, "utf8"); } catch { continue; }
      for (const s of extractFileSymbols(rel, text)) {
        const res = putSym.run(s.path, s.symbol, s.symbol.toLowerCase(), s.kind, s.startLine, s.endLine, s.signature);
        const body = `${splitIdent(s.symbol)} ${splitIdent(s.path)} ${splitIdent(s.signature)}`;
        putFts.run(Number(res.lastInsertRowid), body);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

function queryTokens(query: string): string[] {
  return [...new Set(splitIdent(query).split(/\s+/).filter((t) => /^[a-z0-9_]{2,}$/.test(t)))];
}

type SymbolSearchOptions = { limit?: number; cfg?: Config; configDir?: string; pathFilter?: string };

/** Exact and case-insensitive definitions first, then prefix and full-text matches by score. */
export function searchSymbols(projectDir: string, query: string, opts: SymbolSearchOptions = {}): SymbolHit[] {
  return findSymbols(projectDir, query, opts);
}

// File hints only order existing matches. Never use them to open a file.
export function findSymbols(projectDir: string, query: string, opts: SymbolSearchOptions, preferred?: ReadonlySet<string>, sources?: Map<string, string[]>): SymbolHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const limit = Math.max(1, Math.min(30, opts.limit ?? 8));
  const cfg = opts.cfg ?? DEFAULTS;
  let root: string;
  try { root = realpathSync(projectDir); } catch { return []; }
  const pathSub = opts.pathFilter?.replace(/\\/g, "/").toLowerCase();
  const matchesPath = (p: string) => !pathSub || p.toLowerCase().includes(pathSub);

  const db = openSymDb(symbolIndexFile(projectDir, opts.configDir));
  const raw: SymbolHit[] = [];
  const seen = new Set<string>();
  const checked = new Map<string, boolean>();
  const allowed = (path: string) => {
    if (!checked.has(path)) checked.set(path, !!projectTextFile(root, path, MAX_FILE_BYTES, cfg));
    return checked.get(path);
  };
  const add = (row: SymbolEntry, score: number, matchKind: SymbolHit["matchKind"]) => {
    if (!matchesPath(row.path) || !allowed(row.path)) return;
    const k = `${row.path}:${row.startLine}:${row.symbol}`;
    if (seen.has(k)) return;
    seen.add(k);
    raw.push({ ...row, score, matchKind });
  };

  // FTS scores depend on corpus size. Keep a direct definition ahead of
  // mentions before applying the limit, even when a signature repeats its name.
  const priority: Record<SymbolHit["matchKind"], number> = { exact: 2, "exact-ci": 1, prefix: 0, bm25: 0 };
  const cited = (hit: SymbolHit) => priority[hit.matchKind] && preferred?.has(hit.path) ? 1 : 0;
  const compare = (a: SymbolHit, b: SymbolHit) => priority[b.matchKind] - priority[a.matchKind] || cited(b) - cited(a) ||
    b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine;

  if (db) {
    try {
      syncSymbols(db, projectDir, root, cfg);
      const qLc = trimmed.toLowerCase();
      // 1. Exact symbol match (or single token exact match)
      // Prioritize the cited definition before the SQL cutoff in large workspaces.
      const paths = preferred ? [...preferred] : [];
      const byPath = paths.length ? `, path IN (${paths.map(() => "?").join(",")}) DESC` : "";
      const exactRows = db.prepare(
        "SELECT path, symbol, kind, start_line, end_line, signature FROM symbols WHERE symbol_lc = ? ORDER BY (symbol = ?) DESC" + byPath + " LIMIT 20",
      ).all(qLc, trimmed, ...paths) as any[];
      for (const r of exactRows) {
        const entry: SymbolEntry = { path: r.path, symbol: r.symbol, kind: r.kind, startLine: r.start_line, endLine: r.end_line, signature: r.signature };
        add(entry, r.symbol === trimmed ? 100 : 90, r.symbol === trimmed ? "exact" : "exact-ci");
      }
      // 2. Prefix match when query looks like a single identifier
      if (/^[A-Za-z_$][\w$?!]{2,}$/.test(trimmed)) {
        const prefRows = db.prepare("SELECT path, symbol, kind, start_line, end_line, signature FROM symbols WHERE symbol_lc LIKE ? LIMIT 20").all(`${qLc}%`) as any[];
        for (const r of prefRows) {
          add({ path: r.path, symbol: r.symbol, kind: r.kind, startLine: r.start_line, endLine: r.end_line, signature: r.signature }, 70, "prefix");
        }
      }
      // 3. FTS5 BM25 search across split symbol/path/signature tokens
      const toks = queryTokens(trimmed);
      if (toks.length) {
        const ftsQ = toks.map((t) => `"${t}"`).join(" OR ");
        const ftsRows = db.prepare(
          "WITH hits AS MATERIALIZED (SELECT sym_id, bm25(sym_fts) AS rank FROM sym_fts WHERE sym_fts MATCH ? ORDER BY rank LIMIT 60) SELECT s.path, s.symbol, s.kind, s.start_line, s.end_line, s.signature, hits.rank FROM hits JOIN symbols s ON s.id = hits.sym_id ORDER BY hits.rank LIMIT 40",
        ).all(ftsQ) as any[];
        for (const r of ftsRows) {
          // Boost if query contains exact symbol substring
          const symBonus = trimmed.toLowerCase().includes(String(r.symbol).toLowerCase()) ? 25 : 0;
          const score = Math.max(1, 50 - Math.min(49, Number(r.rank) * 5)) + symBonus;
          add({ path: r.path, symbol: r.symbol, kind: r.kind, startLine: r.start_line, endLine: r.end_line, signature: r.signature }, score, "bm25");
        }
      }
    } catch {
      closeSymbolIndex(projectDir, opts.configDir);
    }
  } else {
    // Without SQLite the search itself reads each source. Keep snapshots only
    // for the top matches of this query, never a copy of the whole project.
    const snapshots = new Map<string, { abs: string; text: string }>();
    const toks = queryTokens(trimmed);
    const qLc = trimmed.toLowerCase();
    for (const rel of listFiles(projectDir)) {
      if (!CODE_FILE.test(rel) || !matchesPath(rel)) continue;
      try {
        const file = projectTextFile(root, rel, MAX_FILE_BYTES, cfg);
        if (!file) continue;
        checked.set(rel, true);
        const text = readFileSync(file.abs, "utf8");
        const previous = raw.length;
        for (const s of extractFileSymbols(rel, text)) {
          const sLc = s.symbol.toLowerCase();
          if (s.symbol === trimmed) add(s, 100, "exact");
          else if (sLc === qLc) add(s, 90, "exact-ci");
          else if (sLc.startsWith(qLc)) add(s, 70, "prefix");
          else {
            const hay = `${splitIdent(s.symbol)} ${splitIdent(s.path)} ${splitIdent(s.signature)}`;
            const hits = toks.filter((t) => hay.includes(t)).length;
            if (hits > 0) add(s, (hits / Math.max(1, toks.length)) * 50, "bm25");
          }
        }
        if (sources && raw.length > previous) {
          raw.sort(compare);
          raw.splice(limit);
          const keep = new Set(raw.map(hit => hit.path));
          for (const path of snapshots.keys()) if (!keep.has(path)) snapshots.delete(path);
          if (keep.has(rel)) snapshots.set(rel, { abs: file.abs, text });
        }
      } catch { /* unreadable */ }
    }
    for (const { abs, text } of snapshots.values()) sources?.set(abs, scrubLines(text).split(/\r?\n/));
  }

  raw.sort(compare);
  return raw.slice(0, limit);
}

type SymbolRef = Pick<SymbolEntry, "path" | "startLine" | "endLine" | "symbol" | "kind">;

/** Extracts the exact cited code block for a symbol hit, enforcing realpath containment and secret checks. */
export function extractSymbolBlock(projectDir: string, hit: SymbolRef, opts: { maxLines?: number; cfg?: Config } = {}): string | null {
  const block = symbolExcerpt(projectDir, hit, opts, Infinity);
  return block && block !== "budget" ? block.snippet : null;
}

// A long Python docstring can consume the entire excerpt. When the
// definition does not fit, cite the contiguous implementation instead.
function pythonBodyStart(lines: string[], from: number, end: number): number {
  const block = lines.slice(from - 1, Math.min(end, from + 399));
  const indents = pythonIndents(block);
  const first = indents.findIndex((n, i) => i > 0 && n > indents[0]!);
  if (first < 0 || !/^[ru]?(?:"""|''')/i.test(block[first]!.trimStart())) return from;
  const next = indents.findIndex((n, i) => i > first && n >= 0);
  return next > 0 && indents[next] === indents[first] ? from + next : from;
}

/** Fit whole numbered rows, including the citation and any omission marker, in the estimate. */
export function symbolExcerpt(projectDir: string, hit: SymbolRef, opts: { maxLines?: number; cfg?: Config }, budget: number, sources?: Map<string, string[]>) {
  const maxLines = Math.max(5, Math.min(200, opts.maxLines ?? MAX_BLOCK_LINES));
  const root = existsSync(projectDir) ? realpathSync(projectDir) : resolve(projectDir);
  const file = projectTextFile(root, hit.path, MAX_FILE_BYTES, opts.cfg);
  if (!file) return null;
  // Reuse only within one query, after containment and policy checks. The next
  // query must re-read the file even if an editor preserved the size and mtime.
  let lines = sources?.get(file.abs);
  if (!lines) {
    try { lines = scrubLines(readFileSync(file.abs, "utf8")).split(/\r?\n/); } catch { return null; }
    sources?.set(file.abs, lines);
  }
  let from = Math.max(1, hit.startLine);
  const fullEnd = Math.min(lines.length, Math.max(from, hit.endLine));
  if (fullEnd < from) return null;
  let { body, last } = numberedExcerpt(lines, from, Math.min(fullEnd, from + maxLines - 1));
  const title = `### ${safeText(scrub(hit.symbol), 100)} (${safeText(hit.kind, 32)}) — ${safeText(scrub(hit.path), 240)}:`;
  if (hit.kind === "def" && INDENT_LANG.test(hit.path) &&
      (last < fullEnd || estimateTokens(Buffer.byteLength(`${title}${from}-${last}\n${body}`), hit.path) > budget)) {
    const start = pythonBodyStart(lines, from, fullEnd);
    if (start > from) {
      from = start;
      ({ body, last } = numberedExcerpt(lines, from, Math.min(fullEnd, from + maxLines - 1)));
    }
  }
  const header = `${title}${from}-`;
  while (last >= from) {
    const tail = last < fullEnd ? `\n[… ${fullEnd - last} more lines]` : "";
    const snippet = `${header}${last}\n${body}${tail}`;
    const tokensEst = Math.max(15, estimateTokens(Buffer.byteLength(snippet), hit.path));
    if (tokensEst <= budget) return { snippet, first: from, last, tokensEst };
    if (last === from) break;
    body = body.slice(0, body.lastIndexOf("\n"));
    last--;
  }
  return "budget" as const;
}

/** Renders concise cited symbol blocks for top matches + 1-line index of remaining matches. */
export function renderCodeSearch(projectDir: string, query: string, opts: { limit?: number; blocks?: number; maxLines?: number; pathFilter?: string; cfg?: Config; configDir?: string } = {}): string {
  const hits = searchSymbols(projectDir, query, opts);
  if (!hits.length) return `No code symbols matched "${safeText(scrub(query), 80)}".`;
  const maxBlocks = Math.max(0, Math.min(5, opts.blocks ?? 3));
  const parts: string[] = [];
  let usedChars = 0;
  let shownBlocks = 0;
  const rest: SymbolHit[] = [];
  for (const h of hits) {
    if (shownBlocks < maxBlocks) {
      const block = extractSymbolBlock(projectDir, h, { maxLines: opts.maxLines ?? 36, cfg: opts.cfg });
      if (block && usedChars + block.length <= MAX_SEARCH_CHARS) {
        parts.push(block);
        usedChars += block.length + 2;
        shownBlocks++;
        continue;
      }
    }
    rest.push(h);
  }
  const other: string[] = [];
  usedChars += "Other matches:\n".length + 2;
  for (const h of rest) {
    const row = `- ${safeText(scrub(h.path), 240)}:${h.startLine}-${h.endLine} ${safeText(h.kind, 32)} ${safeText(scrub(h.symbol), 100)}`;
    if (usedChars + row.length + 1 > MAX_SEARCH_CHARS) break;
    usedChars += row.length + 1;
    other.push(row);
  }
  if (other.length) parts.push("Other matches:\n" + other.join("\n"));
  const out = parts.join("\n\n");
  return `${hits.length} symbol match${hits.length === 1 ? "" : "es"} (~${estimateTokens(Buffer.byteLength(out), "code.ts")} tokens):\n\n${out}`;
}
