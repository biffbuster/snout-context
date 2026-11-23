/**
 * How a real repository's tasks are set up and graded, by test runner, so the real-repo harness
 * (bench/realrepo.mjs) works on any repository a tasks file describes:
 *
 *   go      `go test -json` over the task's packages (task.pkgs); tests keyed "<package>.<Test>"
 *   vitest  `pnpm exec vitest run` over the task's spec files (task.specFiles), dependencies
 *           installed with pnpm in each issue's folder; tests keyed "<file>::<full name>"
 *   pytest  `python -m pytest -rA` over the task's test files (task.testFiles), in one virtual
 *           environment per run when the tasks file lists packages to install (spec.pip);
 *           tests keyed by pytest's node id "<file>::<name>"
 *
 * A tasks file names its runner ("runner"); without one, Go tasks (task.pkgs) and vitest tasks
 * (task.specFiles) are recognised by their fields. Optional per repository: spec.build (pnpm
 * arguments for a build the tests import, run after install and before grading), spec.pythonPath
 * (a folder put on PYTHONPATH, relative to each issue's folder, such as "src"), spec.testHint (the
 * sentence telling the agent how to run tests, in place of the runner's own).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const WIN = process.platform === "win32";
// corepack's pnpm shim, where the memory study keeps it.
const BIN_DIR = join(homedir(), ".snout-bench", "bin");
const sh = (cmd, a, opts = {}) => spawnSync(cmd, a, { encoding: "utf8", maxBuffer: 512 << 20, timeout: 1_800_000, shell: WIN && cmd === "pnpm", ...opts });
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout || String(r.error ?? "")).slice(-400)}`); return r; };
const withPath = (dir, env = process.env) => ({ ...env, PATH: `${dir}${delimiter}${env.PATH ?? env.Path ?? ""}` });

const go = {
  name: "go",
  isTest: (f) => f.endsWith("_test.go") || f.includes("/testdata/"),
  hint: "Go is installed: run tests with `go test`",
  tools: ["Bash(go:*)", "Bash(gofmt:*)"],
  env: () => ({ GOTOOLCHAIN: "local" }),
  prepareRun() {},
  prepare() {},
  beforeGrade: () => null,
  test(dir, task) {
    const r = sh("go", ["test", "-count=1", "-json", ...task.pkgs], { cwd: dir, timeout: 1_200_000, env: { ...process.env, GOTOOLCHAIN: "local" } });
    const res = {};
    for (const l of (r.stdout || "").split("\n")) {
      try { const e = JSON.parse(l); if (e.Test && ["pass", "fail", "skip"].includes(e.Action)) res[`${e.Package}.${e.Test}`] = e.Action; } catch { /* not a test event */ }
    }
    return { res, built: !/\[build failed\]|\[setup failed\]/.test(r.stdout || "") };
  },
};

const vitest = {
  name: "vitest",
  isTest: (f) => /(^|\/)__tests__\/|\.(spec|test)\.[cm]?[jt]sx?$/.test(f),
  hint: "Dependencies are installed in every folder: run tests with `pnpm exec vitest run <spec file>`",
  tools: ["Bash(pnpm:*)", "Bash(npx:*)", "Bash(node:*)"],
  env: () => ({ PATH: withPath(BIN_DIR).PATH }),
  prepareRun() {},
  prepare(dir, spec) {
    // The repository's postinstall would install git hooks into the folder's repository.
    must(sh("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: dir, env: { ...withPath(BIN_DIR), CI: "1", SKIP_INSTALL_SIMPLE_GIT_HOOKS: "1", SKIP_SIMPLE_GIT_HOOKS: "1" } }), "pnpm install");
    if (spec.build) must(sh("pnpm", spec.build, { cwd: dir, env: withPath(BIN_DIR) }), "build");
  },
  beforeGrade(dir, spec) {
    if (!spec.build) return null;
    return sh("pnpm", spec.build, { cwd: dir, env: withPath(BIN_DIR) }).status === 0 ? null : "does not build with the agent's change";
  },
  test(dir, task) {
    const out = `${dir}.grade.json`;
    rmSync(out, { force: true });
    sh("pnpm", ["exec", "vitest", "run", ...task.specFiles, "--reporter=json", `--outputFile=${out}`, "--coverage.enabled=false"], { cwd: dir, env: { ...withPath(BIN_DIR), CI: "1" } });
    if (!existsSync(out)) return { res: {}, built: false };
    const res = {};
    const root = `${dir.replace(/\\/g, "/")}/`;
    for (const f of JSON.parse(readFileSync(out, "utf8")).testResults) {
      const rel = f.name.replace(/\\/g, "/").replace(root, "");
      for (const a of f.assertionResults) res[`${rel}::${a.fullName}`] = a.status === "passed" ? "pass" : a.status === "failed" ? "fail" : "skip";
    }
    rmSync(out, { force: true });
    return { res, built: true };
  },
};

/** The run's virtual environment (spec.pip), or none: then the system Python and its packages. */
const venvBin = (runDir) => join(runDir, ".venv", WIN ? "Scripts" : "bin");
const pytest = {
  name: "pytest",
  isTest: (f) => /(^|\/)(tests?\/|test_[^/]*\.py$|[^/]*_test\.py$|conftest\.py$)/.test(f),
  hint: "Python and the test dependencies are installed: run tests with `python -m pytest <test file>`",
  tools: ["Bash(python:*)", "Bash(python3:*)", "Bash(pytest:*)"],
  env: (runDir, spec) => ({
    ...(existsSync(venvBin(runDir)) ? { PATH: withPath(venvBin(runDir)).PATH, VIRTUAL_ENV: join(runDir, ".venv") } : {}),
    ...(spec.pythonPath ? { PYTHONPATH: spec.pythonPath } : {}),
    PYTHONDONTWRITEBYTECODE: "1",
  }),
  prepareRun(runDir, spec) {
    if (!spec.pip?.length) return;
    must(sh("python", ["-m", "venv", join(runDir, ".venv")]), "python -m venv");
    must(sh(join(venvBin(runDir), "python"), ["-m", "pip", "install", "-q", ...spec.pip]), "pip install");
  },
  prepare() {},
  beforeGrade: () => null,
  test(dir, task, runDir, spec) {
    const env = { ...process.env, ...pytest.env(runDir, spec) };
    const r = sh("python", ["-m", "pytest", "-rA", "--tb=no", "-p", "no:cacheprovider", ...task.testFiles], { cwd: dir, env, timeout: 1_200_000 });
    const res = {};
    // The short summary (-rA): "PASSED tests/test_x.py::test_y", "FAILED tests/test_x.py::test_z - reason".
    for (const m of (r.stdout || "").matchAll(/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS) (.+?)(?: - .*)?$/gm)) {
      res[m[2]] = m[1] === "PASSED" || m[1] === "XPASS" ? "pass" : m[1] === "SKIPPED" || m[1] === "XFAIL" ? "skip" : "fail";
    }
    // Exit 2 to 4: interrupted, internal error or bad usage, so nothing it reports can be trusted (1 is "tests failed").
    return { res, built: ![2, 3, 4].includes(r.status) };
  },
};

export const RUNNERS = { go, vitest, pytest };

/** The tasks file's runner, by name or recognised from its tasks' fields. */
export function runnerOf(spec) {
  // Tasks not validated on this machine are never run, and have no tests listed.
  const tasks = spec.tasks.filter((t) => t.validated !== false);
  const name = spec.runner ?? (spec.go || tasks.every((t) => t.pkgs) ? "go" : tasks.every((t) => t.specFiles) ? "vitest" : null);
  if (!RUNNERS[name]) throw new Error(`the tasks file needs "runner": one of ${Object.keys(RUNNERS).join(", ")}`);
  return RUNNERS[name];
}
