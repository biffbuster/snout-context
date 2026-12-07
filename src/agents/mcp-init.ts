/**
 * Registers `snout mcp` with an MCP client, in that client's own project config, so its agent gets
 * Snout's read tool and shared memory (memory/tools.ts) with no hand-editing:
 *
 *   cursor   .cursor/mcp.json         { "mcpServers": { "snout": { "type": "stdio", ... } } }
 *   vscode   .vscode/mcp.json         { "servers": { "snout": { "type": "stdio", ... } } }
 *   gemini   .gemini/settings.json    { "mcpServers": { "snout": { ... } } }  (next to its hooks)
 *   claude   .mcp.json                { "mcpServers": { "snout": { ... } } }
 *   codex    .codex/config.toml       [mcp_servers.snout]  (Codex reads it in a trusted folder)
 *
 * Formats as each client documents them (2026-10-21). Merges into an existing file, replaces only
 * Snout's own entry, and leaves every other server alone. The command is this bundle's absolute
 * path, like the hooks `snout init` writes, so the file is per machine.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writeAtomic } from "../util/atomic.js";
import { containedPath, projectTextFile } from "../util/project-file.js";

export const MCP_CLIENTS = ["cursor", "vscode", "gemini", "claude", "codex"] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];
export const isMcpClient = (c: string | undefined): c is McpClient => (MCP_CLIENTS as readonly string[]).includes(c ?? "");

type Json = Record<string, any>;
const NAME = "snout";
const ACTIVATION_TOOLS = "snout_memory_search,snout_memory_fetch,snout_context_query,snout_handoff_read,snout_audit_context,snout_route";
const DESKTOP_TOOLS = `snout_read,${ACTIVATION_TOOLS}`;

/** This bundle's absolute path: what the client runs with node. */
export function selfScript(): string {
  const script = process.argv[1] ?? "snout";
  try {
    return realpathSync(script);
  } catch {
    return script;
  }
}

export function mcpConfigFile(client: McpClient, projectDir: string): string {
  switch (client) {
    case "cursor": return join(projectDir, ".cursor", "mcp.json");
    case "vscode": return join(projectDir, ".vscode", "mcp.json");
    case "gemini": return join(projectDir, ".gemini", "settings.json");
    case "claude": return join(projectDir, ".mcp.json");
    case "codex": return join(projectDir, ".codex", "config.toml");
  }
}

const serverKey = (client: McpClient) => (client === "vscode" ? "servers" : "mcpServers");

/**
 * The server's arguments. Claude Code and Codex already have Snout's hooks gating their reads, so they
 * get memory search and fetch only; other clients get the default tools (snout_read among them).
 */
function serverArgs(client: McpClient, script: string, projectDir: string, activation: boolean): string[] {
  const hooks = client === "claude" || client === "codex";
  const tools = activation ? (hooks ? `${ACTIVATION_TOOLS},snout_memory_propose` : `${DESKTOP_TOOLS},snout_memory_propose,snout_memory_save,snout_classify`)
    : hooks ? "snout_memory_search,snout_memory_fetch,snout_memory_propose" : undefined;
  return [script, "mcp", projectDir, ...(tools ? ["--tools", tools] : [])];
}

function entry(client: McpClient, args: string[]): Json {
  const base = { command: "node", args };
  return client === "cursor" || client === "vscode" ? { type: "stdio", ...base } : base;
}

/** Writes Snout's server into the client's config and returns the file. */
export function addMcp(client: McpClient, projectDir: string, script = selfScript(), opts: { dryRun?: boolean; activation?: boolean } = {}): string {
  const file = containedPath(projectDir, mcpConfigFile(client, projectDir));
  const args = serverArgs(client, script, projectDir, !!opts.activation);
  if (client === "codex") {
    const next = withTomlServer(readText(file), tomlBlock(args));
    if (!opts.dryRun) writeText(file, next);
    return file;
  }
  const cfg = loadJson(file);
  const key = serverKey(client);
  if (cfg[key] !== undefined && (typeof cfg[key] !== "object" || Array.isArray(cfg[key]))) throw new Error(`${file}: "${key}" is not an object`);
  cfg[key] = { ...(cfg[key] ?? {}), [NAME]: entry(client, args) };
  if (!opts.dryRun) writeText(file, JSON.stringify(cfg, null, 2) + "\n");
  return file;
}

/** Takes Snout's server out of the client's config; true if there was one. */
export function removeMcp(client: McpClient, projectDir: string, dryRun = false): { file: string; removed: boolean } {
  const file = containedPath(projectDir, mcpConfigFile(client, projectDir));
  if (!existsSync(file)) return { file, removed: false };
  if (client === "codex") {
    const text = readText(file);
    const next = withTomlServer(text, "");
    if (next === text) return { file, removed: false };
    if (!dryRun) writeText(file, next);
    return { file, removed: true };
  }
  const cfg = loadJson(file);
  const key = serverKey(client);
  if (!cfg[key] || typeof cfg[key] !== "object" || !(NAME in cfg[key])) return { file, removed: false };
  delete cfg[key][NAME];
  if (!Object.keys(cfg[key]).length) delete cfg[key];
  if (!dryRun) writeText(file, JSON.stringify(cfg, null, 2) + "\n");
  return { file, removed: true };
}

export function desktopConfigFile(override?: string, env = process.env, platform = process.platform, home = homedir()): string {
  const explicit = override ?? env.SNOUT_CLAUDE_DESKTOP_CONFIG;
  if (explicit) return resolve(explicit);
  const dir = platform === "darwin" ? join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA || join(home, "AppData", "Roaming") : env.XDG_CONFIG_HOME || join(home, ".config");
  return resolve(dir, "Claude", "claude_desktop_config.json");
}

export function setupDesktop(projectDir: string, opts: { config?: string; remove?: boolean; dryRun?: boolean }): { file: string; changed: boolean } {
  const path = desktopConfigFile(opts.config);
  const dir = dirname(path);
  const file = containedPath(dir, path);
  if (existsSync(file) && !projectTextFile(realpathSync(dir), basename(file), 2 * 1024 * 1024, undefined, true)) {
    throw new Error("Desktop config must be a local text file.");
  }
  const cfg = loadJson(file);
  const servers = cfg.mcpServers;
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) throw new Error("Desktop mcpServers must be an object.");
  const previous = servers?.[NAME];
  const ours = typeof previous?.command === "string" && Array.isArray(previous.args) &&
    previous.args[1] === "mcp" && /(?:^|[/\\])snout\.mjs$/i.test(String(previous.args[0]));
  if (opts.remove && !ours) return { file, changed: false };
  if (!opts.remove && previous !== undefined && !ours) throw new Error("Desktop already has an unrelated server named snout.");
  const entry = { command: "node", args: [selfScript(), "mcp", realpathSync(projectDir), "--tools", DESKTOP_TOOLS] };
  if (!opts.remove && JSON.stringify(previous) === JSON.stringify(entry)) return { file, changed: false };
  if (opts.remove) {
    delete servers[NAME];
    if (!Object.keys(servers).length) delete cfg.mcpServers;
  } else cfg.mcpServers = { ...servers, [NAME]: entry };
  if (!opts.dryRun) writeText(file, JSON.stringify(cfg, null, 2) + "\n");
  return { file, changed: true };
}

// ---------------------------------------------------------------- TOML, just enough

/** A TOML string: literal ('...') when it can be, so Windows backslashes stay as they are. */
const tomlString = (s: string) => (/['\n\r]/.test(s) ? JSON.stringify(s) : `'${s}'`);

function tomlBlock(args: string[]): string {
  return `[mcp_servers.${NAME}]\ncommand = 'node'\nargs = [${args.map(tomlString).join(", ")}]\n`;
}

/**
 * The file with Snout's `[mcp_servers.snout]` table (and any `[mcp_servers.snout.*]` subtables)
 * replaced by `block`, or removed when `block` is empty. Every other line is kept as it was.
 */
export function withTomlServer(text: string, block: string): string {
  const lines = text.split(/\r?\n/);
  const header = /^\s*\[\s*mcp_servers\.snout\s*(\.[^\]]*)?\]\s*(#.*)?$/;
  const anyHeader = /^\s*\[/;
  const kept: string[] = [];
  let inOurs = false;
  for (const l of lines) {
    if (header.test(l)) { inOurs = true; continue; }
    if (inOurs && anyHeader.test(l)) inOurs = false;
    if (!inOurs) kept.push(l);
  }
  let out = kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  if (block) out = `${out}${out ? "\n\n" : ""}${block.trimEnd()}`;
  return out ? `${out}\n` : "";
}

// ---------------------------------------------------------------- files

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

function loadJson(file: string): Json {
  const text = readText(file);
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

function writeText(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, text);
}
