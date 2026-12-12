import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { squeeze, kindOf, SQUEEZE_IFS } from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

const jestPass = () => [
  "> shop@1.0.0 test", "> jest", "",
  ...Array.from({ length: 8 }, (_, f) => [` PASS  src/module${f}.test.ts`, ...Array.from({ length: 25 }, (_, t) => `    \u001b[32m✓\u001b[39m handles case ${f}.${t} correctly (${t % 7} ms)`)]).flat(),
  "", "Test Suites: 8 passed, 8 total", "Tests:       200 passed, 200 total", "Snapshots:   0 total", "Time:        4.812 s", "Ran all test suites.",
].join("\n");

const npmInstall = () => [
  ...Array.from({ length: 40 }, (_, i) => `npm http fetch GET 200 https://registry.npmjs.org/pkg-${i} ${i * 3}ms (cache miss)`),
  "npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory.",
  "npm warn deprecated glob@7.2.3: Glob versions prior to v9 are no longer supported",
  ...Array.from({ length: 30 }, (_, i) => `npm timing reifyNode:node_modules/dep-${i} Completed in ${i}ms`),
  "", "added 812 packages, and audited 813 packages in 14s", "", "142 packages are looking for funding", "  run `npm fund` for details", "", "found 0 vulnerabilities",
].join("\n");

const buildWarn = () => [
  "vite v6.0.1 building for production...", "transforming...",
  ...Array.from({ length: 60 }, () => "(!) Some chunks are larger than 500 kB after minification. Consider code splitting."),
  ...Array.from({ length: 80 }, (_, i) => `dist/assets/chunk-${i}.js   ${(i * 1.7).toFixed(2)} kB │ gzip: ${(i * 0.4).toFixed(2)} kB`),
  "✓ built in 7.21s",
].join("\n");

test("commands are recognised by family; everything else is left alone", () => {
  assert.equal(kindOf("npm test"), "test");
  assert.equal(kindOf("cd web && pnpm run test -- --ci"), "test");
  assert.equal(kindOf("python -m pytest -q tests/"), "test");
  assert.equal(kindOf("uv run pytest tests/"), "test");
  assert.equal(kindOf("cargo nextest run"), "test");
  assert.equal(kindOf("npm ci"), "install");
  assert.equal(kindOf("uv sync"), "install");
  assert.equal(kindOf("pnpm build"), "build");
  assert.equal(kindOf("npx tsc --noEmit"), "build");
  assert.equal(kindOf("npm run lint"), "lint");
  assert.equal(kindOf("ruff check src/"), "lint");
  assert.equal(kindOf("cargo clippy --all-targets"), "lint");
  assert.equal(kindOf("git diff"), "git-diff");
  assert.equal(kindOf("git status"), "git-status");
  assert.equal(kindOf("git log"), "git-log");
  assert.equal(kindOf("docker logs api-1"), "logs");
  assert.equal(kindOf("kubectl logs deploy/web"), "logs");
  assert.equal(kindOf("rg foo"), "search");
  assert.equal(kindOf("Select-String -Path src\\*.ts foo"), "search");
  assert.equal(kindOf("Get-ChildItem -Recurse src"), "search");
  for (const c of ["git diff --stat", "git log --oneline", "cat package.json", "ls -la", "npm run dev", "git branch"]) assert.equal(kindOf(c), null, c);
});

test("a green test run keeps the summary and drops the 200 passing lines", () => {
  const s = squeeze("test", jestPass(), ".snout/squeeze/x.log");
  assert.ok(s);
  assert.match(s.text, /Tests:\s+200 passed, 200 total/);
  assert.match(s.text, /Test Suites: 8 passed/);
  assert.doesNotMatch(s.text, /handles case 5\.5/);
  assert.doesNotMatch(s.text, /\u001b\[/, "colour codes are stripped");
  assert.match(s.text, /Full output: \.snout\/squeeze\/x\.log/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.15, `cut to ${Math.round((s.afterBytes / s.beforeBytes) * 100)}%`);
});

test("an install keeps warnings and the result; a build collapses a repeated warning", () => {
  const i = squeeze("install", npmInstall(), "x.log");
  assert.match(i.text, /deprecated inflight/);
  assert.match(i.text, /deprecated glob/);
  assert.match(i.text, /added 812 packages/);
  assert.match(i.text, /found 0 vulnerabilities/);
  assert.doesNotMatch(i.text, /npm http fetch GET 200 https:\/\/registry\.npmjs\.org\/pkg-20/);

  const b = squeeze("build", buildWarn(), "x.log");
  assert.equal((b.text.match(/Some chunks are larger/g) || []).length, 1, "a warning repeated 60 times appears once");
  assert.match(b.text, /same line 59 more times/);
  assert.match(b.text, /built in 7\.21s/);
});

test("output past Claude Code's own limit is left to Claude Code", () => {
  const huge = jestPass() + "\n" + "x".repeat(40_000);
  assert.equal(squeeze("test", huge, "x.log"), null);
});

test("small or already-tight output is never touched", () => {
  assert.equal(squeeze("test", "Tests: 3 passed, 3 total\n", "x.log"), null);
  const tight = Array.from({ length: 200 }, (_, i) => `error TS2345: Argument of type 'X${i}' is not assignable (src/f${i}.ts:${i}:1)`).join("\n");
  assert.equal(squeeze("build", tight, "x.log"), null, "all lines are problems: nothing to cut");
});

function hook(root, payload, mode = "enforce") {
  mkdirSync(join(root, ".snout"), { recursive: true });
  writeFileSync(join(root, ".snout/config.json"), JSON.stringify({ mode }));
  const r = spawnSync(process.execPath, [CLI, "squeeze"], { input: JSON.stringify({ session_id: "s", cwd: root, hook_event_name: "PostToolUse", tool_name: "Bash", ...payload }), encoding: "utf8" });
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

test("the hook replaces a green run's output with the Bash output shape, saves the full log, and records the saving", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-sq-"));
  const out = hook(root, { tool_input: { command: "npm test" }, tool_response: { stdout: jestPass(), stderr: "", interrupted: false, isImage: false, noOutputExpected: false } });
  const u = out.hookSpecificOutput.updatedToolOutput;
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.deepEqual(Object.keys(u).sort(), ["interrupted", "isImage", "noOutputExpected", "stderr", "stdout"]);
  assert.match(u.stdout, /Tests:\s+200 passed/);
  const logs = readdirSync(join(root, ".snout/squeeze"));
  assert.equal(logs.length, 1);
  assert.match(readFileSync(join(root, ".snout/squeeze", logs[0]), "utf8"), /handles case 5\.5/, "the full output is kept on disk");
  const row = JSON.parse(readFileSync(join(root, ".snout/ledger.jsonl"), "utf8").trim().split("\n").pop());
  assert.equal(row.rule, "command-output");
  assert.ok(row.tokensAvoidedEst > 1000 && row.trimmed);
});


test("native Grep groups file paths and preserves every match, context row and output field", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-grep-sq-"));
  const files = ["src/long-path/components/first-module.ts", "src/long-path/components/second-module.ts"];
  const original = files.map((file) => [
    ...Array.from({ length: 50 }, (_, i) => file + ":" + (2 * i + 1) + ":needle " + i),
    file + "-101-  context with trailing spaces  ",
  ].join("\n")).join("\n--\n") + "\n";
  const response = { mode: "content", filenames: files, numFiles: 2, numLines: 102, totalLines: 102, content: original };
  const input = { tool_name: "Grep", tool_input: { output_mode: "content", pattern: "needle", "-n": true }, tool_response: response };
  const output = hook(root, input)?.hookSpecificOutput?.updatedToolOutput;
  assert.ok(output);
  assert.deepEqual({ ...output, content: original }, response);
  const [heading, ...rows] = output.content.split("\n");
  assert.match(heading, /Snout grouped Grep/);
  let file = "";
  const decoded = [];
  for (const row of rows) {
    if (row.startsWith("File ")) {
      file = row.slice(5);
    } else {
      decoded.push(/^[:-]\d+[:-]/.test(row) ? file + row : row);
    }
  }
  assert.equal(decoded.join("\n"), original);
  assert.ok(Buffer.byteLength(output.content) <= Buffer.byteLength(original) * 0.7);
  assert.equal(hook(root, input, "observe"), null);
  assert.equal(hook(root, { ...input, tool_response: { ...response, mode: "count" } }), null);
  assert.equal(hook(root, { ...input, tool_response: { ...response, isError: true } }), null);
  assert.equal(hook(root, { ...input, tool_response: { ...response, content: original + "Unknown status" } }), null);
  // Multiple plausible file/line boundaries. Leave the original intact instead of inventing a path.
  for (const row of ["src/a.ts-41-10-20 items", "src/pkg-12-beta.ts-41-context"]) {
    assert.equal(hook(root, { ...input, tool_response: { ...response, content: original + row } }), null);
  }
  assert.equal(hook(root, { ...input, tool_response: { ...response, content: original.repeat(10) } }), null);
});

test("observe mode, other commands and interrupted runs pass through untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-sq-"));
  const resp = { stdout: jestPass(), stderr: "", interrupted: false, isImage: false };
  assert.equal(hook(root, { tool_input: { command: "npm test" }, tool_response: resp }, "observe"), null);
  assert.equal(hook(root, { tool_input: { command: "git log" }, tool_response: resp }), null);
  assert.equal(hook(root, { tool_input: { command: "npm test" }, tool_response: { ...resp, interrupted: true } }), null);
});

test("output Claude Code saved to a file passes through untouched, though the hook sees only its first 30,000 characters", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-sq-"));
  const cut = jestPass().repeat(4).slice(0, 29_998);
  const resp = { stdout: cut, stderr: "", interrupted: false, isImage: false, noOutputExpected: false };
  assert.ok(hook(root, { tool_input: { command: "npm test" }, tool_response: resp }), "the same text is squeezed when it is the whole output");
  const logs = () => readdirSync(join(root, ".snout/squeeze")).length;
  const before = logs();
  const saved = { ...resp, persistedOutputPath: join(root, "b9rx55phz.txt"), persistedOutputSize: 374_994 };
  assert.equal(hook(root, { tool_input: { command: "npm test" }, tool_response: saved }), null);
  assert.equal(logs(), before, "no squeeze log for the saved output");
});

test("Python's other test runners are recognised", () => {
  for (const c of ["python tests/runtests.py admin_views", "python3 -m unittest discover -v", "python manage.py test shop", "cd repo && python3 tests/runtests.py -v 2 forms"]) assert.equal(kindOf(c), "test", c);
  for (const c of ["python script.py", "python -c 'print(1)'", "python3 manage.py migrate"]) assert.equal(kindOf(c), null, c);
});

test("a verbose Django run drops its passing lines but keeps every file-and-line location", () => {
  const out = [
    "Testing against Django installed in '/testbed/django'",
    ...Array.from({ length: 150 }, (_, i) => `test_case_${i} (forms_tests.tests.test_forms.FormsTestCase.test_case_${i}) ... ok`),
    "test_skipped (forms_tests.tests.test_forms.FormsTestCase.test_skipped) ... skipped 'requires PIL'",
    "/testbed/django/forms/fields.py:412: RemovedInDjango60Warning: the default scheme will change",
    '  File "/testbed/django/forms/boundfield.py", line 88, in as_widget',
    ...Array.from({ length: 40 }, (_, i) => `test_more_${i} (forms_tests.tests.test_widgets.WidgetTests.test_more_${i}) ... ok`),
    "", "----------------------------------------------------------------------", "Ran 192 tests in 2.418s", "", "OK (skipped=1)",
  ].join("\n");
  const s = squeeze("test", out, "x.log");
  assert.ok(s);
  assert.doesNotMatch(s.text, /test_case_77 /);
  assert.match(s.text, /fields\.py:412/);
  assert.match(s.text, /File "\/testbed\/django\/forms\/boundfield\.py", line 88/);
  assert.match(s.text, /Ran 192 tests/);
  assert.match(s.text, /OK \(skipped=1\)/);
});

test("noisy Node project check/verify scripts are recognised and squeezed while generic node -e scripts stay untouched", () => {
  assert.ok(SQUEEZE_IFS.includes("node *"), "SQUEEZE_IFS must hook node * commands");
  assert.equal(kindOf("node scripts/run-checks.mjs"), "test");
  assert.equal(kindOf("node scripts/verify-audit.mjs"), "test");
  assert.equal(kindOf("node scripts/run-tests.js"), "test");
  assert.equal(kindOf("node -e 'console.log(1)'"), null);
  assert.equal(kindOf("node server.js"), null);

  const noisy = [
    ...Array.from({ length: 300 }, (_, i) => `[trace ${String(i + 1).padStart(3, "0")}] depot=depot-1 sku=SKU-0001 delta=15 status=VERIFIED_OK`),
    "ALL CHECKS PASSED (3/3)",
  ].join("\n");
  const s = squeeze("test", noisy, ".snout/squeeze/node.log");
  assert.ok(s, "noisy node check runner output should be squeezed");
  assert.match(s.text, /ALL CHECKS PASSED/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.25);
});

test("smart git diff keeps 100% of source hunks intact, collapses only lockfile/generated sections, and passes pure source diffs through untouched", () => {
  const srcHunk = [
    "diff --git a/src/billing.ts b/src/billing.ts",
    "index 1111111..2222222 100644",
    "--- a/src/billing.ts",
    "+++ b/src/billing.ts",
    "@@ -10,4 +10,5 @@ export function calcTotal(cents: number) {",
    "-  return cents;",
    "+  return Math.max(25, cents);",
    " }",
  ].join("\n");
  const lockHunk = [
    "diff --git a/package-lock.json b/package-lock.json",
    "index 3333333..4444444 100644",
    "--- a/package-lock.json",
    "+++ b/package-lock.json",
    "@@ -1,4 +1,220 @@",
    ...Array.from({ length: 180 }, (_, i) => `+    "node_modules/pkg-${i}": { "version": "1.0.${i}", "integrity": "sha512-abcdef${i}" },`),
  ].join("\n");
  const mixed = `${srcHunk}\n${lockHunk}\n`;
  const s = squeeze("git-diff", mixed, ".snout/squeeze/diff.log");
  assert.ok(s, "mixed source + lockfile diff must be squeezed");
  assert.match(s.text, /\+  return Math\.max\(25, cents\);/, "source hunk must remain 100% verbatim");
  assert.match(s.text, /diff --git a\/package-lock\.json b\/package-lock\.json  \[collapsed by Snout: \+180 \/ -0 lines \(lockfile\)\]/);
  assert.doesNotMatch(s.text, /node_modules\/pkg-99/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.2);

  // Pure source diff (even >4 KB) passes through completely untouched so review never triggers reruns.
  const pureSource = Array.from({ length: 20 }, (_, i) => srcHunk.replaceAll("billing.ts", `mod${i}.ts`)).join("\n");
  assert.equal(squeeze("git-diff", pureSource, ".snout/squeeze/src.log"), null);
});

test("git status groups massive untracked lists by folder while preserving tracked changes", () => {
  const status = [
    "## main...origin/main",
    " M src/billing.ts",
    "A  src/export.ts",
    ...Array.from({ length: 90 }, (_, i) => `?? generated/reports/day-${String(i).padStart(3, "0")}.json`),
    ...Array.from({ length: 40 }, (_, i) => `?? tmp/cache/item-${i}.tmp`),
  ].join("\n");
  const s = squeeze("git-status", status, ".snout/squeeze/status.log");
  assert.ok(s);
  assert.match(s.text, / M src\/billing\.ts/);
  assert.match(s.text, /A  src\/export\.ts/);
  assert.match(s.text, /generated\/reports\/\s+\(/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.35);
});

test("git log keeps newest 6 commits full and compacts older verbose commit blocks to one line each", () => {
  const commits = Array.from({ length: 24 }, (_, i) => [
    `commit ${String(i + 1).padStart(8, "a")}1234567890abcdef1234567890abcdef`,
    "Author: Dev User <dev@example.com>",
    `Date:   Mon Dec ${String((i % 20) + 1).padStart(2, "0")} 10:00:00 2026 -0600`,
    "",
    `    feat: update module ${i + 1}`,
    "",
    `    Long body line 1 explaining background details for commit ${i + 1}.`,
    `    Long body line 2 explaining migration notes for commit ${i + 1}.`,
    `    Long body line 3 explaining verification steps for commit ${i + 1}.`,
    "",
  ].join("\n")).join("\n");
  const s = squeeze("git-log", commits, ".snout/squeeze/log.log");
  assert.ok(s);
  assert.match(s.text, /Long body line 1 explaining background details for commit 1\./, "newest commits stay full");
  assert.match(s.text, /feat: update module 20/, "older commit subject survives");
  assert.doesNotMatch(s.text, /Long body line 3 explaining verification steps for commit 20\./, "older commit body compacted");
  assert.ok(s.afterBytes < s.beforeBytes * 0.55);
});

test("lint squeezer preserves 100% of hard errors and groups repeated non-adjacent warnings by rule", () => {
  const lintOut = [
    "/repo/src/app.ts",
    "  14:7  error  Type 'string' is not assignable to type 'number'  @typescript-eslint/no-unsafe-assignment",
    ...Array.from({ length: 45 }, (_, i) => [
      `  ${20 + i}:3  warning  'tmp${i}' is assigned a value but never used  @typescript-eslint/no-unused-vars`,
      `  ${20 + i}:9  warning  Unexpected console statement  no-console`,
    ]).flat(),
    "  99:2  error  Missing return statement in billing.ts  consistent-return",
    "",
    "✖ 92 problems (2 errors, 90 warnings)",
  ].join("\n");
  const s = squeeze("lint", lintOut, ".snout/squeeze/lint.log");
  assert.ok(s);
  assert.match(s.text, /14:7  error  Type 'string' is not assignable/);
  assert.match(s.text, /99:2  error  Missing return statement in billing\.ts/);
  assert.match(s.text, /warning:@typescript-eslint\/no-unused-vars: \+43 more \(45 total/);
  assert.match(s.text, /warning:no-console: \+43 more \(45 total/);
  assert.match(s.text, /92 problems \(2 errors, 90 warnings\)/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.25);
});

test("logs squeezer collapses interleaved healthchecks with varying timestamps and UUIDs while keeping errors and stack traces", () => {
  const logs = [
    "2026-12-09T10:00:00.001Z INFO server listening on 127.0.0.1:8080",
    ...Array.from({ length: 80 }, (_, i) => [
      `2026-12-09T10:01:${String(i % 60).padStart(2, "0")}.${String(i * 11 % 1000).padStart(3, "0")}Z INFO GET /healthz 200 1.${i % 9}ms req=123e4567-e89b-12d3-a456-${String(i).padStart(12, "0")} ip=10.0.0.${(i % 200) + 1}`,
      `2026-12-09T10:01:${String(i % 60).padStart(2, "0")}.${String(i * 13 % 1000).padStart(3, "0")}Z INFO worker heartbeat queue_depth=${i % 5} latency=${10 + (i % 40)}ms`,
    ]).flat(),
    "2026-12-09T10:05:12.400Z ERROR PaymentError: gateway timeout for order 9921",
    "    at chargeCard (src/payments/gateway.ts:84:15)",
    "2026-12-09T10:05:13.000Z INFO request finished status=504",
  ].join("\n");
  const s = squeeze("logs", logs, ".snout/squeeze/docker.log");
  assert.ok(s);
  assert.match(s.text, /PaymentError: gateway timeout for order 9921/);
  assert.match(s.text, /at chargeCard \(src\/payments\/gateway\.ts:84:15\)/);
  assert.match(s.text, /Collapsed log patterns/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.2);
});

test("build squeezer folds interleaved deprecation warnings while keeping all hard TS errors intact", () => {
  const buildOut = [
    "> app@1.0.0 build",
    "> vite build",
    "src/core.ts(12,5): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    ...Array.from({ length: 60 }, (_, i) => [
      `warning: Sass legacy JS API is deprecated in chunk-${i}.scss (${12 + i}ms)`,
      `warning: Circular dependency detected in module-${i} -> module-${i + 1}`,
    ]).flat(),
    "src/api.ts(88,10): error TS2322: Type 'undefined' is not assignable to type 'string'.",
    "Build failed with 2 errors.",
  ].join("\n");
  const s = squeeze("build", buildOut, ".snout/squeeze/build.log");
  assert.ok(s);
  assert.match(s.text, /error TS2345/);
  assert.match(s.text, /error TS2322/);
  assert.match(s.text, /collapsed repeated patterns:/);
  assert.ok(s.afterBytes < s.beforeBytes * 0.35);
});

test("SQUEEZE_IFS matches bare test/build/lint commands and PowerShell recursive commands; ensureDir excludes .snout locally", async () => {
  for (const pat of ["pytest*", "vitest*", "jest*", "tsc*", "make*", "Select-String *", "sls *", "Get-ChildItem *", "gci *"]) {
    assert.ok(SQUEEZE_IFS.includes(pat), `expected SQUEEZE_IFS to include ${pat}`);
  }
  const { ensureDir } = await import("../dist/lib.mjs");
  const root = mkdtempSync(join(tmpdir(), "snout-exclude-"));
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(join(root, ".git", "info", "exclude"), "# git default\n");
  ensureDir(join(root, ".snout"));
  ensureDir(join(root, ".snout"));
  const text = readFileSync(join(root, ".git", "info", "exclude"), "utf8");
  assert.equal(text.match(/^\.snout\/$/gm)?.length, 1, ".snout/ must be added once to .git/info/exclude");
});

test("already self-bounded commands piped to head, tail, wc, or Select-Object pass through untouched", () => {
  for (const c of [
    "python -m pytest -q tests/test_ext_autodoc_configs.py 2>&1 | grep -E '^E ' | head -60",
    "pytest -v | tail -30",
    "pytest -v | tail -n 50",
    "git diff | head",
    "rg pattern src/ | wc -l",
    "Select-String -Path src\\*.ts foo | Select-Object -First 40",
    "python -m pytest -q a.py | head -60\necho ---- BASELINE; git stash; python -m pytest -q a.py | head -60",
  ]) {
    assert.equal(kindOf(c), null, `expected self-bounded command to pass through: ${c}`);
  }
  // Unbounded `tail -n +2`, huge head caps (>200), or mixed unbounded segments are still squeezed.
  assert.equal(kindOf("pytest -v | tail -n +2"), "test");
  assert.equal(kindOf("pytest -v | head -500"), "test");
  assert.equal(kindOf("git status | head -10; pytest -v"), "test");
  assert.equal(kindOf("pytest -v | grep -E 'FAIL'"), "test");
});
