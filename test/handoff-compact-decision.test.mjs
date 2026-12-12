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
