/**
 * `snout init <agent>`: writes that agent's project hook config so its hooks call
 * `snout hook <agent> <event>`. Merges into an existing file, replaces Snout's own earlier
 * entries rather than adding duplicates, and never touches anyone else's hooks.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeAtomic } from "../util/atomic.js";
import type { Agent } from "./adapt.js";

type Json = Record<string, any>;

/** How the agent should start this very bundle: node plus its absolute, quoted path. */
export function selfCommand(): string {
  let script = process.argv[1] ?? "snout";
  try {
    script = realpathSync(script);
  } catch {
    // keep what we were started with
  }
  return `node "${script}"`;
}

const OURS = /snout[\s\S]*\bhook (gemini|cursor|codex)\b/;

/** The Codex events Snout hooks, with their matchers: `snout init codex` and the Codex plugin's codex/hooks.json. */
export const CODEX_HOOKS: [string, string | undefined][] = [["PreToolUse", "^Bash$"], ["PostToolUse", ".*"], ["SessionStart", undefined], ["UserPromptSubmit", undefined], ["PreCompact", undefined], ["Stop", undefined]];

/** The flag the Codex plugin's hook commands carry, so its copy can tell itself apart from a project's. */
export const PLUGIN_FLAG = "--plugin";

/**
 * Where Codex would also run Snout's own hooks for a folder: a .codex/hooks.json from `snout init
 * codex` in it or a folder above (Codex loads those too), or the one in CODEX_HOME. The plugin's
 * hooks stand down there, so each event reaches Snout once. Null when there is none.
 */
export function codexHooksBesidePlugin(dir: string): string | null {
  const files: string[] = [];
  for (let d = resolve(dir); ; d = dirname(d)) {
    files.push(join(d, ".codex", "hooks.json"));
    if (dirname(d) === d) break;
  }
  if (process.env.CODEX_HOME) files.push(join(process.env.CODEX_HOME, "hooks.json"));
  for (const file of files) {
    let cfg: Json;
    try {
      const text = readFileSync(file, "utf8");
      if (!/snout/i.test(text)) continue;
      cfg = JSON.parse(text);
    } catch {
      continue; // missing, or not JSON: Codex can't run it either
    }
    const commands = Object.values(cfg?.hooks ?? {}).flatMap((groups) => (Array.isArray(groups) ? groups : [])).flatMap((g: Json) => (Array.isArray(g?.hooks) ? g.hooks : [])).map((h: Json) => String(h?.command ?? ""));
    if (commands.some((c) => /\bhook codex\b/.test(c) && OURS.test(c) && !c.includes(PLUGIN_FLAG))) return file;
  }
  return null;
}

export function initAgent(agent: Agent, projectDir: string, cmd = selfCommand()): { file: string; events: string[] } {
  const hook = (event: string) => `${cmd} hook ${agent} ${event}`;
  if (agent === "cursor") {
    const file = join(projectDir, ".cursor", "hooks.json");
    const cfg = load(file);
    cfg.version ??= 1;
    cfg.hooks ??= {};
    const events = ["beforeReadFile", "beforeShellExecution"];
    for (const e of events) {
      cfg.hooks[e] = (Array.isArray(cfg.hooks[e]) ? cfg.hooks[e] : []).filter((h: Json) => !OURS.test(String(h?.command ?? "")));
      cfg.hooks[e].push({ command: hook(e), timeout: 10 });
    }
    save(file, cfg);
    return { file, events };
  }

  const file = agent === "gemini" ? join(projectDir, ".gemini", "settings.json") : join(projectDir, ".codex", "hooks.json");
  const cfg = load(file);
  cfg.hooks ??= {};
  const groups: [string, string | undefined][] =
    agent === "gemini"
      ? [["BeforeTool", "read_file|run_shell_command"], ["AfterTool", ".*"], ["SessionStart", undefined]]
      : CODEX_HOOKS;
  for (const [e, matcher] of groups) {
    const kept = withoutSnoutHooks(cfg.hooks[e]);
    const entry: Json = { type: "command", command: hook(e) };
    if (agent === "gemini") Object.assign(entry, { name: "snout", timeout: 10000 });
    kept.push({ ...(matcher ? { matcher } : {}), hooks: [entry] });
    cfg.hooks[e] = kept;
  }
  save(file, cfg);
  return { file, events: groups.map(([e]) => e) };
}

/**
 * `snout init <agent> --remove`: takes Snout's own entries out of that agent's project hook config
 * and leaves everyone else's. An event left with no hooks is dropped; a file left with nothing is kept.
 */
export function removeAgent(agent: Agent, projectDir: string): { file: string; removed: number } {
  const file = agent === "cursor" ? join(projectDir, ".cursor", "hooks.json") : agent === "gemini" ? join(projectDir, ".gemini", "settings.json") : join(projectDir, ".codex", "hooks.json");
  if (!existsSync(file)) return { file, removed: 0 };
  const cfg = load(file);
  let removed = 0;
  for (const [e, list] of Object.entries(cfg.hooks ?? {})) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((h: Json) => {
      const ours = agent === "cursor" ? OURS.test(String(h?.command ?? "")) : Array.isArray(h?.hooks) && h.hooks.some((x: Json) => OURS.test(String(x?.command ?? "")));
      if (ours) removed++;
      return !ours;
    });
    if (kept.length) cfg.hooks[e] = kept;
    else delete cfg.hooks[e];
  }
  if (removed) save(file, cfg);
  return { file, removed };
}

/** Remove only Snout commands, even when another tool shares the same hook group. */
function withoutSnoutHooks(groups: unknown): Json[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group: Json) => {
    if (!Array.isArray(group?.hooks)) return [group];
    const hooks = group.hooks.filter((h: Json) => !OURS.test(String(h?.command ?? "")));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
}

function load(file: string): Json {
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

function save(file: string, cfg: Json): void {
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(cfg, null, 2) + "\n");
}
