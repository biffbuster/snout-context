/**
 * The agent skill for memory, and promoting approved lessons into a skill of the project's own.
 *
 * The Claude Code plugin ships the skill directly. The build embeds those same bytes for CLI setup.
 *
 * Promotion turns approved lessons into a skill (.claude/skills/<name>/ for Claude Code,
 * .agents/skills/<name>/ for Codex), so an agent gets them without a search. That puts text in
 * front of every later session, so it is a person's step and never an agent's: `snout memory
 * promote` first prints the files it would write and a code for that exact content, and writes
 * only when run again with that code. No MCP tool promotes anything.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import memorySkill from "../../skills/memory/SKILL.md";
import { writeAtomic } from "../util/atomic.js";
import { containedPath, projectTextFile } from "../util/project-file.js";
import { approved, lessonCite } from "./review.js";
import { listObservations, type Observation, type Stores } from "./store.js";

export const MEMORY_SKILL_NAME = "snout-memory";
const PREVIOUS_MEMORY_SKILL_HASH = "5188bbc85d3fbe63b85b6d13f44d3b6e1d0d2bd4128cab0043fbcbffcd7bd3af";

export const MEMORY_SKILL = memorySkill;

/** Where Codex finds a project's skills. */
export const codexSkillFile = (projectDir: string, name = MEMORY_SKILL_NAME) => join(projectDir, ".agents", "skills", name, "SKILL.md");
const claudeSkillFile = (projectDir: string, name: string) => join(projectDir, ".claude", "skills", name, "SKILL.md");
const geminiSkillFile = (projectDir: string) => join(projectDir, ".gemini", "skills", MEMORY_SKILL_NAME, "SKILL.md");
export type SkillHarness = "codex" | "gemini" | "antigravity";

export function memorySkillPath(projectDir: string, agent: SkillHarness): string {
  return containedPath(projectDir, agent === "gemini" ? geminiSkillFile(projectDir) : codexSkillFile(projectDir));
}

/** Installs the memory skill for the selected harness. */
export function installMemorySkill(projectDir: string, agent: SkillHarness = "codex", dryRun = false): string | null {
  const file = memorySkillPath(projectDir, agent);
  if (existsSync(file)) {
    const content = readFileSync(file, "utf8");
    if (content === MEMORY_SKILL || (agent !== "codex" && !previousMemorySkill(content))) return null;
  }
  if (!dryRun) {
    mkdirSync(dirname(file), { recursive: true });
    writeAtomic(file, MEMORY_SKILL);
  }
  return file;
}

const previousMemorySkill = (content: string) => createHash("sha256").update(content).digest("hex") === PREVIOUS_MEMORY_SKILL_HASH;

/** Removes the bundled skill only if it still contains Snout's text. */
export function removeMemorySkill(projectDir: string, agent: SkillHarness = "codex", dryRun = false): string | null {
  const file = memorySkillPath(projectDir, agent);
  if (!existsSync(file)) return null;
  const content = readFileSync(file, "utf8");
  if (content !== MEMORY_SKILL && !previousMemorySkill(content)) return null;
  if (!dryRun) {
    rmSync(file, { force: true });
    if (agent === "codex") {
      try { rmdirSync(dirname(file)); } catch (err) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      }
    }
  }
  return file;
}

export interface Promotion {
  name: string;
  lessons: Observation[];
  files: { path: string; content: string; existing: string | null }[];
  /** Ties an approval to this exact content: any change to the lessons or the files gives another code. */
  code: string;
}

/** A skill's name: lower case, digits and dashes. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{1,40}$/;

/**
 * What promoting these approved lessons as skill `name` would write, and its code. Throws when an id
 * is not an approved lesson of this project.
 */
export function promotionPreview(projectDir: string, stores: Stores, ids: string[], name: string, now = new Date()): Promotion {
  if (!SKILL_NAME.test(name)) throw new Error("a skill name is lower case letters, digits and dashes (--name billing-lessons)");
  if (name === MEMORY_SKILL_NAME) throw new Error(`${MEMORY_SKILL_NAME} is Snout's own skill; pick another name`);
  if (!ids.length) throw new Error("name the approved lessons to promote (snout memory review --all lists them)");
  const all = listObservations(stores);
  const lessons = ids.map((id) => {
    const o = all.find((x) => x.id === id || (id.length >= 6 && x.id.startsWith(id)));
    if (!o || !o.lesson || !approved(o) || o.project !== stores.project) throw new Error(`${id.slice(0, 20)} is not an approved lesson in this project`);
    return o;
  });
  const project = basename(projectDir);
  const content = [
    "---",
    `name: ${name}`,
    `description: Lessons the user approved for ${project}, promoted from Snout memory. Use when the task matches where one applies: ${lessons.map((o) => o.lesson!.applies.replace(/[\r\n:]+/g, " ")).join("; ").slice(0, 600)}.`,
    "---",
    "",
    `# ${name}`,
    "",
    `Lessons from earlier sessions in ${project}, each approved by the user and promoted into this skill on ${now.toISOString().slice(0, 10)}. Each one says where it applies; use it only there. If one disagrees with the code, go with the code and say so.`,
    "",
    ...lessons.map((o) => `- ${o.text}\n  Applies when: ${o.lesson!.applies}.\n  From: ${lessonCite(o)} (${o.id}).`),
    "",
  ].join("\n");
  const root = realpathSync(projectDir);
  const files = [claudeSkillFile(projectDir, name), codexSkillFile(projectDir, name)].map((path) => {
    containedPath(projectDir, path);
    const existing = existsSync(path) ? projectTextFile(root, relative(projectDir, path), 2 * 1024 * 1024, undefined, true) : null;
    if (!existing && existsSync(path)) throw new Error("The existing skill is not a safe text file.");
    return { path, content, existing: existing ? readFileSync(existing.abs, "utf8") : null };
  });
  const code = createHash("sha256").update(JSON.stringify(files.map((f) => [f.path, f.content, f.existing]))).digest("hex").slice(0, 8);
  return { name, lessons, files, code };
}

/** Writes a promotion, only with the code its preview printed. */
export function promote(p: Promotion, code: string): string[] {
  if (code !== p.code) throw new Error(`that code is not this preview's (${p.code}); the lessons or the files changed since. Look at the preview again before you write it.`);
  for (const f of p.files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeAtomic(f.path, f.content);
  }
  return p.files.map((f) => f.path);
}
