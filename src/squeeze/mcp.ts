/**
 * Trims large MCP tool results before the agent reads them: browser snapshots, PR diffs and
 * issue lists, query results, fetched pages. Same contract as Squeeze: only successful calls
 * reach here (a failed MCP call fires PostToolUseFailure, which can't be rewritten), the full
 * result is saved, and anything that can't be trimmed safely is passed through unchanged.
 *
 * What it does, in order of safety:
 *   JSON  re-serialised compactly; arrays past MAX_ITEMS keep head items whole and list the rest
 *         one line each by their naming fields (number, id, title…), or just a count. When the
 *         remaining items contain high-signal records (prompt/query matches, errors/failures,
 *         >=3-sigma numeric outliers, or rare schema keys), those records plus the newest tail
 *         items are promoted whole so the agent solves the task in one turn without extra greps.
 *         Strings past MAX_STRING are cut with their length noted. Keys and structure stay.
 *   text  runs of blank lines collapsed, repeated lines counted, very long lines cut, and if
 *         still over budget, head, tail, and any prompt-matching middle lines are kept.
 * Images and other non-text blocks are never touched.
 *
 * Claude Code has its own cap for MCP output (MAX_MCP_OUTPUT_TOKENS, 25,000 by default) and
 * handles results above it itself, so this stays below that, as Squeeze does for Bash.
 */
export interface McpBlock {
  type: string;
  text?: string;
  [k: string]: unknown;
}

export interface TrimMcpOptions {
  /** Distinctive terms/IDs from the user's active prompt, used to promote matching records whole. */
  queryTerms?: readonly string[];
}

/**
 * An MCP result's blocks, in any of the shapes a hook receives it: a block list, `{ content }`, or
 * one string (how Claude Code passes a result of a single text block, as GitHub's server sends).
 */
export function mcpBlocks(response: unknown): McpBlock[] | null {
  if (typeof response === "string") return [{ type: "text", text: response }];
  if (Array.isArray(response)) return response as McpBlock[];
  const content = (response as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? (content as McpBlock[]) : null;
}

export interface McpTrimmed {
  /** The replacement, in the same shape the tool returned (a block list, `{ content }` or a string). */
  output: unknown;
  beforeChars: number;
  afterChars: number;
}

/** Results smaller than this are left alone (~800 tokens). */
const MIN_CHARS = 3200;
/** Text is trimmed toward this budget (~6k tokens). */
const TEXT_BUDGET = 24_000;
const MAX_ITEMS = 25;
const KEEP_ITEMS = 20;
const SMART_HEAD = 2;
const SMART_TAIL = 1;
const MAX_PROMOTED = 8;
const MAX_QUERY_PROMOTED = 4;
const MAX_STRING = 400;
const MAX_LINE = 600;
const MIN_CUT = 0.3;
/** Fields that name a list item, in the order an index line shows them. */
const ID_KEYS = ["number", "id", "key", "name", "title", "state", "status"];
const MAX_INDEX = 200;
const MAX_INDEX_LINE = 160;

/** Common words too generic to single out a specific record in a large JSON payload. */
const PROMPT_STOPWORDS = new Set([
  "about", "after", "again", "against", "agent", "allow", "also", "always", "and", "another",
  "apply", "array", "audit", "based", "before", "being", "below", "between", "build", "built",
  "call", "calls", "case", "change", "changed", "changes", "check", "checks", "claude", "clean",
  "code", "codex", "command", "compare", "contain", "contains", "context", "could", "create",
  "created", "current", "data", "date", "default", "delete", "details", "diff", "does", "done",
  "each", "edit", "else", "empty", "ensure", "entry", "entries", "error", "errors", "every",
  "exact", "exactly", "example", "exist", "exists", "expected", "explain", "fail", "failed",
  "failure", "fetch", "field", "fields", "file", "files", "filter", "find", "first", "fixed",
  "focus", "follow", "format", "found", "from", "full", "function", "give", "good", "grep",
  "have", "here", "high", "hook", "hooks", "include", "index", "info", "input", "inspect",
  "instead", "into", "issue", "issues", "item", "items", "json", "just", "keep", "kept",
  "keys", "kind", "know", "large", "last", "latest", "leave", "less", "line", "lines", "list",
  "load", "local", "logs", "long", "look", "looking", "make", "match", "matches", "matching",
  "message", "mode", "model", "more", "most", "much", "must", "name", "named", "need", "needs",
  "never", "next", "node", "none", "note", "notes", "number", "object", "once", "only", "open",
  "order", "other", "output", "over", "page", "part", "pass", "passed", "path", "paths",
  "payload", "plain", "please", "print", "problem", "project", "prompt", "pull", "query",
  "read", "reads", "real", "record", "records", "release", "remove", "repo", "report",
  "request", "result", "results", "return", "returns", "review", "right", "rows", "rule",
  "rules", "running", "runs", "same", "save", "saved", "script", "search", "section", "seen",
  "select", "send", "server", "session", "settings", "shell", "should", "show", "since",
  "single", "size", "skip", "small", "snout", "some", "sort", "source", "spec", "start",
  "state", "status", "step", "steps", "still", "stop", "store", "string", "such", "suite",
  "summary", "sure", "sync", "system", "table", "take", "target", "task", "tell", "term",
  "test", "tests", "text", "than", "that", "their", "them", "then", "there", "these", "they",
  "thing", "think", "this", "those", "through", "time", "title", "today", "token", "tokens",
  "tool", "tools", "total", "trace", "track", "trim", "true", "type", "under", "unit", "until",
  "update", "updated", "used", "user", "using", "value", "values", "verify", "version", "very",
  "view", "want", "warn", "warning", "warnings", "well", "were", "what", "when", "where",
  "which", "while", "whole", "will", "with", "within", "without", "work", "working", "would",
  "write", "written", "your",
]);

const SECRET_LIKE = /^(?:sk-|pk_|gh[pousr]_|xox[baprs]-|AIza|AKIA|eyJ[A-Za-z0-9_-]{12,})/;
const HIGH_SIGNAL_TOKEN = /(?:\d|[_./:-])/;

/**
 * Extracts up to 16 distinctive, non-secret search terms/identifiers from a user prompt
 * (e.g. ticket numbers, SKUs, numeric IDs >= 2 digits, filenames, error codes, domain terms).
 */
export function extractPromptTerms(prompt: string): string[] {
  if (!prompt || typeof prompt !== "string") return [];
  const raw = prompt.match(/[A-Za-z0-9][A-Za-z0-9_./:-]{1,40}/g) ?? [];
  const primary: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();

  const add = (bucket: string[], term: string) => {
    const clean = term.replace(/^[:./-]+|[:./-]+$/g, "");
    if (clean.length < 2 || clean.length > 36) return;
    if (SECRET_LIKE.test(clean)) return;
    if (clean.length >= 28 && /^[A-Za-z0-9_-]+$/.test(clean) && !clean.includes("-")) return;
    const low = clean.toLowerCase();
    if (seen.has(low) || PROMPT_STOPWORDS.has(low)) return;
    // Skip calendar dates/years like 2026 or 2026-04-01 that appear on every row in date-range queries.
    if (/^20\d{2}(?:-\d{2}-\d{2})?$/.test(low)) return;
    seen.add(low);
    bucket.push(low);
  };

  for (const tok of raw) {
    if (HIGH_SIGNAL_TOKEN.test(tok)) {
      if (/^\d+$/.test(tok)) {
        if (tok.length >= 2 && tok.length <= 12) add(primary, tok);
      } else {
        add(primary, tok);
      }
    } else if (tok.length >= 4) {
      add(secondary, tok);
    }
  }
  return [...primary, ...secondary].slice(0, 16);
}

/**
 * One line that names a list item, e.g. `number=1045 · title=Checkout crashes… · state=open`, or
 * null when the item has nothing that names it. An agent looking for one item in a long list then
 * finds it in the index instead of calling the tool again for the part that was left out.
 */
function indexLine(x: unknown): string | null {
  if (typeof x === "number" || typeof x === "boolean") return String(x);
  if (typeof x === "string") return x.length > MAX_INDEX_LINE ? `${x.slice(0, MAX_INDEX_LINE)}…` : x;
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const parts = ID_KEYS.filter((k) => ["string", "number", "boolean"].includes(typeof (x as Record<string, unknown>)[k]))
    .map((k) => `${k}=${(x as Record<string, unknown>)[k]}`);
  if (!parts.length) return null;
  const line = parts.join(" · ");
  return line.length > MAX_INDEX_LINE ? `${line.slice(0, MAX_INDEX_LINE)}…` : line;
}

/** Claude Code's MCP output cap, in characters (~4 per token). */
export const mcpLimitChars = (): number => (Number(process.env.MAX_MCP_OUTPUT_TOKENS) || 25_000) * 4;

const ERROR_KEYS = /^(?:error|err|exception|failure|failed|fatal|stack|stack_?trace|error_?message|error_?code)$/i;
const STATUS_KEYS = /^(?:status|state|level|severity|result|outcome|health)$/i;
const HTTP_STATUS_KEYS = /^(?:status|status_?code|http_?status|code)$/i;
const ERROR_VALUES = /^(?:error|err|failed|failure|fatal|critical|panic|timeout|timed_?out|exception|crash|crashed|denied|rejected|alert|unhealthy|corrupt)$/i;
const SKIP_STAT_KEYS = /^(?:id|number|num|seq|index|idx|line|offset|page|port|pid|year|month|day|timestamp|ts|created_?at|updated_?at)$/i;

function isErrorItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  for (const [k, val] of Object.entries(item as Record<string, unknown>)) {
    if (ERROR_KEYS.test(k)) {
      if (val === true) return true;
      if (typeof val === "string" && val.trim() && !/^(?:none|null|ok|false|0)$/i.test(val.trim())) return true;
      if (typeof val === "number" && val !== 0) return true;
      if (val && typeof val === "object" && Object.keys(val).length > 0) return true;
    }
    if (STATUS_KEYS.test(k) && typeof val === "string" && ERROR_VALUES.test(val.trim())) return true;
    if (HTTP_STATUS_KEYS.test(k) && typeof val === "number" && val >= 400 && val < 600) return true;
  }
  return false;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function compileQueryPatterns(queryTerms?: readonly string[]): RegExp[] {
  if (!queryTerms?.length) return [];
  const patterns: RegExp[] = [];
  for (const raw of queryTerms) {
    const term = raw.trim().toLowerCase();
    if (term.length < 2) continue;
    if (/^\d+$/.test(term)) {
      patterns.push(new RegExp(`(?:^|[^a-z0-9])0*${escapeRe(term)}(?:[^a-z0-9]|$)`, "i"));
    } else {
      patterns.push(new RegExp(`(?:^|[^a-z0-9])${escapeRe(term)}(?:[^a-z0-9]|$)`, "i"));
    }
  }
  return patterns;
}

function itemSearchText(item: unknown, depth = 0): string {
  if (depth > 2 || item === null || item === undefined) return "";
  if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") return String(item);
  if (Array.isArray(item)) return item.slice(0, 8).map((x) => itemSearchText(x, depth + 1)).join(" ");
  if (typeof item === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      const s = itemSearchText(v, depth + 1);
      if (s) parts.push(`${k} ${s}`);
    }
    return parts.join(" ");
  }
  return "";
}

type SignalKind = "query" | "error" | "outlier" | "anomaly";

interface PromotedHit {
  index: number;
  priority: number;
  score: number;
  kind: SignalKind;
}

/**
 * One-pass O(n) signal detector over a large JSON array: finds prompt-matched items,
 * error/failure objects, >=3-sigma numeric outliers, and rare-key schema anomalies.
 * Uniform sequential arrays (like standard issue lists with no errors/matches) return [].
 */
function findPromotedHits(v: unknown[], queryPatterns: RegExp[]): PromotedHit[] {
  const n = v.length;
  const objects: { idx: number; obj: Record<string, unknown> }[] = [];
  const keyFreq = new Map<string, number>();
  const numStats = new Map<string, { n: number; sum: number; sumSq: number }>();

  for (let i = 0; i < n; i++) {
    const item = v[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    objects.push({ idx: i, obj });
    for (const [k, val] of Object.entries(obj)) {
      if (val !== null && val !== undefined && val !== "") keyFreq.set(k, (keyFreq.get(k) ?? 0) + 1);
      if (typeof val === "number" && Number.isFinite(val) && !SKIP_STAT_KEYS.test(k)) {
        const s = numStats.get(k) ?? { n: 0, sum: 0, sumSq: 0 };
        s.n += 1;
        s.sum += val;
        s.sumSq += val * val;
        numStats.set(k, s);
      }
    }
  }

  // Only consider numeric fields present in >= 80% of objects with non-zero variance.
  const outlierBounds = new Map<string, { mean: number; threshold: number }>();
  if (objects.length >= 20) {
    for (const [k, s] of numStats.entries()) {
      if (s.n < objects.length * 0.8) continue;
      const mean = s.sum / s.n;
      const variance = Math.max(0, s.sumSq / s.n - mean * mean);
      const sigma = Math.sqrt(variance);
      if (sigma > 0) outlierBounds.set(k, { mean, threshold: 3.0 * sigma });
    }
  }

  // Rare keys occurring in <= 3 objects and <= 4% of the array (schema anomalies).
  const rareKeys = new Set<string>();
  if (objects.length >= 25) {
    const maxRare = Math.min(3, Math.floor(objects.length * 0.04));
    if (maxRare >= 1) {
      for (const [k, count] of keyFreq.entries()) {
        if (count >= 1 && count <= maxRare) rareKeys.add(k);
      }
    }
  }

  // Check if any query pattern is overly broad (matches > 25% of items -> ignore it as generic).
  // Scan linearly with early exit so a 1-in-200 needle is never missed by strided sampling.
  const maxAllowed = Math.max(1, Math.floor(n * 0.25));
  const activeQueryPatterns = queryPatterns.filter((re) => {
    let matches = 0;
    for (let i = 0; i < n; i++) {
      if (re.test(itemSearchText(v[i]))) {
        matches++;
        if (matches > maxAllowed) return false;
      }
    }
    return matches > 0;
  });

  // Score multi-term query overlap per item so a record matching 4-5 prompt terms wins cleanly
  // over unrelated records that happen to share 1 generic word.
  const queryScores = new Map<number, number>();
  let maxQueryScore = 0;
  if (activeQueryPatterns.length > 0) {
    for (let i = 0; i < n; i++) {
      const txt = itemSearchText(v[i]);
      let score = 0;
      for (const re of activeQueryPatterns) if (re.test(txt)) score++;
      if (score > 0) {
        queryScores.set(i, score);
        if (score > maxQueryScore) maxQueryScore = score;
      }
    }
  }
  const minQueryScore = maxQueryScore >= 2 ? Math.max(2, Math.ceil(maxQueryScore * 0.6)) : 1;

  const hits: PromotedHit[] = [];
  for (let i = 0; i < n; i++) {
    const item = v[i];
    let best: PromotedHit | null = null;

    const qScore = queryScores.get(i) ?? 0;
    if (qScore >= minQueryScore) best = { index: i, priority: 4, score: qScore, kind: "query" };
    if (!best && isErrorItem(item)) best = { index: i, priority: 3, score: 1, kind: "error" };
    if (!best && item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      for (const [k, b] of outlierBounds.entries()) {
        const val = obj[k];
        if (typeof val === "number" && Number.isFinite(val) && Math.abs(val - b.mean) >= b.threshold) {
          best = { index: i, priority: 2, score: Math.abs(val - b.mean) / b.threshold, kind: "outlier" };
          break;
        }
      }
      if (!best && rareKeys.size > 0) {
        for (const k of Object.keys(obj)) {
          const val = obj[k];
          if (rareKeys.has(k) && val !== null && val !== undefined && val !== "") {
            best = { index: i, priority: 1, score: 1, kind: "anomaly" };
            break;
          }
        }
      }
    }
    if (best) hits.push(best);
  }
  return hits;
}

function trimJson(v: unknown, depth = 0, queryPatterns: RegExp[] = []): unknown {
  if (depth > 12) return v;
  if (typeof v === "string") return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}… (${v.length} chars)` : v;
  if (Array.isArray(v)) {
    if (v.length <= MAX_ITEMS) return v.map((x) => trimJson(x, depth + 1, queryPatterns));

    const hits = findPromotedHits(v, queryPatterns);
    // Engage Index-First Projection when a high-signal item sits past KEEP_ITEMS OR when
    // prompt-term matching pinpoints specific records inside the list. Uniform lists with no
    // anomalies/queries keep the first KEEP_ITEMS + full 1-line ID index.
    const deepHits = hits.filter((h) => h.index >= KEEP_ITEMS);
    const hasQueryHits = hits.some((h) => h.kind === "query");
    if (deepHits.length === 0 && !hasQueryHits) {
      const kept = v.slice(0, KEEP_ITEMS).map((x) => trimJson(x, depth + 1, queryPatterns));
      const rest = v.slice(KEEP_ITEMS);
      const index = rest.length <= MAX_INDEX ? rest.map(indexLine) : [];
      if (index.length && index.every((l) => l !== null)) {
        kept.push(`… ${rest.length} more items (${v.length} total), all indexed below by naming fields (one line each; full raw items in saved file):`, ...(index as string[]));
      } else kept.push(`… ${rest.length} more items (${v.length} total)`);
      return kept;
    }

    // Index-First Projection: 2 schema exemplars + top relevance/error/outlier matches + 1 tail + 1-line index of remaining.
    const headCount = Math.min(SMART_HEAD, v.length);
    const tailStart = Math.max(headCount, v.length - SMART_TAIL);
    const chosen = new Set<number>();
    for (let i = 0; i < headCount; i++) chosen.add(i);
    for (let i = tailStart; i < v.length; i++) chosen.add(i);

    const remainingHits = hits.filter((h) => !chosen.has(h.index));
    const queryPromoted = remainingHits
      .filter((h) => h.kind === "query")
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, MAX_QUERY_PROMOTED);
    const otherPromoted = remainingHits
      .filter((h) => h.kind !== "query")
      .sort((a, b) => b.priority - a.priority || b.score - a.score || a.index - b.index)
      .slice(0, Math.max(0, MAX_PROMOTED - queryPromoted.length));
    const middleHits = [...queryPromoted, ...otherPromoted].sort((a, b) => a.index - b.index);
    for (const h of middleHits) chosen.add(h.index);

    const out: unknown[] = [];
    for (let i = 0; i < headCount; i++) out.push(trimJson(v[i], depth + 1, queryPatterns));

    if (middleHits.length > 0) {
      const kinds = [...new Set(middleHits.map((h) => h.kind))].join("/");
      out.push(`… promoted ${middleHits.length} high-signal item${middleHits.length === 1 ? "" : "s"} (${kinds}) from middle of ${v.length} total:`);
      for (const h of middleHits) out.push(trimJson(v[h.index], depth + 1, queryPatterns));
    }

    if (tailStart < v.length) {
      out.push(`… last ${v.length - tailStart} item${v.length - tailStart === 1 ? "" : "s"} (newest tail):`);
      for (let i = tailStart; i < v.length; i++) out.push(trimJson(v[i], depth + 1, queryPatterns));
    }

    const omitted: unknown[] = [];
    for (let i = 0; i < v.length; i++) if (!chosen.has(i)) omitted.push(v[i]);
    if (omitted.length > 0) {
      const index = omitted.length <= MAX_INDEX ? omitted.map(indexLine) : [];
      if (index.length && index.every((l) => l !== null)) {
        const indexChars = (index as string[]).reduce((sum, l) => sum + l.length + 3, 0);
        if (indexChars <= 3500) {
          out.push(`… ${omitted.length} remaining items (${v.length} total), indexed below by naming fields (full raw items in saved file):`, ...(index as string[]));
        } else {
          // Compact primary-ID index so 150+ remaining rows don't eat the token budget while keeping every ID searchable.
          const primaryIds = omitted.map((x) => {
            if (!x || typeof x !== "object" || Array.isArray(x)) return null;
            const rec = x as Record<string, unknown>;
            for (const k of ID_KEYS) {
              if (["string", "number", "boolean"].includes(typeof rec[k])) return `${k}=${String(rec[k]).slice(0, 32)}`;
            }
            return null;
          });
          if (primaryIds.every((id) => id !== null)) {
            const chunks: string[] = [];
            for (let i = 0; i < primaryIds.length; i += 15) chunks.push((primaryIds.slice(i, i + 15) as string[]).join(", "));
            out.push(`… ${omitted.length} remaining items (${v.length} total; primary IDs below, full raw items in saved file):`, ...chunks);
          } else {
            out.push(`… ${omitted.length} remaining items omitted (${v.length} total; full raw items in saved file)`);
          }
        }
      } else {
        out.push(`… ${omitted.length} remaining items omitted (${v.length} total; full raw items in saved file)`);
      }
    }
    return out;
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = trimJson(x, depth + 1, queryPatterns);
    return out;
  }
  return v;
}

function trimText(text: string, queryPatterns: RegExp[] = []): string {
  const out: string[] = [];
  let last = "";
  let repeats = 0;
  let blank = false;
  const flush = () => {
    if (repeats) out.push(`(+${repeats} identical)`);
    repeats = 0;
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      if (!blank) out.push("");
      blank = true;
      continue;
    }
    blank = false;
    if (line === last) {
      repeats += 1;
      continue;
    }
    flush();
    out.push(line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}… (${line.length} chars)` : line);
    last = line;
  }
  flush();
  let s = out.join("\n");
  if (s.length > TEXT_BUDGET) {
    const headLen = Math.floor(TEXT_BUDGET * 0.65);
    const tailLen = Math.floor(TEXT_BUDGET * 0.25);
    const head = s.slice(0, headLen);
    const middle = s.slice(headLen, s.length - tailLen);
    const tail = s.slice(s.length - tailLen);
    const matched: string[] = [];
    if (queryPatterns.length > 0) {
      for (const line of middle.split("\n")) {
        if (matched.length >= 12) break;
        if (line.trim() && queryPatterns.some((re) => re.test(line))) matched.push(line);
      }
    }
    const midNote = matched.length > 0
      ? `\n… ${middle.length} characters omitted (${matched.length} matching lines preserved below) …\n${matched.join("\n")}\n… end of preserved matches …\n`
      : `\n… ${middle.length} characters omitted …\n`;
    s = `${head}${midNote}${tail}`;
  }
  return s;
}

function trimBlockText(text: string, queryPatterns: RegExp[]): string {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.stringify(trimJson(JSON.parse(t), 0, queryPatterns));
    } catch {
      // not JSON after all: treat as text
    }
  }
  return trimText(text, queryPatterns);
}

/**
 * The full result as the file Snout saves: the text the agent would have received, JSON indented
 * one field per line, so a plain grep or Read finds any part of it. Non-text blocks are named only.
 */
export function mcpPlainText(tool: string, input: unknown, response: unknown): string {
  const parts = (mcpBlocks(response) ?? []).map((b) => {
    if (b?.type !== "text" || typeof b.text !== "string") return `[${String(b?.type ?? "unknown")} block, not saved]`;
    const t = b.text.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(t), null, 1);
      } catch {
        // not JSON after all
      }
    }
    return b.text;
  });
  return [`# ${tool}`, `# input: ${JSON.stringify(input ?? null)}`, "", ...parts].join("\n") + "\n";
}

/** The trimmed result, or null when it's small, over Claude Code's cap, or wouldn't shrink enough. */
export function trimMcp(response: unknown, savedTo: string, opts?: TrimMcpOptions): McpTrimmed | null {
  const blocks = mcpBlocks(response);
  if (!blocks || !blocks.every((b) => b && typeof b === "object" && typeof b.type === "string")) return null;
  const beforeChars = blocks.reduce((a, b) => a + (b.type === "text" && typeof b.text === "string" ? b.text.length : 0), 0);
  if (beforeChars < MIN_CHARS || beforeChars > mcpLimitChars()) return null;
  const queryPatterns = compileQueryPatterns(opts?.queryTerms);
  const trimmed: McpBlock[] = blocks.map((b) => (b.type === "text" && typeof b.text === "string" ? { ...b, text: trimBlockText(b.text, queryPatterns) } : b));
  const kept = trimmed.reduce((a, b) => a + (b.type === "text" && typeof b.text === "string" ? b.text.length : 0), 0);
  if (kept > beforeChars * (1 - MIN_CUT)) return null;
  trimmed.push({ type: "text", text: `[Snout trimmed this result from ${beforeChars.toLocaleString()} to ${kept.toLocaleString()} characters: long lists shortened, high-signal items kept, repeats collapsed, structure kept. Full result, as searchable text: ${savedTo} (grep it or Read with offset/limit instead of calling the tool again)]` });
  const afterChars = kept + (trimmed[trimmed.length - 1]!.text as string).length;
  const output = typeof response === "string"
    ? trimmed.map((b) => b.text).join("\n\n")
    : Array.isArray(response) ? trimmed : { ...(response as object), content: trimmed };
  return { output, beforeChars, afterChars };
}
