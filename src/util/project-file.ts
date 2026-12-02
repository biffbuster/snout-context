import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULTS, type Config } from "../config.js";
import { tier0 } from "../gate/tier0.js";

const LOOSE_PATH = /^(?:[A-Za-z]:|[/\\])/;
const SKIP_RULE = /^(?:secret|binary(?:-content)?|lockfile|vendored|generated(?:-hint)?|minified(?:-hint)?|build(?:-output)?)$/;

/** For background reads only. Check both the requested name and its real target. */
export function projectTextFile(root: string, path: string, maxBytes: number, cfg: Config = DEFAULTS) {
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
      if (decision && (SKIP_RULE.test(decision.rule) || decision.value <= 1)) return null;
    }
    return { abs, stat };
  } catch {
    return null;
  }
}
