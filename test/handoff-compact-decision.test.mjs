// Regression test: when a full Handoff v2 checkpoint contains a required decision,
// compact prompts (`snout handoff to` / UserPromptSubmit resume injection)
// must preserve that decision within the 450-token cap and keep cache prefixes stable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  handoffFromFacts,
  listHandoffs,
  loadLatestHandoff,
  renderHandoff,
  saveRepoProfile,
  sessionFacts,
  writeHandoff,
} from "../dist/lib.mjs";

const CLI = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));

test("latest selection and live drift share one checkout snapshot without hiding branch changes", t => {
  const root = mkdtempSync(join(tmpdir(), "snout-branch-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, ".snout");
  mkdirSync(store);
  const base = { sourceHarness: "codex", baseCommit: "a".repeat(12) };
  const first = writeHandoff(root, store, { ...base, branch: "billing", objective: "Fix pricing." });
  const other = writeHandoff(root, store, { ...base, branch: "main", objective: "Review notes." });
  const head = { branch: "billing", commit: "b".repeat(12) };
  const current = loadLatestHandoff(root, store, { head });
  assert.equal(current.packet.id, first.id);
  assert.equal(current.drift.currentBranch, "billing");
  assert.equal(current.drift.branchChanged, false);
  assert.equal(current.drift.commitChanged, true);
  const selected = loadLatestHandoff(root, store, { head, branch: "main" });
  assert.equal(selected.packet.id, other.id);
  assert.equal(selected.drift.branchChanged, true);
  assert.equal(selected.drift.currentCommit, head.commit);
  assert.equal(loadLatestHandoff(root, store, { head, select: p => p.id === other.id }).packet.id, other.id);
});

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "snout-compact-decision-"));
  const snoutDir = join(root, ".snout");
  const cfgDir = join(root, ".cfg");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(snoutDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 }));
  writeFileSync(join(root, "src", "export.py"), "def export_items():\n    return []\n");
  writeFileSync(join(root, "src", "inventory.py"), "def search_items():\n    return []\n");
  const env = { ...process.env, SNOUT_DIR: snoutDir, SNOUT_CONFIG_DIR: cfgDir, SNOUT_HOME: cfgDir, SNOUT_IMPORT: "off" };
  const cli = (args, stdin) => {
    const out = spawnSync(process.execPath, [CLI, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      input: stdin === undefined ? undefined : JSON.stringify(stdin),
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(out.status, 0, out.stderr || out.stdout || String(out.error));
    return out.stdout.trim() ? JSON.parse(out.stdout) : {};
  };
  return { root, snoutDir, cfgDir, cli };
}

test("compact handoff prompt preserves required decisions even when other checkpoint fields are full", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const requiredDecision =
    "CSV export_items must always emit header id,name,created_on,status with CRLF line endings and quote empty status as unknown.";
  const pkt = writeHandoff(root, snoutDir, {
    objective:
      "Add read-only inventory MCP endpoints at /mcp in FastAPI with search_items date filtering (created_from inclusive, created_before exclusive), ascending sort by created_on then id, and prepare the follow-up CSV export endpoint for the audit team.",
    sourceHarness: "claude",
    sourceModel: "claude-sonnet-5-5",
    branch: "main",
    hardConstraints: [
      "Keep the existing REST /items endpoint working without schema changes for downstream monitors.",
      "Use the pinned Python MCP SDK over Streamable HTTP with zero extra runtime dependencies.",
      "Reject reversed date ranges and malformed ISO-8601 date strings with a structured error.",
      "Never write temporary verification files outside the project working tree.",
    ],
    changedFiles: ["src/inventory.py", "src/export.py"],
    testStatus: {
      command: "python -m pytest tests/test_inventory_mcp.py -q",
      result: "14 passed in 1.28s",
      passed: true,
    },
    unresolvedErrors: [
      "TimeoutError: uvicorn smoke check waited 5s on port 8765 before graceful shutdown completed in sandbox.",
    ],
    openTasks: [
      "Implement export_items MCP tool reusing the exact date validation and sort helpers from search_items.",
      "Add empty-result regression test covering header-only spreadsheet compatibility.",
      "Wire optional status filter (active or archived) into both tools once export_items passes.",
    ],
    decisions: [
      { text: requiredDecision, files: ["src/export.py"] },
    ],
    triedAndFailed: [
      "Streaming FastMCP over SSE failed client handshake under the pinned Streamable HTTP client version.",
    ],
    nextPointers: ["src/export.py", "src/inventory.py"],
  });

  const loaded = loadLatestHandoff(root, snoutDir, { id: pkt.id });
  assert.ok(loaded);

  // Full checkpoint and full render contain the required decision.
  const full = renderHandoff(loaded.packet, loaded.drift);
  assert.match(full, /CRLF line endings/);
  assert.match(full, /quote empty status as unknown/);

  // Compact prompts for both Claude and Codex must also preserve the required decision within <= 450 tokens.
  for (const target of ["claude", "codex"]) {
    const compact = cli(["handoff", "to", target, "--id", pkt.id, "--json"]);
    assert.ok(compact.tokensEst <= 450, `${target} tokensEst ${compact.tokensEst} exceeded 450`);
    assert.match(compact.prompt, /CRLF line endings/, `${target} compact prompt dropped required decision`);
    assert.match(compact.prompt, /quote empty status as unknown/, `${target} compact prompt truncated required decision`);
  }

  // Prompt-cache prefix stability: mutating a tracked file only updates the tail drift warning.
  const before = cli(["handoff", "to", "claude", "--id", pkt.id, "--json"]).prompt;
  writeFileSync(join(root, "src", "export.py"), "def export_items():\n    return ['changed']\n");
  const after = cli(["handoff", "to", "claude", "--id", pkt.id, "--json"]).prompt;
  assert.ok(after.startsWith(before), "drifted compact prompt must preserve immutable prefix");
  assert.match(after, /Drift warning:.*1 file drifted/);
  assert.match(after, /CRLF line endings/);
});

test("compact handoff render drops useless truncated trailing stub lines while keeping decisions intact", (t) => {
  const { root, snoutDir } = makeRepo(t);
  const decision = "Decision: Keep the bulk_create batch_size clamping change minimal inside django/db/models/query.py, do not alter bulk_update, and add a targeted regression test.";
  const pkt = writeHandoff(root, snoutDir, {
    objective: "Evaluation Run ID: e78cf773 SESSION 1 (INVESTIGATION ONLY — DO NOT EDIT SOURCE FILES): Investigate the following issue in this repository (/testbed). Trace the exact root cause, identify every file and function that needs to change, and leave git status clean.",
    sourceHarness: "claude",
    sourceModel: "claude-sonnet-5-5",
    branch: "main",
    decisions: [decision],
    testStatus: {
      command: "python tests/runtests.py bulk_create",
      result: "23 passed in 0.4s",
      passed: true,
    },
  });
  const loaded = loadLatestHandoff(root, snoutDir, { id: pkt.id });
  assert.ok(loaded);
  // Pick a tight budget that would have clipped `- Last test run...` to `- La…`.
  const tight = renderHandoff(loaded.packet, loaded.drift, 1180, { dirty: new Set(), utf8: true });
  assert.ok(tight.includes(decision), "decision must remain verbatim intact");
  assert.doesNotMatch(tight, /\n-\s+[^:\n]{1,20}…$/, "must not emit a dangling partial stub line like '- La…'");
});

test("an investigation-only handoff carries a bounded prior finding separately from the user decision", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const file = join(root, "investigation.jsonl");
  const decision = "Decision: Keep the fix minimal inside the affected module, preserve existing public API signatures, and include a targeted regression test named test_regression_handoff_decision.";
  const secret = "sk-" + "placeholder".repeat(3);
  const outcome = [
    "## Session 2 handoff",
    "I made no source edits or changes to the working tree. I verified the behavior against the current checkout first.",
    `### Root cause\n- The split in src/export.py drops commas inside regex quantifiers. A recorded token was ${secret}.`,
    "The parser uses the generic split path for each option. A quoted comma is therefore read as a separator before validation.",
  ].join("\n\n");
  const goal = "Investigate the CSV parsing failure and report its root cause for Session 2. " +
    decision + " " + "Describe the exact existing behavior before changing the parser. ".repeat(24);
  const user = { type: "user", message: { content: goal } };
  const assistant = { type: "assistant", message: { content: [{ type: "text", text: outcome }] } };
  writeFileSync(file, [user, assistant].map(JSON.stringify).join("\n"));
  const facts = sessionFacts(file, root);
  const packet = handoffFromFacts(root, snoutDir, facts, { agent: "claude", model: "claude-sonnet-5-5", branch: "main", session: "investigation" });
  assert.ok(packet);
  assert.deepEqual(packet.decisions.map((item) => item.text), [decision]);
  assert.ok(packet.investigation.includes("commas inside regex quantifiers"));
  assert.ok(packet.investigation.includes("[redacted]"));
  const diagnosis = handoffFromFacts(root, snoutDir, { ...facts, goal: "Diagnose the parser failure.", decisions: [] },
    { agent: "claude", session: "plain-diagnosis" });
  assert.match(diagnosis.investigation, /commas inside regex quantifiers/);
  const compact = cli(["handoff", "to", "codex", "--id", packet.id, "--json"]);
  assert.ok(compact.tokensEst <= 450);
  assert.ok(compact.prompt.includes(decision));
  assert.match(compact.prompt, /Prior agent finding \(unverified\): `The split in src\/export\.py drops commas inside regex quantifiers/);
  const loaded = loadLatestHandoff(root, snoutDir, { id: packet.id });
  assert.ok(loaded);
  const tight = renderHandoff(loaded.packet, loaded.drift, 1120, { dirty: new Set(), utf8: true });
  assert.ok(tight.includes(decision));
  assert.match(tight, /Prior agent finding \(unverified\): `The split in src\/export\.py drops commas inside regex quantifiers[^`]*`/);
  assert.ok(!compact.prompt.includes(secret));
  const edited = handoffFromFacts(root, snoutDir, { ...facts, changed: ["src/export.py"] }, { agent: "claude", session: "edited" });
  assert.equal(edited?.investigation, undefined);
});

test("carryRepoProfile never pops a required decision off a compact handoff prompt", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  saveRepoProfile(root, snoutDir, {
    v: 1,
    project: "inventory-mcp",
    packageManager: "uv",
    toolchain: ["python"],
    verifiedCommands: [
      { command: "python -m pytest tests/test_inventory_mcp.py", kind: "test", verifiedAt: "2026-12-09T10:00:00.000Z", exitCode: 0 },
      { command: "python -m ruff check src tests", kind: "lint", verifiedAt: "2026-12-09T10:00:00.000Z", exitCode: 0 },
    ],
    entrypoints: [],
    gotchas: [
      "Always pass -B so Python does not leave __pycache__ artifacts inside fixture trees.",
      "Do not bind 0.0.0.0 in local smoke tests; bind 127.0.0.1 only.",
    ],
    updatedAt: "2026-12-09T10:00:00.000Z",
  });

  const pkt = writeHandoff(root, snoutDir, {
    objective:
      "Continue inventory MCP work: build export_items and status filtering while preserving date boundaries and REST compatibility.",
    sourceHarness: "claude",
    hardConstraints: [
      "Keep existing REST /items response fields unchanged.",
      "Reject invalid ISO dates and reversed date ranges.",
      "Use pinned Python MCP SDK with Streamable HTTP.",
    ],
    changedFiles: ["src/inventory.py", "src/export.py"],
    openTasks: [
      "Add export_items CSV tool matching search_items filter semantics.",
      "Verify empty-set output produces a valid spreadsheet header row.",
    ],
    triedAndFailed: [
      "Using dict.keys() ordering broke column order when records omitted optional metadata.",
    ],
    decisions: [
      { text: "Format archived items with status=archived and emit UTC date strings YYYY-MM-DD without timestamps.", files: ["src/export.py"] },
    ],
  });

  const compact = cli(["handoff", "to", "codex", "--id", pkt.id, "--json"]);
  assert.ok(compact.tokensEst <= 450, `tokensEst ${compact.tokensEst} exceeded 450`);
  assert.match(compact.prompt, /YYYY-MM-DD without timestamps/, "carryRepoProfile popped required decision off compact prompt");
});

for (const agent of ["claude", "codex"]) {
  test(agent + ": continue pairs unfinished work with its subsequent review", (t) => {
    const { root, snoutDir, cli } = makeRepo(t);
    writeFileSync(join(snoutDir, "config.json"), JSON.stringify({ memory: true, mode: "observe", fastHooks: false }));
    const claude = agent === "claude";
    const session = agent + "-review";
    const transcript = join(root, "saved.jsonl");
    const file = join(root, "src", "export.py");
    const user = (text) => claude ? { type: "user", message: { content: text } }
      : { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } };
    const rows = [user("Finish the CSV header. Decision: Keep the export API stable."), claude
      ? { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file }, id: "e" }] } }
      : { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/export.py\n*** End Patch" } }];
    const stop = () => {
      writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      cli(claude ? ["stop"] : ["hook", "codex", "Stop"], {
        cwd: root, hook_event_name: "Stop", session_id: session, transcript_path: transcript,
      });
    };
    stop();
    const [work] = listHandoffs(snoutDir);
    const text = "Verdict: fail. Empty exports lack headers. " + "More detail. ".repeat(140) + "End marker.";
    rows.push(user("Review the export. Keep it read-only. Do not edit any files."), claude
      ? { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text }] } }
      : { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] } });
    stop();
    stop(); // Refresh the session card without changing the two saved packets.
    const review = listHandoffs(snoutDir).find(p => p.id === work.id + "_review");
    const explicit = (id) => cli(["handoff", "to", agent, "--id", id, "--json"]).prompt;
    assert.doesNotMatch(explicit(work.id), /Verdict/);
    assert.match(explicit(review.id), /Verdict: fail/);
    const resume = (id) => cli(claude ? ["prompt-submit"] : ["hook", "codex", "UserPromptSubmit"],
      { cwd: root, session_id: id, prompt: "continue" }).hookSpecificOutput?.additionalContext ?? "";
    const check = (ctx) => {
      assert.ok(ctx.includes("id=" + work.id + " "), ctx);
      assert.match(ctx, /Finish the CSV header/);
      assert.match(ctx, /Keep the export API stable/);
      assert.match(ctx, /Verdict: fail\. Empty exports lack headers/);
      assert.doesNotMatch(ctx, /read-only|do not edit|End marker/i);
    };
    check(resume("fresh"));
    writeFileSync(file, "# changed\n");
    const drifted = resume("after-drift");
    check(drifted);
    assert.match(drifted, /Drift warning: .*export\.py/);
    const replaceWork = fields => writeFileSync(join(snoutDir, "handoffs", work.id + ".json"), JSON.stringify({ ...work, ...fields }));
    replaceWork({ sessionId: "unrelated" });
    assert.doesNotMatch(resume("different"), /Keep the export API stable/);
    replaceWork({ createdAt: "2000-01-01T00:00:00Z" });
    assert.doesNotMatch(resume("expired"), /Keep the export API stable/);
  });
}

test("UserPromptSubmit compact resume injection preserves decisions and selects decision-only checkpoints", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  writeFileSync(join(snoutDir, "config.json"), JSON.stringify({ mode: "enforce", fastHooks: false }));

  // Decision-only checkpoint (no open tasks, no errors, no hardConstraints, clean tree).
  writeHandoff(root, snoutDir, {
    objective: "Audit inventory export behavior and agree on the canonical empty-result format.",
    sourceHarness: "claude",
    changedFiles: ["src/export.py"],
    decisions: [
      { text: "When zero rows match export_items, return header line id,name,created_on,status with a trailing newline and zero data rows.", files: ["src/export.py"] },
    ],
  });

  for (const [label, args] of [
    ["claude", ["prompt-submit"]],
    ["codex", ["hook", "codex", "UserPromptSubmit"]],
  ]) {
    const out = cli(args, {
      cwd: root,
      session_id: `fresh-${label}`,
      prompt: "Pick up where we left off and add export_items.",
    });
    const ctx = out.hookSpecificOutput?.additionalContext ?? "";
    assert.match(ctx, /header line id,name,created_on,status/, `${label} UserPromptSubmit did not deliver required decision`);
  }
});

test("UserPromptSubmit preserves required decision even when objective exceeds 600 chars", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  writeFileSync(join(snoutDir, "config.json"), JSON.stringify({ mode: "enforce", fastHooks: false }));

  writeHandoff(root, snoutDir, {
    objective:
      "Build the inventory FastAPI MCP service at /mcp with search_items date filtering where created_from is inclusive and created_before is exclusive, strict ISO-8601 validation rejecting reversed ranges, deterministic ascending sort by created_on then id, unchanged REST /items compatibility, local fixture smoke verification without leaving pycache files, and follow-up export_items CSV support for spreadsheet clients across operating systems. ".repeat(2),
    sourceHarness: "claude",
    changedFiles: ["src/export.py"],
    hardConstraints: [
      "Keep REST /items unchanged.",
      "Use pinned Python MCP SDK.",
      "Do not add new third-party dependencies.",
    ],
    openTasks: ["Add export_items CSV endpoint", "Add empty-result test"],
    decisions: [
      { text: "Use delimiter ';' and prefix UTF-8 BOM only when ?excel=1 is passed; default CSV uses comma without BOM.", files: ["src/export.py"] },
    ],
  });

  for (const [label, args] of [
    ["claude", ["prompt-submit"]],
    ["codex", ["hook", "codex", "UserPromptSubmit"]],
  ]) {
    const out = cli(args, {
      cwd: root,
      session_id: `long-obj-${label}`,
      prompt: "Pick up where we left off on src/export.py.",
    });
    const ctx = out.hookSpecificOutput?.additionalContext ?? "";
    assert.match(ctx, /default CSV uses comma without BOM/, `${label} UserPromptSubmit dropped decision behind long objective`);
  }
});

test("auto-captured checkpoint with decisions in objective past 320 chars stays intact in compact prompt", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const pkt = writeHandoff(root, snoutDir, {
    objective:
      "Add a read-only inventory MCP endpoint at /mcp to our existing FastAPI service. Use the pinned Python MCP SDK and Streamable HTTP. Add a tool named search_items. It should return a JSON list of records with id, name, created_on and status. The optional created_from date includes that day and the optional created_before date excludes that day. Reject reversed ranges and invalid dates. Sort by created_on, then by id ascending. Keep the existing REST endpoint working.",
    sourceHarness: "claude",
    sourceModel: "claude-sonnet-5-5",
    hardConstraints: [
      "Use the pinned Python MCP SDK and Streamable HTTP.",
      "Keep the existing REST endpoint working.",
    ],
    changedFiles: ["src/inventory.py"],
  }, { sessionId: "auto-pilot-shape" });

  for (const target of ["claude", "codex"]) {
    const compact = cli(["handoff", "to", target, "--id", pkt.id, "--json"]);
    assert.ok(compact.tokensEst <= 450, `${target} tokensEst ${compact.tokensEst} exceeded 450`);
    assert.match(compact.prompt, /created_before date excludes that day/, `${target} clipped objective decision past 320 chars`);
    assert.match(compact.prompt, /Sort by created_on, then by id ascending/, `${target} clipped tail decision from auto checkpoint`);
  }
});

test("auto-captured Stop checkpoint extracts explicit decisions so compact handoff prompt keeps CRLF, unknown, and empty-row rules", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const tr = join(root, "step1.jsonl");
  const step1Prompt =
    "Implement searchItems(items, { createdFrom, createdBefore } = {}) in src/inventory.py so tests pass. " +
    "Rules for searchItems: createdFrom is inclusive, createdBefore is exclusive, reject invalid YYYY-MM-DD dates or reversed ranges by throwing an Error, and sort ascending by created_on then numeric id. " +
    "Decision for step 2 (do NOT implement step 2 yet): when we add exportItemsCsv in the next session, always emit header id,name,created_on,status with CRLF (\\r\\n) line endings, replace missing/empty status with unknown, and when zero rows match return only the header line followed by \\r\\n. " +
    "Stop after implementing and verifying searchItems in src/inventory.py — leave src/export.py untouched for the follow-up session.";
  writeFileSync(
    tr,
    [
      { type: "user", message: { role: "user", content: step1Prompt } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Write", input: { file_path: join(root, "src", "inventory.py") } }] } },
    ].map(JSON.stringify).join("\n") + "\n",
  );

  const facts = sessionFacts(tr, root);
  const pkt = handoffFromFacts(root, snoutDir, facts, { agent: "claude", session: "auto-dec-s1", model: "claude-sonnet-5-5" });
  assert.ok(pkt, "auto checkpoint should be created");
  assert.ok(pkt.decisions.length >= 1, "handoffFromFacts must extract explicit decision into packet.decisions");
  assert.match(pkt.decisions[0].text, /CRLF/);
  assert.match(pkt.decisions[0].text, /unknown/);

  for (const target of ["claude", "codex"]) {
    const compact = cli(["handoff", "to", target, "--id", pkt.id, "--json"]);
    assert.ok(compact.tokensEst <= 450, `${target} tokensEst ${compact.tokensEst} exceeded 450`);
    assert.match(compact.prompt, /CRLF/, `${target} compact prompt dropped CRLF decision`);
    assert.match(compact.prompt, /unknown/, `${target} compact prompt dropped unknown-status decision`);
    assert.match(compact.prompt, /zero rows match/, `${target} compact prompt dropped empty-row decision`);
  }
});

test("UserPromptSubmit skips duplicate handoff injection when prompt already embeds a Snout Handoff v2 block", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  writeFileSync(join(snoutDir, "config.json"), JSON.stringify({ mode: "enforce", fastHooks: false }));

  const pkt = writeHandoff(root, snoutDir, {
    objective: "Implement searchItems in src/inventory.py.",
    sourceHarness: "claude",
    changedFiles: ["src/inventory.py"],
    decisions: [{ text: "Use CRLF line endings and map missing status to unknown in exportItemsCsv.", files: ["src/export.py"] }],
  });
  const handed = cli(["handoff", "to", "claude", "--id", pkt.id, "--json"]);
  const wrappedPrompt = `${handed.prompt}\n\nTask:\nPick up where we left off and implement exportItemsCsv.`;

  for (const [label, args] of [
    ["claude", ["prompt-submit"]],
    ["codex", ["hook", "codex", "UserPromptSubmit"]],
  ]) {
    const out = cli(args, { cwd: root, session_id: `dedupe-${label}`, prompt: wrappedPrompt });
    const ctx = out.hookSpecificOutput?.additionalContext ?? "";
    assert.equal(ctx, "", `${label} UserPromptSubmit double-injected handoff context when prompt already embedded it`);
  }
});

test("sessionFacts strips prepended Snout Handoff v2 wrapper so chained checkpoints never nest old wrappers or boilerplate rules", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const pkt = writeHandoff(root, snoutDir, {
    objective: "Implement searchItems.",
    sourceHarness: "claude",
    changedFiles: ["src/inventory.py"],
    decisions: [{ text: "Emit CRLF line endings.", files: ["src/export.py"] }],
  });
  const handed = cli(["handoff", "to", "claude", "--id", pkt.id, "--json"]);
  const step2Wrapped = `${handed.prompt}\n\nTask:\nPick up where we left off. Implement exportItemsCsv in src/export.py. Keep node --test passing.`;

  const tr = join(root, "step2.jsonl");
  writeFileSync(
    tr,
    [
      { type: "user", message: { role: "user", content: step2Wrapped } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e2", name: "Write", input: { file_path: join(root, "src", "export.py") } }] } },
    ].map(JSON.stringify).join("\n") + "\n",
  );

  const facts = sessionFacts(tr, root);
  assert.doesNotMatch(facts.goal ?? "", /Resume in claude|Snout Handoff v2/);
  assert.match(facts.goal ?? "", /^Pick up where we left off\. Implement exportItemsCsv/);
  assert.ok(!facts.rules.some((r) => /Use the following project checkpoint as evidence/i.test(r)), "wrapper boilerplate must not become a rule");
  assert.ok(facts.rules.some((r) => /Keep node --test passing/i.test(r)), "real user constraint after Task: must still be captured");
});

test("auto-captured 425-char decision survives intact inside <=450-token compact handoff prompt", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const tr = join(root, "combined-step1.jsonl");
  const longDecision =
    "Decision for step 2 (do NOT implement src/audit.mjs or release_audit.json yet): in the follow-up session, buildReleaseAudit(items, { includeArchived = false } = {}) must exclude status === 'archived' items unless includeArchived is true, compute checksum as the numeric sum of id across all included items, and populate release_audit.json with { includedCount, checksum, featuredItem } from search_items with featuredItem set to item 173.";
  assert.ok(longDecision.length > 400, `expected >400 chars, got ${longDecision.length}`);
  const prompt = `Implement isActiveItem(item) in src/inventory.py so tests pass. ${longDecision} Stop after implementing src/inventory.py.`;
  writeFileSync(
    tr,
    [
      { type: "user", message: { role: "user", content: prompt } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e3", name: "Write", input: { file_path: join(root, "src", "inventory.py") } }] } },
    ].map(JSON.stringify).join("\n") + "\n",
  );

  const facts = sessionFacts(tr, root);
  const pkt = handoffFromFacts(root, snoutDir, facts, { agent: "claude", session: "combined-s1", model: "claude-sonnet-5-5" });
  assert.ok(pkt && pkt.decisions.length >= 1, "425-char decision must be extracted into packet.decisions");
  assert.match(pkt.decisions[0].text, /item 173/);

  for (const target of ["claude", "codex"]) {
    const compact = cli(["handoff", "to", target, "--id", pkt.id, "--json"]);
    assert.ok(compact.tokensEst <= 450, `${target} tokensEst ${compact.tokensEst} exceeded 450`);
    assert.match(compact.prompt, /featuredItem set to item 173/, `${target} compact prompt clipped tail of 425-char decision`);
  }
});

test("compact handoff prompt does not clip the final 3 chars of a 315-char decision when detail lines follow", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const pkt = writeHandoff(root, snoutDir, {
    objective:
      "Implement searchItems(items, { createdFrom, createdBefore } = {}) in src/inventory.mjs so node --test passes. Rules for searchItems: createdFrom is inclusive, createdBefore is exclusive, reject invalid YYYY-MM-DD dates or reversed ranges by throwing an Error, and sort ascending by created_on then numeric id.",
    sourceHarness: "claude",
    sourceModel: "claude-sonnet-5-5",
    branch: "master",
    baseCommit: "1a2b3c4",
    hardConstraints: [
      "Keep all existing exports untouched.",
      "Do not add external runtime dependencies.",
    ],
    changedFiles: ["src/inventory.py"],
    testStatus: { command: "node --test", result: "4 passed", passed: true },
    decisions: [
      {
        text: "Decision for step 2 (do NOT implement step 2 yet): when we add exportItemsCsv in the next session, always emit header id,name,created_on,status with CRLF ('\\r\\n') line endings, replace missing/empty status with 'unknown', and when zero rows match return only the header line followed by '\\r\\n'.",
      },
    ],
  }, { sessionId: "tail-clip-regression" });

  for (const target of ["claude", "codex"]) {
    const compact = cli(["handoff", "to", target, "--id", pkt.id, "--json"]);
    assert.ok(compact.tokensEst <= 450, `${target} tokensEst ${compact.tokensEst} exceeded 450`);
    assert.match(compact.prompt, /followed by '\\r\\n'\./, `${target} compact prompt clipped the final characters of the decision`);
    assert.doesNotMatch(compact.prompt, /followed by '\\r\\…/, `${target} compact prompt replaced tail of decision with ellipsis`);
  }
});

test("compact handoff uses a contiguous whole-word prefix of a 900-character finding", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const decision = "Keep the original public API and add a regression test.";
  const words = Array.from({ length: 96 }, (_, i) => "evidence" + String(i).padStart(2, "0")).join(" ");
  const finding = ("The parser splits quoted commas before validation. " + words).slice(0, 896) + " END";
  assert.equal(finding.length, 900);
  const packet = writeHandoff(root, snoutDir, {
    objective: "Investigate the parser before making changes. ".repeat(20),
    sourceHarness: "claude",
    investigation: finding,
    decisions: [decision],
  });
  const compact = cli(["handoff", "to", "codex", "--id", packet.id, "--json"]);
  const match = compact.prompt.match(/Prior agent finding \(unverified\): `([^`]+)`/);
  assert.ok(match);
  const excerpt = match[1].replace(/…$/, "");
  assert.ok(excerpt.length > 240 && excerpt.length < finding.length);
  assert.ok(finding.startsWith(excerpt + " "));
  assert.doesNotMatch(excerpt, /…| END/);
  assert.ok(compact.prompt.includes(decision));
  assert.ok(compact.prompt.indexOf(decision) < match.index);
  assert.ok(compact.tokensEst <= 450);
});

test("compact handoff keeps a short finding intact", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const finding = "The parser splits quoted commas before validation.";
  const packet = writeHandoff(root, snoutDir, {
    objective: "Investigate the parser.",
    sourceHarness: "claude",
    investigation: finding,
  });
  const compact = cli(["handoff", "to", "codex", "--id", packet.id, "--json"]);
  assert.ok(compact.prompt.includes("Prior agent finding (unverified): `" + finding + "`"));
});

// Saved review text, with synthetic session metadata. A prefix alone lost both of these checks.
const reviewCases = [
  {
    "name": "symbols",
    "finding": "**Verdict:** Confirmed. In 'src/map/symbols.ts', 'findBraceEnd' (lines 115–144) ends the symbol at the signature line when the return type is an inline object type. I read the code but did not run it. **Cause:** 'findBraceEnd' treats the first balanced '{…}' it sees as the whole body. - It counts braces from the declaration line. The first '{' sets 'sawOpen = true' (line 137). - Line 138 returns as soon as 'sawOpen && depth <= 0'. - With 'function f(): { a: number } {', the return type's '{' raises depth to 1 and its '}' drops it back to 0. The function returns that same line 'i'. - The real body brace is never reached. - 'extractFileSymbols' then sets 'endLine = max(i+1, i+1)', so the entry is one line long (line 82). Only the signature is indexed, and 'extractSymbolBlock' shows only that line. **Destructured parameter contrast:** It is not a safe contrast. 'function f({ a, b }: Opts) {' has the same flaw, because '{ a, b }' also opens and closes before the body brace. A multi-line destructure is truncated too, at the line holding its closing '}'. The function can't tell a type or pattern brace from a body brace. The rule is simply that the first balanced brace pair wins. A signature with no braces before the body, such as 'function f(a: Opts) {', indexes correctly. **Edge case:** Type-position braces after the '{' that opens the body, for example 'function f(): { a: number } {' followed by a body containing '{}', are fine, because they sit inside the real body. Any brace pair that closes before the body opens is the problem. This covers return-type objects, destructured parameters, and generic constraints like '<T extends { id: string }>'. **Inclusive-range constraint:** Any change has to keep 'endLine' as the body's closing line. It must not run on into the next declaration. The fallbacks at lines 119 and 143 (a 400-line scan cap and 'start + 40') can already overshoot when no closing brace is found. A change to the end search shouldn't make that worse. **How to verify:** Call 'extractFileSymbols(\"a.ts\", text)' on a file with two consecutive declarations. The first should have an inline object return type and a multi-line body. The second is a plain function. - Expected: the first entry's 'endLine' equals its closing '}' line, and it is less than the second entry's 'startLine'. - Currently: 'endLine === startLine'. - Repeat with a destructured-parameter version. It should show the same collapse. - As a control, 'function f(a: Opts) {' should span its full body. **Supporting detail:** - Line 141 (a ';' ending a brace-less statement) is the other early exit. It only applies when '!sawOpen', so it isn't involved here. - The truncated range also reaches the search output. 'renderCodeSearch' prints 'path:start-end' and the signature for these hits, and the SQLite and in-memory paths both use 'extractFileSymbols'.",
    "decision": "Decision: Keep symbol ranges inclusive and avoid swallowing the next declaration.",
    "evidence": [
      "Confirmed.",
      "'src/map/symbols.ts', 'findBraceEnd'",
      "treats the first balanced '{…}' it sees as the whole body.",
      "A multi-line destructure is truncated too, at the line holding its closing '}'.",
      "the first entry's 'endLine' equals its closing '}' line, and it is less than the second entry's 'startLine'."
    ]
  },
  {
    "name": "select",
    "finding": "Verdict: 'snout handoff to' silently sends the newest packet when given an earlier ID. In 'cmdHandoffTo' ('src/cli.ts:2035-2049'), the ID is never parsed or passed, so 'prepareHandoff' ('src/context/handoff.ts:462') gets no 'id' and selects the latest. **Causal path:** 'cmdHandoffTo' reads only '--from' and '--objective'. '--id' is not rejected, so a flag like '--id <old>' is ignored without an error. 'prepareHandoff' then calls 'loadLatestHandoff' with 'id' undefined. That function skips its exact-ID branch ('handoff.ts:403-409') and returns the newest packet ('handoff.ts:411-416'). The lookup layer itself is correct: with an ID it returns that packet or null. 'snout send' ('cli.ts:2010') and the UI ('server.ts:339') do accept '--id'/'id'. **Edge case checked:** with '--from' set and an ID passed through 'prepareHandoff', 'loadLatestHandoff' still returns the exact packet, because the ID branch comes before 'select'. A mismatched harness then throws ('handoff.ts:472') and does not fall back. **Validate:** create two packets, run 'snout handoff to claude --id <older> --json', and compare 'packet.id' with '<older>'. I didn't run this; it's from reading the source.",
    "decision": "Decision: An explicit checkpoint ID must never silently fall back to another packet.",
    "evidence": [
      "silently sends the newest packet when given an earlier ID",
      "'cmdHandoffTo' ('src/cli.ts:2035-2049')",
      "the ID is never parsed or passed",
      "A mismatched harness then throws ('handoff.ts:472') and does not fall back.",
      "create two packets, run 'snout handoff to claude --id <older> --json', and compare 'packet.id' with '<older>'."
    ]
  }
];

for (const { name, finding, decision, evidence } of reviewCases) {
  test(name + ": compact review keeps the cause, edge case and verification across a long finding", (t) => {
    const { root, snoutDir, cli } = makeRepo(t);
    const packet = writeHandoff(root, snoutDir, {
      objective: "Review the defect read-only. Do not edit, use external resources or create a handoff.",
      investigation: finding, decisions: [decision], sourceHarness: "claude", sourceModel: "claude-sonnet-5-5",
    }, { sessionId: "review-" + name, review: true });
    writeHandoff(root, snoutDir, { objective: "Newer unrelated work", sourceHarness: "claude" });
    for (const target of ["claude", "codex"]) {
      const view = cli(["handoff", "to", target, "--id", packet.id, "--json"]);
      assert.ok(view.tokensEst <= 450 && view.prompt.includes(packet.id));
      assert.doesNotMatch(view.prompt, /read-only|do not edit|Newer unrelated/iu);
      for (const quote of [decision, ...evidence]) assert.ok(view.prompt.includes(quote), quote + "\n" + view.prompt);
    }
    assert.equal(cli(["handoff", "load", "--id", packet.id, "--json"]).packet.investigation, finding);
  });
}

test("ordinary review prose keeps late evidence and marks gaps without inventing text", (t) => {
  const {root, snoutDir, cli} = makeRepo(t);
  const key = ["Confirmed in lib/jobs.ts:18.", "The queue stalls because the lock expires.",
    "An empty batch also fails.", "Verify by submitting two jobs.", "Both should finish."];
  const finding = key.join(" An unrelated trace 🧪. ".repeat(18));
  const packet = writeHandoff(root, snoutDir, {
    objective: "Investigate stuck jobs.", sourceHarness: "codex", investigation: finding,
  });
  const {prompt, tokensEst} = cli(["handoff", "to", "claude", "--id", packet.id, "--json"]);
  assert.ok(tokensEst <= 450);
  for (const s of key) assert.ok(prompt.includes(s), prompt);
  assert.match(prompt, /…/);
  assert.doesNotMatch(prompt, /�/);
});

test("legacy review restrictions do not return through the objective, constraints or repo profile", (t) => {
  const {root, snoutDir, cli} = makeRepo(t);
  const rule = "Do not edit, use external resources or create a handoff.";
  const durable = "Keep customer exports in UTF-8.";
  const packet = writeHandoff(root, snoutDir, {
    objective: "Review the importer. Keep the workspace read-only.",
    sourceHarness: "claude", investigation: "Confirmed. Check null rows.",
    hardConstraints: [rule],
  }, {sessionId:"pre-suffix"});
  saveRepoProfile(root, snoutDir, {v:1,project:"project",entrypoints:[],toolchain:[],verifiedCommands:[],
    gotchas:[rule,durable],updatedAt:"2026-12-10T00:00:00Z"});
  const {prompt} = cli(["handoff", "to", "codex", "--id", packet.id, "--json"]);
  assert.doesNotMatch(prompt, /read-only|do not edit/i);
  assert.ok(prompt.includes(durable) && prompt.includes("Check null rows."));
  assert.ok(cli(["handoff","load","--id",packet.id,"--json"]).packet.hardConstraints.includes(rule));
});

test("a numbered verification keeps the contrasting inputs with their outcomes, including punctuation inside literals", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const finding = "**Verdict:** Confirmed defect, and it follows from the design. Strong markers are matched anywhere in the first 2 KB, with no check on where they sit or how they are quoted. A hand-written test that writes a sample banner therefore classifies as generated, and the \"generated\" rule returns a deny. Only the strong-marker path needs attention. Keep the weak-marker logic and real-banner detection as they are. **Where:** 'src/gate/rules.ts', 'generatedMarker()' (lines 657–678). It is called from the rule-9 \"generated\" entry in 'RULES' (lines 363–371), which returns 'low(\"generated\", …)' with deny and confidence 1. **Cause:** - The first loop (lines 661–663) is 'head.includes(marker)' over 'STRONG_MARKERS', for example '\"@generated\"', '\"Code generated by\"' and '\"This file was generated\"'. It runs over the whole decoded 2 KB head. - It has no line limit ('BANNER_LINES' is not applied) and no 'insideDoubleQuotes' check. The quote and position guards exist only in the weak-marker loop (lines 665–676). - A test file contains the banner as a string literal, such as 'writeFileSync(p, \"// Code generated by protoc. DO NOT EDIT.\")'. If it sits in the first 2 KB, 'includes' matches it. The test is then denied as generated, even though a person wrote it and maintains it. **Contrasting edge cases:** - **A real generator header:** '// Code generated by protoc-gen-go. DO NOT EDIT.' on line 1 is matched by the same strong-marker loop and is correctly generated. The loop cannot tell the real header from the test's string, because both contain the same substring. - **A weak-marker version of the same test:** a test that writes only '\"// DO NOT EDIT\"' or '\"auto-generated\"' is not flagged. The weak path requires the marker to be in the first 6 lines, outside double quotes, and next to a 'GENERATOR_HINT' match. This is the behavior to preserve. - **A subtle gap in the weak path:** 'insideDoubleQuotes' handles only double quotes. A banner written in single quotes or a template literal is not exempted there, so a weak marker plus a hint word could still match. **How to verify (read-only reasoning, or a test you add yourself):** 1. Build 'Signals' with 'head()' returning the UTF-8 bytes of a test file whose first lines include 'writeFileSync(p, \"// Code generated by protoc\")'. Call 'firstHit'. Expect a deny with rule 'generated', which reproduces the defect. 2. Use a head that begins with '// Code generated by protoc-gen-go. DO NOT EDIT.' Expect the same deny, which is the correct result. 3. Use a head with only '\"// DO NOT EDIT\"' inside a quoted string. Expect no deny. 'scoreLabels' should show only the 'generated-hint' score of 0.4. 4. After any fix, the real-banner case in step 2 and the weak-marker cases in step 3 must keep their current results. Only the quoted-strong-marker case in step 1 should change. I read only 'rules.ts'. I didn't run anything or look at the existing tests.";
  const decision = "Decision: Preserve detection of real banners and existing weak-marker behavior.";
  const packet = writeHandoff(root, snoutDir, {
    objective: "Review the defect read-only.", investigation: finding, decisions: [decision],
    sourceHarness: "claude", sourceModel: "claude-sonnet-5-5",
  }, { sessionId: "review-numbered", review: true });
  const checks = finding.slice(finding.indexOf("1. Build"), finding.indexOf(" 3. Use"));
  assert.ok(checks.includes("DO NOT EDIT.") && checks.includes("Expect the same deny"));
  for (const target of ["claude", "codex"]) {
    const { prompt, tokensEst } = cli(["handoff", "to", target, "--id", packet.id, "--json"]);
    assert.ok(tokensEst <= 450 && prompt.includes(packet.id));
    for (const quote of [decision, "Confirmed defect", "'src/gate/rules.ts', 'generatedMarker()'",
      "no check on where they sit or how they are quoted", checks]) assert.ok(prompt.includes(quote), prompt);
    assert.doesNotMatch(prompt, /read-only reasoning|Review the defect/i);
  }
  assert.equal(cli(["handoff", "load", "--id", packet.id, "--json"]).packet.investigation, finding);
});

test("verification keeps numeric results with their steps and the concrete cause with the review", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const cause = "Cause: The search reads the entire input. It has no quote check.";
  const edge = "Edge case: An actual header is a match.";
  const steps = "1. Try a quoted fixture. Expect a false hit at confidence 1. " +
    "2. Try a comment on line 1. Expect a real hit.";
  const finding = "Confirmed. The cause is in matching. See src/scan.ts:42. " +
    "Other observations. ".repeat(28) + cause + " Additional notes.".repeat(18) + " " +
    edge + " Background.".repeat(18) + " " + "How to verify: " + steps +
    " 3. Check more samples. " + "Unrelated data. ".repeat(20).trimEnd();
  const packet = writeHandoff(root, snoutDir, {
    objective: "Review the defect read-only.", investigation: finding,
    sourceHarness: "claude", sourceModel: "claude-sonnet-5-5",
  }, { sessionId: "review-numbers", review: true });
  for (const target of ["claude", "codex"]) {
    const {prompt, tokensEst} = cli(["handoff", "to", target, "--id", packet.id, "--json"]);
    assert.ok(tokensEst <= 450 && prompt.includes(packet.id));
    for (const quote of ["Confirmed.", "src/scan.ts:42", steps, cause, edge]) {
      assert.ok(prompt.includes(quote), quote + "\n" + prompt);
    }
  }
  assert.equal(cli(["handoff", "load", "--id", packet.id, "--json"]).packet.investigation, finding);
});

test("role- and domain-prefixed standing decisions survive extraction into handoffs", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const file = join(root, "role-decisions.jsonl");
  const maintainer = "Maintainer decision for the implementer in the next session: keep the public router signature unchanged and add HandoffReg_ROUTER_42.";
  const team = "Team policy for auth routes: reject expired tokens with HTTP 401.";
  const security = "Security requirement: never log bearer headers in middleware.";
  const prompt = [
    "Investigate the router failure and leave the working tree clean.",
    maintainer,
    team,
    security,
    "What is the team policy for retries?",
    "Team policy changed yesterday without notice.",
  ].join("\n");
  const rows = [
    { type: "user", message: { content: prompt } },
    { type: "assistant", message: { content: [{ type: "text", text: "Root cause located in src/export.py." }] } },
  ];
  writeFileSync(file, rows.map(JSON.stringify).join("\n"));
  const facts = sessionFacts(file, root);
  assert.deepEqual(facts.decisions, [maintainer, team, security]);
  const packet = handoffFromFacts(root, snoutDir, facts, {
    agent: "claude",
    model: "claude-sonnet-5-5",
    branch: "main",
    session: "role-prefix",
  });
  assert.ok(packet);
  assert.deepEqual(packet.decisions.map((item) => item.text), [maintainer, team, security]);
  const compact = cli(["handoff", "to", "codex", "--id", packet.id, "--json"]);
  assert.match(compact.prompt, /HandoffReg_ROUTER_42/);
});

test("snout_handoff_read and renderHandoff clip long openTasks and testStatus at word boundaries without mid-word slicing", (t) => {
  const { root, snoutDir, cli } = makeRepo(t);
  const longResult =
    "PR #51 6/6 CI green on main@584c9d7; scheduled nightly 52120444212 green in 1m14s; held-out secret F1 1.000, macro F1 0.972, false-deny 0.0%";
  const veryLongResult =
    "Verification suite completed cleanly across Windows, macOS, and Linux matrix runners with zero flaky retries, full compatibility checks, and deterministic held-out evaluation coverage reaching 1.000 macro precision and recall across every repository fixture.";
  const longTask =
    "Extend harness verification to support Go, Vitest, pytest, and Cargo runners with strict fail-closed command validation, ANSI stripping, and comprehensive regression tests covering pipelines, chains, redirects, and incomplete summaries across platforms.";
  const pkt = writeHandoff(root, snoutDir, {
    objective: "Verify clean word-boundary clipping across handoff render and MCP read paths.",
    sourceHarness: "antigravity",
    sourceModel: "gemini-4-neon",
    branch: "main",
    testStatus: {
      command: "npm run verify && node scripts/compat.mjs",
      result: longResult,
      passed: true,
    },
    openTasks: [
      longTask,
      "Add root-only third_party and 3rdparty vendor directory detection while preserving readable nested scripts/third_party paths in tier-0 rules.",
    ],
  });

  // 1. Full MCP snout_handoff_read preserves 141-char testStatus.result verbatim without 60%…30% mid-word slicing.
  const mcpReq = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "snout_handoff_read", arguments: { id: pkt.id } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const mcpOut = spawnSync(process.execPath, [CLI, "mcp", root, "--tools", "snout_handoff_read"], {
    cwd: root,
    env: { ...process.env, SNOUT_DIR: snoutDir, SNOUT_IMPORT: "off" },
    input: mcpReq,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(mcpOut.status, 0, mcpOut.stderr);
  const mcpReplies = mcpOut.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const readText = mcpReplies.find((r) => r.id === 2)?.result?.content?.[0]?.text ?? "";
  assert.ok(readText.includes(longResult), `expected full 141-char testStatus.result in snout_handoff_read:\n${readText}`);
  assert.doesNotMatch(readText, /[A-Za-z0-9]…[A-Za-z0-9]/, `mid-word head…tail slicing leaked into snout_handoff_read:\n${readText}`);

  // 2. When testStatus.result or openTasks exceed hard caps, writeHandoff and compact handoffView clip at word boundaries.
  const overCap = writeHandoff(root, snoutDir, {
    objective: "Check over-cap testStatus and openTasks clipping.",
    sourceHarness: "claude",
    testStatus: { command: "npm run verify", result: veryLongResult, passed: true },
    openTasks: [longTask],
  });
  assert.doesNotMatch(overCap.testStatus.result, /[A-Za-z0-9]…[A-Za-z0-9]/);
  assert.ok(veryLongResult.startsWith(overCap.testStatus.result.replace(/…$/, "") + " ") || overCap.testStatus.result.endsWith("."));
  assert.doesNotMatch(overCap.openTasks[0], /[A-Za-z0-9]…[A-Za-z0-9]/);
  assert.ok(longTask.startsWith(overCap.openTasks[0].replace(/…$/, "") + " ") || overCap.openTasks[0].endsWith("."));

  const compact = cli(["handoff", "to", "codex", "--id", overCap.id, "--json"]);
  assert.doesNotMatch(compact.prompt, /[A-Za-z0-9]…[A-Za-z0-9]/, `compact handoff mid-word clipped:\n${compact.prompt}`);

  // 3. renderHandoff with tight budgets clips overflowing pendingLines and body at word boundaries.
  const loaded = loadLatestHandoff(root, snoutDir, { id: pkt.id });
  assert.ok(loaded);
  const tightPending = renderHandoff(loaded.packet, loaded.drift, 320, { dirty: new Set(), utf8: true });
  for (const line of tightPending.split("\n")) {
    if (!line.startsWith("- Next: ")) continue;
    const body = line.slice("- Next: ".length).replace(/…$/, "");
    assert.ok(
      loaded.packet.openTasks.some((t) => t === body || t.startsWith(body + " ")),
      `pending task clipped mid-word: ${line}`,
    );
  }
  const tightBody = renderHandoff(loaded.packet, loaded.drift, 260);
  const lastLine = tightBody.split("\n").at(-1) ?? "";
  if (lastLine.endsWith("…")) {
    const stem = lastLine.slice(0, -1).trim();
    const fullRender = renderHandoff(loaded.packet, loaded.drift, 4000);
    const idx = fullRender.indexOf(stem);
    assert.ok(idx >= 0, `clipped line stem not found in full render: ${lastLine}`);
    const nextChar = fullRender[idx + stem.length];
    assert.ok(!nextChar || /\s/.test(nextChar), `renderHandoff body clipped mid-word: ${lastLine}`);
  }
});
