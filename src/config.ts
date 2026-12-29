import { appendFileSync, existsSync, lstatSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, isAbsolute } from "node:path";
import type { Mode } from "./types.js";
import { recordError, setErrorLog } from "./util/log.js";
import { writeAtomic } from "./util/atomic.js";

export interface Config {
  /** Optional model profile names by harness and tier. Routing only recommends them. */
  routeProfiles?: import("./context/route.js").ModelProfiles;
  mode: Mode;
  sizeCapBytes: number;
  alwaysAllow: string[];
  alwaysDeny: string[];
  redact: string[];
  redactExempt: string[];
  /** Answer a re-read of an unchanged file with one line plus a pointer to the earlier copy. Default on. */
  repeatReads?: boolean;
  /** Whole-file reads of long docs and logs return a section map (docs) or the tail (logs). Default on. */
  longDocs?: boolean;
  /** "concise" adds one short output-style instruction at session start (opt-in); default "normal". */
  output?: "normal" | "concise";
  /** Cross-session memory: a card per session in .snout/memory, recalled when a prompt bears on it. Default on; false turns both off. */
  memory?: boolean;
  /** Tokens the session-start memory block may use (memory/store.ts). Default 600; 0 injects none. */
  memoryBudget?: number;
  /**
   * Notes shown on the prompts they fit, in enforce mode (cli.ts, promptNotes). Opt-in, default off:
   * Gate 3 did not pass on fresh sets with words alone (docs/memory-gates.md, round 11). Notes are
   * still saved and recorded as fitting, and search and recall answer when asked, either way.
   */
  memoryNotes?: boolean;
  /**
   * One line at session start, in either mode, when this project has records of other sessions:
   * how many, the latest's date and agent, and how to search them; nothing from the records
   * (cli.ts startBrief, memory/tools.ts memoryHint). On unless false.
   */
  memoryHint?: boolean;
  /**
   * Opt-in experiment (2026-11-10): below the session-start line, an index of the newest other
   * sessions here (at most three, 150 tokens): each one's id, date, agent and what it did, and
   * "unfinished here" only when the project's state says so (memory/tools.ts recentIndex). Off unless true.
   */
  memoryRecent?: boolean;
  /**
   * On a new session's first prompt, in either mode, where the last session left off (memory/memory.ts
   * leftOff), without the rest of the automatic notes. Only when that work is still unfinished here and
   * the prompt asks to continue it or names its files. memoryNotes shows it too. On unless false, since
   * 2026-11-11 (bench/handoff/spec-leftoff.json: 8 of 8 handoffs, 4 of 4 controls kept to the task).
   */
  memoryLeftOff?: boolean;
  /**
   * Right after a compaction, in either mode, the same session's exact facts (memory/memory.ts
   * afterCompaction): what was asked, the user's instructions as typed, the test command and its last
   * result, files changed, open to-dos, an unresolved error. On unless false (`snout compact note off`).
   */
  memoryCompact?: boolean;
  /**
   * The compaction point `snout compact` wrote into the agents' project settings (gate/compact.ts), in
   * tokens. Kept so Snout replaces and removes only its own value. Unset: the agents' defaults.
   */
  compactAt?: number;
  /**
   * The session start's daily background import also reads PRs and failed CI runs with the user's
   * `gh` login (cli.ts startImport, memory/history.ts). Opt-in, default off: git and past sessions only.
   */
  importGithub?: boolean;
  /** Blocking hooks call a long-running `snout serve` over HTTP instead of starting Node each time. Default on; false keeps command hooks. */
  fastHooks?: boolean;
  /** Local multiplayer peer sync: inject bounded (<= 150 tokens) peer delta cards across local agents ("all" also includes parallel same-agent sessions). Default on. */
  peerSync?: boolean | "all";
  /**
   * Phase 1+ keys. They are declared so the shape is stable and a user's file survives an
   * upgrade, but NOTHING reads them yet. They are omitted from the defaults written to
   * `.snout/config.json` and from `docs/configuration.md`'s active table: a configuration key
   * that silently does nothing is worse than a missing one, because the user believes they
   * have turned something on.
   */
  model?: string;
  tier2?: { enabled: boolean; budgetMs: number };
  injectContextBlock?: boolean;
  maxInjectedFiles?: number;
  maxInjectedTokens?: number;
}

export { DEFAULTS } from "./defaults.js";
import { DEFAULTS } from "./defaults.js";

/**
 * The Jev version Snout calls (`snout coach jev`) and its benchmarks cite. Pinned rather than
 * `jev-latest`, which TypeSafe moves without notice: a new version is adopted only after it
 * matches or beats this one on the labeled set (`bench/label.mjs --model`). jev-1.14.0 is pending.
 */
export const PINNED_MODEL = "jev-1.13.0";

export interface Paths {
  projectDir: string;
  snoutDir: string;
  config: string;
  thresholds: string;
  ledger: string;
  turns: string;
  errors: string;
  /** Heartbeat log: one line per hook invocation, so doctor can prove registration. */
  hooks: string;
  state: string;
  map: string;
}

/**
 * Resolves the project root from the hook payload, falling back to the env var Claude Code
 * sets and then to cwd. `cwd` from the hook is the most reliable of the three.
 */
export function resolvePaths(hookCwd?: string, opts: { readOnly?: boolean; projectOnly?: boolean } = {}): Paths {
  const cwd = resolve(hookCwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const projectDir = opts.projectOnly ? cwd : projectRootOf(cwd);
  // SNOUT_DIR keeps Snout's records outside the project (a sandbox or CI run that must leave it untouched).
  const snoutDir = !opts.projectOnly && process.env.SNOUT_DIR ? resolve(process.env.SNOUT_DIR) : join(projectDir, ".snout");
  if (!process.env.SNOUT_DIR && !opts.readOnly) adoptLegacyDir(join(projectDir, ".jev"), snoutDir);
  return {
    projectDir,
    snoutDir,
    config: join(snoutDir, "config.json"),
    thresholds: join(snoutDir, "thresholds.json"),
    ledger: join(snoutDir, "ledger.jsonl"),
    turns: join(snoutDir, "turns.jsonl"),
    errors: join(snoutDir, "errors.jsonl"),
    hooks: join(snoutDir, "hooks.jsonl"),
    state: join(snoutDir, "state.json"),
    map: join(snoutDir, "map.json"),
  };
}

/**
 * Registers where errors go, without creating anything. A read-only command such as
 * `version` or `report` must leave no trace in a directory it was merely run from.
 * The directory itself is created lazily by the first write — see ledger/store.ts.
 */
export function attach(paths: Paths): void {
  setErrorLog(paths.errors);
}

/** Adds `.snout/` to local `.git/info/exclude` (including linked git worktrees, never modifying tracked `.gitignore`) so `git status` stays clean. */
function ensureGitExclude(snoutDir: string): void {
  if (basename(snoutDir) !== ".snout") return;
  try {
    const root = dirname(snoutDir);
    const dotGit = join(root, ".git");
    if (!existsSync(dotGit)) return;
    const st = lstatSync(dotGit);
    if (st.isSymbolicLink()) return;
    let gitCommon = dotGit;
    if (st.isFile() && st.size <= 2048) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m) return;
      const gitDir = isAbsolute(m[1]!.trim()) ? m[1]!.trim() : resolve(root, m[1]!.trim());
      const commonFile = join(gitDir, "commondir");
      const commonRef = existsSync(commonFile) && !lstatSync(commonFile).isSymbolicLink() ? readFileSync(commonFile, "utf8").trim() : "";
      gitCommon = commonRef ? (isAbsolute(commonRef) ? commonRef : resolve(gitDir, commonRef)) : dirname(dirname(gitDir));
    }
    const exclude = join(gitCommon, "info", "exclude");
    if (!existsSync(exclude)) return;
    const text = readFileSync(exclude, "utf8");
    if (/(?:^|\r?\n)\s*\.snout\/?\s*(?:\r?\n|$)/.test(text)) return;
    const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
    appendFileSync(exclude, `${prefix}.snout/\n`, "utf8");
  } catch {
    // Best effort: read-only .git dirs or non-git folders simply skip this.
  }
}

/** Creates .snout on demand. Idempotent and cheap enough to call before every write. */
export function ensureDir(snoutDir: string): void {
  try {
    const created = !existsSync(snoutDir);
    if (created) mkdirSync(snoutDir, { recursive: true });
    if (created) ensureGitExclude(snoutDir);
  } catch (err) {
    recordError("ensureDir", err);
  }
}

/**
 * User-level defaults every project inherits: `~/.snout/config.json`, or `$SNOUT_HOME/config.json`.
 * Same keys as the project file; the project file wins key by key.
 */
export function userConfigPath(opts: { readOnly?: boolean } = {}): string {
  if (!process.env.SNOUT_HOME && !opts.readOnly) adoptLegacyDir(join(homedir(), ".jev"), join(homedir(), ".snout"));
  return join(process.env.SNOUT_HOME || join(homedir(), ".snout"), "config.json");
}

/** Snout was called jev before 0.2.0: move its data folder over once, so history carries on. */
/**
 * The project a directory belongs to. An agent that runs `cd lib` reports `lib` as its cwd on every
 * later hook, which would start a second `.snout/` there: a split ledger, a lost repeat-read memory
 * and an unread config (PointFive: a run failed as "unrelated edits" for exactly this). So a
 * directory inside CLAUDE_PROJECT_DIR resolves to it, and otherwise to the nearest parent that
 * already has a `.snout/`. The home directory never counts: its `.snout/` is the user config.
 * A .git file or directory stops the upward search before a different checkout. It does
 * not select the Git root, so a package inside a monorepo can still keep its own data.
 */
function projectRootOf(dir: string): string {
  const declared = process.env.CLAUDE_PROJECT_DIR ? resolve(process.env.CLAUDE_PROJECT_DIR) : null;
  if (declared && isInside(dir, declared)) return declared;
  const home = resolve(homedir());
  for (let d = dir; ; d = dirname(d)) {
    if (d === home || dirname(d) === d) return dir;
    if (existsSync(join(d, ".snout"))) return d;
    if (existsSync(join(d, ".git"))) return dir;
  }
}

const isInside = (dir: string, root: string) => {
  const rel = relative(root, dir);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function adoptLegacyDir(legacy: string, current: string): void {
  try {
    if (!existsSync(current) && existsSync(legacy)) renameSync(legacy, current);
  } catch (err) {
    recordError("adoptLegacyDir", err);
  }
}

/**
 * One layer's own keys, exactly as written in its file. A write changes one key in one
 * layer and nothing else — never the merged view, which would copy user defaults and
 * environment overrides into the project file.
 */
export function readLayer(file: string, opts: { readOnly?: boolean } = {}): Partial<Config> {
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be a JSON object");
    // A user who writes `alwaysAllow: []` means it. Only a malformed value is dropped.
    for (const k of ["alwaysAllow", "alwaysDeny", "redact", "redactExempt"] as const) {
      if (raw[k] !== undefined && !Array.isArray(raw[k])) {
        if (!opts.readOnly) recordError("loadConfig", new Error(`${file}: ${k} must be an array; ignoring it`));
        delete raw[k];
      }
    }
    if (raw.mode !== undefined && !isValidMode(String(raw.mode))) delete raw.mode;
    return raw;
  } catch (err) {
    if (!opts.readOnly) recordError("loadConfig", err);
    return {};
  }
}

/** Where a key's effective value comes from, for doctor and apply previews. */
export type ConfigSource = "default" | "user" | "project" | "env";

export function configSource(paths: Paths, key: keyof Config): ConfigSource {
  if (key === "mode" && (process.env.SNOUT_DISABLE || isValidMode(process.env.SNOUT_MODE ?? ""))) return "env";
  if (readLayer(paths.config)[key] !== undefined) return "project";
  if (readLayer(userConfigPath())[key] !== undefined) return "user";
  return "default";
}

/**
 * Config resolution order, last wins: defaults, user (~/.snout/config.json), project
 * (.snout/config.json), environment. A malformed file is reported and ignored rather than
 * crashing a hook — the plugin's worst case must be being useless, never being in the way.
 */
export function loadConfig(paths: Paths, opts: { readOnly?: boolean; userFile?: string } = {}): Config {
  const cfg: Config = { ...DEFAULTS, ...readLayer(opts.userFile ?? userConfigPath(opts), opts), ...readLayer(paths.config, opts) };

  const envMode = process.env.SNOUT_MODE;
  if (envMode === "observe" || envMode === "advise" || envMode === "enforce") cfg.mode = envMode;
  if (process.env.SNOUT_DISABLE) cfg.mode = "observe";
  if (process.env.SNOUT_MEMORY === "1" || process.env.SNOUT_MEMORY === "0") cfg.memory = process.env.SNOUT_MEMORY === "1";
  if (process.env.SNOUT_MEMORY_NOTES === "1" || process.env.SNOUT_MEMORY_NOTES === "0") cfg.memoryNotes = process.env.SNOUT_MEMORY_NOTES === "1";
  if (process.env.SNOUT_MEMORY_HINT === "1" || process.env.SNOUT_MEMORY_HINT === "0") cfg.memoryHint = process.env.SNOUT_MEMORY_HINT === "1";
  if (process.env.SNOUT_MEMORY_RECENT === "1" || process.env.SNOUT_MEMORY_RECENT === "0") cfg.memoryRecent = process.env.SNOUT_MEMORY_RECENT === "1";
  if (process.env.SNOUT_MEMORY_LEFTOFF === "1" || process.env.SNOUT_MEMORY_LEFTOFF === "0") cfg.memoryLeftOff = process.env.SNOUT_MEMORY_LEFTOFF === "1";
  if (process.env.SNOUT_MEMORY_COMPACT === "1" || process.env.SNOUT_MEMORY_COMPACT === "0") cfg.memoryCompact = process.env.SNOUT_MEMORY_COMPACT === "1";
  if (process.env.SNOUT_PEER_SYNC === "1" || process.env.SNOUT_PEER_SYNC === "0") cfg.peerSync = process.env.SNOUT_PEER_SYNC === "1";
  else if (process.env.SNOUT_PEER_SYNC === "off") cfg.peerSync = false;
  else if (process.env.SNOUT_PEER_SYNC === "all") cfg.peerSync = "all";

  return cfg;
}

/** Update one layer without persisting effective defaults or environment overrides. */
export function writeConfigKey<K extends keyof Config>(file: string, key: K, value: Config[K] | undefined): void {
  const layer = readLayer(file);
  if (value === undefined) delete layer[key];
  else layer[key] = value;
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(layer, null, 2) + "\n");
}

export function isValidMode(v: string): v is Mode {
  return v === "observe" || v === "advise" || v === "enforce";
}

/** Per-user settings that are not about one project: prices, dashboards, the spend cache. */
export function configDir(): string {
  if (process.env.SNOUT_CONFIG_DIR) return process.env.SNOUT_CONFIG_DIR;
  if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "snout");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "snout");
}
