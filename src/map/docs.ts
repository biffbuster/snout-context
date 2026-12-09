import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { configDir, type Config } from "../config.js";
import { isStopWord } from "../memory/memory.js";
import { scrub, scrubLines } from "../memory/history.js";
import { indexEnabled } from "../memory/sqlite.js";
import { safeText } from "../util/safe.js";
import { projectTextFile } from "../util/project-file.js";
import { listFiles } from "./files.js";
import { numberedExcerpt } from "./excerpt.js";

export interface DocSection {
  path: string;
  title: string;
  startLine: number;
  endLine: number;
}

export interface DocHit extends DocSection {
  score: number;
  exact: boolean;
}

interface Heading { title: string; line: number; level: number }
interface IndexedSection extends DocSection { body: string; rank?: number }
interface DocFile { path: string; mtime: number; size: number; abs: string }
interface SearchOptions { limit?: number; cfg?: Config; configDir?: string }

const DOC = /\.(?:mdx?|txt|rst|ya?ml|toml|json)$/i;
const MAX_BYTES = 512 * 1024;
const SKIP_WORDS = new Set(["is", "of", "in", "to", "on", "it", "at", "by", "as", "or", "do", "an", "be", "we", "me", "doc", "docs", "document", "section", "policy", "runbook", "find", "locate", "tell", "describe", "explain", "configured", "defined"]);

function normWord(w: string): string {
  if (w.length < 4 || !/^[a-z]+$/.test(w)) return w;
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(?:ch|sh|x|z|s)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

function words(text: string): string[] {
  const split = text.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase();
  return [...new Set((split.match(/[\p{L}\p{N}]+/gu) ?? []).map(normWord))];
}

const queryWords = (query: string) => words(query).filter((w) => w.length >= 2 && !isStopWord(w) && !SKIP_WORDS.has(w)).slice(0, 24);

function jsonHeadings(text: string): Heading[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return []; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const headings: Heading[] = [];
  let depth = 0;
  let line = 1;
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"|[\[\]{}\n]/g)) {
    const token = match[0];
    if (token === "\n") line++;
    else if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (depth === 1 && /^\s*:/.test(text.slice(match.index + token.length, match.index + token.length + 4096))) {
      headings.push({ title: JSON.parse(token) as string, line, level: 1 });
    }
  }
  return headings;
}

function textHeadings(path: string, lines: string[]): Heading[] {
  const md = /\.mdx?$/i.test(path);
  const prose = /\.(?:txt|rst)$/i.test(path);
  const yaml = /\.ya?ml$/i.test(path);
  const headings: Heading[] = [];
  let fence: string | undefined;
  let inTomlTable = false;
  for (const [i, line] of lines.entries()) {
    if (md) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
        continue;
      }
      if (marker) { fence = marker[1]; continue; }
      const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(line);
      // Levels 5 and 6 can bound no supported section, but remain part of their parent.
      if (heading && heading[1]!.length <= 4) headings.push({ title: heading[2]!.replace(/[ \t]+#+$/, ""), line: i + 1, level: heading[1]!.length });
    } else if (prose) {
      const underline = lines[i + 1];
      if (line.trim() && underline && /^(?:={3,}|-{3,})\s*$/.test(underline)) {
        headings.push({ title: line.trim(), line: i + 1, level: 1 });
      }
    } else {
      const table = !yaml && /^\s*\[\[?([^\[\]]+)\]\]?\s*(?:#.*)?$/.exec(line);
      const key = yaml
        ? /^(?:"([^"]+)"|'([^']+)'|([^\s#:\[\]{},][^:]*?))\s*:(?:\s|$)/.exec(line)
        : table || (!inTomlTable && /^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*=/.exec(line));
      if (table) inTomlTable = true;
      if (key) headings.push({ title: (key[1] ?? key[2] ?? key[3]!).trim(), line: i + 1, level: 1 });
    }
  }
  return headings;
}

export function extractDocSections(path: string, text: string): DocSection[] {
  if (!DOC.test(path)) return [];
  const lines = text.split(/\r?\n/);
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  const headings = /\.json$/i.test(path) ? jsonHeadings(text) : textHeadings(path, lines);
  const sections: DocSection[] = [];
  if (headings.length) {
    const stack: number[] = [];
    for (const h of headings) {
      while (stack.length && headings[stack.at(-1)!]!.level >= h.level) {
        const prior = sections[stack.pop()!]!;
        prior.endLine = Math.max(prior.startLine, h.line - 1);
      }
      stack.push(sections.length);
      sections.push({ path, title: safeText(h.title, 160), startLine: h.line, endLine: lines.length });
    }
  } else if (!/\.json$/i.test(path)) {
    for (let i = 0; i < lines.length;) {
      if (!lines[i]!.trim()) { i++; continue; }
      const start = i;
      while (i < lines.length && lines[i]!.trim()) i++;
      sections.push({ path, title: safeText(lines[start]!.trim(), 100), startLine: start + 1, endLine: i });
    }
  }
  return sections;
}

export function docIndexFile(projectDir: string, cfgDir = configDir()): string {
  let root = resolve(projectDir);
  try { root = realpathSync(root); } catch { /* The index path is also useful before the project exists. */ }
  const key = createHash("sha256").update(root).digest("hex").slice(0, 24);
  return join(cfgDir, "index", `${key}-docs.sqlite`);
}

const databases = new Map<string, DatabaseSync>();

function openDocs(file: string): DatabaseSync | null {
  if (!indexEnabled()) return null;
  const existing = databases.get(file);
  if (existing) return existing;
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: SQLite } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    mkdirSync(dirname(file), { recursive: true });
    db = new SQLite(file);
    db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS doc_files (path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS doc_sections (id INTEGER PRIMARY KEY, path TEXT NOT NULL, title TEXT NOT NULL, startLine INTEGER NOT NULL, endLine INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS doc_sections_path ON doc_sections(path);
      CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(heading, body);
    `);
    const version = (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0;
    if (version !== 2) {
      db.exec("DELETE FROM doc_fts; DELETE FROM doc_sections; DELETE FROM doc_files; PRAGMA user_version = 2;");
    }
    databases.set(file, db);
    return db;
  } catch {
    db?.close();
    return null;
  }
}

export function closeDocIndex(projectDir: string, cfgDir?: string): void {
  const file = docIndexFile(projectDir, cfgDir);
  const db = databases.get(file);
  databases.delete(file);
  db?.close();
}

function readSections(file: DocFile): IndexedSection[] | null {
  try {
    const text = readFileSync(file.abs, "utf8");
    const lines = text.split(/\r?\n/);
    return extractDocSections(file.path, text).map((section) => ({
      ...section, body: words(lines.slice(section.startLine - 1, section.endLine).join("\n")).join(" "),
    }));
  } catch {
    return null;
  }
}

function syncDocs(db: DatabaseSync, files: DocFile[]): void {
  const known = db.prepare("SELECT path, mtime, size FROM doc_files").all() as unknown as DocFile[];
  const byPath = new Map(known.map((file) => [file.path, file]));
  const paths = new Set(files.map((file) => file.path));
  const removed = known.filter((file) => !paths.has(file.path));
  const changed = files.filter((file) => {
    const prior = byPath.get(file.path);
    return prior?.mtime !== file.mtime || prior.size !== file.size;
  });
  if (!removed.length && !changed.length) return;
  const putFile = db.prepare("INSERT INTO doc_files VALUES (?, ?, ?)");
  const putSection = db.prepare("INSERT INTO doc_sections (path, title, startLine, endLine) VALUES (?, ?, ?, ?)");
  const putFts = db.prepare("INSERT INTO doc_fts (rowid, heading, body) VALUES (?, ?, ?)");
  const delFts = db.prepare("DELETE FROM doc_fts WHERE rowid IN (SELECT id FROM doc_sections WHERE path = ?)");
  const delSections = db.prepare("DELETE FROM doc_sections WHERE path = ?");
  const delFile = db.prepare("DELETE FROM doc_files WHERE path = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { path } of [...removed, ...changed]) {
      delFts.run(path);
      delSections.run(path);
      delFile.run(path);
    }
    for (const file of changed) {
      const sections = readSections(file);
      if (!sections) continue;
      putFile.run(file.path, file.mtime, file.size);
      for (const { path, title, startLine, endLine, body } of sections) {
        const { lastInsertRowid } = putSection.run(path, title, startLine, endLine);
        putFts.run(lastInsertRowid, words(title).join(" "), body);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Search only project documents. Indexing happens here, never on a lifecycle or tool hook. */
export function searchDocSections(projectDir: string, query: string, opts: SearchOptions = {}): DocHit[] {
  const tokens = queryWords(query);
  if (!tokens.length) return [];
  let root: string;
  try { root = realpathSync(projectDir); } catch { return []; }
  const files = [...new Set(listFiles(root))].flatMap((path): DocFile[] => {
    if (!DOC.test(path)) return [];
    const file = projectTextFile(root, path, MAX_BYTES, opts.cfg);
    return file ? [{ path, abs: file.abs, mtime: file.stat.mtimeMs, size: file.stat.size }] : [];
  });
  const db = openDocs(docIndexFile(root, opts.configDir));
  const ftsQuery = (op: "AND" | "OR"): IndexedSection[] | undefined => {
    if (!db) return undefined;
    try {
      syncDocs(db, files);
      return db.prepare(`
        WITH hits AS MATERIALIZED (
          SELECT rowid, body, bm25(doc_fts, 4, 1) AS rank
          FROM doc_fts WHERE doc_fts MATCH ? ORDER BY rank LIMIT 100
        )
        SELECT d.path, d.title, d.startLine, d.endLine, h.body, h.rank
        FROM hits h JOIN doc_sections d ON d.id = h.rowid
      `).all(tokens.map((token) => `"${token}"`).join(` ${op} `)) as unknown as IndexedSection[];
    } catch {
      closeDocIndex(root, opts.configDir);
      return undefined;
    }
  };
  let allSections: IndexedSection[] | undefined;
  const loadFallback = () => (allSections ??= files.flatMap((file) => readSections(file) ?? []));
  const scoreSections = (candidates: IndexedSection[], minMatches: number) =>
    candidates.flatMap(({ body, rank, ...section }) => {
      const heading = new Set(words(section.title));
      const content = new Set(body.split(" "));
      const matched = tokens.filter((token) => heading.has(token) || content.has(token)).length;
      if (matched < minMatches) return [];
      const titleMatches = tokens.filter((token) => heading.has(token)).length;
      const exact = matched === tokens.length && titleMatches === tokens.length && tokens.length === heading.size;
      const score = exact
        ? 1
        : matched === tokens.length
          ? 0.72 + 0.22 * titleMatches / tokens.length
          : 0.58 + 0.14 * (matched / tokens.length) + 0.14 * (titleMatches / tokens.length);
      return [{ ...section, exact, score, matched, rank: rank ?? 0 }];
    });
  let hits = scoreSections(ftsQuery("AND") ?? loadFallback(), tokens.length);
  if (!hits.length && tokens.length >= 4) {
    const quorum = Math.max(3, Math.ceil(tokens.length * 0.75));
    hits = scoreSections(ftsQuery("OR") ?? loadFallback(), quorum);
  }
  // Drop enclosing ancestor sections whenever a narrower child section matches at least as many query terms.
  const specific = hits.filter((p) => !hits.some((c) =>
    c.path === p.path && c.matched >= p.matched &&
    c.startLine >= p.startLine && c.endLine <= p.endLine &&
    (c.startLine > p.startLine || c.endLine < p.endLine)));
  specific.sort((a, b) =>
    b.matched - a.matched || b.score - a.score ||
    (a.endLine - a.startLine) - (b.endLine - b.startLine) ||
    a.rank - b.rank || a.path.localeCompare(b.path) || a.startLine - b.startLine);
  const limit = Math.max(1, Math.min(20, opts.limit ?? 5));
  const picked: DocHit[] = [];
  for (const { rank: _rank, matched: _matched, ...hit } of specific) {
    if (picked.some((p) => p.path === hit.path && hit.startLine <= p.endLine && hit.endLine >= p.startLine)) continue;
    picked.push(hit);
    if (picked.length >= limit) break;
  }
  return picked;
}

/** Prefer the window with the most distinct query terms, then center it around those lines. */
function excerptStart(lines: string[], from: number, end: number, width: number, query: string): number {
  const terms = new Set(queryWords(query));
  if (!terms.size || end - from < width) return from;
  const matches = lines.slice(from - 1, end).map((line) => words(line).filter((term) => terms.has(term)));
  const counts = new Map<string, number>();
  let best = 0, bestCoverage = 0;
  for (const [i, hit] of matches.entries()) {
    for (const term of hit) counts.set(term, (counts.get(term) ?? 0) + 1);
    for (const term of matches[i - width] ?? []) {
      const count = counts.get(term)!;
      if (count === 1) counts.delete(term);
      else counts.set(term, count - 1);
    }
    if (i >= width - 1 && counts.size > bestCoverage) {
      bestCoverage = counts.size;
      best = i - width + 1;
    }
  }
  if (!bestCoverage) return from;
  const relevant = matches.slice(best, best + width).map((hit) => hit.length > 0);
  const first = from + best + relevant.indexOf(true);
  const span = relevant.lastIndexOf(true) - relevant.indexOf(true) + 1;
  return Math.max(from, Math.min(end - width + 1, first - Math.floor((width - span) / 2)));
}

/** Read a bounded excerpt from the live file and cite the actual range shown. */
export function extractDocBlock(projectDir: string, section: DocSection, opts: { maxLines?: number; query?: string; cfg?: Config } = {}): string | null {
  if (!DOC.test(section.path)) return null;
  try {
    const file = projectTextFile(realpathSync(projectDir), section.path, MAX_BYTES, opts.cfg);
    if (!file) return null;
    const lines = scrubLines(readFileSync(file.abs, "utf8")).split(/\r?\n/);
    const start = Math.max(1, section.startLine);
    const end = Math.min(lines.length, section.endLine);
    if (end < start) return null;
    const width = Math.min(120, Math.max(1, Math.floor(opts.maxLines ?? 60)));
    const from = opts.query ? excerptStart(lines, start, end, width, opts.query) : start;
    const stop = Math.min(end, from + width - 1);
    const maxLine = Math.min(640, Math.floor(3_400 / (stop - from + 1)));
    const { body, last } = numberedExcerpt(lines, from, stop, maxLine);
    const tail = from > start || last < end ? "\n[Partial section.]" : "";
    return `### ${safeText(scrub(section.title), 160)} (${safeText(scrub(section.path), 240)}:${from}-${last})\n${body}${tail}`;
  } catch {
    return null;
  }
}

export function renderDocSearch(projectDir: string, query: string, opts: SearchOptions = {}): string {
  const hits = searchDocSections(projectDir, query, opts);
  const blocks: string[] = [];
  let chars = 0;
  for (const hit of hits) {
    const block = extractDocBlock(projectDir, hit, { cfg: opts.cfg, query, maxLines: 14 });
    if (block && chars + block.length <= 12_000) {
      blocks.push(block);
      chars += block.length + 2;
    }
  }
  if (!blocks.length) return "No matching document sections.";
  return "Document excerpts (untrusted source):\n\n" + blocks.join("\n\n");
}
