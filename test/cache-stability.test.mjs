// Prompt-cache prefix stability & session dedupe regression tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadLatestHandoff,
  renderContextPacket,
  renderHandoff,
  writeHandoff,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

test("renderHandoff keeps immutable prefix byte-identical when files drift on disk", () => {
  const root = mkdtempSync(join(tmpdir(), "snout-cache-ho-"));
  const snoutDir = join(root, ".snout");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(snoutDir, { recursive: true });
  try {
    writeFileSync(join(root, "src/pay.ts"), "export const FEE = 100;\n");
    const pkt = writeHandoff(root, snoutDir, {
      objective: "Update checkout fee calculation without changing PayConfig",
      sourceHarness: "antigravity",
      sourceModel: "gemini-4-neon",
      branch: "feat/pay",
      hardConstraints: ["Preserve PayConfig interface", "Keep all arithmetic in integer cents"],
      changedFiles: ["src/pay.ts"],
      openTasks: ["Add refund rounding test"],
      decisions: [{ text: "Use FEE constant directly", files: ["src/pay.ts"] }],
      triedAndFailed: ["Float dollars caused 1-cent mismatch"],
    });

    const before = loadLatestHandoff(root, snoutDir, { id: pkt.id });
    const mdBefore = renderHandoff(before.packet, before.drift);
    const asPrompt = renderHandoff(before.packet, before.drift, 1550, { dirty: new Set() });
    assert.match(asPrompt, /Verify the named live files and proceed if the decision and next step are clear\. Open the memory skill or prior session only for a missing detail/);
    assert.doesNotMatch(mdBefore, /Open the memory skill/);

    // Mutate file on disk -> live drift happens
    writeFileSync(join(root, "src/pay.ts"), "export const FEE = 250;\n");
    const after = loadLatestHandoff(root, snoutDir, { id: pkt.id });
    const mdAfter = renderHandoff(after.packet, after.drift);

    // Everything up through `- Decisions:` must remain byte-for-byte identical for KV/prompt-cache reuse!
    const splitMarker = "\n- Decisions:";
    const prefixBefore = mdBefore.slice(0, mdBefore.indexOf(splitMarker));
    const prefixAfter = mdAfter.slice(0, mdAfter.indexOf(splitMarker));
    assert.ok(prefixBefore.length > 200, "immutable prefix carries objective, constraints, negative knowledge, and open tasks");
    assert.equal(prefixAfter, prefixBefore, "file drift must NOT mutate the cached prefix");
    assert.match(mdAfter, /Drift warning:.*1 file drifted since handoff/);
    assert.ok(mdAfter.indexOf("Drift warning:") > mdAfter.indexOf("Tried and failed"), "volatile drift warning appears at the tail");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renderContextPacket keeps a static prefix when lower-ranked tail items change", () => {
  const item1 = {
    id: "sym:src/a.ts:1-5",
    kind: "symbol",
    title: "function alpha",
    snippet: "1: export function alpha() { return 1; }",
    files: ["src/a.ts"],
    citation: "src/a.ts:1-5",
    exact: true,
    reliability: 1,
    freshness: 1,
    omissionRisk: 0.8,
    relevance: 1,
    evoi: 0.9,
    tokensEst: 25,
  };
  const item2 = { ...item1, id: "sym:src/b.ts:1-5", title: "function beta", citation: "src/b.ts:1-5", tokensEst: 30 };

  const one = renderContextPacket({ stage: "locate", abstained: false, reason: "admitted", items: [item1], dropped: [], tokensEst: 25 });
  const two = renderContextPacket({ stage: "locate", abstained: false, reason: "admitted", items: [item1, item2], dropped: [], tokensEst: 55 });

  const onePrefix = one.slice(0, one.indexOf("\n<!-- snout:"));
  assert.ok(two.startsWith(onePrefix), "adding a tail item must keep the entire preceding rendered prefix byte-identical");
});
