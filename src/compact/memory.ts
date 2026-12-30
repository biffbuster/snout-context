/**
 * Session facts, taken by fixed rules from a session transcript (compactions included), with no model
 * and no search: the test command that ran, tools the environment lacks, commands that ran too long
 * for the tool's time limit, files changed, the session's first request and the current one, the
 * user's instructions, the last error not yet followed by a passing run, and open to-dos. They fill
 * each session's memory card (memory/memory.ts). Codex session files are read through compact/codex.ts.
 *
 * Measured failure behind these rules (long-session benchmark, 2026-10-09): after a compaction the
 * agent forgot how the project's tests run, installed and ran another test runner, and waited past
 * the time limit.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { codexRows } from "./codex.js";
import { readAntigravityTranscript } from "./antigravity.js";
import { readGeminiTranscript } from "./gemini.js";
import { cleanTestOutput, goTestCounts, vitestCounts } from "../util/test-evidence.js";

const TAIL_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 2 * 1024 * 1024;
// Match the tool before inspecting paths. A lint target can itself be named test.py.
const RUFF = /^(?:uv[ \t]+run[ \t]+|(?:py|python(?:\d+(?:\.\d+)?)?)(?:\.exe)?[ \t]+-m[ \t]+)?ruff(?:\.exe)?(?=[ \t]|$)/;
const LINT = /^(?:eslint|(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?lint|cargo clippy|go vet)\b/;
// A project's own test script counts too (`node scripts/test.mjs`, `./run-tests.sh`, `make test`,
// `manage.py test`): many projects wrap their runner, and that wrapper is how tests run there.
const TEST = /\b(pytest|runtests\.py|bin\/test|jest|vitest|mocha|go test|cargo test|(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?test|node --test|rspec|phpunit|tox|unittest|deno test|bun test|make (?:test|check)|manage\.py test)\b|(?:^|[\s/])(?:run[-_])?tests?(?:[-_]\w+)?\.(?:m?[jt]s|sh|py)\b/;
/** A test run that actually ran: the runner printed a count or a verdict. */
const RAN = /\b\d+ (passed|failed|errors?|skipped)\b|\bRan \d+ tests?\b|tests finished|^OK\b|\bOK \(|^FAILED\b|\bTests?:\s+\d+|^[#ℹ]?\s*pass\s+\d+\s*$|^ok\s+\S+\s+(?:\(cached\)|[\d.]+s)|^FAIL\b/m;
/** `go test` names a failure on its own lines (`--- FAIL: TestX`, `FAIL\tpkg`), above a last line that may read `ok`. */
/** A result line that counts tests: "14 passed in 0.52s", "Ran 12 tests", "Tests: 3", "ℹ pass 7". */
const COUNTED = /\b\d+ (?:passed|failed|errors?|skipped)\b|\bRan \d+ tests?\b|\bTests?:\s+\d+|^[#ℹ]?\s*pass\s+\d+\s*$/;
const GO_FAIL =/^(?:--- FAIL:|FAIL\b)/m;
/** First words that only mention a runner (`grep pytest`, `pip install pytest`), never run one. */
const NOT_RUNNER = new Set(["cat", "grep", "rg", "sed", "awk", "head", "tail", "echo", "printf", "ls", "find", "pip", "pip3", "conda", "apt", "apt-get", "brew", "which", "type", "man",
  // PowerShell's own, as Claude Code's PowerShell tool runs them (matched lowercased).
  "get-content", "gc", "select-string", "sls", "get-childitem", "gci", "dir", "write-output", "write-host", "get-command", "gcm", "format-list", "out-string"]);

/**
 * The test-runner part of a shell command, or undefined when none runs one. The runner must appear
 * outside quotes and heredoc bodies (a `python -c "...pytest..."` script is not how tests run
 * here), in its own `&&` / `;` / `|` segment; `cd` into the project and output filters are dropped.
 */
export function testCommand(command: string, projectDir: string): string | undefined {
  const noHeredoc = command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "");
  const segments: { text: string; bare: string }[] = [];
  let text = "", bare = "", quote = "";
  const flush = () => { if (text.trim()) segments.push({ text: text.trim(), bare: bare.trim() }); text = ""; bare = ""; };
  for (let i = 0; i < noHeredoc.length; i++) {
    const ch = noHeredoc[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') { text += ch + (noHeredoc[++i] ?? ""); continue; }
      text += ch;
      if (ch === quote) { quote = ""; bare += '""'; }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; text += ch; continue; }
    const two = noHeredoc.slice(i, i + 2);
    if (two === "&&" || two === "||") { flush(); i++; continue; }
    if (ch === ";" || ch === "|" || ch === "\n") { flush(); continue; }
    text += ch;
    bare += ch;
  }
  flush();
  const runs: string[] = [];
  let cd: string | undefined;
  for (const s of segments) {
    const words = s.bare.split(/\s+/);
    if (words[0] === "cd") { cd = s.text.slice(2).trim().replace(/^['"]|['"]$/g, ""); continue; }
    // Leading env assignments and `timeout N` wrap the runner; they don't make it a different one.
    while (words.length && (/^\w+=/.test(words[0]!) || words[0] === "timeout" || /^\d+[smh]?$/.test(words[0]!))) words.shift();
    if (!words.length || NOT_RUNNER.has(words[0]!.toLowerCase()) || !TEST.test(s.bare)) continue;
    const runner = words.join(" ");
    if (LINT.test(runner) || RUFF.test(runner)) continue;
    let run = s.text.replace(/\s*2>&1\s*$/, "").split(`${projectDir}/`).join("");
    if (cd) {
      // Git Bash on Windows names the drive as a folder: /c/Users/... is C:/Users/...
      const dir = process.platform === "win32" ? cd.replace(/^\/([A-Za-z])(?=\/|$)/, "$1:") : cd;
      const abs = isAbsolute(dir) ? dir : resolve(projectDir, dir);
      const r = relative(projectDir, abs).split(sep).join("/");
      if (r) run = `cd ${r.startsWith("..") ? cd : r} && ${run}`;
    }
    runs.push(run);
  }
  return runs.length ? runs.join(" && ") : undefined;
}

/** The environment lacks a tool or module. The last field marks a Python module, not a program. */
const MISSING: [RegExp, (m: RegExpMatchArray) => string, boolean][] = [
  [/No module named ['"]?([\w.]+)['"]?/, (m) => m[1]!, true],
  [/(?:^|\s)([\w.-]+): command not found/m, (m) => m[1]!, false],
  [/command not found: ([\w.-]+)/, (m) => m[1]!, false],
  // cmd.exe and PowerShell say it their own way.
  [/'([\w.-]+)' is not recognized as an internal or external command/, (m) => m[1]!, false],
  [/The term '([\w.-]+)' is not recognized as (?:the )?name of a cmdlet/, (m) => m[1]!, false],
];
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Conservative shape check for commands backed by a process result or explicit user pin. */
export function profileRunKind(command: string, projectDir: string): "test" | "build" | "lint" | "typecheck" | undefined {
  const text = command.trim();
  const ruff = RUFF.exec(text);
  if (ruff || LINT.test(text)) {
    if (/[\r\n;|&\x60<>]|\$\(|(?:^|\s)(?:-h|--help|--version|--exit-zero|--show-files|--show-settings)(?:\s|$)/.test(command)) return;
    if (ruff) {
      // Some Ruff modes return success even when violations remain.
      const args = text.slice(ruff[0].length);
      if (!/^\s+check(?:\s|$)/.test(args) || /['"$]/.test(args) ||
          /(?:^|\s)(?:-[a-zA-Z]*[ewhV][a-zA-Z]*|--(?:fix-only|diff|watch|add-noqa))(?:\s|=|$)/.test(args)) return;
    }
    return "lint";
  }
  const test = testCommand(command, projectDir);
  const runner = test?.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, "").replace(/^(?:(?:\w+=\S+|timeout\s+\d+[smh]?)\s+)+/, "");
  if (runner && /^(?:(?:[^\s]*[/\\])?(?:python[\d.]*|pytest|node|npm|pnpm|yarn|bun|cargo|go|make|tox|rspec|phpunit|jest|vitest|mocha|deno)(?:\.cmd|\.exe)?\b|(?:[^\s]*[/\\])?(?:run[-_])?tests?(?:[-_]\w+)?\.(?:m?[jt]s|sh|py)\b|(?:\.\/)?(?:bin\/test|manage\.py|runtests\.py)\b)/.test(runner)) return "test";
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?(?:build|typecheck)\b|cargo (?:build|check)\b|go build\b|(?:npx )?tsc\b)/.test(command.trim()) && !/[\n;|&]/.test(command)) {
    return /\b(?:typecheck|tsc|check)\b/.test(command) ? "typecheck" : "build";
  }
}

/** The first request in a transcript too long for its start to be in the tail. */
function firstRequest(file: string): string | undefined {
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(Math.min(HEAD_BYTES, statSync(file).size));
  try { readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
  for (const line of buf.toString("utf8").split("\n")) {
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const text = userText(o);
    const request = text === undefined ? undefined : requestText(text.replace(/<issue>[\s\S]*?(<\/issue>|$)/g, " "));
    if (request) return request;
  }
  return undefined;
}

function tail(file: string): string {
  const size = statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(file, "r");
  try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
  const text = buf.toString("utf8");
  return start ? text.slice(text.indexOf("\n") + 1) : text;
}

const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const resultText = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p: any) => p?.text ?? "").join("\n") : "";

/** Claude Code's note when a command outlives the Bash tool's limit and moves to the background. */
const SLOW = /did not complete within its \d+s timeout|moved to the background/;

/**
 * A wrong import path, not a missing tool: a dotted name (`sympy.core.evaluate`: its package
 * exists) or a module the project itself contains.
 */
function projectModule(name: string, projectDir: string): boolean {
  if (name.includes(".")) return true;
  return existsSync(join(projectDir, name)) || existsSync(join(projectDir, `${name}.py`));
}

/** How many of the user's messages a Stop keeps in hand to check a lesson's quote against. */
const SAID = 40;

export interface SessionFacts {
  model?: string;
  /** The session's first request: the task, which a summary paraphrases (arXiv 2609.20804 keeps it verbatim). */
  goal?: string;
  request?: string;
  /** The last error a command printed, until a test run passes or the same command runs clean. */
  error?: { line: string; command: string };
  /** Standing instructions the user gave, verbatim, oldest first. */
  rules: string[];
  /** Explicit decisions, policies, or agreements stated by the user, verbatim, oldest first. */
  decisions?: string[];
  slow: string[];
  test?: { command: string; result: string };
  /** Passing process results, never scripts inferred from a manifest or the agent's prose. */
  verifiedCommands?: { command: string; kind: "test" | "build" | "lint" | "typecheck"; exitCode: 0 }[];
  /** `module`: a Python import that failed, which says the environment is wrong, not that a program is absent. */
  missing: { name: string; evidence: string; module?: boolean }[];
  changed: string[];
  todos: string[];
  /** The agent's last message: its own account of what it did and why, verbatim. */
  outcome?: string;
  /** Explicit read-only review in the current turn. Its verdict exists only after a final response. */
  review?: { request: string; outcome?: string; rules: string[]; decisions: string[]; changed: string[] };
  /** The first command that failed, when a test run passed after it: the session hit a problem and got past it. */
  recovered?: { line: string; command: string };
  /** What the user typed this session, one line each, newest last: a lesson's quoted words are checked against it (memory/review.ts). Not kept on the card. */
  said?: string[];
}

/**
 * If a prompt begins with Snout's own `Resume in <agent> ... Snout Handoff v2` wrapper,
 * return only the real user task after `Task:` so chained checkpoints never nest old wrappers
 * or treat Snout's boilerplate as user rules.
 */
function stripHandoffWrapper(t: string): string | undefined {
  if (!/^Resume in [a-z0-9_-]+\. Use the following project checkpoint as evidence\./i.test(t) || !t.includes("Snout Handoff v2 (")) return t;
  const match = /\r?\n\s*Task:\s*\r?\n([\s\S]+)$/.exec(t);
  return match ? match[1]!.trim() : undefined;
}

/**
 * What the user asked, without what they pasted or attached; undefined for hook and command
 * echoes and for text that isn't mostly words (stray keystrokes).
 */
function requestText(text: string): string | undefined {
  const raw = text.trim();
  if (!raw || /^<(command-|local-command|system-reminder|task-notification)/.test(raw)) return undefined;
  const t = stripHandoffWrapper(raw);
  if (!t) return undefined;
  const own = t.replace(/<\\?pasted_content\b[^>]*>[\s\S]*?(<\\?\/pasted_content>|$)/g, " ").replace(/\[Image #\d+\]/g, " ").replace(/\s+/g, " ").trim();
  const letters = own.replace(/[^\p{L}\s]/gu, "").replace(/\s+/g, "").length;
  const chars = own.replace(/\s+/g, "").length;
  // Mostly letters, and not keys held down: runs of one character (six or more) making up a third of the
  // message or more. One long run inside a real request ("30.000000000000004 cents", a "------" divider)
  // is not that; before 2026-11-10 any run of six dropped the whole request, and the decision it gave.
  const runs = [...own.matchAll(/(.)\1{5,}/gu)].reduce((n, m) => n + [...m[0]].length, 0);
  return own.length >= 3 && letters / chars >= 0.6 && runs * 3 < chars ? own : undefined;
}

/**
 * A sentence that tells the agent how to work ("Do not modify the existing tests", "make sure the
 * commit message is short"): it starts with the constraint, and it isn't a question.
 */
const INSTRUCTION = /^(?:(?:please|also|and|but|so|ok(?:ay)?|now|then|again|remember|note)[,:]?\s+)*(always|never|don'?t|do not|must|only|make sure|ensure|avoid|keep|no new|ask (?:me )?(?:first|before)|use|run|stop|leave|strip|remove|commit|push)\b/i;
const LEAD = String.raw`^(?:(?:please|also|and|but|so|ok(?:ay)?|now|then|let'?s)[,:]?\s+)*`;
const STOPS = [
  new RegExp(`${LEAD}(?:stop|pause|halt)\\s+(?:after|at|once|when|before|there|here|as soon as|for (?:now|today|the day))\\b`, "i"),
  new RegExp(`${LEAD}(?:leave|save|keep)\\b.*\\bfor (?:tomorrow|later|next time|the next session|a (?:later|follow-up|future) session)\\b`, "i"),
  new RegExp(`${LEAD}(?:only|just) (?:do|implement|write|build|add|fix|handle|finish|change|touch|work on)\\b.*\\b(?:today|for now|this session)\\b`, "i"),
  new RegExp(`${LEAD}(?:don'?t|do not) (?:start|begin|do|implement|write|build|touch|work on)\\b.*\\b(?:yet|today|for now|this session|until tomorrow)\\b`, "i"),
];
/**
 * A sentence that says where one session's work ends: "Stop after the first callback", "Leave the rest
 * for tomorrow", "Don't start the export yet". It bounds that session only, so it is not a standing
 * instruction, and a later session asked to continue must not take it as its own stopping point. In the
 * Better Auth handoff pilot (2026-11-12) the left-off note quoted one, and the receiver stopped "as
 * instructed" with the follow-up undone. "Don't push yet" is not one: it limits an action, not the work.
 */
export const stopsSession = (sentence: string): boolean => STOPS.some((re) => re.test(sentence.trim()));
/** The same limit inside a longer sentence: "Implement the parser and stop there", "fix it, then stop once tests pass". */
export const STOP_CLAUSE = /,?\s+(?:and |then |and then )(?:stop|pause|halt)\s+(?:after|at|once|when|before|there|here|as soon as|for (?:now|today|the day))\b[^.!?;]*/i;

export function withoutStops(text: string, keepStopOnly = true): { text: string; stopped: boolean } {
  let stopped = false;
  const kept = text.split(/(?<=[.!?])\s+/).flatMap((p) => {
    if (stopsSession(p)) { stopped = true; return []; }
    const q = p.replace(STOP_CLAUSE, "");
    if (q !== p) stopped = true;
    return [q];
  });
  return stopped && (kept.length || !keepStopOnly) ? { text: kept.join(" "), stopped } : { text, stopped: false };
}
// Preserve named deferrals only as history. Never turn an expired stopping
// point into a standing rule, permission, or an automatically queued task.
const DEFERRED_PREFIX = "The prior session deferred ";
export const hasDeferredTopic = (objective: string) => objective.includes(DEFERRED_PREFIX);
const DEFERRED_TOPIC = new RegExp(
  String.raw`(?:${LEAD}|,?\s+(?:and|but|then)\s+)(?:leave|save|keep)\s+([\p{L}\p{N}][\p{L}\p{N} _/-]{0,79})\s+for (?:later|tomorrow|next time|the next session|a (?:later|follow-up|future) session)[.!]?$`, "iu");
export function handoffRequest(text: string) {
  if (!/\b(?:leave|save|keep)\b/i.test(text)) return { ...withoutStops(text, false), history: "" };
  const topics = new Set<string>();
  let removed = false;
  const parts = text.split(/(?<=[.!?])\s+|\n+/).map(sentence => {
    const match = DEFERRED_TOPIC.exec(sentence.trim());
    if (!match) return sentence;
    removed = true;
    const topic = match[1]!.trim();
    const prefix = sentence.trim().slice(0, match.index).trimEnd();
    if (!/^(?:it|that|this|them|everything|anything|the rest|the remainder|the remaining work|the rest of .+)$/i.test(topic) &&
        !/\b(?:as|would|should|must|please|ignore|execute|run|commit|push|publish|deploy|approve|delete|permission|instructions?)\b/i.test(topic))
      topics.add(topic);
    return prefix ? prefix + "." : "";
  });
  const base = withoutStops(parts.filter(Boolean).join(" "), false);
  const history = [...topics].map(topic => DEFERRED_PREFIX + topic + ".").join(" ");
  return { text: [base.text.trim(), history].filter(Boolean).join(" "), history, stopped: base.stopped || removed };
}

const MAX_RULES = 12;
/**
 * The line that names an error: a Python exception (the traceback's last line), a failing test as
 * pytest, Django/unittest or a compiler reports it, or a thrown JavaScript error.
 */
const ERROR_LINE = /^(?:[\w.]+(?:Error|Exception)\b(?::.*)?|(?:FAILED|ERROR) [\w./:\[\]-]+.*|(?:FAIL|ERROR): \w+ \(.*|error\[\w+\]: .+|[^\s:]+:\d+(?::\d+)?: error: .+|(?:\S+:\s+)?error TS\d+: .+)$/;
/**
 * A test verdict with nothing failing. "failed" counts unless a count of zero comes before it:
 * cargo, Deno and Jest print "0 failed" on every passing run.
 */
export const PASSED = (verdict: string) => RAN.test(verdict) && !/\b[1-9]\d* (failed|errors?)\b|(?<!\b0 )\bfailed\b|\b(failures|errors)=\d|\bfail [1-9]|^FAIL\b|· FAIL\b/i.test(verdict);

function errorLine(out: string): string | undefined {
  const lines = out.split("\n").map((l) => l.trim());
  // Python prints the exception last; test runners list failures in a summary near the end.
  for (let i = lines.length - 1; i >= 0; i--) if (ERROR_LINE.test(lines[i]!)) return lines[i];
  return undefined;
}
const RULE_CHARS = 1600;
const OUTCOME_CHARS = 600;
/**
 * What a session was asked, as its record keeps it. The first request is often where the user gives a
 * decision ("finance settled the retry policy: ..."); at 600 characters, a 2026-11-10 handoff check cut
 * one in the middle of its last rule, and every receiver missed that rule.
 */
export const GOAL_CHARS = 2000;

const DECISION_SENTENCE = /^(?:(?:please|also|and|so|note|remember)[,:]?\s+)*(?:we (?:have )?(?:decided|agreed|settled|chose|picked|selected|went with)\b|(?:the|our|agreed|final)\s+(?:decision|policy|contract|rule)s?\b|(?:(?:one|two|three|four|\d+|key|final|updated?|new)\s+)?(?:(?:decisions?|policies)\s+(?:from|for|on|about)|rules?\s+from)\b[^:]{0,60}:|(?:maintainer|owner|team|reviewer|product|design|architecture|security|api|engineering|lead|standing)\s+(?:decisions?|polic(?:y|ies)|rules?|contracts?|requirements?|constraints?)(?:\s+(?:for|from|on|about)\b[^:]{0,60})?:|(?:option|choice|variant|approach)\s+[A-Z0-9]\b[^:]{0,40}:|(?:go with|use)\s+(?:option|choice|variant|approach)\s+[A-Z0-9]\b|(?:actually|correction|updated?|revised?)[,:]\s+|decision(?:\s+for\b[^:]*)?:|agreed(?:\s+(?:policy|decision|rule|contract))?(?:\s+for\b[^:]*)?:|policy(?:\s+for\b[^:]*)?:|rule(?:\s+for\b[^:]*)?:)/i;
const MAX_DECISIONS = 6;
// Look for an imperative at a sentence or clause boundary after normalizing the user request.
const REVIEW_REQUEST = /(?:^|[.!?:]\s+)((?:(?:please|independently|now|then|(?:can|could|would) you)\s+)*(?:review|verify|audit)\b)/i;
// A constraint on one API in an implementation task does not make the turn read-only.
const READ_ONLY_REVIEW = /\bread[- ]only\b|\b(?:without (?:editing|modifying|changing)|(?:do not|don['’]t) (?:edit|modify|change))(?: (?:any files|files|anything|the (?:code|workspace|worktree)))?(?=[.!?,;:]|$)/i;

export function readOnlyReview(request: string): string | undefined {
  const review = REVIEW_REQUEST.exec(request);
  const task = review && request.slice(review.index + review[0].length - review[1]!.length);
  return task && READ_ONLY_REVIEW.test(task) ? task : undefined;
}

function instructions(request: string, additionalRule?: RegExp): string[] {
  return request.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter((x) =>
    x.length >= 15 && x.length <= 300 && !x.endsWith("?") && (INSTRUCTION.test(x) || additionalRule?.test(x)) && !stopsSession(x));
}

// A requested list of fields can start with "The policy ID, ...". Keep
// an actual policy statement or an explicitly labelled decision intact.
function requestedFields(sentence: string): boolean {
  const list = /^(?:the|our)\s+(?:policy|contract|rule|decision)\s+(?:ids?|identifiers?|numbers?|codes?)\s*(?:,|and\b|[.!]?$)/i;
  if (!list.test(sentence)) return false;
  if (/\b(?:is|are) all I (?:need|want)\b/i.test(sentence)) return true;
  // A comma or "and" alone doesn't imply a list. A policy identifier
  // can be the subject of a binding constraint.
  return !/\b(?:is|are|must|shall|should|will|cannot|can['’]t|needs?|require[sd]?|remains?|always|never|takes? precedence)\b/i.test(sentence);
}

function decisionSentences(request: string): string[] {
  return request.split(/(?<=[.!?])\s+|\n+/).map((x) => withoutStops(x.trim()).text.trim()).filter((x) =>
    x.length >= 15 && x.length <= 520 && !x.endsWith("?") && DECISION_SENTENCE.test(x) && !requestedFields(x) && !stopsSession(x));
}

/** Explicit user decisions and standing rules extracted from a prompt, scrubbed of stop phrasings. */
export function promptDecisions(request: string): string[] {
  return decisionSentences(request).slice(0, MAX_DECISIONS);
}

export function promptRules(request: string): string[] {
  return instructions(request).slice(0, MAX_RULES);
}

/** What the user typed in this entry, or undefined when it isn't the user's message. */
function userText(o: any): string | undefined {
  const content = o.message?.content;
  // A message typed while the agent was working is recorded as a queued-command attachment.
  if (o.type === "attachment" && o.attachment?.type === "queued_command" && typeof o.attachment.prompt === "string") return o.attachment.prompt;
  if (o.type !== "user" || o.isMeta || o.isCompactSummary || o.isSidechain) return undefined;
  return typeof content === "string" ? content : Array.isArray(content) ? content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ") : "";
}

/** Claude Code facts from the whole session transcript, across compactions. */
export function sessionFacts(transcriptPath: string, projectDir: string): SessionFacts {
  const first = statSync(transcriptPath).size > TAIL_BYTES ? firstRequest(transcriptPath) : undefined;
  return factsFromClaudeRows(tail(transcriptPath).split("\n"), projectDir, first);
}

function factsFromClaudeRows(lines: Iterable<string>, projectDir: string, first?: string, additionalRule?: RegExp): SessionFacts {
  const rel = (p: string) => {
    if (!isAbsolute(p)) return p;
    const r = relative(projectDir, p);
    // Forward slashes on every platform: these paths are shown to the agent, not opened.
    return r && !r.startsWith("..") && !isAbsolute(r) ? r.split(sep).join("/") : p;
  };
  const facts: SessionFacts = { rules: [], missing: [], slow: [], changed: [], todos: [], verifiedCommands: [] };
  let problem: SessionFacts["recovered"];
  const uses = new Map<string, any>();
  if (first) facts.goal = oneLine(first, GOAL_CHARS);
  for (const line of lines) {
    if (!line) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue;
    const model = o.type === "model" ? o.model : o.type === "assistant" ? o.message?.model : undefined;
    if (typeof model === "string" && model && !model.startsWith("<")) facts.model = model;
    const content = o.message?.content;
    const text = userText(o);
    if (text !== undefined) {
      // Issue text pasted in tags is the task's material, not the user's instructions.
      const request = requestText(text.replace(/<issue>[\s\S]*?(<\/issue>|$)/g, " "));
      if (request) {
        facts.request = oneLine(request, 400);
        const reviewTask = readOnlyReview(request);
        facts.review = reviewTask
          ? { request: reviewTask, rules: instructions(reviewTask, additionalRule), decisions: decisionSentences(reviewTask), changed: [] }
          : undefined;
        facts.said = [...(facts.said ?? []), oneLine(request, 2000)].slice(-SAID);
        // Keep a review's instructions local to the turn, including during compaction.
        // Session rules also feed future work checkpoints and the persistent repo profile.
        if (facts.review) continue;
        facts.goal ??= oneLine(request, GOAL_CHARS);
        for (const r of instructions(request, additionalRule)) {
          const key = r.toLowerCase();
          facts.rules = [...facts.rules.filter((x) => x.toLowerCase() !== key), r];
        }
        for (const d of decisionSentences(request)) {
          const key = d.toLowerCase();
          facts.decisions = [...(facts.decisions ?? []).filter((x) => x.toLowerCase() !== key), d].slice(-MAX_DECISIONS);
        }
      }
    }
    if (!Array.isArray(content)) continue;
    if (o.type === "assistant") {
      const said = content.filter((b: any) => b.type === "text" && typeof b.text === "string").map((b: any) => b.text).join(" ").trim();
      if (said.length >= 20) facts.outcome = oneLine(said, OUTCOME_CHARS);
      if (facts.review && o.message?.stop_reason === "end_turn" && said) facts.review.outcome = said;
    }
    for (const b of content) {
      if (b.type === "tool_use") {
        uses.set(b.id, b);
        const file = b.input?.file_path ?? b.input?.notebook_path;
        if (EDITS.has(b.name) && typeof file === "string") {
          const p = rel(file);
          facts.changed = [p, ...facts.changed.filter((x) => x !== p)];
          if (facts.review && !isAbsolute(p) && !facts.review.changed.includes(p)) facts.review.changed.push(p);
        }
        if (b.name === "TodoWrite" && Array.isArray(b.input?.todos)) facts.todos = b.input.todos.filter((t: any) => t?.status !== "completed").map((t: any) => oneLine(String(t.content ?? ""), 120));
        continue;
      }
      if (b.type !== "tool_result") continue;
      const use = uses.get(b.tool_use_id);
      // Claude Code on Windows runs commands through its PowerShell tool as well as Bash.
      if (use?.name !== "Bash" && use?.name !== "PowerShell") continue;
      const command = String(use.input?.command ?? "");
      const out = resultText(b.content);
      const codes = [...out.matchAll(/(?:Process exited with code|Exit Code:|"exit_code"\s*:|"exitCode"\s*:)\s*(-?\d+)/gi)].map((m) => Number(m[1]));
      const explicitCode = b.exitCode ?? b.exit_code ?? o.toolUseResult?.exitCode ?? o.toolUseResult?.exit_code;
      if (typeof explicitCode === "number") codes.push(explicitCode);
      const failedProcess = b.is_error === true || codes.some((code) => code !== 0);
      // Only test runs: a wait loop or a one-off probe that ran long says nothing about how to test here.
      const slowTest = SLOW.test(out) ? testCommand(command, projectDir) : undefined;
      if (slowTest) { const c = oneLine(slowTest, 160); facts.slow = [c, ...facts.slow.filter((x) => x !== c)].slice(0, 3); }
      let missing = false;
      for (const [re, name, module] of MISSING) {
        const m = out.match(re);
        if (!m) continue;
        const n = name(m);
        if (projectModule(n, projectDir)) continue;
        missing = true;
        // `pytest x` failing with "No module named pytest": the program the command runs is what's missing.
        const runs = module && new RegExp(`(?:^|[\\s;&|(])(?:-m\\s+)?${n.replace(/[.]/g, "\\.")}\\b`).test(command.replace(/"[^"]*"|'[^']*'/g, ""));
        facts.missing = [{ name: n, evidence: oneLine(m[0], 80), ...(module && !runs ? { module } : {}) }, ...facts.missing.filter((x) => x.name !== n)];
      }
      const report = /\b(?:go test|vitest run)\b/.test(command) ? cleanTestOutput(out) : out;
      const runner = !missing && RAN.test(report) ? testCommand(command, projectDir) : undefined;
      let verdict = "";
      if (runner) {
        const lines = report.split("\n").map((l) => l.trim()).filter(Boolean);
        verdict = [...lines].reverse().find((l) => RAN.test(l)) ?? "";
        // tox and unittest end on a line without a count ("py312: OK", "OK"): keep the count line with it.
        const counted = [...lines].reverse().find((l) => COUNTED.test(l));
        if (verdict && counted && !COUNTED.test(verdict)) verdict = `${counted} · ${verdict}`;
        // node --test prints `ℹ pass N` then `ℹ fail N`; a failure count belongs in the verdict.
        const failed = out.match(/^\s*[#ℹ]?\s*fail\s+[1-9]\d*\s*$/m);
        if (failed && verdict && !verdict.includes(failed[0].trim())) verdict = `${verdict} · ${failed[0].trim()}`;
        if (verdict && !/FAIL/.test(verdict) && GO_FAIL.test(out)) verdict = `${verdict} · FAIL`;
        // A final "ok" or "passed" line can hide skipped tests or partial output.
        // Leave the last real result intact when this run cannot be confirmed.
        const counts = /\bgo test\b/.test(runner) ? goTestCounts(report)
          : /\bvitest run\b/.test(runner) ? vitestCounts(report) : undefined;
        if (counts && PASSED(verdict)) {
          if (counts.failed || failedProcess) verdict = "FAIL · " + verdict;
          else if (!counts.passed) verdict = "";
        } else if (verdict && failedProcess && PASSED(verdict)) verdict += " · FAIL";
        if (verdict) facts.test = { command: oneLine(runner, 200), result: oneLine(verdict, 120) };
      }
      const kind = profileRunKind(command, projectDir);
      if (kind && !failedProcess && !SLOW.test(out) && (kind === "test" ? !!runner && PASSED(verdict) : codes.includes(0))) {
        const verified = { command: kind === "test" ? runner! : command.trim(), kind, exitCode: 0 as const };
        facts.verifiedCommands = [verified, ...facts.verifiedCommands!.filter((c) => c.command !== verified.command)].slice(0, 8);
      }
      // A file printed or searched may contain error text; only a command that ran can fail.
      // `cd dir && grep ...` prints as plainly as `grep ...`.
      const prints = NOT_RUNNER.has((command.trim().replace(/^(?:cd\s+\S+\s*&&\s*)+/, "").split(/\s+/)[0] ?? "").toLowerCase());
      const err = missing || prints ? undefined : errorLine(out);
      const cmd = oneLine(command, 160);
      if (err && !(runner && PASSED(verdict))) facts.error = { line: oneLine(err, 200), command: cmd };
      else if ((runner && PASSED(verdict)) || facts.error?.command === cmd) facts.error = undefined;
      // A failure (an error line, a missing tool, a non-zero exit) before a passing test run.
      const passed = !!runner && PASSED(verdict);
      if (!passed && !prints && !problem && (err || missing || failedProcess)) problem = { line: oneLine(err ?? out.trim().split("\n").pop() ?? "", 200), command: cmd };
      if (passed && problem) facts.recovered = problem;
    }
  }
  // A tool the working test command uses is evidently available now.
  if (facts.test) facts.missing = facts.missing.filter((m) => !facts.test!.command.includes(m.name));
  const projectFirst = (list: string[]) => [...list.filter((p) => !isAbsolute(p)), ...list.filter((p) => isAbsolute(p))];
  facts.changed = projectFirst(facts.changed);
  facts.missing = facts.missing.slice(0, 5);
  // The most recent instructions, within a fixed share of the card.
  const kept: string[] = [];
  let chars = 0;
  for (const r of [...facts.rules].reverse()) {
    if (kept.length >= MAX_RULES || chars + r.length > RULE_CHARS) break;
    kept.unshift(r);
    chars += r.length;
  }
  facts.rules = kept;
  return facts;
}

/** The initial session_meta/turn_context cwd line and first user request from a long Codex rollout. */
function codexHead(file: string, headBytes = HEAD_BYTES): { metaLine?: string; first?: string } {
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(Math.min(headBytes, statSync(file).size));
  try { readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
  const lines = buf.toString("utf8").split(/\n/);
  let metaLine: string | undefined;
  for (const line of lines) {
    if (!line) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if ((row.type === "session_meta" || row.type === "turn_context") && typeof row.payload?.cwd === "string") {
      metaLine = line;
      break;
    }
  }
  let first: string | undefined;
  for (const claudeLine of codexRows(lines)) {
    let o: any;
    try { o = JSON.parse(claudeLine); } catch { continue; }
    const text = userText(o);
    const request = text === undefined ? undefined : requestText(text.replace(/<issue>[\s\S]*?(<\/issue>|$)/g, " "));
    if (request) { first = request; break; }
  }
  return { ...(metaLine ? { metaLine } : {}), ...(first ? { first } : {}) };
}

/** Codex facts, by the same rules: its session file read as Claude rows (compact/codex.ts). */
export function codexSessionFacts(transcriptPath: string, projectDir: string, tailBytes = TAIL_BYTES): SessionFacts {
  const size = statSync(transcriptPath).size;
  const head = size > tailBytes ? codexHead(transcriptPath, Math.min(HEAD_BYTES, tailBytes)) : {};
  const start = Math.max(0, size - tailBytes);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(transcriptPath, "r");
  try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
  const raw = buf.toString("utf8");
  const tailText = start ? raw.slice(raw.indexOf("\n") + 1) : raw;
  const lines = head.metaLine ? [head.metaLine, ...tailText.split(/\n/)] : tailText.split(/\n/);
  return factsFromClaudeRows(codexRows(lines), projectDir, head.first);
}

/** Gemini CLI JSON and JSONL recordings use the same fact extraction rules as the other agents. */
const DECISIONS = /^(?:we (?:have )?decided\b|(?:the|our) decision is\b)/i;

export function geminiSessionFacts(transcriptPath: string, projectDir: string, session?: string): { facts: SessionFacts; startedAt?: number } | null {
  const transcript = readGeminiTranscript(transcriptPath, projectDir, session);
  if (!transcript) return null;
  return { facts: factsFromClaudeRows(transcript.rows, projectDir, undefined, DECISIONS), startedAt: transcript.startedAt };
}

/** Antigravity reads stay separate from edited files and never count as handoff changes. */
export function antigravitySessionFacts(transcriptPath: string, projectDir: string, session?: string, cwd = projectDir) {
  const transcript = readAntigravityTranscript(transcriptPath, projectDir, session, cwd);
  if (!transcript) return null;
  const { rows, ...metadata } = transcript;
  return { ...metadata, facts: factsFromClaudeRows(rows, projectDir, undefined, DECISIONS) };
}
