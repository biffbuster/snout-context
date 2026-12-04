import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

const MAX_BYTES = 16 * 1024 * 1024;

export const inside = (path: string) => path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);

/** Both the requested edit path and its canonical target must stay in the project. */
export function editPath(path: unknown, root: string, cwd = root, projectDir?: string): string | undefined {
  if (typeof path !== "string" || !path.trim()) return;
  try {
    const resolved = resolve(cwd, path);
    const actual = realpathSync(resolved);
    const realRel = relative(root, actual);
    if (!realRel || !inside(realRel)) return;
    const requestedOk = inside(relative(root, resolved)) ||
      inside(relative(resolve(cwd), resolved)) ||
      (projectDir ? inside(relative(resolve(projectDir), resolved)) : false);
    if (requestedOk) return realRel.split(sep).join("/");
  } catch { /* a missing file has no snapshot */ }
}

/** Read only a bounded regular recording. The opened descriptor supplies the size. */
export function boundedRead(file: string): string | undefined {
  if (!statSync(file).isFile()) return;
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BYTES) return;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return;
      offset += count;
    }
    return bytes.toString("utf8").replace(/^\uFEFF/, "");
  } finally {
    closeSync(fd);
  }
}
