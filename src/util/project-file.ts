import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULTS, type Config } from "../config.js";
import { tier0 } from "../gate/tier0.js";

const LOOSE_PATH = /^(?:[A-Za-z]:|[/\\])/;
const SKIP_RULE = /^(?:secret|binary(?:-content)?|lockfile|vendored|generated(?:-hint)?|minified(?:-hint)?|build(?:-output)?)$/;

export function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Check the real target or, for a new file, its closest existing ancestor. */
export function containedPath(root: string, target: string): string {
  const base = resolve(root);
  const file = resolve(target);
  if (!inside(base, file)) throw new Error("Target must stay inside the project or explicitly selected config directory.");
  const nearest = (path: string): string => {
    for (let current = path; ; current = dirname(current)) {
      try {
        lstatSync(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT" && dirname(current) !== current) continue;
        throw err;
      }
      return current;
    }
  };
  const existingBase = nearest(base);
  const realBase = resolve(realpathSync(existingBase), relative(existingBase, base));
  const existingFile = nearest(file);
  const realFile = resolve(realpathSync(existingFile), relative(existingFile, file));
  if (!inside(realBase, realFile)) throw new Error("Target resolves outside the project or explicitly selected config directory.");
  return file;
}

/** For background reads only. Check both the requested name and its real target. */
export function projectTextFile(root: string, path: string, maxBytes: number, cfg: Config = DEFAULTS, audit = false) {
  if (!path || LOOSE_PATH.test(path)) return null;
  const outside = (p: string) => p === ".." || p.startsWith(`..${sep}`) || isAbsolute(p);
  try {
    const candidate = resolve(root, path);
    const rel = relative(root, candidate);
    if (!rel || outside(rel)) return null;
    const abs = realpathSync(candidate);
    const actual = relative(root, abs);
    if (!actual || outside(actual)) return null;
    const stat = statSync(abs);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    // A user's read override does not change which files are suitable for indexing or hashing.
    const policy = { ...cfg, alwaysAllow: [] };
    for (const spelling of new Set([abs, candidate])) {
      const decision = tier0({ absPath: spelling, projectDir: root, cfg: policy });
      if (decision && (/^(?:secret|binary(?:-content)?|crafted-path)$/.test(decision.rule) ||
          (!audit && (SKIP_RULE.test(decision.rule) || decision.value <= 1)))) return null;
    }
    return { abs, stat };
  } catch {
    return null;
  }
}
