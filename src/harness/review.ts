import { cleanTestOutput, goTestCounts, vitestCounts } from "../util/test-evidence.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { Config } from "../config.js";
import { scrub } from "../memory/history.js";
import { projectTextFile } from "../util/project-file.js";
import { looksCrafted } from "../util/safe.js";

export interface PatchRef { files: string[]; digest: string; index: string }
export interface TestRun { command: string; exit: number; passed: number; failed: number; digest?: string }
export type ReviewVerdict = "findings" | "clean" | "incomplete";
export interface WorkReceipt {
  state: "changed" | "unverified" | "blocked" | "failed" | "reviewed";
  patch?: PatchRef;
  check?: TestRun;
  message: string;
  feedback?: string;
  verdict?: ReviewVerdict;
}

/** Only an explicit verdict can offer a next step. Never infer one from free-form feedback. */
export function reviewVerdict(text: string): ReviewVerdict {
  if (typeof text !== "string") return "incomplete";
  const reply = text.replace(/\r\n/g, "\n").trim();
  const end = reply.indexOf("\n");
  if (end < 0 || looksCrafted(reply.replace(/[\n\t]/g, ""))) return "incomplete";
  const label = reply.slice(0, end).trim();
  if (label !== "FINDINGS" && label !== "CLEAN") return "incomplete";
  const body = reply.slice(end + 1).trim();
  // Quoting the protocol or returning conflicting labels is not a decision.
  if (/^[ \t>#*_-]*(?:FINDINGS|CLEAN|INCOMPLETE)[ \t*_]*(?:$|:)/im.test(body)) return "incomplete";
  const prose = body.replace(/[*_\x60]/g, "").replace(/’/g, "'").replace(/\s+/g, " ").trim();
  if (!/\p{L}{2}/u.test(prose) || /^(?:none|n\/a|unknown|ok|pending|not applicable)[.!]?$/i.test(prose)) return "incomplete";
  // A label cannot turn an explicit refusal or an unavailable diff into a review.
  if (/\b(?:cannot|can't|couldn't|could not|unable to|decline to|won't|will not|didn't|did not) (?:fully )?(?:review|inspect|assess|evaluate|(?:access|read|see) (?:the |this )?(?:submitted )?(?:diff|patch))\b/i.test(prose) ||
      /\b(?:no (?:diff|patch) (?:was )?(?:provided|available)|review (?:is |was )?(?:incomplete|blocked|skipped|not performed))\b/i.test(prose))
    return "incomplete";
  if (label === "CLEAN") return "clean";
  if (/\bno (?:actionable |blocking )?(?:findings?|issues?|defects?|bugs?|problems?|(?:code )?changes? (?:are )?(?:needed|required|recommended))\b/i.test(prose) ||
      /^(?:looks good(?: to me)?|lgtm|nothing to (?:change|fix|report))[.!]?$/i.test(prose))
    return "incomplete";
  return "findings";
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function git(root: string, args: string[], noIndex = false): string {
  const result = spawnSync("git", ["--literal-pathspecs", ...args], { cwd:root, windowsHide:true,
    encoding:"utf8", timeout:4500, maxBuffer:4*1024*1024, env:{...process.env,GIT_OPTIONAL_LOCKS:"0"} });
  if (result.status !== 0 && !(noIndex && result.status === 1)) throw Error("Git check unavailable.");
  return result.stdout;
}
const indexOfProject = (root:string) => hash(git(root,["ls-files","--stage","-z"]));
function changes(root:string) {
  const names = (mode:string) => new Set(git(root,["ls-files",mode,"--exclude-standard","-z"]).split("\0").filter(Boolean));
  return { tracked:names("--modified"), added:names("--others") };
}

// Restrict sharing to ordinary, project-relative text files. Git's index is the baseline.
// Reject the entire attachment if a file cannot safely be represented. Never clip a patch.
export function reviewPatch(root:string, cfg:Config, files:string[], index:string) {
  if (!Array.isArray(files) || !files.length || files.length > 16 || index !== indexOfProject(root))
    throw Error("The index changed or the patch is outside the review limits.");
  const {tracked,added} = changes(root);
  const chunks = files.map(file => {
    if (typeof file !== "string" || file.length > 240 || looksCrafted(file) || /[\\:\uFFFD]|(?:^|\/)\.(?:\.?|git|snout|env[^/]*)($|\/)/i.test(file) ||
        (!tracked.has(file) && !added.has(file))) throw Error("Unavailable review file.");
    const text = projectTextFile(root,file,256*1024,cfg);
    if (!text || lstatSync(resolve(root,file)).isSymbolicLink() || relative(root,text.abs).split("\\").join("/") !== file)
      throw Error("Only regular project text files can be reviewed.");
    const bytes = readFileSync(text.abs);
    if (bytes.includes(0) || bytes.toString().includes("\uFFFD")) throw Error("Binary data.");
    const args = ["diff","--no-ext-diff","--no-textconv","--no-renames","--no-color","--src-prefix=a/","--dst-prefix=b/"];
    const patch = added.has(file) ? git(root,[...args,"--no-index","--","/dev/null",file],true) : git(root,[...args,"--",file]);
    if (!patch.startsWith("diff --git ") || !patch.includes("\n@@ ") || scrub(patch)!==patch ||
        /[\0\u202A-\u202E\u2066-\u2069\uFFFD]|-----BEGIN .*PRIVATE KEY/i.test(patch)) throw Error("Unsafe or incomplete patch.");
    return patch;
  });
  const diff = chunks.join("");
  if (Buffer.byteLength(diff)>12000) throw Error("Diff too large.");
  return {diff,ref:{files,index,digest:hash(diff)}};
}

// Only count a simple test invocation, never a shell pipeline, an echo or the agent's prose.
const SAFE_ARGS = "(?: [\\w./:@=+-]+)*";
const NODE_TEST_CMD = new RegExp(`^node --test${SAFE_ARGS}$`);
const GO_TEST_CMD = new RegExp(`^go test${SAFE_ARGS}$`);
const VITEST_RUN_CMD = new RegExp(`^(?:(?:npx|pnpm(?: exec)?|yarn|bunx) )?vitest run${SAFE_ARGS}$`);
const PYTEST_CMD = new RegExp(`^(?:pytest|python3? -m pytest)${SAFE_ARGS}$`);
const CARGO_TEST_CMD = new RegExp(`^cargo test${SAFE_ARGS}$`);

export function testRun(item: Record<string,unknown>): TestRun | undefined {
  if (typeof item.command !== "string" || !Number.isInteger(item.exit_code)) return;
  const raw = item.command.trim();
  const command = (
    raw.match(/^(?:"[^"]*[\\/](?:pwsh|powershell)(?:\.exe)?"|(?:pwsh|powershell)(?:\.exe)?) (?:-NoProfile )?-Command (['"])([^'"\r\n]+)\1$/i)?.[2]
    ?? raw.match(/^(?:\/[\w./-]+\/)?(?:ba|z)?sh -lc (['"])([^'"\r\n]+)\1$/)?.[2]
    ?? raw
  ).trim();
  if (!command || command.length > 240) return;

  const exit = Number(item.exit_code);
  const output = cleanTestOutput(String(item.aggregated_output ?? ""));

  if (NODE_TEST_CMD.test(command)) {
    if (/(?:^| )(?:-[epr]|--eval|--print|--require|--import)(?:=|$| )/.test(command)) return;
    // Count one consistent Node summary. Never combine counters from different
    // runs or let a later zero overwrite a reported failure.
    const counts = new Map<string, number>();
    let complete = true, reporter: string | undefined;
    for (const line of output.split("\n")) {
      const summary = /^(ℹ|#)[ \t]*(tests|pass|fail|cancelled|skipped|todo)\b(.*)$/.exec(line);
      if (!summary) continue;
      const marker = summary[1]!, key = summary[2]!, value = summary[3]!;
      reporter ??= marker;
      if (marker !== reporter || counts.has(key)) complete = false;
      const count = Number(value);
      if (!/^[ \t]+\d+[ \t]*$/.test(value) || !Number.isSafeInteger(count)) {
        complete = false;
        continue;
      }
      counts.set(key, Math.max(counts.get(key) ?? 0, count));
    }
    const failed = (counts.get("fail") ?? 0) + (counts.get("cancelled") ?? 0);
    const passed = counts.get("pass") ?? 0;
    complete &&= counts.has("pass") && counts.has("fail") && !counts.get("skipped") && !counts.get("todo") &&
      Number.isSafeInteger(passed + failed) && counts.get("tests") === passed + failed;
    return { command, exit, failed: Number.isSafeInteger(failed) ? failed : 1, passed: complete ? passed : 0 };
  }

  if (GO_TEST_CMD.test(command)) {
    if (/(?:^| )-exec(?:=|$| )/.test(command) || /(?:^| )-json(?:$| )/.test(command)) return;
    return { command, exit, ...goTestCounts(output) };
  }

  if (VITEST_RUN_CMD.test(command)) {
    return { command, exit, ...vitestCounts(output) };
  }

  if (PYTEST_CMD.test(command)) {
    const summaryMatches = [...output.matchAll(/^(?:=+\s+)?((?:\d+\s+(?:failed|passed|skipped|deselected|xfailed|xpassed|warnings?|errors?)(?:,\s+)?)+)\s+in\s+\d+(?:\.\d+)?s(?:\s+\([^)]+\))?(?:\s+=+)?\s*$/gm)];
    const summary = summaryMatches.at(-1)?.[1] ?? "";
    const passed = Number(summary.match(/\b(\d+)\s+passed\b/)?.[1] ?? 0);
    const sumFailed = Number(summary.match(/\b(\d+)\s+failed\b/)?.[1] ?? 0) + Number(summary.match(/\b(\d+)\s+errors?\b/)?.[1] ?? 0);
    const interrupted = Number(output.match(/Interrupted:\s*(\d+)\s+errors?\b/i)?.[1] ?? 0);
    const failedLines = (output.match(/^FAILED\s+\S+/gm) ?? []).length;
    const failed = Math.max(sumFailed, interrupted, failedLines);
    return { command, exit, failed, passed: summary ? passed : 0 };
  }

  if (CARGO_TEST_CMD.test(command)) {
    const results = [...output.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; \d+ ignored(?:; \d+ measured; \d+ filtered out)?(?:; finished in \d+(?:\.\d+)?s)?\s*$/gm)];
    let passed = 0, failed = 0, malformed = false;
    for (const m of results) {
      const status = m[1], p = Number(m[2]), f = Number(m[3]);
      if (status === "ok" && f > 0) malformed = true;
      passed += p;
      failed += status === "FAILED" ? Math.max(1, f) : f;
    }
    if (malformed || /^error(?:\[E\d+\])?:/m.test(output)) failed = Math.max(failed, 1);
    return { command, exit, failed, passed: results.length && !malformed ? passed : 0 };
  }

  return;
}

export function observeEdits(root:string, cfg:Config, previous?:PatchRef) {
  const files = new Set(previous?.files);
  let dirty:Set<string>|undefined, index="", invalid=false, changed=false, shellBlocked=false, shellRan=false;
  let check:TestRun|undefined;
  try {
    const start = changes(root);
    dirty = new Set([...start.tracked,...start.added]);
    index = indexOfProject(root);
  } catch { invalid=true; }
  function capture() {
    if (!invalid && changed) {
      try { return reviewPatch(root,cfg,[...files].sort(),index).ref; } catch { /* fail closed */ }
    }
  }
  function observe(item: Record<string,unknown>) {
    if (item.type==="file_change") {
      if (!Array.isArray(item.changes) || item.status==="failed") { invalid=true; return; }
      for (const entry of item.changes) {
        if (typeof entry?.path!=="string") { invalid=true; continue; }
        const file = relative(root,resolve(root,entry.path)).replaceAll("\\","/");
        if (!file || file.startsWith("../") || (dirty?.has(file) && !previous?.files.includes(file))) invalid=true;
        files.add(file);
        changed=true;
      }
      check=undefined;
    }
    if (item.type==="command_execution") {
      shellBlocked ||= item.exit_code === -1;
      if (item.exit_code === 0) shellRan = true;
      const run = testRun(item);
      if (run) check={...run,digest:capture()?.digest};
      else if (check) check.digest=undefined;
    }
  }
  function finish(): WorkReceipt {
    // Some Codex runs (especially on Windows) edit tracked/new files via shell commands rather than file_change events.
    // Reconcile newly modified workspace files against the pre-turn baseline while still enforcing full reviewPatch safety.
    if (!changed && !invalid && !shellBlocked && shellRan && dirty) {
      try {
        const after = changes(root);
        for (const file of [...after.tracked, ...after.added]) {
          if (dirty.has(file) && !previous?.files.includes(file)) continue;
          if (/^(?:\.snout|\.codex|\.agents)\//i.test(file)) continue;
          files.add(file);
          changed = true;
        }
      } catch { invalid = true; }
    }
    const patch = capture();
    if (!changed || (patch && previous?.digest===patch.digest))
      return {state:"blocked",message:shellBlocked ? "Shell failed to start. No edit recorded." : "No new file edits recorded."};
    if (!patch) return {state:"unverified",message:"Cannot isolate this edit. Check pre-existing changes, sensitive files or the 12 KB diff limit."};
    if (check && (check.exit!==0 || check.failed)) return {state:"failed",patch,check,message:"Test command failed."};
    if (!check?.passed || check.digest!==patch.digest)
      return {state:"changed",patch,check,message:"Changes detected. No passing test run confirmed for this patch."};
    return {state:"changed",patch,check,message:check.passed+" tests passed at run time."};
  }
  return {observe,finish};
}

// Recovery is an observation of the workspace, never evidence that the agent
// authored a patch, passed tests or has permission to write again.
export type WriteRecovery = { state: "unverified" } | { state: "observed"; patch: PatchRef; contents: string };

function dirtyPaths(root: string) {
  const {tracked,added} = changes(root);
  return [...tracked,...added].filter(p => !/^\.snout(?:\/|$)/i.test(p)).sort();
}

function contents(root: string, cfg: Config, files: string[]) {
  if (files.length > 16) throw Error("Too many files to reconcile.");
  const digests = files.map(file => {
    const local = projectTextFile(root,file,256 * 1024,cfg);
    if (!local || lstatSync(resolve(root,file)).isSymbolicLink() ||
        relative(root,local.abs).replaceAll("\\","/") !== file) throw Error("Cannot verify file.");
    return [file, createHash("sha256").update(readFileSync(local.abs)).digest("hex")];
  });
  return hash(JSON.stringify(digests));
}

export function recoveryPreview(root:string, cfg:Config, state:WriteRecovery): string | undefined {
  if (state.state !== "observed") return;
  try {
    const {files,index,digest} = state.patch;
    const current = reviewPatch(root,cfg,files,index);
    if (current.ref.digest === digest && contents(root,cfg,files) === state.contents) return current.diff;
  } catch { /* Missing or unsafe files cannot be verified. */ }
}

export function recoveryMatches(root:string, cfg:Config, state:WriteRecovery): boolean {
  return recoveryPreview(root,cfg,state) !== undefined;
}

// Never put the user's unrelated paths, file contents or patches in the pending receipt.
export interface WriteBaseline { index:string; existing:string[]; original:string }
export function writeBaseline(root:string, cfg:Config, prior?:WriteRecovery): WriteBaseline | undefined {
  try {
    const index = indexOfProject(root);
    const carried = prior?.state === "observed" ? prior.patch.files : [];
    const existing = dirtyPaths(root).filter(p => !carried.includes(p));
    const original = contents(root,cfg,existing);
    return {index,existing:existing.map(hash),original};
  } catch { return; }
}

/** A stop can beat the provider's file-change event. Use only paths reported by
 * Git, even when the baseline came from an interrupted process on disk. */
export function stoppedWrite(root:string, cfg:Config, start?:WriteBaseline, prior?:WriteRecovery): WriteRecovery | undefined {
  const unknown = {state:"unverified"} as const;
  try {
    if (!start || !Array.isArray(start.existing) || start.existing.length > 16 || indexOfProject(root) !== start.index) return unknown;
    const existing:string[] = [], files:string[] = [];
    for (const file of dirtyPaths(root)) (start.existing.includes(hash(file)) ? existing : files).push(file);
    if (existing.length !== start.existing.length || contents(root,cfg,existing) !== start.original) return unknown;
    if (prior?.state === "observed" && prior.patch.files.some(p => !files.includes(p))) return unknown;
    if (!files.length) return prior;
    const patch = reviewPatch(root,cfg,files,start.index).ref;
    return {state:"observed",patch,contents:contents(root,cfg,files)};
  } catch { return unknown; }
}
