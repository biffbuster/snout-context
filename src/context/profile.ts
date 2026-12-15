/** Local, bounded repository facts. Detection never treats a manifest script as a passing run. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { PASSED, profileRunKind, type SessionFacts } from "../compact/memory.js";
import { DEFAULTS, type Config } from "../config.js";
import { tier0 } from "../gate/tier0.js";
import { estimateTokens } from "../ledger/tokens.js";
import { scrub } from "../memory/history.js";
import { saidByUser } from "../memory/review.js";
import { writeAtomic } from "../util/atomic.js";
import { containedPath, inside, projectTextFile } from "../util/project-file.js";
import { looksCrafted, safeText } from "../util/safe.js";

export type CommandKind = "test" | "build" | "lint" | "typecheck";
export interface VerifiedCommand {
  command: string;
  kind: CommandKind;
  verifiedAt: string;
  exitCode: 0;
  sourceSession?: string;
}
export interface RepoProfile {
  v: 1;
  project: string;
  packageManager?: string;
  toolchain: string[];
  verifiedCommands: VerifiedCommand[];
  entrypoints: { path: string; sha256: string }[];
  gotchas: string[];
  updatedAt: string;
}
/** Commands carry actual process results; pins are an explicit user assertion, never transcript prose. */
export type RepoProfileFacts = Partial<SessionFacts> & { sourceSession?: string; pins?: string[] };
const MAX_FILE = 2 * 1024 * 1024;
const clean = (s: string, max: number) => safeText(scrub(s).replace(/\s+/g, " ").trim(), max);
const byteText = (s: string, max: number) => Buffer.byteLength(s) <= max ? s : new TextDecoder().decode(Buffer.from(s).subarray(0, max - 3), { stream: true }) + "…";
const strings = (xs: unknown, max: number, len: number): string[] => Array.isArray(xs)
  ? [...new Set(xs.filter((x): x is string => typeof x === "string").slice(0, 100).map((x) => clean(x, len)).filter(Boolean))].slice(0, max) : [];
const date = (s: unknown) => typeof s === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s) && Number.isFinite(Date.parse(s)) ? clean(s, 32) : "";
const relPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
function allowedPath(p: unknown): p is string {
  return typeof p === "string" && !!p && p.length <= 180 && !/^(?:[A-Za-z]:|[/\\])/.test(p) &&
    !relPath(p).toLowerCase().split("/").some((part) => part === ".." || part === ".snout" || part === ".git") && !looksCrafted(p) && clean(p, 180) === p;
}
function textFile(projectDir: string, path: string, max: number, cfg?: Config, audit = false): Buffer | null {
  if (!allowedPath(path)) return null;
  try {
    const root = realpathSync(projectDir);
    containedPath(root, resolve(root, path));
    const file = projectTextFile(root, path, max, cfg, audit);
    if (!file) return null;
    const bytes = readFileSync(file.abs);
    return bytes.includes(0) ? null : bytes;
  } catch { return null; }
}
function hash(projectDir: string, path: string, cfg?: Config): string | null {
  const bytes = textFile(projectDir, path, MAX_FILE, cfg);
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
}
function safeReferences(projectDir: string, p: RepoProfile, cfg: Config = DEFAULTS): RepoProfile {
  const root = realpathSync(projectDir);
  return { ...p, entrypoints: p.entrypoints.filter((f) => {
    try {
      const target = containedPath(root, resolve(root, f.path));
      if (existsSync(target)) return hash(root, f.path, cfg) !== null;
      const decision = tier0({ absPath: target, projectDir: root, cfg: { ...cfg, alwaysAllow: [] } });
      return !decision || !/^(?:secret|binary(?:-content)?|crafted-path)$/.test(decision.rule);
    } catch { return false; }
  }) };
}
function profilePath(projectDir: string, snoutDir: string): string {
  if (inside(resolve(projectDir), resolve(snoutDir))) containedPath(projectDir, snoutDir);
  return containedPath(snoutDir, join(snoutDir, "profile.json"));
}
function normalise(p: RepoProfile): RepoProfile {
  const commands: VerifiedCommand[] = [];
  for (const c of Array.isArray(p.verifiedCommands) ? p.verifiedCommands.slice(0, 100) : []) {
    if (!c || typeof c.command !== "string" || c.command.length > 200 || c.exitCode !== 0 ||
        !["test", "build", "lint", "typecheck"].includes(c.kind) || !date(c.verifiedAt)) continue;
    const command = clean(c.command, 200);
    if (!command || commands.some((x) => x.command === command)) continue;
    commands.push({ command, kind: c.kind, verifiedAt: date(c.verifiedAt), exitCode: 0,
      ...(typeof c.sourceSession === "string" ? { sourceSession: clean(c.sourceSession, 80) } : {}) });
    if (commands.length === 8) break;
  }
  const entrypoints: RepoProfile["entrypoints"] = [];
  for (const f of Array.isArray(p.entrypoints) ? p.entrypoints.slice(0, 100) : []) {
    if (!f || !allowedPath(f.path) || !/^[a-f0-9]{64}$/.test(f.sha256) || entrypoints.some((x) => x.path === f.path)) continue;
    entrypoints.push({ path: clean(f.path, 180), sha256: clean(f.sha256, 64) });
    if (entrypoints.length === 6) break;
  }
  return { v: 1, project: clean(typeof p.project === "string" ? p.project : "", 60),
    ...(typeof p.packageManager === "string" && p.packageManager ? { packageManager: clean(p.packageManager, 60) } : {}),
    toolchain: strings(p.toolchain, 6, 40), verifiedCommands: commands, entrypoints,
    gotchas: strings(p.gotchas, 5, 140), updatedAt: date(p.updatedAt) };
}

export function loadRepoProfile(projectDir: string, snoutDir: string, cfg?: Config): RepoProfile | null {
  const file = profilePath(projectDir, snoutDir);
  if (!existsSync(file)) return null;
  try {
    const local = projectTextFile(realpathSync(snoutDir), "profile.json", 16_384, cfg, true);
    if (!local) return null;
    const bytes = readFileSync(local.abs);
    if (bytes.includes(0)) return null;
    const p = JSON.parse(bytes.toString("utf8"));
    return p?.v === 1 ? safeReferences(projectDir, normalise(p), cfg) : null;
  } catch { return null; }
}

export function saveRepoProfile(projectDir: string, snoutDir: string, profile: RepoProfile): RepoProfile {
  const file = profilePath(projectDir, snoutDir);
  const next = safeReferences(projectDir, normalise(profile));
  mkdirSync(snoutDir, { recursive: true });
  profilePath(projectDir, snoutDir);
  writeAtomic(file, JSON.stringify(next, null, 2) + "\n", { strict: true });
  return next;
}

/** Clear only the selected profile, including when no local store exists. */
export function clearRepoProfile(projectDir: string, snoutDir: string): void {
  rmSync(profilePath(projectDir, snoutDir), { force: true });
}

/** Root manifests only, with bounded reads. Lockfile detection reads metadata, never lockfile bodies. */
export function detectRepoProfile(projectDir: string, cfg?: Config): RepoProfile {
  const root = realpathSync(projectDir);
  const p: RepoProfile = { v: 1, project: clean(basename(root), 60), toolchain: [], verifiedCommands: [], entrypoints: [], gotchas: [], updatedAt: new Date().toISOString() };
  const entries: string[] = [];
  const read = (path: string) => {
    const bytes = textFile(root, path, 65_536, cfg, true);
    if (bytes) entries.push(path);
    return bytes?.toString("utf8");
  };
  const lock = (path: string) => {
    try { return statSync(realpathSync(containedPath(root, join(root, path)))).isFile(); } catch { return false; }
  };
  const pkg = read("package.json");
  if (pkg) {
    try {
      const data = JSON.parse(pkg);
      if (typeof data.name === "string") p.project = clean(data.name, 60);
      p.toolchain.push("node");
      if (data.devDependencies?.typescript || data.dependencies?.typescript || lock("tsconfig.json")) p.toolchain.push("typescript");
      const explicit = typeof data.packageManager === "string" && /^(npm|pnpm|yarn|bun)@[^\s]+$/.test(data.packageManager) ? data.packageManager : undefined;
      p.packageManager = explicit ?? ([ ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"] ].find(([file]) => lock(file!))?.[1]);
      for (const item of [data.main, data.module, ...(typeof data.bin === "object" && data.bin ? Object.values(data.bin) : [data.bin])]) {
        if (typeof item === "string" && allowedPath(relPath(item))) entries.push(relPath(item));
      }
    } catch { /* malformed manifests provide no inferred toolchain */ }
  }
  const python = read("pyproject.toml");
  if (python) {
    p.toolchain.push("python");
    p.packageManager ??= lock("uv.lock") ? "uv" : lock("poetry.lock") ? "poetry" : undefined;
    const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(python)?.[1];
    if (!pkg && name) p.project = clean(name, 60);
  }
  if (read("Cargo.toml")) { p.toolchain.push("rust"); p.packageManager ??= "cargo"; }
  if (read("go.mod")) p.toolchain.push("go");
  if (read("Gemfile")) { p.toolchain.push("ruby"); p.packageManager ??= "bundler"; }
  if (read("composer.json")) { p.toolchain.push("php"); p.packageManager ??= "composer"; }
  for (const path of [...entries, "src/index.ts", "src/index.js", "src/main.ts", "src/main.rs", "main.go", "app.py"]) {
    if (p.entrypoints.some((f) => f.path === path)) continue;
    const sha256 = hash(root, path, cfg);
    if (sha256) p.entrypoints.push({ path, sha256 });
    if (p.entrypoints.length === 6) break;
  }
  return normalise(p);
}

/** Narrow command classification: prose mentioning a command is never a run. */
export function profileCommandKind(command: string, projectDir: string): CommandKind | undefined {
  return profileRunKind(command, projectDir);
}

/** Only quotes attributable to the user qualify as constraints; outcomes and todos do not. */
export function verifiedProfileConstraints(facts: RepoProfileFacts): string[] {
  return (facts.rules ?? []).filter((rule) => saidByUser(rule, facts.said ?? []) && /\b(?:never|must|only|always|do not|don't|avoid|keep|require)\b/i.test(rule));
}

export function updateRepoProfileFromFacts(projectDir: string, snoutDir: string, facts: RepoProfileFacts, cfg?: Config): RepoProfile {
  const baseline = detectRepoProfile(projectDir, cfg);
  const previous = loadRepoProfile(projectDir, snoutDir, cfg);
  const p = previous ? normalise(previous) : baseline;
  p.project = baseline.project;
  p.toolchain = baseline.toolchain;
  p.packageManager = baseline.packageManager;
  const now = new Date().toISOString();
  const runs = [...(facts.verifiedCommands ?? [])];
  // Legacy fact records have a runner verdict, extracted from a real tool result.
  if (!facts.verifiedCommands && facts.test && PASSED(facts.test.result)) runs.push({ command: facts.test.command, kind: "test", exitCode: 0 });
  const pins = facts.pins ?? [];
  for (const command of pins) {
    const kind = profileCommandKind(command, projectDir);
    if (kind) runs.push({ command, kind, exitCode: 0 });
  }
  for (const run of runs) {
    if (run.exitCode !== 0 || !profileCommandKind(run.command, projectDir) || run.command.length > 200) continue;
    const command = clean(run.command, 200);
    const old = p.verifiedCommands.find((c) => c.command === command);
    // A repeated Stop on the same evidence does not churn timestamps or cached context.
    if (old && old.sourceSession === (facts.sourceSession ? clean(facts.sourceSession, 80) : undefined)) continue;
    p.verifiedCommands = [{ command, kind: run.kind, verifiedAt: now, exitCode: 0 as const,
      ...(facts.sourceSession ? { sourceSession: clean(facts.sourceSession, 80) } : {}) }, ...p.verifiedCommands.filter((c) => c.command !== command)].slice(0, 8);
  }
  const changed = (facts.changed ?? []).slice(0, 100).flatMap((file) => {
    const path = relPath(file);
    const sha256 = hash(projectDir, path, cfg);
    return sha256 ? [{ path, sha256 }] : [];
  });
  p.entrypoints = [...changed, ...baseline.entrypoints, ...p.entrypoints].filter((f, i, xs) => xs.findIndex((x) => x.path === f.path) === i).slice(0, 6);
  const recovery = facts.recovered && facts.test && PASSED(facts.test.result)
    ? [`${facts.recovered.command} failed; ${facts.test.command} later passed.`] : [];
  p.gotchas = strings([...pins.filter((pin) => !profileCommandKind(pin, projectDir)), ...verifiedProfileConstraints(facts), ...recovery, ...p.gotchas], 5, 140);
  const next = normalise({ ...p, updatedAt: previous?.updatedAt ?? baseline.updatedAt });
  if (previous && JSON.stringify(previous) === JSON.stringify(next)) return previous;
  next.updatedAt = now;
  return saveRepoProfile(projectDir, snoutDir, next);
}

/** Stable stored facts first, live drift last. Dates stay in JSON, outside the cached block. */
export function renderRepoProfile(profile: RepoProfile | null, projectDir: string, cfg?: Config): string {
  if (!profile) return "";
  const p = safeReferences(projectDir, normalise(profile), cfg);
  if (!(p.toolchain.length || p.packageManager || p.verifiedCommands.length || p.gotchas.length || p.entrypoints.length)) return "";
  const lines = [`### Repo profile: ${p.project}`];
  const drift: string[] = [];
  const files: string[] = [];
  const reservedDrift = p.entrypoints.map((f) => `Drift: ${byteText(clean(f.path, 60), 36)} [missing/unavailable]`);
  for (const f of p.entrypoints) {
    const live = hash(projectDir, f.path, cfg);
    if (live !== f.sha256) drift.push(`Drift: ${byteText(clean(f.path, 60), 36)} [${live ? "modified" : "missing/unavailable"}]`);
    files.push(`File: ${clean(f.path, 100)} @${f.sha256.slice(0, 12)}`);
  }
  const add = (line: string) => {
    if (estimateTokens(Buffer.byteLength([...lines, line, ...reservedDrift].join("\n")), "profile.md") <= 300) lines.push(line);
  };
  if (p.toolchain.length || p.packageManager) add(`Toolchain: ${[...p.toolchain, p.packageManager].filter(Boolean).join(", ")}`);
  for (const c of p.verifiedCommands) add(`Verified ${c.kind}: \`${clean(c.command, 200)}\``);
  for (const g of p.gotchas) add(`- ${clean(g, 140)}`);
  for (const line of files) add(line);
  lines.push(...drift);
  return lines.length > 1 ? lines.join("\n") : "";
}

/** Carry missing verified facts once on a fresh task/resume, sharing a strict prompt budget. */
export function carryRepoProfile(projectDir: string, snoutDir: string, context: string, cfg?: Config, maxTokens = 449, includeGotchas = true): string {
  const profile = loadRepoProfile(projectDir, snoutDir, cfg);
  if (!profile || !(profile.verifiedCommands.length || profile.gotchas.length)) return context;
  const missing = { ...profile, toolchain: [], packageManager: undefined, entrypoints: [],
    verifiedCommands: profile.verifiedCommands.filter((c) => !context.includes(c.command)),
    gotchas: includeGotchas ? profile.gotchas.filter((g) => {
      // Early review captures persisted one-turn workspace restrictions as profile notes.
      if (context.includes(g)) return false;
      if (/^(?:(?:do not|don['’]t) (?:edit|modify|change)(?: (?:any files|files|anything|the (?:code|workspace|worktree)))?|keep (?:it|the (?:workspace|worktree)) read[- ]only)(?=[.!?,;:]|$)/i.test(g)) return false;
      const recovery = /^(.*?) failed; (.*?) later passed\.$/.exec(g);
      return !(recovery && context.includes(recovery[1]!) && context.includes(recovery[2]!) && /\b(?:PASS|passed)\b/.test(context));
    }) : [] };
  const supplement = renderRepoProfile(missing, projectDir, cfg);
  if (!supplement) return context;
  const supLines = supplement.split("\n");
  while (supLines.length > 1) {
    const candidate = [context, supLines.join("\n")].filter(Boolean).join("\n\n");
    if (estimateTokens(Buffer.byteLength(candidate), "profile.md") <= maxTokens) return candidate;
    supLines.pop();
  }
  return context;
}
