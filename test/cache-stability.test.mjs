// Prompt-cache prefix stability & session dedupe regression tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadLatestHandoff,
  renderContextPacket,
  renderHandoff,
  targetHandoff,
  writeHandoff,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

test("resuming in plain English retains only the checkpoint actually shown, never overrides a new task", t => {
  for (const [prompt, inherit] of [
    ["Pick up where the earlier session left off.", true],
    ["Please resume where we left off!", true],
    ["Pick up where we left off. Change units to grams.", false],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "snout-resume-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = join(root, ".snout");
    mkdirSync(store);
    writeFileSync(join(store, "config.json"), JSON.stringify({mode:"observe", memoryNotes:false, memoryHint:false}));
    writeFileSync(join(root, "weight.ts"), "export const amount = 1;\n");
    const previous = writeHandoff(root, store, {
      objective: "Fix parcel totals. The prior session deferred rounding.",
      sourceHarness: "antigravity", decisions: ["Keep ounces."], changedFiles: ["weight.ts"],
    }, {sessionId: "sender"});
    const invoke = (event, data) => {
      const env = { ...process.env, SNOUT_CONFIG_DIR: join(root, "cfg"), SNOUT_IMPORT: "off" };
      delete env.SNOUT_DIR;
      delete env.CLAUDE_PROJECT_DIR;
      const r = spawnSync(process.execPath, [CLI, "hook", "codex", event], {
        cwd: root, env, encoding: "utf8", timeout: 15000, windowsHide: true,
        input: JSON.stringify({cwd:root, session_id:"receiver", hook_event_name:event, ...data}),
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    assert.ok(invoke("UserPromptSubmit", {prompt}).includes(previous.id));
    writeHandoff(root, store, {objective:"Different task.", sourceHarness:"claude", decisions:["Use pounds."]});
    const tape = join(root, "turn.jsonl");
    const rows = [
      {type:"session_meta",payload:{id:"receiver",cwd:root}},
      {type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:prompt}]}},
      {type:"response_item",payload:{type:"custom_tool_call",call_id:"p",name:"apply_patch",
        input:"*** Begin Patch\n*** Update File: weight.ts\n@@\n+export const amount = 2;\n*** End Patch"}},
      {type:"response_item",payload:{type:"custom_tool_call_output",call_id:"p",output:"Success"}},
    ];
    writeFileSync(tape, rows.map(row=>JSON.stringify({...row,timestamp:new Date().toISOString()})).join("\n")+"\n");
    invoke("Stop", {transcript_path:tape});
    const saved = loadLatestHandoff(root, store).packet;
    assert.equal(saved.sourceHarness, "codex");
    assert.equal(saved.nextPointers.includes(previous.id), inherit);
    assert.equal(saved.objective.includes("deferred rounding"), inherit);
    assert.equal(saved.decisions.some(d=>d.text==="Keep ounces."), inherit);
    assert.doesNotMatch(JSON.stringify(saved), /Use pounds/);
    if (!inherit) assert.match(saved.objective, /Change units to grams/);
  }
});

test("a moved policy appends live drift without changing stored evidence or selecting a namesake", t => {
  const root = mkdtempSync(join(tmpdir(), "snout-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, ".snout");
  const pkg = "packages/dispatch";
  const policy = pkg + "/settings.json";
  for (const path of [store, join(root, pkg, "config"), join(root, "packages/billing")]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(root, policy), '{"revision":"R10"}');
  writeFileSync(join(root, "packages/billing/settings.json"), '{"revision":"R11"}');
  const saved = writeHandoff(root, store, {
    objective: "Update dispatch limits. The prior session deferred insurance.",
    sourceHarness: "codex", changedFiles: [policy],
    decisions: [{text: "Decision: Keep integer grams.", files: [policy]}],
    testStatus: {command: "node --test packages/dispatch/test.cjs", result: "1 failed", passed: false},
  });
  const recover = () => {
    const loaded = loadLatestHandoff(root, store, {id: saved.id});
    assert.ok(loaded);
    return targetHandoff("codex", loaded, root, undefined, store, 600);
  };
  const before = recover();
  assert.equal(recover().prompt, before.prompt);
  renameSync(join(root, policy), join(root, pkg, "config/active.json"));
  const moved = recover();
  assert.equal(moved.packet.id, saved.id);
  assert.deepEqual(moved.packet.changedFiles, before.packet.changedFiles);
  assert.ok(moved.prompt.startsWith(before.prompt + "\n- Drift warning:"));
  assert.match(moved.prompt, /dispatch\/settings\.json \[missing since handoff\]/);
  assert.match(moved.prompt, /related file drifted/);
  assert.doesNotMatch(moved.prompt, /billing|active\.json/);
  for (const fact of ["integer grams", "deferred insurance", "Last test run (FAIL)", "Verify live files"]) {
    assert.ok(moved.prompt.includes(fact), fact);
  }
  assert.ok(moved.tokensEst <= 600);
});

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
