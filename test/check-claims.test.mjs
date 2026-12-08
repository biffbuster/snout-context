import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("scripts/check-claims.mjs");

function makeFixture(dir) {
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "bench/ab-results"), { recursive: true });
  const bundleBody = "// test bundle\n";
  const bundleSha256 = createHash("sha256").update(bundleBody).digest("hex");
  const receiptName = "fresh-install-1700000000000.json";
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "usesnout", version: "0.7.0" }));
  writeFileSync(join(dir, "dist/snout.mjs"), bundleBody);
  writeFileSync(join(dir, "docs/claims.md"), `Verified in \`bench/ab-results/${receiptName}\`.\n`);
  writeFileSync(
    join(dir, "bench/ab-results", receiptName),
    JSON.stringify({ snoutVersion: "0.7.0", commit: "abc1234", dirty: false, bundleSha256, measuredAt: "2026-12-08T00:00:00Z" }),
  );
  return receiptName;
}

test("check-claims rejects cited receipts that exist locally but are untracked/ignored in git", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-claims-git-"));
  try {
    const receiptName = makeFixture(dir);
    writeFileSync(join(dir, ".gitignore"), "bench/ab-results/*\n");
    const init = spawnSync("git", ["init"], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(init.status, 0, init.stderr);

    // File exists on disk, but is ignored/untracked: check-claims must fail BEFORE push.
    const before = spawnSync(process.execPath, [SCRIPT, "--strict"], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(before.status, 1, `expected failure when receipt is untracked; got stdout:\n${before.stdout}`);
    assert.match(before.stdout, /untracked/);
    assert.match(before.stdout, /git add -f bench\/ab-results\/fresh-install-1700000000000\.json/);

    // Once force-staged in git, check-claims --strict passes cleanly.
    const add = spawnSync("git", ["add", "-f", `bench/ab-results/${receiptName}`], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(add.status, 0, add.stderr);
    const after = spawnSync(process.execPath, [SCRIPT, "--strict"], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(after.status, 0, `expected pass once tracked; got stdout:\n${after.stdout}\nstderr:\n${after.stderr}`);
    assert.match(after.stdout, /current\s+fresh-install-1700000000000\.json/);
    assert.match(after.stdout, /0 untracked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-claims still works outside a git working tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "snout-claims-nogit-"));
  try {
    makeFixture(dir);
    const res = spawnSync(process.execPath, [SCRIPT, "--strict"], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `expected pass outside git repo; got stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /current\s+fresh-install-1700000000000\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
