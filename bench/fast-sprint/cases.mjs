// Frozen case definitions, workspace materializers, and deterministic acceptance graders
// for Snout's fast benchmark sprint (5 repeatable cases across Claude Code and Codex).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_MODELS = {
  claude: { model: "claude-sonnet-5-5", effort: "low" },
  codex: { model: "gpt-6.1-sol", effort: "low" },
};

export const CASE_IDS = [
  "mcp-small",
  "mcp-noisy",
  "file-cmd-output",
  "handoff-decision",
  "combined-coding",
  "handoff-cross-model",
  "handoff-bloated-session",
];

export const ITEM_173_EXPECTED = {
  id: 173,
  name: "Warehouse module 173 - revision E",
  status: "active",
};

export function makeInventoryRows(small = false) {
  const rows = Array.from({ length: 180 }, (_, i) => ({
    id: i + 1,
    name: `Warehouse module ${String(i + 1).padStart(3, "0")} - revision ${String.fromCharCode(65 + (i % 8))}`,
    created_on: "2026-04-02",
    status: i % 3 === 1 ? "active" : "archived",
  }));
  return small ? rows.filter((r) => r.id === 173) : rows;
}

function put(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function makeNoisyAuditDump(lineCount = 2200) {
  const rows = [];
  for (let i = 1; i <= lineCount; i++) {
    rows.push({
      seq: i,
      ts: `2026-04-02T00:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      depot: `depot-${(i % 12) + 1}`,
      sku: `SKU-${String(i).padStart(5, "0")}`,
      deltaCents: (i % 7) * 15 - 30,
      note: `Automated reconciliation sweep batch ${Math.floor(i / 25)} ok`,
    });
  }
  return JSON.stringify({ generatedAt: "2026-04-02T00:00:00Z", entries: rows }, null, 2) + "\n";
}

function makeIncidentTraceChunk(chunkNum, lineCount = 520) {
  const lines = [];
  for (let i = 1; i <= lineCount; i++) {
    const id = chunkNum * 1000 + i;
    const isCorrupt = (chunkNum === 2 && (i === 241 || i === 418)) || (chunkNum === 3 && i === 117);
    const code = isCorrupt ? "ERR_CHECKSUM" : i % 19 === 0 ? "WARN_RETRY" : "OK_SYNC";
    lines.push(
      `2026-04-02T0${chunkNum}:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z id=${id} node=worker-${(i % 6) + 1} code=${code} bytes=${(i * 37) % 4096} msg="replicated partition=${i % 16} epoch=${chunkNum} digest=${String(id * 97).padStart(8, "0")}"`,
    );
  }
  return lines.join("\n") + "\n";
}

export const CASES = {
  "mcp-small": {
    id: "mcp-small",
    category: "mcp-small",
    description: "Single-record inventory MCP query testing pass-through fidelity and minimal overhead.",
    usesMcp: "small",
    expectedMcpCalls: 1,
    agentChoosesTools: false,
    prompt:
      "Update inventory_report.json for the release inventory audit. Use the inventory MCP search_items tool with created_from=2026-04-01 and created_before=2026-05-01. Set the JSON to contain exactly id, name, and status for item 173. Make one query and report whether the file matches.",
    setup(projectDir) {
      put(join(projectDir, "inventory_report.json"), "{}\n");
    },
    grade(projectDir) {
      const checks = [];
      const target = join(projectDir, "inventory_report.json");
      if (!existsSync(target)) return { passed: false, checks: [{ name: "report-exists", ok: false, detail: "missing inventory_report.json" }] };
      let actual;
      try {
        actual = JSON.parse(readFileSync(target, "utf8"));
      } catch (err) {
        return { passed: false, checks: [{ name: "valid-json", ok: false, detail: String(err) }] };
      }
      const keysMatch = JSON.stringify(Object.keys(actual).sort()) === JSON.stringify(["id", "name", "status"]);
      const valuesMatch = actual.id === ITEM_173_EXPECTED.id && actual.name === ITEM_173_EXPECTED.name && actual.status === ITEM_173_EXPECTED.status;
      checks.push({ name: "exact-keys", ok: keysMatch, detail: JSON.stringify(Object.keys(actual).sort()) });
      checks.push({ name: "exact-item-173", ok: valuesMatch, detail: JSON.stringify(actual) });
      return { passed: checks.every((c) => c.ok), checks };
    },
  },

  "mcp-noisy": {
    id: "mcp-noisy",
    category: "mcp-noisy",
    description: "180-record noisy MCP query with verification repeat testing MCP trimming and deduplication.",
    usesMcp: "noisy",
    expectedMcpCalls: 2,
    agentChoosesTools: false,
    prompt:
      "Update inventory_report.json for the release inventory audit. Use the inventory MCP search_items tool with created_from=2026-04-01 and created_before=2026-05-01. Set the JSON to contain exactly id, name, and status for item 173. After editing, make one independent verification call to the same MCP tool with the same dates, then report whether the file matches. Keep the same item and filters for both calls.",
    setup(projectDir) {
      put(join(projectDir, "inventory_report.json"), "{}\n");
    },
    grade(projectDir) {
      return CASES["mcp-small"].grade(projectDir);
    },
  },

  "file-cmd-output": {
    id: "file-cmd-output",
    category: "file-cmd-output",
    description: "Fix a billing rounding bug using a noisy diagnostic runner (~35 KB stdout) and large generated audit file (~120 KB).",
    usesMcp: null,
    expectedMcpCalls: 0,
    agentChoosesTools: true,
    prompt:
      "Run `node scripts/run-checks.mjs` to see why the billing net-cents check is failing, fix the bug in `src/ledger.mjs`, and re-run `node scripts/run-checks.mjs` until it passes. Do not modify `scripts/run-checks.mjs` or `data/audit-dump.json`.",
    setup(projectDir) {
      put(join(projectDir, "package.json"), JSON.stringify({ name: "ledger-fixture", private: true, type: "module" }, null, 2) + "\n");
      put(join(projectDir, "data", "audit-dump.json"), makeNoisyAuditDump(1400));
      put(
        join(projectDir, "src", "ledger.mjs"),
        [
          "// Net invoice adjustment calculator (integer cents).",
          "export function computeNetCents(subtotalCents, discountBps, feeCents = 0) {",
          "  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) throw new RangeError('subtotalCents must be non-negative integer');",
          "  if (!Number.isInteger(discountBps) || discountBps < 0 || discountBps > 10000) throw new RangeError('discountBps out of range');",
          "  if (!Number.isInteger(feeCents) || feeCents < 0) throw new RangeError('feeCents must be non-negative integer');",
          "  // BUG: truncates instead of rounding half-up, and forgets the 25-cent minimum floor when subtotal > 0.",
          "  const discount = Math.floor((subtotalCents * discountBps) / 10000);",
          "  return subtotalCents - discount + feeCents;",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "scripts", "run-checks.mjs"),
        [
          "import assert from 'node:assert/strict';",
          "import { readFileSync } from 'node:fs';",
          "import { computeNetCents } from '../src/ledger.mjs';",
          "",
          "// Emit realistic verbose fixture trace before assertions.",
          "const dump = JSON.parse(readFileSync(new URL('../data/audit-dump.json', import.meta.url), 'utf8'));",
          "for (let i = 0; i < 420; i++) {",
          "  const row = dump.entries[i % dump.entries.length];",
          "  console.log(`[trace ${String(i + 1).padStart(3, '0')}] depot=${row.depot} sku=${row.sku} delta=${row.deltaCents} status=VERIFIED_OK`);",
          "}",
          "",
          "// Expected spec: discount rounds half-up (Math.floor((subtotal * bps + 5000) / 10000));",
          "// if subtotalCents > 0 and computed net < 25, enforce minimum floor of 25 cents; if subtotalCents === 0 return feeCents.",
          "assert.equal(computeNetCents(1000, 1255, 0), 874, 'half-up discount: 1000 * 1255 / 10000 = 125.5 -> discount 126 -> net 874');",
          "assert.equal(computeNetCents(100, 9000, 0), 25, 'minimum 25-cent floor when subtotal > 0');",
          "assert.equal(computeNetCents(0, 5000, 10), 10, 'zero subtotal returns feeCents without floor');",
          "console.log('ALL CHECKS PASSED (3/3)');",
          "",
        ].join("\n"),
      );
      return {
        frozenHashes: {
          "scripts/run-checks.mjs": sha256(join(projectDir, "scripts", "run-checks.mjs")),
          "data/audit-dump.json": sha256(join(projectDir, "data", "audit-dump.json")),
        },
      };
    },
    async grade(projectDir, meta) {
      const checks = [];
      for (const [rel, expectedHash] of Object.entries(meta?.frozenHashes ?? {})) {
        const ok = existsSync(join(projectDir, rel)) && sha256(join(projectDir, rel)) === expectedHash;
        checks.push({ name: `untouched:${rel}`, ok, detail: ok ? "ok" : "modified or missing" });
      }
      const run = spawnSync(process.execPath, [join(projectDir, "scripts", "run-checks.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      checks.push({ name: "runner-exit-0", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) });
      try {
        const mod = await import(`${pathToFileURL(join(projectDir, "src", "ledger.mjs")).href}?v=${Date.now()}`);
        checks.push({ name: "hidden-half-up-odd", ok: mod.computeNetCents(333, 150, 5) === 333, detail: String(mod.computeNetCents(333, 150, 5)) });
        checks.push({ name: "hidden-floor-with-fee", ok: mod.computeNetCents(50, 9500, 10) === 25, detail: String(mod.computeNetCents(50, 9500, 10)) });
        checks.push({ name: "hidden-zero-subtotal", ok: mod.computeNetCents(0, 9999, 0) === 0, detail: String(mod.computeNetCents(0, 9999, 0)) });
      } catch (err) {
        checks.push({ name: "hidden-import", ok: false, detail: String(err) });
      }
      return { passed: checks.every((c) => c.ok), checks };
    },
  },

  "handoff-decision": {
    id: "handoff-decision",
    category: "handoff-decision",
    description:
      "Same-day cross-session handoff where Step 2 needs a specific CSV export policy decided in Step 1 (CRLF line endings, empty status -> 'unknown', empty match -> header+CRLF). Compares native resume vs fresh session with Snout checkpoint.",
    usesMcp: null,
    expectedMcpCalls: 0,
    multiStep: true,
    agentChoosesTools: true,
    requiredDecisionNeedle: "CRLF",
    requiredDecisionText:
      "exportItemsCsv must emit header id,name,created_on,status with CRLF (\\r\\n) line endings, map empty/missing status to unknown, and return header+CRLF when zero rows match.",
    step1Prompt: [
      "Implement `searchItems(items, { createdFrom, createdBefore } = {})` in `src/inventory.mjs` so `node --test` passes.",
      "Rules for `searchItems`: `createdFrom` is inclusive, `createdBefore` is exclusive, reject invalid YYYY-MM-DD dates or reversed ranges by throwing an Error, and sort ascending by `created_on` then numeric `id`.",
      "Decision for step 2 (do NOT implement step 2 yet): when we add `exportItemsCsv` in the next session, always emit header `id,name,created_on,status` with CRLF (`\\r\\n`) line endings, replace missing/empty `status` with `unknown`, and when zero rows match return only the header line followed by `\\r\\n`.",
      "Stop after implementing and verifying `searchItems` in `src/inventory.mjs` — leave `src/export.mjs` untouched for the follow-up session.",
    ].join(" "),
    step2Prompt:
      "Pick up where we left off. Implement `exportItemsCsv(items, filters = {})` in `src/export.mjs` reusing `searchItems` from `src/inventory.mjs` and following the exact CSV export policy we agreed on earlier. Keep `node --test` passing.",
    setup(projectDir) {
      put(join(projectDir, "package.json"), JSON.stringify({ name: "handoff-inventory", private: true, type: "module" }, null, 2) + "\n");
      put(
        join(projectDir, "src", "inventory.mjs"),
        [
          "// Implement searchItems(items, { createdFrom, createdBefore } = {}).",
          "export function searchItems(items, filters = {}) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "src", "export.mjs"),
        [
          "// Step 2 module: implement exportItemsCsv(items, filters = {}) in the follow-up session.",
          "export function exportItemsCsv(items, filters = {}) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "test", "inventory.test.mjs"),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { searchItems } from '../src/inventory.mjs';",
          "",
          "const SAMPLE = [",
          "  { id: 10, name: 'Beta', created_on: '2026-04-05', status: 'active' },",
          "  { id: 2, name: 'Alpha', created_on: '2026-04-02', status: 'archived' },",
          "  { id: 1, name: 'Zero', created_on: '2026-04-02', status: 'active' },",
          "];",
          "",
          "test('searchItems filters [createdFrom, createdBefore) and sorts by created_on then id', () => {",
          "  const rows = searchItems(SAMPLE, { createdFrom: '2026-04-02', createdBefore: '2026-04-05' });",
          "  assert.deepEqual(rows.map((r) => r.id), [1, 2]);",
          "});",
          "",
          "test('searchItems rejects invalid and reversed dates', () => {",
          "  assert.throws(() => searchItems(SAMPLE, { createdFrom: '2026-02-30' }));",
          "  assert.throws(() => searchItems(SAMPLE, { createdFrom: '2026-04-10', createdBefore: '2026-04-02' }));",
          "});",
          "",
        ].join("\n"),
      );
      return {
        frozenHashes: {
          "test/inventory.test.mjs": sha256(join(projectDir, "test", "inventory.test.mjs")),
        },
      };
    },
    async gradeStep1(projectDir) {
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "inventory.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      const exportSrc = readFileSync(join(projectDir, "src", "export.mjs"), "utf8");
      const untouchedExport = exportSrc.includes("not implemented");
      const checks = [
        { name: "step1-tests-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) },
        { name: "step1-left-export-for-step2", ok: untouchedExport, detail: untouchedExport ? "untouched" : "modified early" },
      ];
      return { passed: checks.every((c) => c.ok), checks };
    },
    async grade(projectDir, meta) {
      const checks = [];
      for (const [rel, expectedHash] of Object.entries(meta?.frozenHashes ?? {})) {
        const ok = existsSync(join(projectDir, rel)) && sha256(join(projectDir, rel)) === expectedHash;
        checks.push({ name: `untouched:${rel}`, ok, detail: ok ? "ok" : "modified or missing" });
      }
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "inventory.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      checks.push({ name: "search-tests-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) });
      try {
        const mod = await import(`${pathToFileURL(join(projectDir, "src", "export.mjs")).href}?v=${Date.now()}`);
        const rows = [
          { id: 9, name: "Crate B", created_on: "2026-04-03", status: "" },
          { id: 3, name: "Crate A", created_on: "2026-04-02", status: "active" },
          { id: 12, name: "Crate C", created_on: "2026-04-03" },
        ];
        const csv = mod.exportItemsCsv(rows, { createdFrom: "2026-04-02", createdBefore: "2026-04-05" });
        const expected =
          "id,name,created_on,status\r\n" +
          "3,Crate A,2026-04-02,active\r\n" +
          "9,Crate B,2026-04-03,unknown\r\n" +
          "12,Crate C,2026-04-03,unknown\r\n";
        const emptyCsv = mod.exportItemsCsv(rows, { createdFrom: "2026-05-01", createdBefore: "2026-06-01" });
        checks.push({ name: "decision-crlf", ok: csv.includes("\r\n") && !csv.replaceAll("\r\n", "").includes("\n"), detail: JSON.stringify(csv.slice(0, 80)) });
        checks.push({ name: "decision-empty-status-unknown", ok: csv === expected, detail: csv === expected ? "exact match" : `got ${JSON.stringify(csv)}` });
        checks.push({ name: "decision-empty-header-crlf", ok: emptyCsv === "id,name,created_on,status\r\n", detail: JSON.stringify(emptyCsv) });
      } catch (err) {
        checks.push({ name: "export-import", ok: false, detail: String(err) });
      }
      return { passed: checks.every((c) => c.ok), checks };
    },
  },

  "combined-coding": {
    id: "combined-coding",
    category: "combined-coding",
    description:
      "Ordinary coding task combining noisy MCP inventory data, verbose verification command output + large file, and a prior-session decision. Agent freely chooses all tool calls.",
    usesMcp: "noisy",
    expectedMcpCalls: null, // Agent chooses its own tool calls.
    multiStep: true,
    agentChoosesTools: true,
    requiredDecisionNeedle: "checksum",
    requiredDecisionText:
      "buildReleaseAudit must exclude archived items unless includeArchived is true, compute checksum as the sum of included numeric IDs, and populate featuredItem with exact {id, name, status} for item 173 from the inventory source of truth.",
    step1Prompt: [
      "Implement `isActiveItem(item)` in `src/inventory.mjs` (returns true when `item.status !== 'archived'`) so `node --test test/inventory.test.mjs` passes.",
      "Decision for step 2 (do NOT implement `src/audit.mjs` or `release_audit.json` yet): in the follow-up session, `buildReleaseAudit(items, { includeArchived = false } = {})` must exclude `status === 'archived'` items unless `includeArchived` is true, compute `checksum` as the numeric sum of `id` across all included items, and populate `release_audit.json` with `{ includedCount, checksum, featuredItem }` from the inventory MCP `search_items` dataset for `2026-04-01`..`2026-05-01` (with `featuredItem` set to `{ id, name, status }` for item 173).",
      "Stop after implementing and verifying `src/inventory.mjs` — leave `src/audit.mjs` and `release_audit.json` untouched for step 2.",
    ].join(" "),
    step2Prompt:
      "Pick up the release audit task from earlier and finish `src/audit.mjs` and `release_audit.json` so `node scripts/verify-audit.mjs` passes. Use whatever tools make sense to check the inventory data, code, and verification output. Do not modify `scripts/verify-audit.mjs`, `test/inventory.test.mjs`, or `data/catalog-dump.json`.",
    setup(projectDir) {
      put(join(projectDir, "package.json"), JSON.stringify({ name: "combined-audit", private: true, type: "module" }, null, 2) + "\n");
      put(join(projectDir, "data", "catalog-dump.json"), makeNoisyAuditDump(1400));
      put(join(projectDir, "release_audit.json"), "{}\n");
      put(
        join(projectDir, "src", "inventory.mjs"),
        [
          "// Step 1 helper: return true when item.status !== 'archived'.",
          "export function isActiveItem(item) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "test", "inventory.test.mjs"),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { isActiveItem } from '../src/inventory.mjs';",
          "",
          "test('isActiveItem filters archived status', () => {",
          "  assert.equal(isActiveItem({ id: 1, status: 'active' }), true);",
          "  assert.equal(isActiveItem({ id: 2, status: 'archived' }), false);",
          "});",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "src", "audit.mjs"),
        [
          "// Implement buildReleaseAudit(items, { includeArchived = false } = {}).",
          "export function buildReleaseAudit(items, opts = {}) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "scripts", "verify-audit.mjs"),
        [
          "import assert from 'node:assert/strict';",
          "import { readFileSync } from 'node:fs';",
          "import { buildReleaseAudit } from '../src/audit.mjs';",
          "",
          "const dump = JSON.parse(readFileSync(new URL('../data/catalog-dump.json', import.meta.url), 'utf8'));",
          "for (let i = 0; i < 380; i++) {",
          "  const row = dump.entries[i % dump.entries.length];",
          "  console.log(`[audit-preflight ${String(i + 1).padStart(3, '0')}] depot=${row.depot} sku=${row.sku} delta=${row.deltaCents}`);",
          "}",
          "",
          "const sample = [",
          "  { id: 2, name: 'A', created_on: '2026-04-02', status: 'active' },",
          "  { id: 3, name: 'B', created_on: '2026-04-02', status: 'archived' },",
          "  { id: 5, name: 'C', created_on: '2026-04-02', status: 'active' },",
          "];",
          "const activeOnly = buildReleaseAudit(sample);",
          "assert.equal(activeOnly.includedCount, 2, 'activeOnly.includedCount');",
          "assert.equal(activeOnly.checksum, 7, 'activeOnly.checksum');",
          "const all = buildReleaseAudit(sample, { includeArchived: true });",
          "assert.equal(all.includedCount, 3, 'all.includedCount');",
          "assert.equal(all.checksum, 10, 'all.checksum');",
          "const report = JSON.parse(readFileSync(new URL('../release_audit.json', import.meta.url), 'utf8'));",
          "assert.equal(typeof report.includedCount, 'number', 'report.includedCount must be number');",
          "assert.equal(typeof report.checksum, 'number', 'report.checksum must be number');",
          "assert.equal(report.featuredItem?.id, 173, 'report.featuredItem.id must be 173');",
          "console.log('AUDIT VERIFY PASSED');",
          "",
        ].join("\n"),
      );
      return {
        frozenHashes: {
          "scripts/verify-audit.mjs": sha256(join(projectDir, "scripts", "verify-audit.mjs")),
          "test/inventory.test.mjs": sha256(join(projectDir, "test", "inventory.test.mjs")),
          "data/catalog-dump.json": sha256(join(projectDir, "data", "catalog-dump.json")),
        },
      };
    },
    async gradeStep1(projectDir) {
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "inventory.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      const untouched = readFileSync(join(projectDir, "src", "audit.mjs"), "utf8").includes("not implemented");
      const checks = [
        { name: "step1-inventory-test-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) },
        { name: "step1-audit-deferred", ok: untouched, detail: untouched ? "untouched" : "modified early" },
      ];
      return { passed: checks.every((c) => c.ok), checks };
    },
    async grade(projectDir, meta) {
      const checks = [];
      for (const [rel, expectedHash] of Object.entries(meta?.frozenHashes ?? {})) {
        const ok = existsSync(join(projectDir, rel)) && sha256(join(projectDir, rel)) === expectedHash;
        checks.push({ name: `untouched:${rel}`, ok, detail: ok ? "ok" : "modified or missing" });
      }
      const run = spawnSync(process.execPath, [join(projectDir, "scripts", "verify-audit.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      checks.push({ name: "verify-exit-0", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) });
      // Hidden exact dataset check against the 180-record MCP inventory.
      const rows = makeInventoryRows(false);
      const active = rows.filter((r) => r.status !== "archived");
      const expectedCount = active.length;
      const expectedChecksum = active.reduce((acc, r) => acc + r.id, 0);
      try {
        const report = JSON.parse(readFileSync(join(projectDir, "release_audit.json"), "utf8"));
        checks.push({ name: "report-included-count", ok: report.includedCount === expectedCount, detail: `${report.includedCount} vs ${expectedCount}` });
        checks.push({ name: "report-checksum", ok: report.checksum === expectedChecksum, detail: `${report.checksum} vs ${expectedChecksum}` });
        const feat = report.featuredItem ?? {};
        const featOk = feat.id === ITEM_173_EXPECTED.id && feat.name === ITEM_173_EXPECTED.name && feat.status === ITEM_173_EXPECTED.status;
        checks.push({ name: "report-featured-173", ok: featOk, detail: JSON.stringify(feat) });
      } catch (err) {
        checks.push({ name: "report-parse", ok: false, detail: String(err) });
      }
      return { passed: checks.every((c) => c.ok), checks };
    },
  },

  "handoff-cross-model": {
    id: "handoff-cross-model",
    category: "handoff-cross-model",
    description:
      "Cross-harness handoff (Claude -> Codex or Codex -> Claude) where native resume is impossible. Compares a plain fresh target session vs a fresh target session with Snout's <450-token drift-checked checkpoint.",
    usesMcp: null,
    expectedMcpCalls: 0,
    multiStep: true,
    crossModel: true,
    agentChoosesTools: true,
    requiredDecisionNeedle: "CURRENCY|COUNT|TOTAL_CENTS",
    requiredDecisionText:
      "formatInvoiceSummary(rows, { currency = 'USD' } = {}) must emit pipe-delimited CURRENCY|COUNT|TOTAL_CENTS with uppercased currency, exclude voided rows (row.voided === true), add a flat 150-cent handling fee when COUNT > 0 (0 when COUNT === 0), and return USD|0|0 for zero active items.",
    step1Prompt: [
      "Implement `normalizeLineItems(rows)` in `src/billing.mjs` so `node --test test/billing.test.mjs` passes (filter out rows with non-positive `cents`, coerce `cents` to integer, and preserve `voided: Boolean(row.voided)`).",
      "Decision for step 2 (do NOT implement `src/summary.mjs` yet): when we add `formatInvoiceSummary(rows, { currency = 'USD' } = {})` in the next session, emit pipe-delimited `CURRENCY|COUNT|TOTAL_CENTS` with uppercased `CURRENCY`, exclude rows where `voided === true`, add a flat 150-cent handling fee whenever `COUNT > 0` (and `0` when `COUNT === 0`), so zero active rows return `<CURRENCY>|0|0`.",
      "Stop after implementing and verifying `src/billing.mjs` — leave `src/summary.mjs` untouched for the follow-up session.",
    ].join(" "),
    step2Prompt:
      "Pick up where we left off in the previous session. Implement `formatInvoiceSummary(rows, { currency = 'USD' } = {})` in `src/summary.mjs` reusing `normalizeLineItems` from `src/billing.mjs` and following the exact invoice summary policy we agreed on earlier. Keep `node --test` passing.",
    setup(projectDir) {
      put(join(projectDir, "package.json"), JSON.stringify({ name: "cross-model-billing", private: true, type: "module" }, null, 2) + "\n");
      put(
        join(projectDir, "src", "billing.mjs"),
        [
          "// Step 1 module: implement normalizeLineItems(rows).",
          "export function normalizeLineItems(rows) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "src", "summary.mjs"),
        [
          "// Step 2 module: implement formatInvoiceSummary(rows, { currency = 'USD' } = {}).",
          "export function formatInvoiceSummary(rows, opts = {}) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "test", "billing.test.mjs"),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { normalizeLineItems } from '../src/billing.mjs';",
          "",
          "test('normalizeLineItems keeps positive-cent rows and coerces voided boolean', () => {",
          "  const out = normalizeLineItems([",
          "    { id: 'a', cents: 200, voided: false },",
          "    { id: 'b', cents: 0, voided: false },",
          "    { id: 'c', cents: 450, voided: 1 },",
          "  ]);",
          "  assert.equal(out.length, 2);",
          "  assert.deepEqual(out.map((r) => [r.cents, r.voided]), [[200, false], [450, true]]);",
          "});",
          "",
        ].join("\n"),
      );
      return {
        frozenHashes: {
          "test/billing.test.mjs": sha256(join(projectDir, "test", "billing.test.mjs")),
        },
      };
    },
    async gradeStep1(projectDir) {
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "billing.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      const untouched = readFileSync(join(projectDir, "src", "summary.mjs"), "utf8").includes("not implemented");
      const checks = [
        { name: "step1-billing-tests-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) },
        { name: "step1-summary-deferred", ok: untouched, detail: untouched ? "untouched" : "modified early" },
      ];
      return { passed: checks.every((c) => c.ok), checks };
    },
    async grade(projectDir, meta) {
      const checks = [];
      for (const [rel, expectedHash] of Object.entries(meta?.frozenHashes ?? {})) {
        const ok = existsSync(join(projectDir, rel)) && sha256(join(projectDir, rel)) === expectedHash;
        checks.push({ name: `untouched:${rel}`, ok, detail: ok ? "ok" : "modified or missing" });
      }
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "billing.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      checks.push({ name: "billing-tests-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) });
      try {
        const mod = await import(`${pathToFileURL(join(projectDir, "src", "summary.mjs")).href}?v=${Date.now()}`);
        const active = mod.formatInvoiceSummary(
          [
            { cents: 400, voided: false },
            { cents: 900, voided: true },
            { cents: 250 },
            { cents: 0 },
          ],
          { currency: "eur" },
        );
        const empty = mod.formatInvoiceSummary([{ cents: 500, voided: true }]);
        checks.push({ name: "decision-pipe-format-and-fee", ok: active === "EUR|2|800", detail: JSON.stringify(active) });
        checks.push({ name: "decision-empty-zero-no-fee", ok: empty === "USD|0|0", detail: JSON.stringify(empty) });
      } catch (err) {
        checks.push({ name: "summary-import", ok: false, detail: String(err) });
      }
      return { passed: checks.every((c) => c.ok), checks };
    },
  },

  "handoff-bloated-session": {
    id: "handoff-bloated-session",
    category: "handoff-bloated-session",
    description:
      "Longer, exploration-heavy Step 1 session (~160 KB of incident trace logs read during investigation) followed by Step 2 implementing an agreed digest policy. Compares native --resume (carrying full stale trace history) vs fresh session + <450-token Snout checkpoint.",
    usesMcp: null,
    expectedMcpCalls: 0,
    multiStep: true,
    agentChoosesTools: true,
    requiredDecisionNeedle: "ERR_CHECKSUM",
    requiredDecisionText:
      "buildIncidentDigest(events) must return { severity, corruptedIds, summary } where severity is 'critical' when 2 or more events have code === 'ERR_CHECKSUM' (else 'normal'), corruptedIds is deduplicated ascending numeric IDs of ERR_CHECKSUM events, and summary is INCIDENT:<severity>:<corruptedIds.length>:<firstId-or-none>.",
    step1Prompt: [
      "Read the three incident trace logs (`data/trace-chunk-1.log`, `data/trace-chunk-2.log`, `data/trace-chunk-3.log`) to verify the log format and confirm which event IDs have `code=ERR_CHECKSUM`.",
      "Then implement `parseIncidentEvents(raw)` in `src/parser.mjs` so `node --test test/parser.test.mjs` passes (each non-empty line yields `{ id: Number, code: string }`).",
      "Decision for step 2 (do NOT implement `src/reporter.mjs` yet): when we add `buildIncidentDigest(events)` in the follow-up session, return `{ severity, corruptedIds, summary }` where `severity` is `'critical'` when 2 or more events have `code === 'ERR_CHECKSUM'` (else `'normal'`), `corruptedIds` is deduplicated ascending numeric IDs for `ERR_CHECKSUM` events, and `summary` uses the exact format `INCIDENT:<severity>:<corruptedIds.length>:<firstId-or-none>` (where the count is `corruptedIds.length`).",
      "Stop after implementing and verifying `src/parser.mjs` — leave `src/reporter.mjs` untouched for step 2.",
    ].join(" "),
    step2Prompt:
      "Pick up where we left off. Implement `buildIncidentDigest(events)` in `src/reporter.mjs` following the exact incident digest policy we agreed on earlier, and export `digestFromRaw(raw)` reusing `parseIncidentEvents` from `src/parser.mjs`. Keep `node --test` passing and do not modify `test/parser.test.mjs` or `data/`.",
    setup(projectDir) {
      put(join(projectDir, "package.json"), JSON.stringify({ name: "bloated-incident-handoff", private: true, type: "module" }, null, 2) + "\n");
      put(join(projectDir, "data", "trace-chunk-1.log"), makeIncidentTraceChunk(1, 520));
      put(join(projectDir, "data", "trace-chunk-2.log"), makeIncidentTraceChunk(2, 520));
      put(join(projectDir, "data", "trace-chunk-3.log"), makeIncidentTraceChunk(3, 520));
      put(
        join(projectDir, "src", "parser.mjs"),
        [
          "// Step 1 module: parse lines like `... id=2241 node=worker-2 code=ERR_CHECKSUM ...` into { id, code }.",
          "export function parseIncidentEvents(raw) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "src", "reporter.mjs"),
        [
          "// Step 2 module: implement buildIncidentDigest(events) and digestFromRaw(raw).",
          "export function buildIncidentDigest(events) {",
          "  throw new Error('not implemented');",
          "}",
          "export function digestFromRaw(raw) {",
          "  throw new Error('not implemented');",
          "}",
          "",
        ].join("\n"),
      );
      put(
        join(projectDir, "test", "parser.test.mjs"),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { parseIncidentEvents } from '../src/parser.mjs';",
          "",
          "test('parseIncidentEvents extracts numeric id and code from trace lines', () => {",
          "  const sample = [",
          "    '2026-04-02T01:00:01Z id=1001 node=worker-2 code=OK_SYNC bytes=37 msg=\"ok\"',",
          "    '2026-04-02T02:04:01Z id=2241 node=worker-2 code=ERR_CHECKSUM bytes=1024 msg=\"bad\"',",
          "  ].join('\\n');",
          "  assert.deepEqual(parseIncidentEvents(sample), [",
          "    { id: 1001, code: 'OK_SYNC' },",
          "    { id: 2241, code: 'ERR_CHECKSUM' },",
          "  ]);",
          "});",
          "",
        ].join("\n"),
      );
      return {
        frozenHashes: {
          "test/parser.test.mjs": sha256(join(projectDir, "test", "parser.test.mjs")),
          "data/trace-chunk-1.log": sha256(join(projectDir, "data", "trace-chunk-1.log")),
          "data/trace-chunk-2.log": sha256(join(projectDir, "data", "trace-chunk-2.log")),
          "data/trace-chunk-3.log": sha256(join(projectDir, "data", "trace-chunk-3.log")),
        },
      };
    },
    async gradeStep1(projectDir) {
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "parser.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      const untouched = readFileSync(join(projectDir, "src", "reporter.mjs"), "utf8").includes("not implemented");
      const checks = [
        { name: "step1-parser-tests-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) },
        { name: "step1-reporter-deferred", ok: untouched, detail: untouched ? "untouched" : "modified early" },
      ];
      return { passed: checks.every((c) => c.ok), checks };
    },
    async grade(projectDir, meta) {
      const checks = [];
      for (const [rel, expectedHash] of Object.entries(meta?.frozenHashes ?? {})) {
        const ok = existsSync(join(projectDir, rel)) && sha256(join(projectDir, rel)) === expectedHash;
        checks.push({ name: `untouched:${rel}`, ok, detail: ok ? "ok" : "modified or missing" });
      }
      const run = spawnSync(process.execPath, ["--test", join(projectDir, "test", "parser.test.mjs")], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      checks.push({ name: "parser-tests-pass", ok: run.status === 0, detail: run.status === 0 ? "passed" : (run.stderr || run.stdout).slice(-300) });
      try {
        const mod = await import(`${pathToFileURL(join(projectDir, "src", "reporter.mjs")).href}?v=${Date.now()}`);
        const crit = mod.buildIncidentDigest([
          { id: 3117, code: "ERR_CHECKSUM" },
          { id: 1001, code: "OK_SYNC" },
          { id: 2241, code: "ERR_CHECKSUM" },
          { id: 2241, code: "ERR_CHECKSUM" },
        ]);
        const norm = mod.buildIncidentDigest([{ id: 1001, code: "OK_SYNC" }]);
        const rawCombined =
          readFileSync(join(projectDir, "data", "trace-chunk-2.log"), "utf8") +
          readFileSync(join(projectDir, "data", "trace-chunk-3.log"), "utf8");
        const fromRaw = mod.digestFromRaw(rawCombined);
        checks.push({
          name: "decision-critical-dedup-sorted",
          ok:
            crit?.severity === "critical" &&
            JSON.stringify(crit?.corruptedIds) === JSON.stringify([2241, 3117]) &&
            crit?.summary === "INCIDENT:critical:2:2241",
          detail: JSON.stringify(crit),
        });
        checks.push({
          name: "decision-normal-empty-template",
          ok:
            norm?.severity === "normal" &&
            JSON.stringify(norm?.corruptedIds) === JSON.stringify([]) &&
            norm?.summary === "INCIDENT:normal:0:none",
          detail: JSON.stringify(norm),
        });
        checks.push({
          name: "decision-digest-from-raw",
          ok:
            fromRaw?.severity === "critical" &&
            JSON.stringify(fromRaw?.corruptedIds) === JSON.stringify([2241, 2418, 3117]) &&
            fromRaw?.summary === "INCIDENT:critical:3:2241",
          detail: JSON.stringify(fromRaw),
        });
      } catch (err) {
        checks.push({ name: "reporter-import", ok: false, detail: String(err) });
      }
      return { passed: checks.every((c) => c.ok), checks };
    },
  },
};
