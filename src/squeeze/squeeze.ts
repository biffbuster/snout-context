/**
 * Squeeze: slims the output of noisy commands that succeeded before the agent reads it.
 *
 * A passing test run prints a line per test, an install prints progress and deprecation
 * notices, a build or linter prints the same warning forty times, a git diff drags in a
 * 4,000-line lockfile alongside a 10-line source fix, and container logs repeat healthchecks.
 * Squeeze keeps summaries, exact source hunks, file:line locations, and errors — drops the
 * noise, and names where the full output was saved so the agent never needs to rerun.
 *
 * Only successful commands reach here: Claude Code can replace a tool's output after it ran
 * (PostToolUse `updatedToolOutput`) without mutating the command itself, so permission rules,
 * pipes, and Windows/PowerShell built-ins keep working exactly as the user wrote them.
 */
export type SqueezeKind = "ci" | "test" | "lint" | "install" | "build" | "search" | "git-diff" | "git-status" | "git-log" | "logs";

/** Rules for deciding what a command is. The `if` filters on the hook mirror these. */
const KINDS: [SqueezeKind, RegExp][] = [
  // A GitHub Actions run's log, as gh prints it. First: a log of a failed `npm test` is still a CI log.
  ["ci", /(^|[\s;&|(])gh\s+run\s+view\b[^;&|\n]*\s--log(-failed)?\b/],
  // Git output walls: handled before search so `git grep` still matches search below.
  ["git-diff", /(^|[\s;&|(])git\s+(diff|show)\b(?![^;&|\n]*\s--(?:stat|shortstat|numstat|name-only|name-status)\b)/],
  ["git-status", /(^|[\s;&|(])git\s+status\b/],
  ["git-log", /(^|[\s;&|(])git\s+log\b(?![^;&|\n]*\s--(?:oneline|format|pretty)\b)/],
  // Container / cluster / service logs.
  ["logs", /(^|[\s;&|(])(docker\s+(compose\s+)?logs\b|kubectl\s+logs\b|journalctl\b)/],
  // Tests: JS/TS, Python (pytest/unittest/uv/poetry/Django), Go, Rust (test/nextest), Ruby, PHP, project check scripts.
  ["test", /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?test\b|pnpm\s+exec\s+(jest|vitest|mocha|playwright\s+test)\b|npx\s+(jest|vitest|mocha|playwright\s+test)\b|(jest|vitest|mocha|pytest|rspec|phpunit)\b|(uv|poetry|pipenv)\s+run\s+(pytest|python3?\s+-m\s+(pytest|unittest))\b|python3?\s+-m\s+(pytest|unittest)\b|python3?\s+(\S*\/)?runtests\.py\b|python3?\s+(\S*\/)?manage\.py\s+test\b|go\s+test\b|cargo\s+(test|nextest)\b|node\s+--test\b|deno\s+test\b|(?:node|python3?)\s+(?:\S*[/\\])?(?:run[-_])?(?:tests?|checks?|verify)(?:[-_]\w+)?\.(?:m?[jt]s|py)\b)/],
  // Linters and static analyzers (errors + locations preserved; repeated warnings grouped).
  ["lint", /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?(lint|check)\b|(npx|pnpm\s+exec|uv\s+run|poetry\s+run)\s+(eslint|biome|ruff|flake8|mypy|pyright|prettier)\b|\b(eslint|biome|ruff|flake8|mypy|pyright|golangci-lint)\b|cargo\s+clippy\b)/],
  // Package installs and syncs.
  ["install", /(^|[\s;&|(])((npm|pnpm)\s+(i|install|ci|add|update|up)\b|yarn(\s+(install|add))?\s*($|[;&|])|bun\s+(i|install|add)\b|uv\s+(sync|pip\s+install|add)\b|pip3?\s+install\b|poetry\s+(install|add)\b|bundle(\s+install)?\s*($|[;&|])|go\s+mod\s+(download|tidy)\b|cargo\s+fetch\b|brew\s+install\b)/],
  // Builds and typechecks.
  ["build", /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?(build|typecheck)\b|(npx|pnpm\s+exec)\s+(tsc|vite|next|webpack|tsup|esbuild|rollup|turbo|nx)\b|\btsc\b|vite\s+build\b|next\s+build\b|webpack\b|turbo\s+(run\s+)?build\b|nx\s+build\b|cargo\s+build\b|go\s+build\b|make\b|mvn\b|\.?\/?gradlew?\b|docker\s+(compose\s+)?build\b)/],
  // Searches that walk a tree: recursive grep, ripgrep and friends, git grep, find, ls -R, PowerShell recursive search/list.
  ["search", /(^|[\s;&|(])(grep\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR]|rg\s|ag\s|ack\s|git\s+grep\b|find\s+(\.|\/|~|\S+\s+-)|ls\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*R|(?:Select-String|sls)\b|(?:Get-ChildItem|gci)\b[^;&|\n]*\s-(?:Recurse|r)\b)/i],
];

/** Quoted strings and heredoc bodies are a script's text, not the command: `python -c "import pytest"` runs no tests. */
const unquoted = (command: string) =>
  command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "").replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');

/**
 * Matches a command segment whose stdout is already explicitly bounded by the caller
 * (`| head -60`, `| tail -n 30`, `| wc -l`, `| Select-Object -First 40`).
 * Explicitly excludes unbounded `tail +N` / `tail -n +N` and huge limits (> 200 lines).
 */
const SELF_BOUNDED_PIPE =
  /\|\s*(?:head(?:\s+(?:-n\s*|-)?(\d+))?|tail(?:\s+(?:-n\s*-?|-)(\d+))?|wc(?:\s+-[a-zA-Z]+)*|(?:Select-Object|select)\s+-(?:First|Last)\s+(\d+))\s*(?:2>&1\s*)?(?=$|[|>)])/i;
const MAX_SELF_BOUNDED_LINES = 200;

function isSelfBoundedSegment(segment: string): boolean {
  const m = segment.match(SELF_BOUNDED_PIPE);
  if (!m) return false;
  const countStr = m[1] ?? m[2] ?? m[3];
  if (!countStr) return true;
  const count = Number(countStr);
  return Number.isFinite(count) && count <= MAX_SELF_BOUNDED_LINES;
}

export function kindOf(command: string): SqueezeKind | null {
  const bare = unquoted(command);
  const segments = bare.split(/[;\n]|&&|\|\|/).map((s) => s.trim()).filter(Boolean);
  for (const [k, re] of KINDS) {
    if (!re.test(bare)) continue;
    // Skip squeezing when every matching segment is already self-bounded by the caller
    // (e.g. `pytest ... | grep -E ... | head -60`) so Snout never hides requested lines and triggers a re-read turn.
    const matching = segments.filter((seg) => re.test(seg));
    if (matching.length > 0 && matching.every(isSelfBoundedSegment)) continue;
    return k;
  }
  return null;
}

/** Below this many bytes (~600-800 tokens) output is left alone: the saving isn't worth a footer. */
const MIN_BYTES = 2400;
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
/** Hard errors (never folded even when repeated across files). */
const HARD_ERROR = /(^|\s)not ok \d|\b(error|errors|err!|fail(ed|ure|ing)?|fatal|panic|exception|traceback|critical|segmentation)\b|✗|✕|❌|error\[E\d+\]|error TS\d+/i;
/** Passing-test lines: the bulk of a green run. */
const PASSING = /^\s*(✓|✔|√|ok\s+\d+\b|PASS\b|\S+::\S+.*\sPASSED(\s+\[\s*\d+%\])?$|\.{3,}$|test\s+\S+.*\.\.\.\s+ok$|\w+ \([\w.]+\)( \S+)? \.\.\. (ok|skipped\b.*|expected failure)$|--- PASS:|=== RUN\b|RUN\s|\[\s*PASSED\s*\]|\s*passed\s*$)/;
/** Summary lines worth keeping from any run. */
const SUMMARY = /\b(tests?:|suites?:|passed|passing|failed|failing|skipped|pending|todo|duration|time:|elapsed|total|ran \d+|\d+ (tests?|specs?|examples?|problems?|errors?|warnings?)|added \d+ packages?|removed \d+|changed \d+|audited \d+|up to date|found \d+ (vulnerabilit|errors?|warnings?)|built in|compiled|done in|successfully|finished|all checks passed|no issues found)\b|^#\s*(tests|pass|fail|suites|duration)/i;
/**
 * Where something happened: a traceback frame, a stack frame or a compiler pointer. Kept
 * wherever it appears, since a summary that loses the exact file and line sends the agent
 * back to rerun or search (Min et al., 2026: keep exact paths and identifiers).
 */
const LOCATION = /^\s*File "[^"]+", line \d+|^\s*at .+[(\s]\S+:\d+(:\d+)?\)?$|^\s*-->\s+\S+:\d+|^\s*\S+\.\w{1,6}:\d+(:\d+)?:\s/;
/** Progress and chatter: spinners, fetch lines, percentages. */
const NOISE = /^\s*([|/\\\-]\s*$|\d{1,3}%|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|Downloading\b|Fetching\b|Resolving\b|Collecting\b|Using cached\b|Requirement already satisfied\b|Compiling \S+ v?\d|Checking \S+ v?\d|npm (http|timing|sill|verb)\b|#\d+ \[|Resolved \d+ packages|Prepared \d+ packages|Installed \d+ packages)/i;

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
 * Normalizes volatile tokens (ISO timestamps, UUIDs, hex hashes, IPs, durations, numbers) so
 * non-adjacent repetitive lines (interleaved healthchecks, trace lines, repeated lint warnings)
 * map to one canonical template.
 */
function templateKey(line: string): string {
  return line
    .trim()
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<IP>")
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b/gi, "<HEX>")
    .replace(/\b\d+(?:\.\d+)?(?:ms|us|ns|s|kb|mb|gb|b|%)\b/gi, "<QTY>")
    .replace(/\b\d+\b/g, "<N>");
}

/**
 * The squeezed text, or null when the output is small or squeezing wouldn't cut enough.
 * `savedTo` is the path the full output was written to, named in the footer.
 */
export function squeeze(kind: SqueezeKind, output: string, savedTo: string): Squeezed | null {
  if (Buffer.byteLength(output) < MIN_BYTES || output.length > agentOutputLimit()) return null;
  if (kind === "search") return squeezeSearch(output, savedTo);
  if (kind === "git-diff") return squeezeGitDiff(output, savedTo);
  if (kind === "git-status") return squeezeGitStatus(output, savedTo);
  if (kind === "git-log") return squeezeGitLog(output, savedTo);
  if (kind === "lint") return squeezeLint(output, savedTo);
  if (kind === "logs") return squeezeLogs(output, savedTo);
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

  // Collapse non-adjacent repetitive warning/chatter templates (never folding hard errors or locations).
  const tplCounts = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    if (!keep[i]) continue;
    const l = lines[i]!;
    if (!l.trim() || HARD_ERROR.test(l) || LOCATION.test(l) || SUMMARY.test(l)) continue;
    const key = templateKey(l);
    tplCounts.set(key, (tplCounts.get(key) ?? 0) + 1);
  }
  const tplSeen = new Map<string, number>();
  const tplCollapsed = new Map<string, { count: number; sample: string }>();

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
    if (l === last && l.trim()) {
      repeats += 1;
      continue;
    }
    // Fold non-adjacent repetitive templates (>= 5 kept occurrences) after showing the first 2.
    if (l.trim() && !HARD_ERROR.test(l) && !LOCATION.test(l) && !SUMMARY.test(l) && i < n - KEEP_TAIL) {
      const key = templateKey(l);
      if ((tplCounts.get(key) ?? 0) >= 5) {
        const seen = (tplSeen.get(key) ?? 0) + 1;
        tplSeen.set(key, seen);
        if (seen > 2) {
          const prev = tplCollapsed.get(key);
          if (prev) prev.count += 1;
          else tplCollapsed.set(key, { count: 1, sample: l.trim().slice(0, 100) });
          dropped += 1;
          continue;
        }
      }
    }
    if (dropped > 0) {
      flushRepeats();
      out.push(`  … ${dropped} line${dropped === 1 ? "" : "s"} omitted`);
      dropped = 0;
      last = "";
    }
    flushRepeats();
    out.push(l);
    last = l;
  }
  flushRepeats();
  if (dropped > 0) out.push(`  … ${dropped} line${dropped === 1 ? "" : "s"} omitted`);
  if (tplCollapsed.size > 0) {
    const top = [...tplCollapsed.values()].sort((a, b) => b.count - a.count).slice(0, 3);
    out.push(`  (collapsed repeated patterns: ${top.map((t) => `"${t.sample}" ×${t.count + 2}`).join("; ")})`);
  }

  const body = out.join("\n");
  const text = `${body}\n\n[Snout squeezed this ${kind === "ci" ? "CI log" : kind} output: ${out.length} of ${n} lines kept, problems and summary included. Full output: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind, text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

/**
 * Low-value diff paths whose hunks crowd context without helping source code review:
 * lockfiles, minified bundles, generated files, snapshots, and vendored/build artifacts.
 * Ordinary source-code hunks are NEVER collapsed so the model never needs to rerun `git diff`.
 */
const LOW_VALUE_DIFF_PATH = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|go\.sum|Pipfile\.lock|bun\.lockb?)$|\.min\.(?:m?js|css)$|\.gen\.[a-z0-9]+$|\.pb\.go$|_pb2\.py$|\.snap$|(?:^|\/)(?:dist|build|vendor|node_modules|__snapshots__)\//i;

function diffSectionLabel(path: string): string {
  if (/(?:lock|go\.sum)/i.test(path)) return "lockfile";
  if (/\.min\./i.test(path)) return "minified";
  if (/\.snap$|__snapshots__/i.test(path)) return "snapshot";
  if (/\.gen\.|\.pb\.go$|_pb2\.py$/i.test(path)) return "generated";
  return "build/vendor artifact";
}

/**
 * Smart `git diff` squeezer: keeps 100% of real source-code hunks intact and collapses ONLY
 * low-value lockfile / generated / minified / snapshot / build-output sections into 1 stat line.
 * Pure source diffs pass through untouched (returns null) to avoid ever triggering reruns.
 */
function squeezeGitDiff(output: string, savedTo: string): Squeezed | null {
  const lines = clean(output);
  const n = lines.length;
  const starts: number[] = [];
  for (let i = 0; i < n; i++) if (lines[i]!.startsWith("diff --git ")) starts.push(i);
  if (!starts.length) return null;

  const out: string[] = [];
  if (starts[0]! > 0) out.push(...lines.slice(0, starts[0]!));
  let collapsedSections = 0;
  let collapsedLines = 0;

  for (let s = 0; s < starts.length; s++) {
    const from = starts[s]!;
    const to = s + 1 < starts.length ? starts[s + 1]! : n;
    const header = lines[from]!;
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    const path = m?.[2] ?? m?.[1] ?? "";
    const section = lines.slice(from, to);

    if (path && LOW_VALUE_DIFF_PATH.test(path) && section.length > 12) {
      let added = 0;
      let removed = 0;
      for (const l of section) {
        if (l.startsWith("+") && !l.startsWith("+++")) added++;
        else if (l.startsWith("-") && !l.startsWith("---")) removed++;
      }
      collapsedSections++;
      collapsedLines += section.length;
      out.push(`${header}  [collapsed by Snout: +${added} / -${removed} lines (${diffSectionLabel(path)})]`);
    } else {
      out.push(...section);
    }
  }

  if (collapsedSections === 0) return null;
  const text = `${out.join("\n")}\n\n[Snout kept all source hunks intact and collapsed ${collapsedSections} low-value diff section${collapsedSections === 1 ? "" : "s"} (${collapsedLines} lines). Full diff: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "git-diff", text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

/**
 * `git status` squeezer: preserves branch headers and tracked/staged changes, and groups huge
 * untracked or repetitive status lists by top-level directory.
 */
function squeezeGitStatus(output: string, savedTo: string): Squeezed | null {
  const lines = clean(output);
  const n = lines.length;
  const isPorcelain = lines.filter((l) => /^(?:[ MARCUD?!]{2} |## )/.test(l)).length > n * 0.6;
  const isLong = lines.some((l) => /^On branch |^HEAD detached |^Untracked files:|^Changes not staged|^Changes to be committed/.test(l));
  if (!isPorcelain && !isLong) return null;

  const out: string[] = [];
  if (isPorcelain) {
    const tracked: string[] = [];
    const untracked: string[] = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      if (l.startsWith("## ")) out.push(l);
      else if (l.startsWith("?? ")) untracked.push(l.slice(3).trim());
      else tracked.push(l);
    }
    const maxTracked = 40;
    out.push(...tracked.slice(0, maxTracked));
    if (tracked.length > maxTracked) {
      out.push(`  … ${tracked.length - maxTracked} more modified/staged paths grouped by folder:`);
      for (const line of groupPathsByDir(tracked.slice(maxTracked).map((l) => l.slice(3).trim()))) out.push(line);
    }
    if (untracked.length > 20) {
      out.push(`?? (${untracked.length} untracked paths; first 10 shown, rest grouped by folder):`);
      for (const p of untracked.slice(0, 10)) out.push(`?? ${p}`);
      for (const line of groupPathsByDir(untracked.slice(10))) out.push(line);
    } else {
      for (const p of untracked) out.push(`?? ${p}`);
    }
  } else {
    let inUntracked = false;
    const untracked: string[] = [];
    for (const l of lines) {
      if (/^Untracked files:/i.test(l)) {
        inUntracked = true;
        out.push(l);
        continue;
      }
      if (inUntracked) {
        if (/^\s+\(use "git /.test(l) || !l.trim()) {
          if (untracked.length && !l.trim()) inUntracked = false;
          continue;
        }
        if (/^\t/.test(l)) { untracked.push(l.trim()); continue; }
        inUntracked = false;
      }
      out.push(l);
    }
    if (untracked.length > 20) {
      for (const p of untracked.slice(0, 10)) out.push(`\t${p}`);
      out.push(`\t… ${untracked.length - 10} more untracked paths grouped by folder:`);
      for (const line of groupPathsByDir(untracked.slice(10))) out.push(line);
    } else {
      for (const p of untracked) out.push(`\t${p}`);
    }
  }

  const text = `${out.join("\n")}\n\n[Snout grouped this git status output: ${out.length} of ${n} lines kept. Full output: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "git-status", text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

function groupPathsByDir(paths: string[]): string[] {
  const dirs = new Map<string, number>();
  for (const raw of paths) {
    const cleanPath = raw.replace(/^["']|["']$/g, "").replace(/^\.\//, "");
    const parts = cleanPath.split("/");
    const key = parts.length > 2 ? parts.slice(0, 2).join("/") + "/" : parts.length === 2 ? parts[0] + "/" : "(top level)";
    dirs.set(key, (dirs.get(key) ?? 0) + 1);
  }
  const rows = [...dirs].sort((a, b) => b[1] - a[1]);
  const res = rows.slice(0, 12).map(([d, c]) => `    ${d}  (${c})`);
  if (rows.length > 12) res.push(`    … and ${rows.length - 12} more folders`);
  return res;
}

/**
 * Verbose `git log` squeezer: keeps the newest 6 commits intact and compacts older multi-line
 * commit blocks into single-line `<short-sha> <date> <author>: <subject>` entries.
 */
function squeezeGitLog(output: string, savedTo: string): Squeezed | null {
  const lines = clean(output);
  const n = lines.length;
  const starts: number[] = [];
  for (let i = 0; i < n; i++) if (/^commit [0-9a-f]{7,40}\b/.test(lines[i]!)) starts.push(i);
  if (starts.length < 8) return null;

  const FULL_COMMITS = 6;
  const out: string[] = [];
  if (starts[0]! > 0) out.push(...lines.slice(0, starts[0]!));

  for (let c = 0; c < starts.length; c++) {
    const from = starts[c]!;
    const to = c + 1 < starts.length ? starts[c + 1]! : n;
    const block = lines.slice(from, to);
    if (c < FULL_COMMITS) {
      out.push(...block);
      continue;
    }
    const sha = /^commit ([0-9a-f]{7,40})/.exec(block[0]!)?.[1]?.slice(0, 8) ?? "";
    const authorLine = block.find((l) => l.startsWith("Author:"));
    const author = authorLine ? authorLine.replace(/^Author:\s*/, "").replace(/\s*<[^>]+>/, "").trim() : "";
    const dateLine = block.find((l) => l.startsWith("Date:"));
    const date = dateLine ? dateLine.replace(/^Date:\s*/, "").trim().slice(0, 24) : "";
    const subject = block.find((l) => /^ {4}\S/.test(l))?.trim() ?? "";
    out.push(`  ${sha}  ${date}  ${author}: ${subject}`);
  }

  const text = `${out.join("\n")}\n\n[Snout compacted this git log: first ${FULL_COMMITS} commits full, ${starts.length - FULL_COMMITS} older commits on one line each (${out.length} of ${n} lines). Full log: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "git-log", text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

/**
 * Linter / static-analysis squeezer (`eslint`, `biome`, `ruff`, `mypy`, `pyright`, `clippy`):
 * keeps 100% of hard errors + their file/line pointers, and groups repeated non-error warnings
 * by rule/template (showing first 2 examples + exact count across files) + final summary.
 */
function squeezeLint(output: string, savedTo: string): Squeezed | null {
  const lines = clean(output);
  const n = lines.length;
  const ruleKey = (line: string): string | null => {
    // eslint: `  12:5  warning  'foo' is defined but never used  @typescript-eslint/no-unused-vars`
    const eslintWarn = /\bwarning\b.*\s+([@a-z0-9_-]+(?:\/[a-z0-9_-]+)+|[a-z0-9]+(?:-[a-z0-9]+)+)\s*$/i.exec(line);
    if (eslintWarn) return `warning:${eslintWarn[1]}`;
    // ruff/flake8/clippy: `src/a.py:10:1: F401 ...` or `warning[dead_code]: ...`
    const codeWarn = /\bwarning\[([^\]]+)\]|\b(W\d{3,4}|F\d{3,4}|I\d{3,4}|B\d{3,4}|UP\d{3,4})\b/.exec(line);
    if (codeWarn && !HARD_ERROR.test(line)) return `rule:${codeWarn[1] ?? codeWarn[2]}`;
    if (/\bwarning\b/i.test(line) && !HARD_ERROR.test(line)) return `tpl:${templateKey(line)}`;
    return null;
  };

  const counts = new Map<string, number>();
  for (const l of lines) {
    const k = ruleKey(l);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  const folded = new Map<string, { count: number; sample: string }>();
  const out: string[] = [];
  let dropped = 0;

  for (let i = 0; i < n; i++) {
    const l = lines[i]!;
    if (HARD_ERROR.test(l) || SUMMARY.test(l)) {
      if (dropped > 0) { out.push(`  … ${dropped} repetitive warning/info line${dropped === 1 ? "" : "s"} grouped below`); dropped = 0; }
      out.push(l);
      continue;
    }
    const k = ruleKey(l);
    if (k && (counts.get(k) ?? 0) >= 4) {
      const c = (seen.get(k) ?? 0) + 1;
      seen.set(k, c);
      if (c <= 2) {
        if (dropped > 0) { out.push(`  … ${dropped} repetitive warning/info line${dropped === 1 ? "" : "s"} grouped below`); dropped = 0; }
        out.push(l);
      } else {
        const prev = folded.get(k);
        if (prev) prev.count += 1;
        else folded.set(k, { count: 1, sample: l.trim().slice(0, 100) });
        dropped++;
      }
      continue;
    }
    if (i < KEEP_HEAD || i >= n - KEEP_TAIL) {
      if (dropped > 0) { out.push(`  … ${dropped} repetitive warning/info line${dropped === 1 ? "" : "s"} grouped below`); dropped = 0; }
      out.push(l);
      continue;
    }
    if (!l.trim() && (out.length === 0 || !out[out.length - 1]!.trim())) continue;
    if (NOISE.test(l)) { dropped++; continue; }
    if (dropped > 0) { out.push(`  … ${dropped} repetitive warning/info line${dropped === 1 ? "" : "s"} grouped below`); dropped = 0; }
    out.push(l);
  }
  if (dropped > 0) out.push(`  … ${dropped} repetitive warning/info line${dropped === 1 ? "" : "s"} grouped below`);
  if (folded.size > 0) {
    out.push("Grouped lint warnings (all errors kept in full above):");
    for (const [k, info] of [...folded.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 12)) {
      out.push(`  - ${k}: +${info.count} more (${info.count + 2} total; e.g. ${info.sample})`);
    }
  }

  const text = `${out.join("\n")}\n\n[Snout grouped this lint output: ${out.length} of ${n} lines kept, all errors preserved. Full output: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "lint", text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
}

/**
 * Container & service log squeezer (`docker logs`, `kubectl logs`, `journalctl`):
 * keeps all errors, warnings, stack traces, head, and tail; collapses repetitive info/healthcheck
 * templates (ignoring timestamps, UUIDs, IPs, and durations) into exemplar + count.
 */
function squeezeLogs(output: string, savedTo: string): Squeezed | null {
  const lines = clean(output);
  const n = lines.length;
  const tplCounts = new Map<string, number>();
  for (const l of lines) {
    if (!l.trim() || TROUBLE.test(l) || LOCATION.test(l)) continue;
    const key = templateKey(l);
    tplCounts.set(key, (tplCounts.get(key) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  const folded = new Map<string, { count: number; sample: string }>();
  const out: string[] = [];
  let dropped = 0;

  for (let i = 0; i < n; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    const important = i < KEEP_HEAD || i >= n - KEEP_TAIL || TROUBLE.test(l) || LOCATION.test(l);
    if (important) {
      if (dropped > 0) { out.push(`  … ${dropped} repeated log line${dropped === 1 ? "" : "s"} collapsed`); dropped = 0; }
      out.push(l);
      continue;
    }
    const key = templateKey(l);
    if ((tplCounts.get(key) ?? 0) >= 3) {
      const c = (seen.get(key) ?? 0) + 1;
      seen.set(key, c);
      if (c <= 2) {
        if (dropped > 0) { out.push(`  … ${dropped} repeated log line${dropped === 1 ? "" : "s"} collapsed`); dropped = 0; }
        out.push(l);
      } else {
        const prev = folded.get(key);
        if (prev) prev.count += 1;
        else folded.set(key, { count: 1, sample: l.trim().slice(0, 100) });
        dropped++;
      }
      continue;
    }
    if (dropped > 0) { out.push(`  … ${dropped} repeated log line${dropped === 1 ? "" : "s"} collapsed`); dropped = 0; }
    out.push(l);
  }
  if (dropped > 0) out.push(`  … ${dropped} repeated log line${dropped === 1 ? "" : "s"} collapsed`);
  if (folded.size > 0) {
    out.push("Collapsed log patterns (errors, warnings, and tail kept in full):");
    for (const [key, info] of [...folded.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10)) {
      const total = tplCounts.get(key) ?? info.count + 2;
      out.push(`  - ×${total} (${info.count} collapsed): ${info.sample}`);
    }
  }

  const text = `${out.join("\n")}\n\n[Snout deduplicated this log output: ${out.length} of ${n} lines kept, errors and tail preserved. Full log: ${savedTo}]`;
  const beforeBytes = Buffer.byteLength(output);
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "logs", text, beforeLines: n, afterLines: out.length, beforeBytes, afterBytes };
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
/**
 * Native Grep prefixes every match and context row with its path. Share that prefix
 * across adjacent rows while preserving their text, order, line numbers and separators.
 */
export function compactGrepContent(output: string): Squeezed | null {
  const beforeBytes = Buffer.byteLength(output);
  if (beforeBytes < MIN_BYTES || output.length > agentOutputLimit()) return null;
  const lines = output.split("\n");
  const grouped = ["Snout grouped Grep by file. Numbered rows belong to the preceding file."];
  let file: string | undefined;
  for (const line of lines) {
    const row = /^([A-Za-z0-9_./\\-]+)([:-])\d+\2/.exec(line);
    if (!row) {
      if (line !== "" && line !== "--" && line !== "\r" && line !== "--\r") return null;
      grouped.push(line);
      file = undefined;
      continue;
    }
    const path = row[1]!;
    // A second possible boundary (e.g. a.ts-41-10-20 items) makes the context path ambiguous.
    if (/-\d+-/.test(path + row[2])) return null;
    if (file !== path) {
      grouped.push("File " + path);
      file = path;
    }
    grouped.push(line.slice(path.length));
  }
  const text = grouped.join("\n");
  const afterBytes = Buffer.byteLength(text);
  if (afterBytes > beforeBytes * (1 - MIN_CUT)) return null;
  return { kind: "search", text, beforeBytes, afterBytes, beforeLines: lines.length, afterLines: grouped.length };
}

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
  "npm *", "pnpm *", "yarn *", "bun *", "npx *", "node *", "turbo *", "nx *",
  "eslint*", "biome*", "ruff*", "flake8*", "mypy*", "pyright*", "golangci-lint*",
  "pytest*", "uv *", "poetry *", "pipenv *", "python -m pytest*", "python3 -m pytest*", "python -m unittest*", "python3 -m unittest*",
  "python tests/runtests.py*", "python3 tests/runtests.py*", "python runtests.py*", "python3 runtests.py*", "python manage.py test*", "python3 manage.py test*", "pip install *", "pip3 install *",
  "go *", "cargo *", "make*", "tsc*", "mvn *", "gradle *", "./gradlew *", "docker *", "kubectl *", "journalctl *",
  "bundle *", "rspec*", "jest*", "vitest*", "deno test*", "brew install *",
  "grep *", "rg *", "ag *", "ack *", "git grep *", "git diff*", "git show*", "git status*", "git log*", "find *", "ls -R*",
  "Select-String *", "sls *", "Get-ChildItem *", "gci *",
  "gh run view *",
];
