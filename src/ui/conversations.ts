/** Workbench-only display history. Never use these files to construct agent inputs,
 * authorize a resume, retrieve memory, or populate a project checkpoint. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isThreadId, type Thread } from "../harness/thread.js";
import { writeAtomic } from "../util/atomic.js";
import { containedPath, inside } from "../util/project-file.js";
import { SEND_MODEL } from "../context/send.js";

type Exchange = {
  prompt: string;
  replies: string[];
  model?: string;
  effort: string;
  auto: boolean;
  sentAt: string;
};
type Tab = { id: string; pane: string; active: boolean; focused: boolean };
type Layout = { tabs: Tab[]; split: boolean };

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const MAX_EXCHANGE_BYTES = 16 * 1024 * 1024;

function exchange(value: unknown): Exchange | undefined {
  const m = value as Exchange;
  if (!m || typeof m.prompt !== "string" || !Array.isArray(m.replies) ||
      !m.replies.every(r => typeof r === "string") || typeof m.sentAt !== "string" ||
      !["auto","low","medium","high"].includes(m.effort) ||
      (m.model !== undefined && (typeof m.model !== "string" || !SEND_MODEL.test(m.model)))) return;
  return { prompt:m.prompt, replies:m.replies, sentAt:m.sentAt, auto:m.auto === true, model:m.model, effort:m.effort };
}

function layout(value: unknown): Layout | undefined {
  const data = value as Layout;
  if (!Array.isArray(data?.tabs) || data.tabs.length > 64 || typeof data.split !== "boolean") return;
  const seen = new Set<string>(), tabs: Tab[] = [];
  for (const t of data.tabs) {
    if (!t || typeof t.id !== "string" || !isThreadId(t.id) || seen.has(t.id) ||
        !["primary","upper","lower"].includes(t.pane)) return;
    seen.add(t.id);
    tabs.push({id:t.id,pane:t.pane,active:t.active === true,focused:t.focused === true});
  }
  return {tabs,split:data.split};
}

export function conversationStore(root: string, configRoot: string) {
  // Checkouts sharing a Git remote must never pick up one another's conversations.
  const scope = hash(process.platform === "win32" ? root.toLowerCase() : root);
  const base = join(configRoot,"conversations");
  const dir = join(base,scope);
  function file(name: string, create: boolean) {
    if (inside(root,base) || (existsSync(configRoot) && inside(root,realpathSync(configRoot)))) throw Error("Conversation storage must be outside the project.");
    for (const folder of [base,dir]) {
      containedPath(configRoot,folder);
      if (create) mkdirSync(folder,{recursive:true,mode:0o700});
      const stat = lstatSync(folder);
      if (stat.isSymbolicLink() || !stat.isDirectory() || inside(root,realpathSync(folder))) throw Error("Invalid conversation directory.");
    }
    const path = containedPath(dir,join(dir,name+".json"));
    if (!create || existsSync(path)) {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_EXCHANGE_BYTES) throw Error("Invalid conversation file.");
    }
    return path;
  }
  function read(name: string): unknown {
    try { return JSON.parse(readFileSync(file(name,false),"utf8")); }
    catch { return undefined; }
  }
  function save(name: string, data: Exchange | Layout) {
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > MAX_EXCHANGE_BYTES) throw Error("Conversation record too large.");
    writeAtomic(file(name,true),json,{strict:true});
  }
  // Binding to the exact receipt keeps old text from appearing under a replaced turn.
  const key = (thread: Thread, index: number) => {
    const turn = thread.turns[index];
    // A crash snapshot predates the file check on reopen. The original request,
    // timestamp and every other receipt field still have to match.
    const receipt = turn?.interrupted && !turn.ok && turn.recoveredOnOpen ? {...turn,writeRecovery:undefined} : turn;
    return hash(JSON.stringify([thread.id,index,receipt]));
  };
  return {
    // Discovery hint only. Check an exact, local receipt without reading private text.
    hasReceipt(thread: Thread, index: number) {
      try { file(key(thread,index),false); return true; } catch { return false; }
    },
    messages(thread: Thread) {
      return thread.turns.map((_,i) => exchange(read(key(thread,i))) ?? null);
    },
    discardSnapshot(thread: Thread) {
      if (!thread.turns.at(-1)?.interrupted) return;
      try { unlinkSync(file(key(thread, thread.turns.length - 1), false)); }
      catch { /* A missing private draft cannot invalidate a committed receipt. */ }
    },
    saveTurn(thread: Thread, data: Exchange) {
      try {
        const message = exchange(data);
        if (!message) return false;
        save(key(thread,thread.turns.length-1),message);
        return true;
      } catch { return false; }
    },
    layout: () => layout(read("layout")),
    saveLayout(value: unknown) {
      const parsed = layout(value);
      if (!parsed) throw Error("Invalid session layout.");
      save("layout",parsed);
    },
  };
}
