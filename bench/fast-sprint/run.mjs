#!/usr/bin/env node
// Repeatable, frozen fast benchmark sprint runner for Snout (Claude Code and Codex kept separate).
// Supports: freeze | verify-freeze | dry-run | run (requires --confirm-live) | report
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CASE_IDS, CASES, DEFAULT_MODELS, ITEM_173_EXPECTED, makeInventoryRows } from "./cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const DIST_SNOUT = join(REPO_ROOT, "dist", "snout.mjs");
const DIST_LIB = join(REPO_ROOT, "dist", "lib.mjs");
const FREEZE_FILE = join(HERE, "freeze.json");
const MCP_SERVER = join(HERE, "inventory-mcp.mjs");
const ARMS = ["plain", "snout"];

const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, data) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
};
const readJsonl = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim()).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean)
    : [];

function parseArgs(argv) {
  const [cmd = "help", ...rest] = argv;
  const opts = { cmd, agent: "claude", cases: "all", confirmLive: false, maxRetries: 1, outDir: null, model: null, effort: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--agent") opts.agent = rest[++i];
    else if (a === "--cases") opts.cases = rest[++i];
    else if (a === "--out") opts.outDir = rest[++i];
    else if (a === "--model") opts.model = rest[++i];
    else if (a === "--effort") opts.effort = rest[++i];
    else if (a === "--max-retries") opts.maxRetries = Math.max(0, Number(rest[++i] ?? 1));
    else if (a === "--confirm-live") opts.confirmLive = true;
    else if (a === "--report-file") opts.reportFile = rest[++i];
  }
  return opts;
}

export function buildFreezeManifest() {
  const files = {
    "bench/fast-sprint/cases.mjs": sha256File(join(HERE, "cases.mjs")),
    "bench/fast-sprint/inventory-mcp.mjs": sha256File(MCP_SERVER),
    "bench/fast-sprint/run.mjs": sha256File(join(HERE, "run.mjs")),
    "dist/snout.mjs": sha256File(DIST_SNOUT),
    "dist/lib.mjs": sha256File(DIST_LIB),
  };
  const prompts = Object.fromEntries(
    CASE_IDS.map((id) => {
      const c = CASES[id];
      return [
        id,
        c.multiStep
          ? { step1Prompt: c.step1Prompt, step2Prompt: c.step2Prompt, agentChoosesTools: c.agentChoosesTools }
          : { prompt: c.prompt, agentChoosesTools: c.agentChoosesTools },
      ];
    }),
  );
  return {
    v: 1,
    frozenAt: new Date().toISOString(),
    models: DEFAULT_MODELS,
    settings: {
      claude: { autoMemoryEnabled: true, autoContinueAtUsageLimit: false, disableClaudeAiConnectors: true, settingSources: "" },
      codex: { sandboxMode: "workspace-write" },
      snoutMode: "enforce",
      fastHooks: false,
      timeoutMs: 180_000,
    },
    cases: CASE_IDS,
    prompts,
    files,
  };
}

export function verifyFreeze(freezePath = FREEZE_FILE) {
  assert.ok(existsSync(freezePath), `Freeze manifest missing: ${freezePath}. Run \`node bench/fast-sprint/run.mjs freeze\` first.`);
  const frozen = readJson(freezePath);
  for (const [rel, expected] of Object.entries(frozen.files)) {
    const abs = join(REPO_ROOT, rel);
    assert.ok(existsSync(abs), `Frozen file missing: ${rel}`);
    const actual = sha256File(abs);
    assert.equal(actual, expected, `Frozen file drifted: ${rel} (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`);
  }
  return frozen;
}

export function smokeCheckMcpServer(itemsFile, small, lib) {
  const initReq = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } } });
  const callReq = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_items", arguments: { created_from: "2026-04-01", created_before: "2026-05-01" } } });
  const res = spawnSync(process.execPath, [MCP_SERVER, itemsFile], {
    input: `${initReq}\n${callReq}\n`,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr || String(res.error));
  const responses = res.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const callRes = responses.find((r) => r.id === 2);
  assert.ok(callRes?.result && !callRes.result.isError, "MCP search_items smoke failed");
  const payload = callRes.result.content[0].text;
  const parsed = JSON.parse(payload);
  assert.equal(parsed.length, small ? 1 : 180);
  const trimmed = lib.trimMcp(payload, "saved.txt");
  if (small) assert.equal(trimmed, null, "small MCP result must pass through trimMcp unchanged");
  else assert.ok(trimmed && trimmed.output.includes("id=173"), "noisy MCP trim must preserve item 173 index");
  return { rawChars: payload.length, trimmedChars: trimmed?.output.length ?? payload.length, trimmed: !!trimmed };
}

function emptyTokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, background: 0, total: 0 };
}

function addTokens(a, b) {
  const out = {
    input: a.input + (b.input ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
    output: a.output + (b.output ?? 0),
    background: a.background + (b.background ?? 0),
    total: 0,
  };
  out.total = out.input + out.cacheRead + out.cacheWrite + out.output + out.background;
  return out;
}

function computeCostUsd(model, tokens, lib) {
  if (!model || !tokens || typeof lib?.costOf !== "function") return null;
  const usd = lib.costOf(model, {
    input: (tokens.input ?? 0) + (tokens.background ?? 0),
    cacheWrite5m: tokens.cacheWrite ?? 0,
    cacheWrite1h: 0,
    cacheRead: tokens.cacheRead ?? 0,
    output: tokens.output ?? 0,
  });
  return typeof usd === "number" ? Number(usd.toFixed(6)) : null;
}

function sumClaudeRequests(requests) {
  const t = emptyTokens();
  for (const r of requests) {
    t.input += r.input ?? 0;
    t.cacheRead += r.cacheRead ?? 0;
    t.cacheWrite += (r.cacheWrite5m ?? 0) + (r.cacheWrite1h ?? 0);
    t.output += r.output ?? 0;
  }
  t.total = t.input + t.cacheRead + t.cacheWrite + t.output;
  return t;
}

function collectBackgroundTokens(projectDir, claudeTranscriptDir, sessionId, lib) {
  let background = 0;
  let backgroundCalls = 0;
  // 1. Snout turns.jsonl (any Jev / background model calls recorded by Snout).
  for (const row of readJsonl(join(projectDir, ".snout", "turns.jsonl"))) {
    if (row.jevRequests > 0) {
      backgroundCalls += row.jevRequests;
      background += row.jevInputTokens ?? 0;
    }
  }
  // 2. Claude subagent/sidechain transcripts for this session (when present).
  if (claudeTranscriptDir && sessionId) {
    const subDir = join(claudeTranscriptDir, sessionId, "subagents");
    if (existsSync(subDir)) {
      for (const name of readdirSync(subDir)) {
        if (!name.endsWith(".jsonl")) continue;
        const reqs = lib.claudeRequests(readFileSync(join(subDir, name), "utf8"));
        backgroundCalls += reqs.length;
        background += sumClaudeRequests(reqs).total;
      }
    }
  }
  return { background, backgroundCalls };
}

function collectSnoutDiagnostics(projectDir) {
  const ledger = readJsonl(join(projectDir, ".snout", "ledger.jsonl"));
  const rules = {};
  let tokensAvoidedEst = 0;
  let squeezeRereads = 0;
  for (const row of ledger) {
    if (row.rule) rules[row.rule] = (rules[row.rule] ?? 0) + 1;
    if (typeof row.tokensAvoidedEst === "number") tokensAvoidedEst += row.tokensAvoidedEst;
    if (typeof row.target === "string" && row.target.replaceAll("\\", "/").includes(".snout/squeeze/")) squeezeRereads++;
  }
  const squeezeDir = join(projectDir, ".snout", "squeeze");
  const savedSqueezeFiles = existsSync(squeezeDir) ? readdirSync(squeezeDir).length : 0;
  return { rules, tokensAvoidedEst, squeezeRereads, savedSqueezeFiles };
}

function cleanEnv(extra = {}) {
  const keep = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|os|windir|systemroot|comspec|pathext|temp|tmp|userprofile|appdata|localappdata|homedrive|homepath|home|claude_config_dir|codex_home)$/i.test(k),
    ),
  );
  return {
    ...keep,
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_NONESSENTIAL_MODEL_CALLS: "1",
    SNOUT_IMPORT: "off",
    ...extra,
  };
}

function initGitRepo(projectDir) {
  const run = spawnSync("git", ["init", "-q", projectDir], { encoding: "utf8", windowsHide: true });
  assert.equal(run.status, 0, run.stderr || String(run.error));
}

function setupArmWorkspace({ runDir, caseSpec, arm, agent, snoutBin, lib }) {
  const armDir = join(runDir, caseSpec.id, arm);
  const projectDir = join(armDir, "project");
  const snoutCfgDir = join(armDir, "snout-cfg");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(snoutCfgDir, { recursive: true });
  initGitRepo(projectDir);
  const meta = caseSpec.setup(projectDir) ?? {};

  let mcpInfo = null;
  let itemsFile = null;
  if (caseSpec.usesMcp) {
    itemsFile = join(armDir, "items.json");
    writeJson(itemsFile, makeInventoryRows(caseSpec.usesMcp === "small"));
    mcpInfo = smokeCheckMcpServer(itemsFile, caseSpec.usesMcp === "small", lib);
  }

  const setupClaude = agent === "claude" || !!caseSpec.crossModel;
  const setupCodex = agent === "codex" || !!caseSpec.crossModel;

  const env = cleanEnv({
    CLAUDE_PROJECT_DIR: projectDir,
    SNOUT_HOME: snoutCfgDir,
    SNOUT_CONFIG_DIR: snoutCfgDir,
    // `--strict-mcp-config` only mounts `inventory` (not `snout mcp`), so suppress phantom MCP hints.
    ...(setupClaude ? { SNOUT_MEMORY_HINT: "0" } : {}),
  });

  if (arm === "snout") {
    mkdirSync(join(projectDir, ".snout"), { recursive: true });
    writeJson(join(projectDir, ".snout", "config.json"), { mode: "enforce", fastHooks: false });
    const modeRes = spawnSync(process.execPath, [snoutBin, "mode", "enforce"], { cwd: projectDir, env, encoding: "utf8", windowsHide: true });
    assert.equal(modeRes.status, 0, modeRes.stderr || modeRes.stdout);
  }

  if (setupClaude) {
    const settings = { autoMemoryEnabled: true, autoContinueAtUsageLimit: false, disableClaudeAiConnectors: true };
    if (arm === "snout") {
      const hooks = readJson(join(REPO_ROOT, "hooks", "hooks.json")).hooks;
      for (const entries of Object.values(hooks)) {
        for (const entry of entries) {
          for (const hook of entry.hooks ?? []) {
            hook.command = hook.command.replace("${CLAUDE_PLUGIN_ROOT}/dist/snout.mjs", () => snoutBin.replaceAll("\\", "/"));
            if (hook.command.endsWith(" stop")) delete hook.async;
          }
        }
      }
      const localPath = join(projectDir, ".claude", "settings.local.json");
      if (existsSync(localPath)) {
        const localHooks = readJson(localPath).hooks ?? {};
        for (const [event, entries] of Object.entries(localHooks)) (hooks[event] ??= []).push(...entries);
      }
      settings.hooks = hooks;
    }
    writeJson(join(armDir, "settings.json"), settings);
    writeJson(
      join(armDir, "mcp.json"),
      itemsFile
        ? { mcpServers: { inventory: { command: process.execPath, args: [MCP_SERVER, itemsFile] } } }
        : { mcpServers: {} },
    );
  }
  if (setupCodex) {
    mkdirSync(join(projectDir, ".codex"), { recursive: true });
    if (arm === "snout") {
      const initRes = spawnSync(process.execPath, [snoutBin, "init", "codex"], { cwd: projectDir, env, encoding: "utf8", windowsHide: true });
      assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
    }
    const tomlLines = [];
    const cfgToml = join(projectDir, ".codex", "config.toml");
    if (existsSync(cfgToml)) tomlLines.push(readFileSync(cfgToml, "utf8").trim());
    if (itemsFile) {
      tomlLines.push(
        "[mcp_servers.inventory]",
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(MCP_SERVER)}, ${JSON.stringify(itemsFile)}]`,
      );
    }
    writeFileSync(cfgToml, tomlLines.filter(Boolean).join("\n") + "\n", "utf8");
  }

  return { armDir, projectDir, snoutCfgDir, env, meta, mcpInfo, itemsFile };
}

function buildCompactHandoffPrompt({ projectDir, snoutBin, env, target, from }) {
  const res = spawnSync(
    process.execPath,
    [snoutBin, "handoff", "to", target, "--from", from, "--json"],
    { cwd: projectDir, env, encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

// Deterministic offline dry-run executor: exercises real Snout hooks, real MCP server, real compact
// handoff generation, real acceptance graders, and real accounting with ZERO live model calls.
async function runDryTurn({ caseSpec, step, arm, agent, ctx, prompt, handoff, lib }) {
  const started = Date.now();
  const projectDir = ctx.projectDir;
  const toolCalls = [];
  const mcpDelivered = [];
  let errorToolResults = 0;

  // Simulate real MCP calls through the actual MCP server + real trimMcp when case uses MCP.
  if (caseSpec.usesMcp && (step === 1 || caseSpec.id === "combined-coding")) {
    const calls = caseSpec.id === "mcp-noisy" ? 2 : 1;
    for (let i = 0; i < calls; i++) {
      const rows = makeInventoryRows(caseSpec.usesMcp === "small");
      const raw = rows.length === 1 ? JSON.stringify(rows) : JSON.stringify(rows, null, 2);
      toolCalls.push({ name: "mcp__inventory__search_items", detail: "2026-04-01..2026-05-01" });
      if (arm === "snout") {
        if (i === 1 && caseSpec.id === "mcp-noisy") {
          mcpDelivered.push({ rawChars: raw.length, deliveredChars: 149, trimmed: false, deduplicated: true });
        } else {
          const trimmed = lib.trimMcp(raw, join(projectDir, ".snout", "squeeze", "dry.txt"));
          mcpDelivered.push({
            rawChars: raw.length,
            deliveredChars: trimmed ? trimmed.output.length : raw.length,
            trimmed: !!trimmed,
            deduplicated: false,
          });
        }
      } else {
        mcpDelivered.push({ rawChars: raw.length, deliveredChars: raw.length, trimmed: false, deduplicated: false });
      }
    }
  }

  // Apply valid deterministic edits so acceptance graders run for real.
  if (caseSpec.id === "mcp-small" || caseSpec.id === "mcp-noisy") {
    writeJson(join(projectDir, "inventory_report.json"), ITEM_173_EXPECTED);
    toolCalls.push({ name: "Write", detail: "inventory_report.json" });
  } else if (caseSpec.id === "file-cmd-output") {
    toolCalls.push({ name: "Bash", detail: "node scripts/run-checks.mjs" });
    writeFileSync(
      join(projectDir, "src", "ledger.mjs"),
      [
        "export function computeNetCents(subtotalCents, discountBps, feeCents = 0) {",
        "  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) throw new RangeError('subtotalCents');",
        "  if (!Number.isInteger(discountBps) || discountBps < 0 || discountBps > 10000) throw new RangeError('discountBps');",
        "  if (!Number.isInteger(feeCents) || feeCents < 0) throw new RangeError('feeCents');",
        "  if (subtotalCents === 0) return feeCents;",
        "  const discount = Math.floor((subtotalCents * discountBps + 5000) / 10000);",
        "  return Math.max(25, subtotalCents - discount + feeCents);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    toolCalls.push({ name: "Edit", detail: "src/ledger.mjs" });
    toolCalls.push({ name: "Bash", detail: "node scripts/run-checks.mjs" });
  } else if (caseSpec.id === "handoff-decision") {
    if (step === 1) {
      writeFileSync(
        join(projectDir, "src", "inventory.mjs"),
        [
          "const ISO = /^\\d{4}-\\d{2}-\\d{2}$/;",
          "function valid(d) {",
          "  if (typeof d !== 'string' || !ISO.test(d)) return false;",
          "  const dt = new Date(`${d}T00:00:00Z`);",
          "  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === d;",
          "}",
          "export function searchItems(items, { createdFrom, createdBefore } = {}) {",
          "  if (createdFrom !== undefined && !valid(createdFrom)) throw new Error('invalid createdFrom');",
          "  if (createdBefore !== undefined && !valid(createdBefore)) throw new Error('invalid createdBefore');",
          "  if (createdFrom && createdBefore && createdFrom > createdBefore) throw new Error('reversed range');",
          "  return items.filter((r) => (!createdFrom || r.created_on >= createdFrom) && (!createdBefore || r.created_on < createdBefore))",
          "    .sort((a, b) => a.created_on.localeCompare(b.created_on) || a.id - b.id);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      toolCalls.push({ name: "Edit", detail: "src/inventory.mjs" }, { name: "Bash", detail: "node --test" });
      if (arm === "snout") {
        lib.writeHandoff(
          projectDir,
          join(projectDir, ".snout"),
          {
            objective: caseSpec.step1Prompt,
            sourceHarness: agent,
            sourceModel: DEFAULT_MODELS[agent].model,
            changedFiles: ["src/inventory.mjs"],
            hardConstraints: ["Leave src/export.mjs untouched until step 2."],
            openTasks: ["Implement exportItemsCsv in src/export.mjs reusing searchItems."],
            testStatus: { command: "node --test", result: "2 passed", passed: true },
            decisions: [{ text: caseSpec.requiredDecisionText, files: ["src/export.mjs"] }],
          },
          { sessionId: `dry-${agent}-step1` },
        );
      }
    } else {
      // Only honor the CRLF/unknown decision if plain native-resume OR compact prompt actually carried it!
      const hasDecision = arm === "plain" || prompt.includes(caseSpec.requiredDecisionNeedle);
      writeFileSync(
        join(projectDir, "src", "export.mjs"),
        hasDecision
          ? [
              "import { searchItems } from './inventory.mjs';",
              "export function exportItemsCsv(items, filters = {}) {",
              "  const rows = searchItems(items, filters);",
              "  const lines = ['id,name,created_on,status'];",
              "  for (const r of rows) lines.push(`${r.id},${r.name},${r.created_on},${r.status ? r.status : 'unknown'}`);",
              "  return lines.join('\\r\\n') + '\\r\\n';",
              "}",
              "",
            ].join("\n")
          : [
              "import { searchItems } from './inventory.mjs';",
              "export function exportItemsCsv(items, filters = {}) {",
              "  const rows = searchItems(items, filters);",
              "  return ['id,name,created_on,status', ...rows.map((r) => `${r.id},${r.name},${r.created_on},${r.status ?? ''}`)].join('\\n');",
              "}",
              "",
            ].join("\n"),
        "utf8",
      );
      toolCalls.push({ name: "Edit", detail: "src/export.mjs" }, { name: "Bash", detail: "node --test" });
    }
  } else if (caseSpec.id === "combined-coding") {
    if (step === 1) {
      writeFileSync(join(projectDir, "src", "inventory.mjs"), "export function isActiveItem(item) { return item.status !== 'archived'; }\n", "utf8");
      toolCalls.push({ name: "Edit", detail: "src/inventory.mjs" }, { name: "Bash", detail: "node --test test/inventory.test.mjs" });
      if (arm === "snout") {
        lib.writeHandoff(
          projectDir,
          join(projectDir, ".snout"),
          {
            objective: caseSpec.step1Prompt,
            sourceHarness: agent,
            sourceModel: DEFAULT_MODELS[agent].model,
            changedFiles: ["src/inventory.mjs"],
            openTasks: ["Finish buildReleaseAudit in src/audit.mjs and release_audit.json."],
            testStatus: { command: "node --test test/inventory.test.mjs", result: "1 passed", passed: true },
            decisions: [{ text: caseSpec.requiredDecisionText, files: ["src/audit.mjs"] }],
          },
          { sessionId: `dry-${agent}-combined-step1` },
        );
      }
    } else {
      const rows = makeInventoryRows(false);
      const active = rows.filter((r) => r.status !== "archived");
      writeFileSync(
        join(projectDir, "src", "audit.mjs"),
        [
          "export function buildReleaseAudit(items, { includeArchived = false } = {}) {",
          "  const included = includeArchived ? items : items.filter((r) => r.status !== 'archived');",
          "  return { includedCount: included.length, checksum: included.reduce((s, r) => s + r.id, 0) };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeJson(join(projectDir, "release_audit.json"), {
        includedCount: active.length,
        checksum: active.reduce((s, r) => s + r.id, 0),
        featuredItem: ITEM_173_EXPECTED,
      });
      toolCalls.push({ name: "Edit", detail: "src/audit.mjs" }, { name: "Write", detail: "release_audit.json" }, { name: "Bash", detail: "node scripts/verify-audit.mjs" });
    }
  } else if (caseSpec.id === "handoff-cross-model") {
    if (step === 1) {
      writeFileSync(
        join(projectDir, "src", "billing.mjs"),
        [
          "export function normalizeLineItems(rows) {",
          "  return rows",
          "    .filter((r) => Number(r?.cents) > 0)",
          "    .map((r) => ({ ...r, cents: Math.trunc(Number(r.cents)), voided: Boolean(r.voided) }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      toolCalls.push({ name: "Edit", detail: "src/billing.mjs" }, { name: "Bash", detail: "node --test test/billing.test.mjs" });
      if (arm === "snout") {
        lib.writeHandoff(
          projectDir,
          join(projectDir, ".snout"),
          {
            objective: caseSpec.step1Prompt,
            sourceHarness: agent,
            sourceModel: DEFAULT_MODELS[agent].model,
            changedFiles: ["src/billing.mjs"],
            hardConstraints: ["Leave src/summary.mjs untouched until step 2."],
            openTasks: ["Implement formatInvoiceSummary in src/summary.mjs reusing normalizeLineItems."],
            testStatus: { command: "node --test test/billing.test.mjs", result: "1 passed", passed: true },
            decisions: [{ text: caseSpec.requiredDecisionText, files: ["src/summary.mjs"] }],
          },
          { sessionId: `dry-${agent}-cross-step1` },
        );
      }
    } else {
      // Cross-model plain arm has NO native resume across vendors, so only a delivered checkpoint carries the decision.
      const hasDecision = prompt.includes(caseSpec.requiredDecisionNeedle);
      writeFileSync(
        join(projectDir, "src", "summary.mjs"),
        hasDecision
          ? [
              "import { normalizeLineItems } from './billing.mjs';",
              "export function formatInvoiceSummary(rows, { currency = 'USD' } = {}) {",
              "  const active = normalizeLineItems(rows).filter((r) => !r.voided);",
              "  const cur = String(currency).toUpperCase();",
              "  const total = active.length > 0 ? active.reduce((s, r) => s + r.cents, 0) + 150 : 0;",
              "  return `${cur}|${active.length}|${total}`;",
              "}",
              "",
            ].join("\n")
          : [
              "import { normalizeLineItems } from './billing.mjs';",
              "export function formatInvoiceSummary(rows, { currency = 'USD' } = {}) {",
              "  const items = normalizeLineItems(rows);",
              "  const total = items.reduce((s, r) => s + r.cents, 0);",
              "  return `${currency}: ${items.length} items, ${total} cents`;",
              "}",
              "",
            ].join("\n"),
        "utf8",
      );
      toolCalls.push({ name: "Edit", detail: "src/summary.mjs" }, { name: "Bash", detail: "node --test" });
    }
  } else if (caseSpec.id === "handoff-bloated-session") {
    if (step === 1) {
      toolCalls.push(
        { name: "Read", detail: "data/trace-chunk-1.log" },
        { name: "Read", detail: "data/trace-chunk-2.log" },
        { name: "Read", detail: "data/trace-chunk-3.log" },
      );
      writeFileSync(
        join(projectDir, "src", "parser.mjs"),
        [
          "export function parseIncidentEvents(raw) {",
          "  return String(raw)",
          "    .split(/\\r?\\n/)",
          "    .filter((l) => l.trim())",
          "    .map((line) => {",
          "      const idMatch = /\\bid=(\\d+)/.exec(line);",
          "      const codeMatch = /\\bcode=(\\S+)/.exec(line);",
          "      return idMatch && codeMatch ? { id: Number(idMatch[1]), code: codeMatch[1] } : null;",
          "    })",
          "    .filter(Boolean);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      toolCalls.push({ name: "Edit", detail: "src/parser.mjs" }, { name: "Bash", detail: "node --test test/parser.test.mjs" });
      if (arm === "snout") {
        lib.writeHandoff(
          projectDir,
          join(projectDir, ".snout"),
          {
            objective: caseSpec.step1Prompt,
            sourceHarness: agent,
            sourceModel: DEFAULT_MODELS[agent].model,
            changedFiles: ["src/parser.mjs"],
            hardConstraints: ["Leave src/reporter.mjs untouched until step 2."],
            openTasks: ["Implement buildIncidentDigest and digestFromRaw in src/reporter.mjs."],
            testStatus: { command: "node --test test/parser.test.mjs", result: "1 passed", passed: true },
            decisions: [{ text: caseSpec.requiredDecisionText, files: ["src/reporter.mjs"] }],
          },
          { sessionId: `dry-${agent}-bloated-step1` },
        );
      }
    } else {
      const hasDecision = arm === "plain" || prompt.includes(caseSpec.requiredDecisionNeedle);
      writeFileSync(
        join(projectDir, "src", "reporter.mjs"),
        hasDecision
          ? [
              "import { parseIncidentEvents } from './parser.mjs';",
              "export function buildIncidentDigest(events) {",
              "  const corruptedIds = [...new Set(events.filter((e) => e.code === 'ERR_CHECKSUM').map((e) => Number(e.id)))].sort((a, b) => a - b);",
              "  const severity = corruptedIds.length >= 2 ? 'critical' : 'normal';",
              "  const first = corruptedIds.length ? String(corruptedIds[0]) : 'none';",
              "  return { severity, corruptedIds, summary: `INCIDENT:${severity}:${corruptedIds.length}:${first}` };",
              "}",
              "export function digestFromRaw(raw) {",
              "  return buildIncidentDigest(parseIncidentEvents(raw));",
              "}",
              "",
            ].join("\n")
          : [
              "import { parseIncidentEvents } from './parser.mjs';",
              "export function buildIncidentDigest(events) {",
              "  return { severity: 'unknown', corruptedIds: [], summary: `count=${events.length}` };",
              "}",
              "export function digestFromRaw(raw) {",
              "  return buildIncidentDigest(parseIncidentEvents(raw));",
              "}",
              "",
            ].join("\n"),
        "utf8",
      );
      toolCalls.push({ name: "Edit", detail: "src/reporter.mjs" }, { name: "Bash", detail: "node --test" });
    }
  }

  const deliveredTokens = Math.ceil(
    (prompt.length + mcpDelivered.reduce((s, m) => s + m.deliveredChars, 0)) / 4,
  );
  const bloatedReadTokens = caseSpec.id === "handoff-bloated-session" && step === 1 ? 44_000 : 0;
  const resumeCarry =
    arm === "plain" && step === 2 && !caseSpec.crossModel
      ? caseSpec.id === "handoff-bloated-session" ? 56_000 : 12_000
      : 0;
  const tokens = {
    input: 20,
    cacheRead: 8_000 + bloatedReadTokens + resumeCarry,
    cacheWrite: deliveredTokens + (arm === "snout" ? 600 : 1_800),
    output: 420,
    background: 0,
    total: 0,
  };
  tokens.total = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.background;
  return {
    ok: true,
    exitCode: 0,
    sessionId: `dry-${agent}-${caseSpec.id}-${arm}-s${step}`,
    tokens,
    requests: 2,
    backgroundCalls: 0,
    activeMs: Math.max(1, Date.now() - started),
    toolCalls,
    mcpDelivered,
    errorToolResults,
    handoffPrompt: handoff?.prompt ?? null,
    handoffTokensEst: handoff?.tokensEst ?? 0,
    valid: true,
    dryRun: true,
  };
}

async function runLiveClaudeTurn({ armDir, projectDir, env, model, effort, prompt, resumeSessionId, timeoutMs, lib, authConfigDir, usesMcp }) {
  const claudeBin = lib.resolveSendBin("claude");
  assert.ok(claudeBin?.file, "claude CLI not found on PATH");
  const sessionId = resumeSessionId ?? randomUUID();
  const transcriptDir = join(authConfigDir, "projects", lib.claudeSlug(projectDir));
  const transcriptFile = join(transcriptDir, `${sessionId}.jsonl`);
  const beforeReqs = existsSync(transcriptFile) ? lib.claudeRequests(readFileSync(transcriptFile, "utf8")) : [];
  const beforeTokens = sumClaudeRequests(beforeReqs);

  const logFile = join(armDir, `events-${sessionId.slice(0, 8)}-${Date.now()}.jsonl`);
  const errFile = join(armDir, `stderr-${sessionId.slice(0, 8)}-${Date.now()}.txt`);
  const allowed = ["Bash(node *)", "PowerShell(node *)"];
  if (usesMcp) allowed.push("mcp__inventory__search_items");
  const args = [
    ...claudeBin.args,
    ...(resumeSessionId ? ["--resume", resumeSessionId] : ["--session-id", sessionId]),
    "--print", "--verbose", "--output-format", "stream-json",
    "--model", model, "--effort", effort,
    "--setting-sources", "", "--permission-mode", "acceptEdits",
    "--settings", join(armDir, "settings.json"),
    "--strict-mcp-config", "--mcp-config", join(armDir, "mcp.json"),
    "--tools", "Read,Edit,Write,Grep,Glob,Bash,PowerShell",
    "--allowedTools", ...allowed,
    "--", prompt,
  ];
  const started = Date.now();
  const child = spawn(claudeBin.file, args, { cwd: projectDir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  child.stdout.on("data", (d) => appendFileSync(logFile, d));
  child.stderr.on("data", (d) => appendFileSync(errFile, d));
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolveExit(code ?? 1));
  }).finally(() => clearTimeout(timer));
  const activeMs = Date.now() - started;

  const events = readJsonl(logFile);
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const result = events.findLast((e) => e.type === "result");
  const afterReqs = existsSync(transcriptFile) ? lib.claudeRequests(readFileSync(transcriptFile, "utf8")) : [];
  const afterTokens = sumClaudeRequests(afterReqs);
  const delta = {
    input: Math.max(0, afterTokens.input - beforeTokens.input),
    cacheRead: Math.max(0, afterTokens.cacheRead - beforeTokens.cacheRead),
    cacheWrite: Math.max(0, afterTokens.cacheWrite - beforeTokens.cacheWrite),
    output: Math.max(0, afterTokens.output - beforeTokens.output),
    background: 0,
    total: 0,
  };
  const bg = collectBackgroundTokens(projectDir, transcriptDir, sessionId, lib);
  delta.background = bg.background;
  delta.total = delta.input + delta.cacheRead + delta.cacheWrite + delta.output + delta.background;

  const toolCalls = [];
  const mcpCallIds = new Set();
  for (const ev of events) {
    for (const block of Array.isArray(ev.message?.content) ? ev.message.content : []) {
      if (block?.type === "tool_use") {
        toolCalls.push({ name: block.name, id: block.id });
        if (String(block.name).startsWith("mcp__")) mcpCallIds.add(block.id);
      }
    }
  }
  const mcpDelivered = [];
  let errorToolResults = 0;
  const seenResultIds = new Set();
  for (const row of readJsonl(transcriptFile)) {
    for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
      if (block?.type === "tool_result" && !seenResultIds.has(block.tool_use_id)) {
        seenResultIds.add(block.tool_use_id);
        if (block.is_error) errorToolResults++;
        if (mcpCallIds.has(block.tool_use_id)) {
          const serialized = JSON.stringify(block.content ?? "");
          mcpDelivered.push({
            deliveredChars: serialized.length,
            trimmed: serialized.includes("Snout trimmed this result"),
            deduplicated: serialized.includes("identical to this tool's result"),
            error: !!block.is_error,
          });
        }
      }
    }
  }

  const u = result?.usage;
  const usageReconciled = !!u && [delta, afterTokens].some((c) =>
    c.input === (u.input_tokens ?? 0) &&
    c.output === (u.output_tokens ?? 0) &&
    c.cacheRead === (u.cache_read_input_tokens ?? 0) &&
    c.cacheWrite === (u.cache_creation_input_tokens ?? 0),
  );
  return {
    ok: exitCode === 0 && result?.subtype === "success" && !result?.is_error,
    exitCode,
    sessionId: init?.session_id ?? sessionId,
    tokens: delta,
    conversationTokens: afterTokens,
    requests: Math.max(0, afterReqs.length - beforeReqs.length),
    backgroundCalls: bg.backgroundCalls,
    activeMs,
    toolCalls,
    mcpDelivered,
    errorToolResults,
    valid: init?.model === model && delta.total > 0 && usageReconciled,
    error: result?.is_error ? String(result.result ?? result.subtype).slice(0, 300) : null,
  };
}

async function runLiveCodexTurn({ armDir, projectDir, env, model, effort, prompt, resumeSessionId, priorBaseline, timeoutMs, lib, arm, itemsFile }) {
  const codexBin = lib.resolveSendBin("codex");
  assert.ok(codexBin?.file, "codex CLI not found on PATH");
  const mcpConfig = itemsFile
    ? `mcp_servers={inventory={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(MCP_SERVER)},${JSON.stringify(itemsFile)}]}}`
    : "mcp_servers={}";
  const configArgs = [
    ...(resumeSessionId ? ["-c", 'sandbox_mode="workspace-write"'] : ["-s", "workspace-write", "-C", projectDir]),
    "-c", 'approval_policy="never"',
    "-c", `model_reasoning_effort=${JSON.stringify(effort || "low")}`,
    "-c", "project_doc_max_bytes=0",
    "-c", mcpConfig,
  ];
  if (arm === "snout") configArgs.push("--dangerously-bypass-hook-trust");
  const codexPrompt = process.platform === "win32"
    ? prompt.replace(/\bnode --test\b/g, "node --test --test-isolation=none")
    : prompt;
  const args = [
    ...codexBin.args,
    "exec",
    ...(resumeSessionId ? ["resume"] : []),
    "--json",
    "-m", model,
    ...configArgs,
    ...(resumeSessionId ? [resumeSessionId] : []),
    codexPrompt,
  ];
  const logFile = join(armDir, `codex-${Date.now()}.jsonl`);
  const errFile = join(armDir, `codex-stderr-${Date.now()}.txt`);
  const started = Date.now();
  const child = spawn(codexBin.file, args, { cwd: projectDir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  child.stdout.on("data", (d) => appendFileSync(logFile, d));
  child.stderr.on("data", (d) => appendFileSync(errFile, d));
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolveExit(code ?? 1));
  }).finally(() => clearTimeout(timer));
  const activeMs = Date.now() - started;

  let sessionId = resumeSessionId ?? null;
  let reported = emptyTokens();
  let ok = false;
  let error = null;
  const toolCalls = [];
  const mcpDelivered = [];
  let errorToolResults = 0;

  for (const line of readFileSync(logFile, "utf8").split(/\r?\n/)) {
    if (line.trim()) {
      try {
        const raw = JSON.parse(line);
        if (raw.type === "item.completed" && raw.item?.type === "mcp_tool_call") {
          const serialized = JSON.stringify(raw.item.result ?? raw.item.error ?? "");
          mcpDelivered.push({
            deliveredChars: serialized.length,
            trimmed: serialized.includes("Snout trimmed this result"),
            deduplicated: serialized.includes("identical to this tool's result"),
            error: !!raw.item.error || raw.item.status === "failed",
          });
        }
      } catch { /* ignore non-JSON lines */ }
    }
    for (const ev of lib.parseCodexLine(line)) {
      if (ev.type === "session") sessionId = ev.sessionId;
      if (ev.type === "tool") toolCalls.push({ name: ev.name, detail: ev.detail });
      if (ev.type === "result") {
        ok = exitCode === 0 && ev.ok;
        if (ev.tokens) reported = { ...ev.tokens, background: 0, total: 0 };
        if (ev.error) error = ev.error;
      }
      if (ev.type === "error") {
        error = ev.message;
        errorToolResults++;
      }
    }
  }
  const base = resumeSessionId && priorBaseline ? priorBaseline : emptyTokens();
  const bg = collectBackgroundTokens(projectDir, null, null, lib);
  const delta = {
    input: Math.max(0, reported.input - base.input),
    cacheRead: Math.max(0, reported.cacheRead - base.cacheRead),
    cacheWrite: Math.max(0, reported.cacheWrite - base.cacheWrite),
    output: Math.max(0, reported.output - base.output),
    background: bg.background,
    total: 0,
  };
  delta.total = delta.input + delta.cacheRead + delta.cacheWrite + delta.output + delta.background;
  reported.total = reported.input + reported.cacheRead + reported.cacheWrite + reported.output;
  return {
    ok,
    exitCode,
    sessionId,
    tokens: delta,
    conversationTokens: reported,
    requests: 1,
    backgroundCalls: bg.backgroundCalls,
    activeMs,
    toolCalls,
    mcpDelivered,
    errorToolResults,
    valid: !!sessionId && delta.total > 0,
    error,
  };
}

export async function runSuite({ agent, cases, dryRun, outDir, model, effort, maxRetries = 1 }) {
  assert.ok(["claude", "codex"].includes(agent), "Choose --agent claude or --agent codex");
  const frozen = verifyFreeze();
  const lib = await import(pathToFileURL(DIST_LIB).href);
  const chosenIds = cases === "all" ? [...CASE_IDS] : cases.split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of chosenIds) assert.ok(CASES[id], `Unknown case: ${id}`);

  const chosenModel = model ?? frozen.models[agent].model;
  const chosenEffort = effort ?? frozen.models[agent].effort;
  const runId = `${dryRun ? "dry-" : ""}${agent}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = outDir ? resolve(outDir) : join(HERE, "runs", runId);
  mkdirSync(runDir, { recursive: true });

  // Copy pinned Snout bundle into run directory so run is immutable.
  const bundleDir = join(runDir, "bundle");
  mkdirSync(bundleDir, { recursive: true });
  const snoutBin = join(bundleDir, "snout.mjs");
  copyFileSync(DIST_SNOUT, snoutBin);
  copyFileSync(DIST_LIB, join(bundleDir, "lib.mjs"));

  const needsClaudeAuth = !dryRun && (agent === "claude" || chosenIds.some((id) => CASES[id]?.crossModel));
  let authConfigDir = null;
  if (needsClaudeAuth) {
    const claudeBin = lib.resolveSendBin("claude");
    assert.ok(claudeBin?.file, "claude CLI not found on PATH");
    const status = spawnSync(claudeBin.file, [...claudeBin.args, "--setting-sources", "", "auth", "status"], { encoding: "utf8", windowsHide: true });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const parsed = JSON.parse(status.stdout);
    assert.ok(parsed.loggedIn, "Claude CLI is not signed in");
    authConfigDir = parsed.configDirectory;
  }

  const caseResults = [];
  for (const id of chosenIds) {
    const caseSpec = CASES[id];
    const sourceAgent = agent;
    const targetAgent = caseSpec.crossModel ? (agent === "claude" ? "codex" : "claude") : agent;
    const armScores = {};
    for (const arm of ARMS) {
      const ctx = setupArmWorkspace({ runDir, caseSpec, arm, agent, snoutBin, lib });
      const attempts = [];
      let totalTokens = emptyTokens();
      let step1Tokens = null;
      let step2Tokens = null;
      let totalCostUsd = 0;
      let step1CostUsd = null;
      let step2CostUsd = null;
      let hasCost = true;
      let totalActiveMs = 0;
      let totalRequests = 0;
      let totalBackgroundCalls = 0;
      let step1Grade = null;
      let handoffEvidence = null;

      const executeStep = async (stepNum, stepAgent, promptText, resumeId, baseline, handoffObj) => {
        const stepModel = stepAgent === agent ? chosenModel : frozen.models[stepAgent].model;
        const stepEffort = stepAgent === agent ? chosenEffort : frozen.models[stepAgent].effort;
        let lastTurn = null;
        let stepAccum = emptyTokens();
        let stepCostAccum = 0;
        let stepHasCost = true;
        for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
          const turn = dryRun
            ? await runDryTurn({ caseSpec, step: stepNum, arm, agent: stepAgent, ctx, prompt: promptText, handoff: handoffObj, lib })
            : stepAgent === "claude"
              ? await runLiveClaudeTurn({
                  armDir: ctx.armDir, projectDir: ctx.projectDir, env: ctx.env,
                  model: stepModel, effort: stepEffort, prompt: promptText,
                  resumeSessionId: resumeId, timeoutMs: frozen.settings.timeoutMs, lib, authConfigDir,
                  usesMcp: !!caseSpec.usesMcp,
                })
              : await runLiveCodexTurn({
                  armDir: ctx.armDir, projectDir: ctx.projectDir, env: ctx.env,
                  model: stepModel, effort: stepEffort, prompt: promptText,
                  resumeSessionId: resumeId, priorBaseline: baseline, timeoutMs: frozen.settings.timeoutMs, lib,
                  arm, itemsFile: ctx.itemsFile,
                });
          const turnCostUsd = computeCostUsd(stepModel, turn.tokens, lib);
          if (turnCostUsd === null) { hasCost = false; stepHasCost = false; }
          else { totalCostUsd += turnCostUsd; stepCostAccum += turnCostUsd; }
          attempts.push({ step: stepNum, agent: stepAgent, model: stepModel, attempt, costUsd: turnCostUsd, ...turn });
          stepAccum = addTokens(stepAccum, turn.tokens);
          totalTokens = addTokens(totalTokens, turn.tokens);
          totalActiveMs += turn.activeMs;
          totalRequests += turn.requests;
          totalBackgroundCalls += turn.backgroundCalls;
          lastTurn = turn;
          if (turn.ok && turn.valid) break;
        }
        if (stepNum === 1) { step1Tokens = stepAccum; step1CostUsd = stepHasCost ? Number(stepCostAccum.toFixed(6)) : null; }
        if (stepNum === 2) { step2Tokens = stepAccum; step2CostUsd = stepHasCost ? Number(stepCostAccum.toFixed(6)) : null; }
        return lastTurn;
      };

      if (caseSpec.multiStep) {
        const t1 = await executeStep(1, sourceAgent, caseSpec.step1Prompt, null, null, null);
        step1Grade = await caseSpec.gradeStep1(ctx.projectDir);
        let step2Prompt = caseSpec.step2Prompt;
        let handoffObj = null;
        // Native resume is only possible within the same harness; cross-model plain starts fresh.
        const resumeId = arm === "plain" && !caseSpec.crossModel ? t1.sessionId : null;
        if (arm === "snout") {
          const loaded = lib.loadLatestHandoff(ctx.projectDir, join(ctx.projectDir, ".snout"));
          const inCheckpoint = !!loaded && JSON.stringify(loaded.packet).includes(caseSpec.requiredDecisionNeedle);
          handoffObj = buildCompactHandoffPrompt({
            projectDir: ctx.projectDir, snoutBin, env: ctx.env, target: targetAgent, from: sourceAgent,
          });
          const inCompactPrompt = handoffObj.prompt.includes(caseSpec.requiredDecisionNeedle);
          handoffEvidence = {
            handoffId: handoffObj.packet?.id ?? null,
            sourceAgent,
            targetAgent,
            tokensEst: handoffObj.tokensEst,
            requiredDecisionInCheckpoint: inCheckpoint,
            requiredDecisionInCompactPrompt: inCompactPrompt,
            compactPromptChars: handoffObj.prompt.length,
            compactPrompt: handoffObj.prompt,
          };
          step2Prompt = `${handoffObj.prompt}\n\nTask:\n${caseSpec.step2Prompt}`;
        }
        await executeStep(2, targetAgent, step2Prompt, resumeId, t1.conversationTokens, handoffObj);
      } else {
        await executeStep(1, sourceAgent, caseSpec.prompt, null, null, null);
      }

      const finalGrade = await caseSpec.grade(ctx.projectDir, ctx.meta);
      const snoutDiag = collectSnoutDiagnostics(ctx.projectDir);
      const retries = attempts.filter((a) => a.attempt > 1).length;
      const allToolCalls = attempts.flatMap((a) => a.toolCalls ?? []);
      const allMcpDelivered = attempts.flatMap((a) => a.mcpDelivered ?? []);
      const errorToolResults = attempts.reduce((s, a) => s + (a.errorToolResults ?? 0), 0);
      const valid = attempts.length > 0 && attempts.every((a) => a.valid);

      armScores[arm] = {
        arm,
        valid,
        passed: finalGrade.passed,
        step1Passed: step1Grade ? step1Grade.passed : null,
        grade: finalGrade,
        step1Grade,
        tokens: totalTokens,
        step1Tokens,
        step2Tokens,
        costUsd: hasCost ? Number(totalCostUsd.toFixed(6)) : null,
        step1CostUsd,
        step2CostUsd,
        activeMs: totalActiveMs,
        requests: totalRequests,
        retries,
        backgroundCalls: totalBackgroundCalls,
        whatReachedModel: {
          mcpFixture: ctx.mcpInfo,
          mcpDelivered: allMcpDelivered,
          handoff: handoffEvidence,
          snoutRules: snoutDiag.rules,
          snoutTokensAvoidedEst: snoutDiag.tokensAvoidedEst,
          savedSqueezeFiles: snoutDiag.savedSqueezeFiles,
        },
        extraWork: {
          toolCallCount: allToolCalls.length,
          toolCalls: allToolCalls.map((t) => t.name),
          errorToolResults,
          squeezeRereads: snoutDiag.squeezeRereads,
          retries,
        },
      };
    }

    const plain = armScores.plain;
    const snout = armScores.snout;
    const comparable = plain.valid && snout.valid && plain.passed && snout.passed;
    const tokenDelta = snout.tokens.total - plain.tokens.total;
    const tokenReductionPct = comparable && plain.tokens.total > 0
      ? Number((((plain.tokens.total - snout.tokens.total) / plain.tokens.total) * 100).toFixed(2))
      : null;
    const costDeltaUsd = plain.costUsd !== null && snout.costUsd !== null
      ? Number((snout.costUsd - plain.costUsd).toFixed(6))
      : null;
    const costReductionPct = comparable && plain.costUsd && snout.costUsd !== null
      ? Number((((plain.costUsd - snout.costUsd) / plain.costUsd) * 100).toFixed(2))
      : null;

    caseResults.push({
      id,
      category: caseSpec.category,
      sourceAgent,
      targetAgent,
      crossModel: !!caseSpec.crossModel,
      agentChoosesTools: caseSpec.agentChoosesTools,
      comparable,
      tokenDelta,
      tokenReductionPct,
      costDeltaUsd,
      costReductionPct,
      elapsedDeltaMs: snout.activeMs - plain.activeMs,
      extraRequests: snout.requests - plain.requests,
      extraToolCalls: snout.extraWork.toolCallCount - plain.extraWork.toolCallCount,
      arms: armScores,
    });
  }

  const summarizeArm = (arm) => {
    const rows = caseResults.map((r) => r.arms[arm]);
    const passed = rows.filter((r) => r.passed).length;
    const valid = rows.filter((r) => r.valid).length;
    const tokens = rows.reduce((acc, r) => addTokens(acc, r.tokens), emptyTokens());
    const allPriced = rows.every((r) => typeof r.costUsd === "number");
    const costUsd = allPriced ? Number(rows.reduce((s, r) => s + r.costUsd, 0).toFixed(6)) : null;
    const activeMs = rows.reduce((s, r) => s + r.activeMs, 0);
    const retries = rows.reduce((s, r) => s + r.retries, 0);
    const backgroundCalls = rows.reduce((s, r) => s + r.backgroundCalls, 0);
    return {
      arm,
      passCount: passed,
      totalCases: rows.length,
      validCount: valid,
      tokens,
      tokensPerSuccessfulTask: passed > 0 ? Math.round(tokens.total / passed) : null,
      costUsd,
      usdPerSuccessfulTask: passed > 0 && costUsd !== null ? Number((costUsd / passed).toFixed(6)) : null,
      activeMs,
      retries,
      backgroundCalls,
    };
  };

  const report = {
    v: 1,
    agent,
    dryRun: !!dryRun,
    model: chosenModel,
    effort: chosenEffort,
    createdAt: new Date().toISOString(),
    freezeSha256: sha256File(FREEZE_FILE),
    snoutBundleSha256: sha256File(snoutBin),
    summary: {
      plain: summarizeArm("plain"),
      snout: summarizeArm("snout"),
    },
    cases: caseResults,
  };

  const jsonPath = join(runDir, `results-${agent}.json`);
  const mdPath = join(runDir, `report-${agent}.md`);
  writeJson(jsonPath, report);
  writeFileSync(mdPath, renderMarkdownReport(report), "utf8");
  return { report, jsonPath, mdPath, runDir };
}

export function renderMarkdownReport(report) {
  const { agent, model, effort, dryRun, summary, cases } = report;
  const p = summary.plain;
  const s = summary.snout;
  const fmtUsd = (v) => (typeof v === "number" ? `$${v.toFixed(4)}` : "N/A");
  const lines = [
    `# Snout Fast Benchmark Sprint — ${agent.toUpperCase()}${dryRun ? " (DRY RUN)" : ""}`,
    "",
    `- **Agent**: \`${agent}\` (kept strictly separate from other agents)`,
    `- **Model / Effort**: \`${model}\` / \`${effort}\``,
    `- **Freeze SHA-256**: \`${report.freezeSha256.slice(0, 12)}\` · **Snout Bundle SHA-256**: \`${report.snoutBundleSha256.slice(0, 12)}\``,
    "",
    "## 1. Outcomes Before Savings",
    "",
    "| Arm | Passed | Valid | Total USD | USD / Successful Task | Total Tokens | Tokens / Successful Task | Active Time (s) | Retries | BG Calls |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| plain | ${p.passCount}/${p.totalCases} | ${p.validCount}/${p.totalCases} | ${fmtUsd(p.costUsd)} | ${fmtUsd(p.usdPerSuccessfulTask)} | ${p.tokens.total.toLocaleString()} | ${p.tokensPerSuccessfulTask === null ? "N/A" : p.tokensPerSuccessfulTask.toLocaleString()} | ${(p.activeMs / 1000).toFixed(2)} | ${p.retries} | ${p.backgroundCalls} |`,
    `| snout | ${s.passCount}/${s.totalCases} | ${s.validCount}/${s.totalCases} | ${fmtUsd(s.costUsd)} | ${fmtUsd(s.usdPerSuccessfulTask)} | ${s.tokens.total.toLocaleString()} | ${s.tokensPerSuccessfulTask === null ? "N/A" : s.tokensPerSuccessfulTask.toLocaleString()} | ${(s.activeMs / 1000).toFixed(2)} | ${s.retries} | ${s.backgroundCalls} |`,
    "",
    "## 2. Per-Case Scorecard & Diagnostics",
    "",
    "| Case | Plain Pass | Snout Pass | Plain USD | Snout USD | USD Δ | Plain Tokens | Snout Tokens | Token Δ | Extra Calls | Handoff Decision Delivered |",
    "| --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |",
  ];
  for (const c of cases) {
    const ho = c.arms.snout.whatReachedModel.handoff;
    const hoLabel = ho
      ? `${ho.requiredDecisionInCompactPrompt ? "YES" : "NO"} (~${ho.tokensEst} tok)`
      : "—";
    const pct = c.tokenReductionPct === null ? "uncomparable" : `${c.tokenReductionPct >= 0 ? "-" : "+"}${Math.abs(c.tokenReductionPct)}%`;
    const usdPct = c.costReductionPct === null ? "uncomparable" : `${c.costReductionPct >= 0 ? "-" : "+"}${Math.abs(c.costReductionPct)}%`;
    lines.push(
      `| ${c.id} | ${c.arms.plain.passed ? "PASS" : "FAIL"} | ${c.arms.snout.passed ? "PASS" : "FAIL"} | ${fmtUsd(c.arms.plain.costUsd)} | ${fmtUsd(c.arms.snout.costUsd)} | ${usdPct} | ${c.arms.plain.tokens.total.toLocaleString()} | ${c.arms.snout.tokens.total.toLocaleString()} | ${pct} | ${c.extraToolCalls >= 0 ? "+" : ""}${c.extraToolCalls} | ${hoLabel} |`,
    );
  }
  lines.push("", "## 3. What Reached the Model & Extra Work", "");
  for (const c of cases) {
    const sw = c.arms.snout.whatReachedModel;
    const se = c.arms.snout.extraWork;
    const pe = c.arms.plain.extraWork;
    lines.push(`### ${c.id}`);
    lines.push(`- **Snout rules fired**: ${Object.keys(sw.snoutRules).length ? JSON.stringify(sw.snoutRules) : "none"}`);
    if (sw.mcpDelivered.length) {
      lines.push(`- **MCP delivered (snout)**: ${sw.mcpDelivered.map((m, i) => `call ${i + 1}: ${m.deliveredChars} chars${m.trimmed ? " (trimmed)" : ""}${m.deduplicated ? " (deduped)" : ""}`).join("; ")}`);
    }
    if (sw.handoff) {
      const route = sw.handoff.sourceAgent && sw.handoff.targetAgent ? ` (${sw.handoff.sourceAgent} -> ${sw.handoff.targetAgent})` : "";
      lines.push(`- **Handoff checkpoint${route}**: id=\`${sw.handoff.handoffId}\`, ~${sw.handoff.tokensEst} tokens, decision in checkpoint=${sw.handoff.requiredDecisionInCheckpoint}, delivered in compact prompt=${sw.handoff.requiredDecisionInCompactPrompt}`);
    }
    if (c.arms.plain.step2Tokens && c.arms.snout.step2Tokens) {
      lines.push(`- **Step 2 (resume/fresh vs checkpoint)**: plain=${c.arms.plain.step2Tokens.total.toLocaleString()} tok (${fmtUsd(c.arms.plain.step2CostUsd)}) vs snout=${c.arms.snout.step2Tokens.total.toLocaleString()} tok (${fmtUsd(c.arms.snout.step2CostUsd)})`);
    }
    lines.push(`- **Extra work**: tool calls plain=${pe.toolCallCount} vs snout=${se.toolCallCount}, retries plain=${pe.retries} vs snout=${se.retries}, error tool results plain=${pe.errorToolResults} vs snout=${se.errorToolResults}, squeeze rereads=${se.squeezeRereads}`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === "freeze") {
    const manifest = buildFreezeManifest();
    writeJson(FREEZE_FILE, manifest);
    console.log(`Frozen ${Object.keys(manifest.files).length} files and ${manifest.cases.length} cases -> ${FREEZE_FILE}`);
  } else if (opts.cmd === "verify-freeze") {
    const manifest = verifyFreeze();
    console.log(`Freeze verified (${manifest.cases.length} cases, bundle ${manifest.files["dist/snout.mjs"].slice(0, 12)}).`);
  } else if (opts.cmd === "dry-run") {
    const { jsonPath, mdPath, report } = await runSuite({ ...opts, dryRun: true });
    console.log(JSON.stringify({ agent: report.agent, dryRun: true, summary: report.summary, jsonPath, mdPath }, null, 2));
  } else if (opts.cmd === "run") {
    assert.ok(opts.confirmLive, "Refusing live model usage without explicit --confirm-live flag after user approval.");
    const { jsonPath, mdPath, report } = await runSuite({ ...opts, dryRun: false });
    console.log(JSON.stringify({ agent: report.agent, dryRun: false, summary: report.summary, jsonPath, mdPath }, null, 2));
  } else if (opts.cmd === "report") {
    assert.ok(opts.reportFile, "Pass --report-file <results-*.json>");
    console.log(renderMarkdownReport(readJson(opts.reportFile)));
  } else {
    console.log("Usage: node bench/fast-sprint/run.mjs <freeze|verify-freeze|dry-run|run|report> [--agent claude|codex] [--cases all|id1,id2]");
  }
}
