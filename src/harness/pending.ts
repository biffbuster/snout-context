import type { HandoffPacket } from "../context/handoff.js";

export type PendingWork = Pick<HandoffPacket, "openTasks" | "blockers">;
type Section = "tasks" | "blockers" | "completed" | "resolved";

// Only named sections, labeled lines and checkboxes convey status. Do not infer
// approval or completion from prose, missing items, or a successful provider exit.
const label = /^(?:ordered |maintainer |remaining |current )?(next (?:actions?|steps?)|open tasks?|pending tasks?|action items?|to-?dos?|blockers?|blocked by|completed(?: tasks?)?|done|resolved(?: blockers?)?|cleared blockers?)(?:\s*:\s*(.*))?$/i;
const key = (s: string) => s.toLowerCase().replace(/[.。]+$/, "").trim();
const ticket = (s: string) => /^([a-z][a-z0-9_]*-\d+)(?=$|[\s:–—-])/i.exec(s)?.[1]?.toLowerCase();

export function pendingWork(
  reply: string, sources: (PendingWork | null | undefined)[], excerpt: (text: string, limit: number) => string,
) {
  const tasks = new Map<string,string>(), blockers = new Map<string,string>();
  function update(section: Section, raw: string, checked = false, inherited = false) {
    const list = section === "tasks" || section === "completed" ? tasks : blockers;
    const text = excerpt(raw, 240);
    if (!text) return;
    const remove = checked || section === "completed" || section === "resolved";
    if (/^(?:none|no (?:open tasks|blockers)|nothing pending)[.!]?$/i.test(text)) {
      if (!remove && !inherited) list.clear();
      return;
    }
    const k = key(text);
    if (!remove) {
      if (!list.has(k)) list.set(k, text);
    } else if (!list.delete(k) && ticket(k)) {
      // A ticket may have several subtasks. Never close ambiguous matches.
      const matches = [...list.keys()].filter(other => ticket(other) === ticket(k));
      if (matches.length === 1) list.delete(matches[0]!);
    }
  }
  for (const src of sources) {
    for (const item of src?.openTasks ?? []) update("tasks", item, false, true);
    for (const item of src?.blockers ?? []) update("blockers", item, false, true);
  }
  let section: Section | undefined, fence: string | undefined;
  const prose: string[] = [];
  let reportIndent: number | undefined;
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && !line.slice(fence.length).trim()) fence = undefined;
      prose.push(raw);
      continue;
    }
    fence = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || line.startsWith(">")) { section = undefined; prose.push(raw); continue; }
    if (!line) { prose.push(raw); continue; }
    const indent = raw.length - raw.trimStart().length;
    if (reportIndent !== undefined && indent <= reportIndent) reportIndent = undefined;
    const bullet = /^(?:[-*+]|\d+[.)])\s+/.exec(line);
    const item = line.slice(bullet?.[0].length ?? 0).replace(/^#{1,6}\s+/, "").replace(/\*\*/g, "");
    const heading = label.exec(item);
    if (heading && (heading[2] !== undefined || /[:#*_]/.test(line) || /^(next|open|pending|block|ordered|maintainer)/i.test(line))) {
      const name = heading[1]!.toLowerCase();
      section = /^(resolved|cleared)/.test(name) ? "resolved" : /^(completed|done)/.test(name) ? "completed"
        : name.startsWith("block") ? "blockers" : "tasks";
      if (heading[2]) { update(section,heading[2]); section = undefined; }
      continue;
    }
    const box = /^\[([ xX])\]\s+(.+)/.exec(item);
    // A recap of a checkpoint often sits under "Next step". Keep descriptions
    // and their nested values in the report, without converting IDs into tasks.
    if (!box && section === "tasks" && bullet) {
      const plain = item.replace(/[`_]/g, "");
      if (/^(?:openTasks|nextPointers|unresolvedErrors)\b.*\b(?:is|are) (?:all )?empty\.?$/i.test(plain) ||
          /\b(?:already (?:recorded|captured|saved)|previously recorded)\b.*:\s*$/i.test(plain)) {
        reportIndent = indent;
      }
      if (reportIndent !== undefined) { prose.push(raw); continue; }
    }
    if (box) update(section ?? "tasks",box[2]!,box[1] !== " ");
    else if (section && bullet) update(section,item);
    else { section = undefined; prose.push(raw); }
  }
  const work: PendingWork = {openTasks:[...tasks.values()].slice(0,12), blockers:[...blockers.values()].slice(0,6)};
  return {work, prose:prose.join("\n").trim()};
}
