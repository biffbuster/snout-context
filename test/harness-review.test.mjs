import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS, observeEdits, testRun } from "../dist/lib.mjs";

const cmd = (command, aggregated_output, exit_code = 0) => ({ command, exit_code, aggregated_output });

test("testRun parses node --test, strips ANSI, unwraps shells, and fails closed on incomplete output", () => {
  const ansi = "\x1b[34mℹ tests 4\x1b[0m\n\x1b[32mℹ pass 4\x1b[0m\n\x1b[31mℹ fail 0\x1b[0m\n";
  assert.deepEqual(
    testRun(cmd(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command 'node --test test/a.test.mjs'`, ansi, 0)),
    { command: "node --test test/a.test.mjs", exit: 0, failed: 0, passed: 4 },
  );
  assert.deepEqual(
    testRun(cmd(`/bin/bash -lc "node --test"`, "# tests 3\n# pass 2\n# fail 1\n", 1)),
    { command: "node --test", exit: 1, failed: 1, passed: 2 },
  );
  assert.deepEqual(
    testRun(cmd("node --test", "ℹ tests 3\nℹ pass 2\n", 0)),
    { command: "node --test", exit: 0, failed: 0, passed: 0 },
    "missing fail line must fail closed",
  );
  assert.equal(testRun(cmd("node --test -e console.log", ansi, 0)), undefined);
  assert.equal(testRun(cmd("node --test --eval=1", ansi, 0)), undefined);
});

test("testRun parses go test (packages, verbose, failures, panics, and no-tests fail-closed)", () => {
  const goPass = "ok  \tferrylog/internal/tickets\t0.412s\nok  \tferrylog/internal/fares\t(cached)\n?   \tferrylog/cmd\t[no test files]\n";
  assert.deepEqual(testRun(cmd("go test -race ./...", goPass, 0)), {
    command: "go test -race ./...", exit: 0, failed: 0, passed: 2,
  });

  const goVerbose = "\x1b[32m=== RUN   TestAlpha\x1b[0m\n--- PASS: TestAlpha (0.00s)\n=== RUN   TestBeta\n--- PASS: TestBeta (0.01s)\nPASS\nok  \tferrylog/internal/tickets\t0.021s\tcoverage: 88.2% of statements\n";
  assert.deepEqual(testRun(cmd("go test -v ./internal/tickets", goVerbose, 0)), {
    command: "go test -v ./internal/tickets", exit: 0, failed: 0, passed: 2,
  });

  const goFail = "--- FAIL: TestBook (0.00s)\n    book_test.go:12: seat taken twice\nFAIL\nFAIL\tferrylog/internal/tickets\t0.31s\nok  \tferrylog/internal/fares\t0.20s\nFAIL\n";
  assert.deepEqual(testRun(cmd("go test ./...", goFail, 1)), {
    command: "go test ./...", exit: 1, failed: 1, passed: 1,
  });

  const goBuild = "# ferrylog/internal/tickets\ninternal/tickets/book.go:7:2: undefined: seats\nFAIL\tferrylog/internal/tickets [build failed]\nFAIL\n";
  assert.deepEqual(testRun(cmd("go test ./...", goBuild, 1)), {
    command: "go test ./...", exit: 1, failed: 1, passed: 0,
  });

  const goPanic = "panic: runtime error: index out of range\n\ngoroutine 7 [running]:\nFAIL\tferrylog/internal/tickets\t0.05s\n";
  assert.deepEqual(testRun(cmd("go test ./...", goPanic, 2)), {
    command: "go test ./...", exit: 2, failed: 1, passed: 0,
  });

  assert.deepEqual(
    testRun(cmd("go test ./cmd", "?   \tferrylog/cmd\t[no test files]\n", 0)),
    { command: "go test ./cmd", exit: 0, failed: 0, passed: 0 },
    "no test files must fail closed",
  );
  assert.deepEqual(
    testRun(cmd("go test -run TestMissing ./internal/tickets", "testing: warning: no tests to run\nPASS\nok  \tferrylog/internal/tickets\t0.002s\n", 0)),
    { command: "go test -run TestMissing ./internal/tickets", exit: 0, failed: 0, passed: 0 },
    "no tests to run warning must fail closed",
  );
  assert.equal(testRun(cmd("go test -exec /bin/sh ./...", goPass, 0)), undefined);
  assert.equal(testRun(cmd("go test -json ./...", goPass, 0)), undefined);
});

test("testRun ignores empty and all-skipped Go packages without suppressing real passes", () => {
  const skipped = "=== RUN   TestA\n--- SKIP: TestA (0.00s)\nPASS\nok  \tapp/skipped\t0.2s\n";
  const filtered = "ok  \tapp/empty\t0.1s [no tests to run]\n";
  const cached = "ok  \tapp/cached\t(cached) [no tests to run]\n";
  const valid = "=== RUN   TestB\n--- PASS: TestB (0.00s)\nPASS\nok  \tapp/valid\t0.2s\n";
  for (const log of [filtered, cached, skipped]) {
    const command = log === skipped ? "go test -v ./..." : "go test -run TestMissing ./...";
    assert.deepEqual(testRun(cmd(command, log)), { command, exit: 0, failed: 0, passed: 0 });
  }
  assert.equal(testRun(cmd("go test -v ./...", skipped + valid + cached)).passed, 1);
  const warning = "testing: warning: no tests to run\nPASS\n";
  assert.equal(testRun(cmd("go test ./...", warning + filtered + "ok  \tapp/valid\t(cached)\n")).passed, 1);
});

test("testRun credits Vitest passes only when all files and tests are accounted for", () => {
  const run = (tests, files = "1 passed (1)") =>
    testRun(cmd("vitest run", " Test Files  " + files + "\n      Tests  " + tests + "\n")).passed;
  assert.equal(run("1 passed (8)"), 0);
  assert.equal(run("1 passed (1)", "1 passed (2)"), 0);
  assert.equal(run("1 passed | 7 skipped (8)"), 1);
  assert.equal(run("1 passed | 7 skipped (7)"), 0);
  assert.equal(run("1 passed | 6 skipped | 1 todo (8)", "1 passed | 1 skipped (2)"), 1);
  assert.equal(run("1 passed | 1 passed (2)"), 0);
});

test("testRun parses vitest run with ANSI stripping and fails closed on watch mode or partial output", () => {
  const passOut = "\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m5 passed\x1b[39m\x1b[22m \x1b[90m(5)\x1b[39m\n\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m46 passed\x1b[39m\x1b[22m \x1b[90m(46)\x1b[39m\n";
  for (const runner of ["vitest run", "npx vitest run", "pnpm exec vitest run src/a.test.ts", "pnpm vitest run", "yarn vitest run", "bunx vitest run"]) {
    assert.deepEqual(testRun(cmd(runner, passOut, 0)), { command: runner, exit: 0, failed: 0, passed: 46 }, runner);
  }

  const failOut = " Test Files  1 failed | 4 passed (5)\n      Tests  1 failed | 45 passed (46)\n";
  assert.deepEqual(testRun(cmd("npx vitest run", failOut, 1)), {
    command: "npx vitest run", exit: 1, failed: 1, passed: 45,
  });

  const loadFail = " Test Files  1 failed (1)\n      Tests  no tests\n     Errors  1 error\n";
  assert.deepEqual(testRun(cmd("vitest run", loadFail, 1)), {
    command: "vitest run", exit: 1, failed: 2, passed: 0,
  });

  assert.deepEqual(
    testRun(cmd("vitest run", " Tests  10 passed (10)\n", 0)),
    { command: "vitest run", exit: 0, failed: 0, passed: 0 },
    "missing Test Files header must fail closed",
  );
  assert.deepEqual(
    testRun(cmd("vitest run", " Test Files  1 skipped (1)\n      Tests  3 skipped (3)\n", 0)),
    { command: "vitest run", exit: 0, failed: 0, passed: 0 },
  );
  assert.equal(testRun(cmd("vitest", passOut, 0)), undefined, "watch mode without run is rejected");
  assert.equal(testRun(cmd("npx vitest", passOut, 0)), undefined);
});

test("testRun parses pytest and python -m pytest with ANSI stripping and fail-closed checks", () => {
  const quietPass = "............ [100%]\n\x1b[32m12 passed in 0.41s\x1b[0m\n";
  for (const runner of ["pytest -q", "python -m pytest -q tests/test_auth.py::test_refresh", "python3 -m pytest"]) {
    assert.deepEqual(testRun(cmd(runner, quietPass, 0)), { command: runner, exit: 0, failed: 0, passed: 12 }, runner);
  }

  const bannerPass = "=========== 7 passed, 1 skipped, 2 warnings in 65.12s (0:01:05) ===========\n";
  assert.deepEqual(testRun(cmd("pytest", bannerPass, 0)), {
    command: "pytest", exit: 0, failed: 0, passed: 7,
  });

  const failOut = "FAILED tests/test_a.py::test_x\n============ 1 failed, 11 passed, 1 error in 0.41s ============\n";
  assert.deepEqual(testRun(cmd("python -m pytest", failOut, 1)), {
    command: "python -m pytest", exit: 1, failed: 2, passed: 11,
  });

  const collectErr = "!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!\n1 error in 0.12s\n";
  assert.deepEqual(testRun(cmd("pytest", collectErr, 2)), {
    command: "pytest", exit: 2, failed: 1, passed: 0,
  });

  assert.deepEqual(
    testRun(cmd("pytest", "============ no tests ran in 0.01s ============\n", 5)),
    { command: "pytest", exit: 5, failed: 0, passed: 0 },
  );
  assert.deepEqual(
    testRun(cmd("pytest", "Agent says: 12 passed in 0.41s\n", 0)),
    { command: "pytest", exit: 0, failed: 0, passed: 0 },
    "prose line must not match anchored pytest summary",
  );
});

test("testRun parses cargo test across multiple test binaries and fails closed on compile errors or zero tests", () => {
  const multiBin = [
    "\x1b[1mrunning 18 tests\x1b[0m",
    "test result: \x1b[32mok\x1b[0m. 18 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.21s",
    "",
    "running 2 tests",
    "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.05s",
    "",
    "   Doc-tests mycrate",
    "running 0 tests",
    "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
  ].join("\n");
  assert.deepEqual(testRun(cmd("cargo test --lib foo::bar -- --nocapture", multiBin, 0)), {
    command: "cargo test --lib foo::bar -- --nocapture", exit: 0, failed: 0, passed: 20,
  });

  const failBin = "test result: ok. 5 passed; 0 failed; 0 ignored\ntest result: FAILED. 17 passed; 1 failed; 0 ignored\n";
  assert.deepEqual(testRun(cmd("cargo test", failBin, 101)), {
    command: "cargo test", exit: 101, failed: 1, passed: 22,
  });

  const compileErr = "error[E0425]: cannot find value `x` in this scope\nerror: could not compile `mycrate` (lib test)\n";
  assert.deepEqual(testRun(cmd("cargo test", compileErr, 101)), {
    command: "cargo test", exit: 101, failed: 1, passed: 0,
  });

  const zeroOnly = "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n";
  assert.deepEqual(testRun(cmd("cargo test", zeroOnly, 0)), {
    command: "cargo test", exit: 0, failed: 0, passed: 0,
  });
});

test("testRun rejects pipelines, command chains, redirects, echo, and prose", () => {
  const validPy = "12 passed in 0.41s\n";
  const rejected = [
    "go test ./... | cat",
    "pytest && echo done",
    "vitest run || true",
    "cargo test; echo ok",
    "pytest > results.txt",
    "go test ./... 2>&1",
    "pytest $(echo -q)",
    "pytest `echo -q`",
    'echo "12 passed in 0.41s"',
    'python -c "print(\'12 passed in 0.41s\')"',
    "pwsh -Command 'pytest && echo ok'",
    "/bin/sh -lc 'go test ./... | head -20'",
    "pytest\necho 12 passed in 0.41s",
    "All 12 tests passed in 0.41s",
  ];
  for (const command of rejected) {
    assert.equal(testRun(cmd(command, validPy, 0)), undefined, `must reject: ${command}`);
  }
});

test("observeEdits confirms verified multi-runner test runs for a live patch and fails closed on failures", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snout-review-runners-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 }));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true }).status, 0);
  assert.equal(spawnSync("git", ["config", "user.name", "Test"], { cwd: root, windowsHide: true }).status, 0);
  assert.equal(spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: root, windowsHide: true }).status, 0);
  writeFileSync(join(root, "app.go"), "package main\nfunc main() {}\n");
  assert.equal(spawnSync("git", ["add", "app.go"], { cwd: root, windowsHide: true }).status, 0);
  assert.equal(spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: root, windowsHide: true }).status, 0);

  const obsPass = observeEdits(root, DEFAULTS);
  writeFileSync(join(root, "app.go"), "package main\nfunc main() { println(1) }\n");
  obsPass.observe({ type: "file_change", status: "completed", changes: [{ path: join(root, "app.go") }] });
  obsPass.observe({
    type: "command_execution",
    command: "go test -v ./...",
    exit_code: 0,
    aggregated_output: "=== RUN   TestMain\n--- PASS: TestMain (0.00s)\nPASS\nok  \texample.com/app\t0.012s\n",
  });
  const receiptPass = obsPass.finish();
  assert.equal(receiptPass.state, "changed");
  assert.equal(receiptPass.check?.passed, 1);
  assert.equal(receiptPass.message, "1 tests passed at run time.");

  const obsFail = observeEdits(root, DEFAULTS, receiptPass.patch);
  writeFileSync(join(root, "app.go"), "package main\nfunc main() { println(2) }\n");
  obsFail.observe({ type: "file_change", status: "completed", changes: [{ path: join(root, "app.go") }] });
  obsFail.observe({
    type: "command_execution",
    command: "python -m pytest -q",
    exit_code: 1,
    aggregated_output: "1 failed, 4 passed in 0.20s\n",
  });
  const receiptFail = obsFail.finish();
  assert.equal(receiptFail.state, "failed");

  const obsPipe = observeEdits(root, DEFAULTS, receiptFail.patch);
  writeFileSync(join(root, "app.go"), "package main\nfunc main() { println(3) }\n");
  obsPipe.observe({ type: "file_change", status: "completed", changes: [{ path: join(root, "app.go") }] });
  obsPipe.observe({
    type: "command_execution",
    command: "pytest -q | cat",
    exit_code: 0,
    aggregated_output: "5 passed in 0.10s\n",
  });
  const receiptPipe = obsPipe.finish();
  assert.equal(receiptPipe.state, "changed");
  assert.equal(receiptPipe.check, undefined);
  assert.match(receiptPipe.message, /No passing test run confirmed/);
});
