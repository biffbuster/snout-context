import assert from "node:assert/strict";
import cp from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { checkHandoffDrift, loadLatestHandoff, writeHandoff } from "../dist/lib.mjs";

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, "snout-head-"));
  const overrides = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY"];
  const original = { ...process.env };
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const key of overrides) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    const actual = realpathSync(root);
    assert.match(relative(temp, actual), /^snout-head-[^/\\]+$/);
    rmSync(actual, { recursive: true, force: true });
  });
  for (const key of overrides) delete process.env[key];
  const calls = [];
  t.mock.method(cp, "execFileSync", (cmd, args) => {
    calls.push([cmd, args[0]]);
    return "a".repeat(40) + "\x1fHEAD\x1erefs/heads/from-git\n";
  });
  syncBuiltinESMExports();
  function put(path, value) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  }
  return { root, put, calls, overrides };
}

test("an archive skips Git while still checking file drift and noticing a newly added checkout", t => {
  const { root, put, calls } = fixture(t);
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, "HEAD"))) return t.skip("Temp directory is inside a possible checkout");
    if (dir === dirname(dir)) break;
  }
  const store = join(root, ".snout");
  put("task.py", "result = 1\n");
  const { id } = writeHandoff(root, store, { objective: "Resume", changedFiles: ["task.py"] });
  put("task.py", "result = 2\n");
  const { drift } = loadLatestHandoff(root, store, { id });
  assert.equal(drift.currentBranch, undefined);
  assert.deepEqual(drift.driftedFiles, [{ path: "task.py", reason: "modified" }]);
  put(".git/HEAD", "ref: refs/heads/main\n");
  put(".git/refs/heads/main", "b".repeat(40) + "\n");
  const ready = loadLatestHandoff(root, store, { id }).drift;
  assert.equal(ready.currentBranch, "main");
  assert.equal(ready.currentCommit, "b".repeat(12));
  assert.deepEqual(calls, []);
});

test("Git resolves overrides, ambiguous metadata, bare repositories and parent checkouts", t => {
  const { root, put, overrides, calls } = fixture(t);
  const packet = { changedFiles: [], decisions: [], branch: "old", baseCommit: "b".repeat(12) };
  function fallsBack(path) {
    const drift = checkHandoffDrift(path, packet);
    assert.deepEqual(calls.splice(0), [["git", "log"]]);
    assert.equal(drift.currentBranch, "from-git");
    assert.ok(drift.branchChanged && drift.commitChanged);
  }
  for (const key of overrides) {
    process.env[key] = root;
    fallsBack(root);
    delete process.env[key];
  }
  put("bare/HEAD", "ref: refs/heads/main\n");
  fallsBack(join(root, "bare"));
  put("linked/.git", "gitdir: ../worktrees/linked\n");
  fallsBack(join(root, "linked"));
  put("clone/.git/HEAD", "ref: refs/heads/main\n");
  put("clone/.git/packed-refs", "a".repeat(40) + " refs/heads/main\n");
  fallsBack(join(root, "clone"));
  mkdirSync(join(root, "clone", "nested"));
  fallsBack(join(root, "clone", "nested"));
  const stat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (path, ...args) => {
    if (path === join(root, ".git")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  fallsBack(root);
});
