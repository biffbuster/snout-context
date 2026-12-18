/**
 * Strictly read-only discovery of sibling linked git worktrees for the same repository.
 *
 * Writes always stay inside the active checkout's own `.snout/` directory; sibling worktrees
 * are inspected read-only so parallel agents (in Snout, linked workspaces, or `claude --worktree`)
 * stay visible to each other without mutating each other's checkouts or following symlinks.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Config } from "../config.js";
import { checkpointHead, listHandoffs } from "./handoff.js";
import { readPeerActivity } from "../memory/peer-bus.js";

export interface LinkedWorktreeInfo {
  name: string;
  branch: string | null;
  commit: string | null;
  latestHandoff: {
    id: string;
    objective: string;
    sourceHarness: string;
    createdAt: string;
  } | null;
  recentPeers: number;
  lastActivityAt: string | null;
}

const MAX_GIT_FILE = 2048;

function realDirNoSymlink(path: string): string | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return realpathSync(path);
  } catch {
    return null;
  }
}

function readSmallFileNoSymlink(path: string): string | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GIT_FILE) return null;
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/** Resolve the common `.git` directory for a normal checkout or linked git worktree without spawning git. */
export function commonGitDir(checkoutDir: string): string | null {
  const gitEntry = join(checkoutDir, ".git");
  try {
    const st = lstatSync(gitEntry);
    if (st.isSymbolicLink()) return null;
    if (st.isDirectory()) return realpathSync(gitEntry);
    if (!st.isFile() || st.size > MAX_GIT_FILE) return null;
    const text = readFileSync(gitEntry, "utf8");
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    if (!m) return null;
    const rawDir = m[1]!.trim();
    const gitDir = realDirNoSymlink(isAbsolute(rawDir) ? rawDir : resolve(checkoutDir, rawDir));
    if (!gitDir) return null;
    const commonRef = readSmallFileNoSymlink(join(gitDir, "commondir"));
    const common = commonRef ? realDirNoSymlink(isAbsolute(commonRef) ? commonRef : resolve(gitDir, commonRef)) : dirname(dirname(gitDir));
    if (!common) return null;
    return existsSync(join(common, "HEAD")) ? common : null;
  } catch {
    return null;
  }
}

/** Return sibling checkout roots (excluding `activeRoot`) belonging to the same git repository. */
export function siblingWorktreeRoots(activeRoot: string): string[] {
  const common = commonGitDir(activeRoot);
  if (!common) return [];
  let activeReal: string;
  try { activeReal = realpathSync(activeRoot); } catch { return []; }
  const roots = new Set<string>();
  const addCandidate = (dir: string) => {
    const real = realDirNoSymlink(dir);
    if (!real || real.toLowerCase() === activeReal.toLowerCase()) return;
    if (!existsSync(join(real, ".git"))) return;
    roots.add(real);
  };
  // Main checkout is parent of `.git` when common ends in `.git`
  if (basename(common) === ".git") addCandidate(dirname(common));
  const wtDir = realDirNoSymlink(join(common, "worktrees"));
  if (wtDir) {
    try {
      for (const entry of readdirSync(wtDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryDir = realDirNoSymlink(join(wtDir, entry.name));
        if (!entryDir) continue;
        const gitdirText = readSmallFileNoSymlink(join(entryDir, "gitdir"));
        if (!gitdirText) continue;
        const dotGitPath = isAbsolute(gitdirText) ? gitdirText : resolve(entryDir, gitdirText);
        addCandidate(dirname(dotGitPath));
      }
    } catch { /* ignore unreadable worktree entries */ }
  }
  return [...roots];
}

/** Summarize sibling linked worktrees read-only (never exposing absolute paths). */
export function listLinkedWorktrees(activeRoot: string, cfg: Config): LinkedWorktreeInfo[] {
  const out: LinkedWorktreeInfo[] = [];
  for (const wtRoot of siblingWorktreeRoots(activeRoot).slice(0, 12)) {
    const head = checkpointHead(wtRoot, true);
    const wtSnout = realDirNoSymlink(join(wtRoot, ".snout"));
    let latestHandoff: LinkedWorktreeInfo["latestHandoff"] = null;
    let recentPeers = 0;
    let lastActivityAt: string | null = null;
    if (wtSnout) {
      try {
        const latest = listHandoffs(wtSnout, { limit: 1, cfg })[0];
        if (latest) {
          latestHandoff = {
            id: latest.id,
            objective: latest.objective,
            sourceHarness: latest.sourceHarness,
            createdAt: latest.createdAt,
          };
          lastActivityAt = latest.createdAt;
        }
      } catch { /* unreadable sibling handoffs are skipped */ }
      try {
        const peers = readPeerActivity(wtSnout, { cfg, limit: 8 });
        recentPeers = peers.length;
        if (peers[0]?.ts && (!lastActivityAt || peers[0].ts > lastActivityAt)) lastActivityAt = peers[0].ts;
      } catch { /* unreadable sibling peer log is skipped */ }
    }
    out.push({
      name: basename(wtRoot),
      branch: head.branch ?? null,
      commit: head.commit ?? null,
      latestHandoff,
      recentPeers,
      lastActivityAt,
    });
  }
  return out.sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
}
