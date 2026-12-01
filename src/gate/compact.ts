/**
 * Where the agents compact, for this project (`snout compact`).
 *
 * On its 1M-context models Claude Code compacts at about 967K tokens, and every request until then
 * sends the whole conversation again. Compacting earlier makes each later request smaller; Snout's note
 * after a compaction (memory/memory.ts afterCompaction) gives back the exact facts the summary
 * paraphrases. The point is the agents' own setting, written where it reaches only this project:
 *   Claude Code  `autoCompactWindow` in .claude/settings.local.json (personal, not committed): the
 *                window Claude Code assumes, which it compacts about 33k tokens below, so Snout writes
 *                the point plus that reserve
 *   Codex        `model_auto_compact_token_limit` in .codex/config.toml, when Snout's Codex hooks are
 *                there (Codex reads project config only in a trusted project, as it does those hooks)
 *
 * Snout never replaces a value it didn't write and removes only its own: in Claude Code's file the
 * value it wrote is the one in its config (`compactAt`); in Codex's file its line carries a marker.
 * Claude Code's CLAUDE_CODE_AUTO_COMPACT_WINDOW, when set, overrides the setting, and status says so.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../util/atomic.js";

/**
 * The point `snout compact on` sets. Replaying long real sessions (2026-11-18, `snout replay --compact-at`),
 * 300k cost about 25% less than the sessions as run; 200k saved more on paper, with more to lose if a
 * compaction drops what the agent needed.
 */
export const DEFAULT_COMPACT_AT = 300_000;
/**
 * How far below its window Claude Code compacts: room for the reply plus a buffer. A 100k
 * autoCompactWindow compacted at 67–68k (vuejs/core, Claude Code 2.1.306, 2026-11-23), as a 1M window
 * does at about 967K.
 */
export const CLAUDE_COMPACT_RESERVE = 33_000;
/** Claude Code's range for `autoCompactWindow`, and the compaction points it allows. */
const CLAUDE_MIN_WINDOW = 100_000;
const CLAUDE_MAX_WINDOW = 1_000_000;
export const MIN_COMPACT_AT = CLAUDE_MIN_WINDOW - CLAUDE_COMPACT_RESERVE;
const MAX_COMPACT_AT = CLAUDE_MAX_WINDOW - CLAUDE_COMPACT_RESERVE;
/** The autoCompactWindow that makes Claude Code compact at `at` tokens, and the point a window gives. */
export const claudeWindow = (at: number): number => at + CLAUDE_COMPACT_RESERVE;
export const claudePointOf = (window: number): number => window - CLAUDE_COMPACT_RESERVE;
const CODEX_KEY = "model_auto_compact_token_limit";
const CODEX_MARK = "# set by snout compact";

/** "300k", "1M", "250000", or a bare 100–1000 as thousands (as Claude Code's /autocompact reads it). undefined if not a size. */
export function parseCompactAt(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const v = m[2] ? n * (/m/i.test(m[2]) ? 1_000_000 : 1000) : n >= 100 && n <= 1000 ? n * 1000 : n;
  return Number.isFinite(v) ? Math.round(v) : undefined;
}

export interface CompactPoint {
  /** Claude Code: the value in .claude/settings.local.json (a window), where that compacts, and whether Snout wrote it. */
  claude?: { value: unknown; point?: number; mine: boolean; file: string };
  /** Codex: the value in .codex/config.toml, and whether Snout wrote it. */
  codex?: { value: number; mine: boolean; file: string };
  /** CLAUDE_CODE_AUTO_COMPACT_WINDOW in this environment: it wins over every settings file. */
  env?: string;
}

const claudeFile = (projectDir: string) => join(projectDir, ".claude", "settings.local.json");
const codexFile = (projectDir: string) => join(projectDir, ".codex", "config.toml");
/** Snout's Codex hooks are installed here (`snout init codex`): the only case it touches Codex's config. */
const usesCodex = (projectDir: string) => {
  try {
    return /snout/i.test(readFileSync(join(projectDir, ".codex", "hooks.json"), "utf8"));
  } catch {
    return false;
  }
};

function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return existsSync(file) ? null : {};
  }
}

/** The top-level key's line in a TOML file: before the first table header. */
function codexLine(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) return -1;
    if (new RegExp(`^\\s*${CODEX_KEY}\\s*=`).test(lines[i]!)) return i;
  }
  return -1;
}

export function compactPoint(projectDir: string, mine?: number, env: NodeJS.ProcessEnv = process.env): CompactPoint {
  const out: CompactPoint = {};
  const settings = readJson(claudeFile(projectDir));
  const w = settings?.autoCompactWindow;
  if (settings && w !== undefined) out.claude = { value: w, ...(typeof w === "number" ? { point: claudePointOf(w) } : {}), mine: mine !== undefined && w === claudeWindow(mine), file: claudeFile(projectDir) };
  try {
    const lines = readFileSync(codexFile(projectDir), "utf8").split(/\r?\n/);
    const i = codexLine(lines);
    if (i >= 0) out.codex = { value: Number(lines[i]!.split("=")[1]!.replace(/#.*/, "").trim()), mine: lines[i]!.includes(CODEX_MARK), file: codexFile(projectDir) };
  } catch {
    // no Codex config here
  }
  if (env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) out.env = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  return out;
}

export interface CompactChange {
  /** The point set, within what Claude Code allows. */
  at: number;
  /** What happened in each agent's file: written, kept (the user's own value is there), skipped (not used here), or unreadable. */
  claude: "written" | "kept" | "unreadable";
  codex: "written" | "kept" | "skipped" | "unreadable";
}

/**
 * Sets the point in both agents' project settings: Claude Code's window, so it compacts at `tokens`,
 * and Codex's limit, which is the point itself. `mine` is the point Snout set before, so it can
 * replace its own; any other value already there is the user's and stays.
 */
export function setCompactPoint(projectDir: string, tokens: number, mine?: number): CompactChange {
  const at = Math.min(MAX_COMPACT_AT, Math.max(MIN_COMPACT_AT, Math.round(tokens)));
  const window = claudeWindow(at);
  const change: CompactChange = { at, claude: "written", codex: "skipped" };
  const file = claudeFile(projectDir);
  const settings = readJson(file);
  if (!settings) change.claude = "unreadable";
  else if (settings.autoCompactWindow !== undefined && (mine === undefined || settings.autoCompactWindow !== claudeWindow(mine)) && settings.autoCompactWindow !== window) change.claude = "kept";
  else {
    settings.autoCompactWindow = window;
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    writeAtomic(file, JSON.stringify(settings, null, 2) + "\n");
  }
  if (usesCodex(projectDir)) {
    const cfile = codexFile(projectDir);
    let text = "";
    try {
      text = readFileSync(cfile, "utf8");
    } catch {
      // created below
    }
    const lines = text ? text.split(/\r?\n/) : [];
    const i = codexLine(lines);
    const line = `${CODEX_KEY} = ${at} ${CODEX_MARK}`;
    if (i >= 0 && !lines[i]!.includes(CODEX_MARK)) change.codex = "kept";
    else {
      if (i >= 0) lines[i] = line;
      else lines.unshift(line);
      writeAtomic(cfile, lines.join("\n").replace(/\n*$/, "\n"));
      change.codex = "written";
    }
  }
  return change;
}

/** Removes the point Snout set (`mine`), from both files; a value the user set stays. Returns whether anything was removed. */
export function clearCompactPoint(projectDir: string, mine?: number): boolean {
  let removed = false;
  const file = claudeFile(projectDir);
  const settings = readJson(file);
  if (settings && mine !== undefined && settings.autoCompactWindow === claudeWindow(mine)) {
    delete settings.autoCompactWindow;
    writeAtomic(file, JSON.stringify(settings, null, 2) + "\n");
    removed = true;
  }
  try {
    const cfile = codexFile(projectDir);
    const lines = readFileSync(cfile, "utf8").split(/\r?\n/);
    const i = codexLine(lines);
    if (i >= 0 && lines[i]!.includes(CODEX_MARK)) {
      lines.splice(i, 1);
      writeAtomic(cfile, lines.join("\n").replace(/\n*$/, "\n"));
      removed = true;
    }
  } catch {
    // no Codex config here
  }
  return removed;
}

/** A size as the user would type it: 300k, 1M, 250,500 tokens as 250.5k. */
export const fmtCompactAt = (n: number): string => (n >= 1_000_000 && n % 1_000_000 === 0 ? `${n / 1_000_000}M` : `${Math.round(n / 100) / 10}k`);
