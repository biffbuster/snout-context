/**
 * Squeeze: slims the output of noisy commands that succeeded before the agent reads it.
 *
 * A passing test run prints a line per test, an install prints progress and deprecation
 * notices, a build prints the same warning forty times. The agent needs the summary and
 * anything that looks like a problem. Squeeze keeps those, drops the rest, and says so in a
 * footer that names where the full output was saved.
 *
 * Only successful commands reach here: Claude Code can replace a tool's output after it ran
 * (PostToolUse `updatedToolOutput`) but not a failed command's, and a failure's details are
 * what the agent most needs anyway. The command itself is never changed, so permission rules
 * apply exactly as the user wrote them.
 */
export type SqueezeKind = "ci" | "test" | "install" | "build" | "search";

/** Rules for deciding what a command is. The `if` filters on the hook mirror these. */
const KINDS: [SqueezeKind, RegExp][] = [
  // A GitHub Actions run's log, as gh prints it. First: a log of a failed `npm test` is still a CI log.
  ["ci", /(^|[\s;&|(])gh\s+run\s+view\b[^;&|\n]*\s--log(-failed)?\b/],
  ["test", /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?test\b|npx\s+(jest|vitest|mocha|playwright\s+test)\b|(jest|vitest|mocha|pytest|rspec|phpunit)\b|python3?\s+-m\s+(pytest|unittest)\b|python3?\s+(\S*\/)?runtests\.py\b|python3?\s+(\S*\/)?manage\.py\s+test\b|go\s+test\b|cargo\s+test\b|node\s+--test\b|deno\s+test\b|(?:node|python3?)\s+(?:\S*[/\\])?(?:run[-_])?(?:tests?|checks?|verify)(?:[-_]\w+)?\.(?:m?[jt]s|py)\b)/],
  ["install", /(^|[\s;&|(])((npm|pnpm)\s+(i|install|ci|add)\b|yarn(\s+(install|add))?\s*($|[;&|])|bun\s+(i|install|add)\b|pip3?\s+install\b|poetry\s+install\b|bundle(\s+install)?\s*($|[;&|])|go\s+mod\s+(download|tidy)\b|cargo\s+fetch\b|brew\s+install\b)/],
  ["build", /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?build\b|npx\s+(tsc|vite|next|webpack)\b|\btsc\b|vite\s+build\b|next\s+build\b|webpack\b|cargo\s+build\b|go\s+build\b|make\b|mvn\b|\.?\/?gradlew?\b|docker\s+build\b)/],
  // Searches that walk a tree: recursive grep, ripgrep and friends, git grep, find, ls -R.
  ["search", /(^|[\s;&|(])(grep\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR]|rg\s|ag\s|ack\s|git\s+grep\b|find\s+(\.|\/|~|\S+\s+-)|ls\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*R)/],
];

/** Quoted strings and heredoc bodies are a script's text, not the command: `python -c "import pytest"` runs no tests. */
const unquoted = (command: string) =>
  command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "").replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');

export function kindOf(command: string): SqueezeKind | null {
  const bare = unquoted(command);
  for (const [k, re] of KINDS) if (re.test(bare)) return k;
  return null;
}

/** Below this many bytes (~1.5k tokens) output is left alone: the saving isn't worth a footer. */
const MIN_BYTES = 4000;
/**
 * Above Claude Code's own limit it saves the output to a file and shows a preview, judged on
 * the ORIGINAL size, so a replacement only lands in that preview and the agent opens the full
 * file anyway (measured: more turns, higher cost). Squeeze stays out of that range entirely.
 * BASH_MAX_OUTPUT_LENGTH is Claude Code's setting for it; 30,000 characters is its default.
 */
export const agentOutputLimit = (): number => Number(process.env.BASH_MAX_OUTPUT_LENGTH) || 30_000;
/** And only if squeezing removes at least this share. */
const MIN_CUT = 0.3;
const KEEP_HEAD = 5;
const KEEP_TAIL = 15;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
/** Anything that reads as trouble is always kept, whatever the kind. */
const TROUBLE = /(^|\s)not ok \d|\b(error|errors|err!|fail(ed|ure|ing)?|fatal|panic|exception|traceback|warn(ing)?s?|deprecated|vulnerab|critical|denied|cannot|can't|unable|not found|missing|undefined|timeout|timed out|segmentation)\b|✗|✕|×|❌|⚠|^\s*\(!\)/i;
/** Passing-test lines: the bulk of a green run. */
const PASSING = /^\s*(✓|✔|√|ok\s+\d+\b|PASS\b|\S+::\S+.*\sPASSED(\s+\[\s*\d+%\])?$|\.{3,}$|test\s+\S+.*\.\.\.\s+ok$|\w+ \([\w.]+\)( \S+)? \.\.\. (ok|skipped\b.*|expected failure)$|--- PASS:|=== RUN\b|RUN\s|\[\s*PASSED\s*\]|\s*passed\s*$)/;
/** Summary lines worth keeping from any run. */
const SUMMARY = /\b(tests?:|suites?:|passed|passing|failed|failing|skipped|pending|todo|duration|time:|elapsed|total|ran \d+|\d+ (tests?|specs?|examples?)|added \d+ packages?|removed \d+|changed \d+|audited \d+|up to date|found \d+ vulnerabilit|built in|compiled|done in|successfully|finished)\b|^#\s*(tests|pass|fail|suites|duration)/i;
/**
 * Where something happened: a traceback frame, a stack frame or a compiler pointer. Kept
 * wherever it appears, since a summary that loses the exact file and line sends the agent
 * back to rerun or search (Min et al., 2026: keep exact paths and identifiers).
 */
const LOCATION = /^\s*File "[^"]+", line \d+|^\s*at .+[(\s]\S+:\d+(:\d+)?\)?$|^\s*-->\s+\S+:\d+|^\s*\S+\.\w{1,6}:\d+(:\d+)?:\s/;
/** Progress and chatter: spinners, fetch lines, percentages. */
const NOISE = /^\s*([|/\\\-]\s*$|\d{1,3}%|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|Downloading\b|Fetching\b|Resolving\b|Collecting\b|Using cached\b|Requirement already satisfied\b|Compiling \S+ v?\d|Checking \S+ v?\d|npm (http|timing|sill|verb)\b|#\d+ \[)/i;

export interface Squeezed {
  kind: SqueezeKind;
  text: string;
  beforeLines: number;
  afterLines: number;
  beforeBytes: number;
  afterBytes: number;
}

/** Cleans terminal artifacts: colour codes, carriage-return progress, trailing space. */
function clean(text: string): string[] {
  return text
    .replace(ANSI, "")
    .split("\n")
    .map((l) => (l.includes("\r") ? l.slice(l.lastIndexOf("\r") + 1) : l).replace(/\s+$/, ""));
}

/**
 * The squeezed text, or null when the output is small or squeezing wouldn't cut enough.
 * `savedTo` is the path the full output was written to, named in the footer.
 */
export function squeeze(kind: SqueezeKind, output: string, savedTo: string): Squeezed | null {
  if (Buffer.byteLength(output) < MIN_BYTES || output.length > agentOutputLimit()) return null;
  if (kind === "search") return squeezeSearch(output, savedTo);
  if (kind === "ci") {
    const c = squeezeCiLog(output, savedTo);
    if (c !== undefined) return c;
    // Not gh's job/step/timestamp format (grep -n, a filter that cut the columns): squeezed like any run.
  }
  const lines = clean(output);
  const n = lines.length;
  const keep = new Array<boolean>(n).fill(false);
  for (let i = 0; i < Math.min(KEEP_HEAD, n); i++) keep[i] = true;
  for (let i = Math.max(0, n - KEEP_TAIL); i < n; i++) keep[i] = true;
  for (let i = 0; i < n; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    if (TROUBLE.test(l)) {
      keep[i] = true;
      // A problem's next few lines are usually its location or detail.
      for (let j = i + 1; j < Math.min(n, i + 4); j++) if (lines[j]!.trim() && !PASSING.test(lines[j]!)) keep[j] = true;
      continue;
    }
    // A passing line first: pytest -v's `test_x PASSED` reads as a summary line otherwise.
    // The run's real summary is in the kept tail.
    if (kind === "test" && PASSING.test(l)) keep[i] = false;
    else if (SUMMARY.test(l) || LOCATION.test(l)) keep[i] = true;
    else if (NOISE.test(l)) keep[i] = false;
  }

  // Kept lines, with runs of drops shown as a count and repeats collapsed.
  const out: string[] = [];
  let dropped = 0;
  let last = "";
  let repeats = 0;
  const flushRepeats = () => {
    if (repeats > 0) out.push(`  (same line ${repeats} more time${repeats === 1 ? "" : "s"})`);
    repeats = 0;
  };
  for (let i = 0; i < n; i++) {
    const l = lines[i]!;
    if (!keep[i] || (!l.trim() && (out.length === 0 || !out[out.length - 1]!.trim()))) {
      if (l.trim()) dropped += 1;
      continue;
    }
    if (dropped > 0) {
      flushRepeats();
      out.push(`  … ${dropped} line${dropped === 1 ? "" : "s"} omitted`);
      dropped = 0;
      last = "";
    }
    if (l === last && l.trim()) {
      repeats += 1;
      continue;
    }
    flushRepeats();
    out.push(l);
    last = l;
  }
  flushRepeats();
  if (dropped > 0) out.push(`  … ${dropped} line${dropped === 1 ? "" : "s"} omitted`);

  const body = out.join("\n");
  const text = `${body}\n\n[Snout squeezed this ${kind === "ci" ? "CI log" : kind} output: ${out.length} of ${n} lines kept, problems and summary included. Full output: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind, text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

/** A line of `gh run view --log`: job, step, then an ISO timestamp before the message. */
const GH_LOG_LINE = /^([^\t]*)\t([^\t]*)\t﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?(.*)$/;
/** What a CI failure looks like in a runner's log, beyond the words TROUBLE knows. */
const CI_TROUBLE = /^\s*not ok\b|##\[error\]|::error\b|exit code [1-9]|\bERR!|✖|^\s*FAIL\b/;
/** Runner and TAP bookkeeping: never worth a line of its own. */
const CI_NOISE = /^\s*(# Subtest:|ok \d+ - |##\[(group|endgroup)\]|duration_ms:|type: 'test'|---$|\.\.\.$)/;
/** After a failure, how many of its next lines (a TAP block's error, location and stack) are kept. */
const CI_DETAIL = 14;
const CI_STEP_TAIL = 8;

/**
 * A CI log, step by step: each step's job and name once, its messages without timestamps, and of
 * those only the failures with their detail, summaries and the step's last lines. A step that
 * went well keeps its last two lines. Undefined when the output isn't in gh's log format.
 */
function squeezeCiLog(output: string, savedTo: string): Squeezed | null | undefined {
  const lines = clean(output).filter((l) => l.trim());
  const n = lines.length;
  const parsed = lines.map((l) => GH_LOG_LINE.exec(l));
  if (parsed.filter(Boolean).length < n * 0.6) return undefined;

  const steps: { job: string; step: string; msgs: string[] }[] = [];
  lines.forEach((l, i) => {
    const m = parsed[i];
    const job = m?.[1] ?? steps.at(-1)?.job ?? "";
    const step = m?.[2] ?? steps.at(-1)?.step ?? "";
    const msg = m ? m[3]! : l;
    const last = steps.at(-1);
    if (last && last.job === job && last.step === step) last.msgs.push(msg);
    else steps.push({ job, step, msgs: [msg] });
  });

  const out: string[] = [];
  let kept = 0;
  for (const s of steps) {
    const trouble = s.msgs.map((m) => !CI_NOISE.test(m) && (CI_TROUBLE.test(m) || TROUBLE.test(m)));
    const keep = new Array<boolean>(s.msgs.length).fill(false);
    if (trouble.some(Boolean)) {
      for (let i = Math.max(0, s.msgs.length - CI_STEP_TAIL); i < s.msgs.length; i++) keep[i] = true;
      s.msgs.forEach((m, i) => {
        if (CI_NOISE.test(m) && !trouble[i]) return;
        if (SUMMARY.test(m) || LOCATION.test(m)) keep[i] = true;
        if (!trouble[i]) return;
        keep[i] = true;
        for (let j = i + 1; j < Math.min(s.msgs.length, i + 1 + CI_DETAIL); j++) {
          if (/^\s*(# Subtest:|ok \d+ - |not ok\b)/.test(s.msgs[j]!)) break;
          keep[j] = true;
        }
      });
    } else {
      for (let i = Math.max(0, s.msgs.length - 2); i < s.msgs.length; i++) keep[i] = true;
    }
    out.push(`== ${s.job} › ${s.step}`);
    let dropped = 0;
    s.msgs.forEach((m, i) => {
      if (!keep[i]) { dropped++; return; }
      if (dropped) { out.push(`  … ${dropped} line${dropped === 1 ? "" : "s"} omitted`); dropped = 0; }
      out.push(m);
      kept++;
    });
    if (dropped) out.push(`  … ${dropped} line${dropped === 1 ? "" : "s"} omitted`);
  }

  const text = `${out.join("\n")}\n\n[Snout squeezed this CI log: ${kept} of ${n} lines kept, each step's job and name shown once and timestamps dropped; failures with their detail, summaries and the end of each step kept. Full log: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "ci", text, beforeLines: n, afterLines: kept, beforeBytes, afterBytes };
}

/** Search results: matches kept per file, files listed before collapsing the rest. */
const MATCHES_PER_FILE = 3;
const FILES_LISTED = 40;
/** Searches this small are left whole, whatever their byte size. */
const SMALL_SEARCH_LINES = 200;
const SMALL_SEARCH_FILES = 10;
/** Past FILES_LISTED, further files are still named (path and match count, no lines) up to this many. */
const FILES_NAMED = 120;
const LIST_LINES = 60;
/** "path:line:text" or "path:text", the shape grep -rn, rg and git grep print. */
const MATCH_LINE = /^([^\s:][^:]{0,300}?):(\d+[:-])?(.*)$/;
/** Characters a path rarely has and code or prose often does. */
const NOT_PATH = /[{}();=<>"'`]/;
const asMatch = (l: string) => { const m = MATCH_LINE.exec(l); return m && !NOT_PATH.test(m[1]!) ? m : null; };
/** A line find or ls -R prints: a path, a bare name, or a "dir:" header. */
const isPathLine = (l: string) => l.length <= 300 && !/^\s/.test(l) && !NOT_PATH.test(l) && (!/\s/.test(l) || /[\/\\]/.test(l));
/**
 * Lines a search did not print, at most: past this the output is something else as well (a
 * compound command that also printed a file), and grouping it would drop lines it never said it
 * dropped, the blank ones included. Such output is left whole.
 */
const STRAY_LINES = (n: number) => Math.max(3, Math.floor(n * 0.05));

/**
 * Grouped search results. Matches: each file keeps its first few hits and a count of the rest,
 * and past FILES_LISTED files the remainder is summarised by count. Plain path lists (find,
 * ls -R): the first lines, then a count per top-level directory.
 */
function squeezeSearch(output: string, savedTo: string): Squeezed | null {
  const lines = clean(output).filter((l) => l.trim());
  const n = lines.length;
  const matched = lines.map(asMatch);
  if (lines.filter((l, i) => !matched[i] && !isPathLine(l) && l !== "--").length > STRAY_LINES(n)) return null;
  // A few files' worth of matches is what the agent asked for; grouping it only hides lines it
  // will come back for (PointFive C1: 20 matches in 3 files, long only because the paths were
  // absolute, were grouped during a security review and cost extra turns).
  const fileCount = new Set(matched.map((m) => m?.[1]).filter(Boolean)).size;
  if (n <= SMALL_SEARCH_LINES && (fileCount <= SMALL_SEARCH_FILES || matched.every((m) => !m))) return null;
  const matchShare = matched.filter(Boolean).length / Math.max(n, 1);
  const out: string[] = [];
  let summary: string;

  if (matchShare >= 0.6) {
    const files = new Map<string, string[]>();
    lines.forEach((l, i) => {
      const file = matched[i]?.[1] ?? "(other)";
      const list = files.get(file);
      if (list) list.push(l); else files.set(file, [l]);
    });
    let shown = 0;
    let hiddenFiles = 0, hiddenMatches = 0;
    const named = [];
    for (const [file, hits] of files) {
      if (shown >= FILES_LISTED) {
        hiddenFiles++;
        hiddenMatches += hits.length;
        if (named.length < FILES_NAMED) named.push(`${file} (${hits.length})`);
        continue;
      }
      shown++;
      out.push(...hits.slice(0, MATCHES_PER_FILE));
      if (hits.length > MATCHES_PER_FILE) out.push(`  (+${hits.length - MATCHES_PER_FILE} more in ${file})`);
    }
    // The paths are the cheap part and often the answer (every file to change); keep them.
    if (hiddenFiles) {
      out.push(`  … ${hiddenFiles} more file${hiddenFiles === 1 ? "" : "s"} with ${hiddenMatches} match${hiddenMatches === 1 ? "" : "es"}, lines not shown:`);
      out.push(`    ${named.join(", ")}${hiddenFiles > named.length ? `, and ${hiddenFiles - named.length} more` : ""}`);
    }
    summary = `${n} matches in ${files.size} files; first ${MATCHES_PER_FILE} per file shown`;
  } else {
    out.push(...lines.slice(0, LIST_LINES));
    const rest = lines.slice(LIST_LINES);
    if (rest.length) {
      // Count by directory below the prefix every path shares, so absolute paths count as
      // `services/billing/`, not `/private/`.
      const shared = commonDirPrefix(lines.map((l) => l.replace(/^\.\//, "")));
      const prefix = shared.slice(0, shared.slice(0, -1).lastIndexOf("/") + 1); // keep the last shared folder for context
      const dirs = new Map<string, number>();
      for (const l of rest) {
        const parts = l.replace(/^\.\//, "").slice(prefix.length).split("/");
        const top = parts.length > 2 ? parts.slice(0, 2).join("/") + "/" : parts.length === 2 ? parts[0] + "/" : "(top level)";
        dirs.set(top, (dirs.get(top) ?? 0) + 1);
      }
      out.push(`  … ${rest.length} more:`);
      for (const [d, c] of [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 15)) out.push(`    ${d}  ${c}`);
      if (dirs.size > 15) out.push(`    and ${dirs.size - 15} more directories`);
    }
    summary = `${n} lines; first ${Math.min(n, LIST_LINES)} shown, the rest counted by directory`;
  }

  const text = `${out.join("\n")}\n\n[Snout grouped this search output: ${summary}. Narrow the search, or open the full output: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "search", text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

/** The longest directory prefix (ending in "/") shared by every path, or "". */
function commonDirPrefix(paths: string[]): string {
  if (!paths.length) return "";
  let p = paths[0]!.slice(0, paths[0]!.lastIndexOf("/") + 1);
  for (const x of paths) while (p && !x.startsWith(p)) p = p.slice(0, p.slice(0, -1).lastIndexOf("/") + 1);
  return p;
}

/**
 * The `if` filters the hook is installed with, one per command family, so any other command
 * never starts Snout. Kept deliberately broad; `kindOf` decides precisely.
 */
export const SQUEEZE_IFS = [
  "npm *", "pnpm *", "yarn *", "bun *", "npx *", "node *",
  "pytest *", "python -m pytest *", "python3 -m pytest *", "python -m unittest*", "python3 -m unittest*",
  "python tests/runtests.py*", "python3 tests/runtests.py*", "python runtests.py*", "python3 runtests.py*", "python manage.py test*", "python3 manage.py test*", "pip install *", "pip3 install *", "poetry install *",
  "go *", "cargo *", "make *", "tsc *", "mvn *", "gradle *", "./gradlew *", "docker build *",
  "bundle *", "rspec *", "jest *", "vitest *", "deno test *", "brew install *",
  "grep *", "rg *", "ag *", "ack *", "git grep *", "find *", "ls -R*",
  "gh run view *",
];
