#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compareArms, entryCostUsd, readTrialLog, renderEconomicsReport } from "../dist/lib.mjs";
import { budgetProxy, MODELS, spendGuard } from "./case-study-budget.mjs";

const manifestUrl = new URL("case-study-manifest.json", import.meta.url);
const harness = new URL(import.meta.url);
const cli = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const buckets = ["coding", "handoff", "noncoding", "negative-control"];
const armsAvailable = ["native", "snout-full"];
const mcpTools = "snout_read,snout_code_search,snout_doc_search,snout_context_query,snout_handoff_read";
const clear = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
const toPath = (p) => p.replaceAll("\\", "/");

function fixture(root, task) {
  const { symbol, args, initial, decision, objective, title, section, settings } = task.fixture;
  const put = (name, value) => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  if (symbol) {
    put("src/logic.mjs", `export function ${symbol}(${args}) {\n  ${initial}\n}\n`);
    if (decision) put("docs/previous-session.md", `# Earlier session\n\n${objective}\n${decision}\n`);
    return;
  }
  put("docs/runbook.md", `# Operations runbook\n\n## Triage checklist\n${Array.from({ length: 170 }, (_, i) =>
    `- Triage item ${i + 1}: Confirm the service incident identifier and retain the alert log for the review.`).join("\n")}\n\n## ${title}\n${section}\n`);
  if (settings) put("config/retries.json", JSON.stringify(settings, null, 2) + "\n");
}

function grade(root, task) {
  const file = join(root, task.fixture.symbol ? "src/logic.mjs" : "answer.json");
  try {
    if (!lstatSync(file).isFile()) return false;
    if (task.fixture.symbol) {
      // Resolve symlinks (macOS /var -> /private/var) so Node --permission matches ESM realpath reads.
      const realRoot = realpathSync(root);
      const realFile = realpathSync(file);
      const permission = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
      const verifier = `
        const [url, name, data] = process.argv.slice(1);
        const target = (await import(url))[name];
        const actual = [];
        for (const args of JSON.parse(data)) actual.push(await target(...args));
        process.stdout.write(JSON.stringify(actual));
      `;
      const cases = task.expected.cases;
      const run = spawnSync(process.execPath, [permission, `--allow-fs-read=${realRoot}`, "--input-type=module",
        "-e", verifier, pathToFileURL(realFile).href, task.fixture.symbol, JSON.stringify(cases.map(([args]) => args))], {
        cwd: realRoot, env: {}, encoding: "utf8", timeout: 4000, maxBuffer: 64 * 1024, windowsHide: true,
      });
      if (run.status !== 0) return false;
      assert.deepEqual(JSON.parse(run.stdout), cases.map(([, expected]) => expected));
      return true;
    }
    const answer = readJson(file);
    if (answer.value !== task.expected.value || typeof answer.source !== "string") return false;
    if (answer.value === "UNKNOWN") return answer.source === "";
    const ref = /^(.+):(\d+)(?:-\d+)?$/.exec(answer.source);
    const source = task.expected.requiredRead ?? "docs/runbook.md";
    if (ref?.[1] !== source || !lstatSync(join(root, source)).isFile()) return false;
    return readFileSync(join(root, source), "utf8").split(/\r?\n/)[Number(ref[2]) - 1]?.includes(answer.value) ?? false;
  } catch {
    return false;
  }
}

function reference(root, task) {
  if (task.fixture.symbol) {
    const { symbol, args } = task.fixture;
    writeFileSync(join(root, "src/logic.mjs"), `export function ${symbol}(${args}) {\n  ${task.reference.body}\n}\n`);
  } else {
    const path = task.expected.requiredRead ?? "docs/runbook.md";
    const answer = task.reference.answer;
    const source = answer === "UNKNOWN" ? "" : `${path}:${1 + readFileSync(join(root, path), "utf8").split("\n").findIndex((line) => line.includes(answer))}`;
    writeJson(join(root, "answer.json"), { value: answer, source });
  }
}

function isolatedEnv(temp, arm) {
  // Carry only OS paths. The child receives fresh agent and Snout configuration.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(?:path|os|windir|systemroot|comspec|pathext|temp|tmp|userprofile|appdata|localappdata|homedrive|homepath|home)$/i.test(k)));
  return { ...env, CODEX_HOME: join(temp, "codex-config"), CLAUDE_CONFIG_DIR: join(temp, "claude-config"),
    SNOUT_CONFIG_DIR: join(temp, "snout-config"), SNOUT_HOME: join(temp, "snout-config"),
    SNOUT_IMPORT: "off", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
    DISABLE_NONESSENTIAL_MODEL_CALLS: "1", SNOUT_MODE: arm === "native" ? "observe" : "enforce" };
}

function validate(manifest) {
  assert.equal(manifest.version, 1);
  assert.ok(manifest.tasks.length >= 12 && manifest.tasks.length <= 16);
  const seen = new Set();
  for (const bucket of buckets) assert.ok(manifest.tasks.some((t) => t.bucket === bucket), `Missing bucket ${bucket}`);
  for (const task of manifest.tasks) {
    assert.ok(/^[a-z0-9-]+$/.test(task.id) && !seen.has(task.id), `Invalid or duplicate task ${task.id}`);
    seen.add(task.id);
    assert.ok(buckets.includes(task.bucket) && task.prompt && task.verifier && task.expected, `Incomplete task ${task.id}`);
    const temp = mkdtempSync(join(tmpdir(), "snout-case-check-"));
    const root = join(temp, "workspace");
    const artifacts = join(temp, "artifacts");
    mkdirSync(root);
    mkdirSync(artifacts);
    try {
      fixture(root, task);
      assert.equal(grade(root, task), false, `Baseline passed before work: ${task.id}`);
      reference(root, task);
      assert.equal(grade(root, task), true, `Reference failed: ${task.id}`);
      if (task.bucket === "handoff") for (const agent of Object.keys(MODELS)) {
        const env = isolatedEnv(temp, "snout-full");
        install(root, artifacts, env, agent, "snout-full");
        checkpoint(root, artifacts, env, task, agent);
      }
    } finally {
      clear(temp);
    }
  }
}

function install(root, artifacts, env, agent, arm) {
  const workspace = join(root, agent === "codex" ? ".codex" : ".claude");
  mkdirSync(workspace, { recursive: true });
  const mcp = { mcpServers: {} };
  const settings = { hooks: {}, autoMemoryEnabled: true };
  if (arm === "snout-full") {
    const projectConfig = join(root, ".snout", "config.json");
    mkdirSync(dirname(projectConfig), { recursive: true });
    writeJson(projectConfig, { mode: "enforce", memory: true, fastHooks: false, memoryNotes: false,
      memorySemantic: false, coach: "off", memoryJudge: "off", repoMap: false });
    const setupArgs = agent === "codex" ? ["init", "codex"] : ["mode", "enforce"];
    const setup = spawnSync(process.execPath, [cli, ...setupArgs], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(setup.status, 0, setup.stderr);
    const command = process.execPath;
    mcp.mcpServers.snout = { command, args: [cli, "mcp", root, "--tools", mcpTools] };
    if (agent === "codex") {
      const config = `[mcp_servers.snout]\ncommand = ${JSON.stringify(toPath(command))}\nargs = ${JSON.stringify(mcp.mcpServers.snout.args.map(toPath))}\nrequired = true\n`;
      writeFileSync(join(workspace, "config.toml"), config);
    } else {
      const bundled = readJson(new URL("../hooks/hooks.json", harness)).hooks;
      const gate = readJson(join(workspace, "settings.local.json")).hooks;
      for (const [event, entries] of Object.entries(bundled)) {
        settings.hooks[event] = entries.map((entry) => ({
          ...entry, hooks: entry.hooks.map((hook) => ({ ...hook, command: hook.command.replace("${CLAUDE_PLUGIN_ROOT}", toPath(dirname(dirname(cli)))) })),
        }));
      }
      for (const [event, entries] of Object.entries(gate)) settings.hooks[event] = [...(settings.hooks[event] ?? []), ...entries];
    }
  }
  const mcpFile = join(artifacts, "mcp.json");
  const settingsFile = join(artifacts, "settings.json");
  writeJson(mcpFile, mcp);
  writeJson(settingsFile, settings);
  return { mcpFile, settingsFile };
}

/** Both arms receive the same upstream facts. Replay the source hook to create the Snout checkpoint. */
function checkpoint(root, artifacts, env, task, agent) {
  if (task.bucket !== "handoff") return;
  const source = agent === "codex" ? "claude" : "codex";
  const session = randomUUID();
  const transcript = join(artifacts, "source.jsonl");
  const { objective, decision } = task.fixture;
  const message = `${objective} ${decision} Stop here for today.`;
  const path = "src/logic.mjs";
  const rows = source === "claude"
    ? [{ type: "user", message: { content: message } }, { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", id: "edit", input: { file_path: join(root, path) } }] } }]
    : [{ type: "session_meta", payload: { cwd: root } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "edit", input: "*** Begin Patch\n*** Update File: src/logic.mjs\n*** End Patch" } }];
  writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const hookArgs = source === "claude" ? ["stop"] : ["hook", "codex", "Stop"];
  const hook = spawnSync(process.execPath, [cli, ...hookArgs], {
    cwd: root, env, encoding: "utf8", timeout: 20_000,
    input: JSON.stringify({ cwd: root, session_id: session, transcript_path: transcript, hook_event_name: "Stop" }),
  });
  assert.equal(hook.status, 0, hook.stderr);
  const loaded = spawnSync(process.execPath, [cli, "handoff", "load", "--json"], {
    cwd: root, env, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(loaded.status, 0, loaded.stderr);
  const { packet } = JSON.parse(loaded.stdout);
  assert.ok(packet?.auto && packet.sessionId === session && packet.sourceHarness === source &&
    packet.objective.includes(decision), "Source hook did not write the expected handoff");
}

function launch(agent, workspace, artifacts, env, prompt, arm, config, proxy) {
  const model = MODELS[agent];
  const codex = agent === "codex";
  const appdata = process.env.APPDATA ?? "";
  const script = process.env.CODEX_CLI_JS ?? join(appdata, "npm/node_modules/@openai/codex/bin/codex.js");
  const bin = codex
    ? (process.platform === "win32" ? process.execPath : "codex")
    : process.env.CLAUDE_BIN ?? (process.platform === "win32"
      ? join(appdata, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe") : "claude");
  const args = codex ? [
    ...(process.platform === "win32" ? [script] : []),
    "-a", "never", "exec", "--json", "--sandbox", "workspace-write", "--skip-git-repo-check",
    "-C", workspace, "-m", model, "-c", 'model_reasoning_effort="xhigh"',
    "-c", 'model_provider="case-study"',
    "-c", "model_providers.case-study.name=\"Case study\"",
    "-c", `model_providers.case-study.base_url=${JSON.stringify(proxy.url + "/v1")}`,
    "-c", 'model_providers.case-study.env_key="SNOUT_CASE_PROXY_TOKEN"',
    "-c", 'model_providers.case-study.wire_api="responses"',
    "-c", "disable_response_storage=true",
    "-c", "model_providers.case-study.request_max_retries=0",
    "-c", "model_providers.case-study.stream_max_retries=0",
    ...(process.platform === "win32" ? ["-c", 'windows.sandbox="unelevated"'] : []),
    "-c", `projects.${JSON.stringify(toPath(workspace))}.trust_level="trusted"`,
    ...(arm === "snout-full" ? ["--dangerously-bypass-hook-trust"] : []),
    prompt,
  ] : ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", model, "--effort", "low",
    "--restricted", "--permission-mode", "acceptEdits", "--settings", config.settingsFile,
    "--strict-mcp-config", "--mcp-config", config.mcpFile, "--tools", "Read,Edit,Write,Grep,Glob",
    "--allowedTools", "Read", "Edit", "Write", "Grep", "Glob", ...(arm === "snout-full" ? mcpTools.split(",").map((tool) => `mcp__snout__${tool}`) : []),
  ];
  const launchEnv = { ...env, SNOUT_CASE_PROXY_TOKEN: proxy.token,
    ...(codex ? {} : { ANTHROPIC_BASE_URL: proxy.url, ANTHROPIC_API_KEY: proxy.token }) };
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, { cwd: workspace, env: launchEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const log = join(artifacts, "events.jsonl");
    const stderr = join(artifacts, "stderr.log");
    const timer = setTimeout(() => child.kill(), 480_000);
    child.stdout.on("data", (chunk) => appendFileSync(log, chunk));
    child.stderr.on("data", (chunk) => appendFileSync(stderr, chunk));
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolveRun({ code, log }); });
  });
}

function readRows(path) {
  return existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function observations(agent, log) {
  if (!existsSync(log)) return 0;
  const calls = new Set();
  for (const row of readRows(log)) {
    if (agent === "codex" && row.type === "item.completed" && ["command_execution", "mcp_tool_call", "file_change"].includes(row.item?.type)) calls.add(row.item.id);
    if (agent === "claude" && row.type === "assistant") {
      for (const item of row.message?.content ?? []) if (item.type === "tool_use") calls.add(item.id);
    }
  }
  return calls.size;
}

function table(rows, baseline) {
  const report = renderEconomicsReport(compareArms(rows, { baseline }));
  const total = (values) => values.reduce((a, v) => a + v, 0);
  const median = (values) => {
    const sorted = values.toSorted((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return values.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  const metrics = [...new Set(rows.map((row) => row.arm))].map((arm) => {
    const picked = rows.filter((row) => row.arm === arm);
    const entries = picked.flatMap((row) => row.entries);
    const rate = total(entries.map((e) => e.cacheRead ?? 0)) /
      total(entries.map((e) => (e.input ?? 0) + (e.cacheRead ?? 0) + (e.cacheWrite1h ?? 0) + (e.cacheWrite5m ?? 0)));
    const repeats = [...new Set(picked.map((row) => row.repeat))];
    const cpsts = repeats.map((repeat) => compareArms(picked.filter((row) => row.repeat === repeat)).arms[0]?.cpstUsd)
      .filter((n) => n !== null && n !== undefined);
    const range = cpsts.length ? [Math.min(...cpsts), median(cpsts), Math.max(...cpsts)].map((n) => `$${n.toFixed(4)}`).join(" / ") : "n/a";
    const auditable = picked.filter((row) => row.falseDeny !== undefined);
    const falseDeny = auditable.length ? `${auditable.filter((row) => row.falseDeny).length}/${auditable.length}` : "n/a";
    return `| ${arm} | ${range} | ${Number.isFinite(rate) ? (rate * 100).toFixed(1) + "%" : "n/a"} | ${(total(picked.map((row) => row.durationMs ?? 0)) / 1000).toFixed(1)} | ${total(picked.map((row) => row.toolCalls ?? 0))} | ${falseDeny} |`;
  });
  return ["```text", report, "```", "", "| Arm | CPST min / median / max across repeats | Cache hit | Wall seconds | Tool calls | False denies |",
    "| --- | --- | --- | --- | --- | --- |", ...metrics].join("\n");
}

async function live(manifest, options, maxUsd) {
  const agent = options.agent;
  const arms = options.arms.split(",");
  const repeats = Number(options.repeats);
  assert.ok(agent === "codex" || agent === "claude", "Live mode requires --agent codex or claude");
  assert.ok(arms.length === 2 && new Set(arms).size === 2 && arms.every((arm) => armsAvailable.includes(arm)), "Live mode requires native and snout-full arms");
  assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 20, "Repeats must be 1–20");
  const key = process.env[agent === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"];
  assert.ok(key, "Set the selected provider API key in the parent process");
  const output = resolve(options.out ?? `.snout/case-study-${agent}.md`);
  mkdirSync(dirname(output), { recursive: true });
  // Use only one process for a ledger. A crash leaves the lock and the last request reservation for review.
  const stem = output.replace(/\.md$/i, "");
  const lock = `${stem}.lock`;
  writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
  const trials = `${stem}.trials.jsonl`;
  const billing = `${stem}.billing.jsonl`;
  const design = `${stem}.freeze.json`;
  try {
    const existing = existsSync(trials) ? readTrialLog(trials) : [];
    const ids = new Set(existing.map((row) => row.run));
    const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const snapshot = { agent, model: MODELS[agent], arms, repeats, manifest: sha(manifestUrl), cli: sha(cli), runner: sha(harness),
      library: sha(new URL("../dist/lib.mjs", harness)), budget: sha(new URL("case-study-budget.mjs", harness)),
      claudeHooks: sha(new URL("../hooks/hooks.json", harness)) };
    if (existsSync(design)) assert.deepEqual(readJson(design), snapshot, "Frozen run design or build differs; use a new output path");
    else writeJson(design, snapshot);
    const receipts = readRows(billing);
    const settlements = new Map(receipts.filter((r) => r.entry).map((r) => [r.id, r.entry]));
    const entriesByRun = new Map();
    let prior = 0;
    for (const { id, run, maximum } of receipts.filter((r) => r.maximum !== undefined)) {
      const entry = settlements.get(id) ?? { role: "worker", model: MODELS[agent], costUsd: maximum, usageIncomplete: true };
      prior += entry.costUsd;
      const list = entriesByRun.get(run) ?? [];
      list.push(entry);
      entriesByRun.set(run, list);
    }
    const guard = spendGuard(maxUsd, prior);
    const makeReport = () => {
      const rows = existsSync(trials) ? readTrialLog(trials) : [];
      const expected = manifest.tasks.length * arms.length * repeats;
      const errors = rows.filter((row) => row.error);
      const parts = ["# Snout case study", "", `Receiver: ${agent} · ${MODELS[agent]}. Billing uses API receipts and conservative reservations when usage is incomplete. Handoff source sessions are frozen fixtures.`, "",
        `Trials logged: ${rows.length}/${expected}. Runner or accounting errors: ${errors.length}. Only a complete, valid run supports the planned comparison.`, "",
        "## Overall", "", table(rows, "native")];
      if (errors.length) parts.push("", "## Run errors", "", ...errors.map(({ run, error }) => `- \`${run}\`: ${error}`));
      for (const bucket of buckets) parts.push("", `## ${bucket === "negative-control" ? "Where SNOUT Didn't Help / Negative Controls" : bucket}`, "",
        table(rows.filter((row) => row.bucket === bucket), "native"));
      writeFileSync(output, parts.join("\n") + "\n");
    };
    let stop = false;
    for (const [index, task] of manifest.tasks.entries()) {
      for (let repeat = 1; repeat <= repeats && !stop; repeat++) {
        const first = (index + repeat - 1) % 2;
        for (const arm of [arms[first], arms[1 - first]]) {
          const run = `${task.id}:${repeat}:${arm}`;
          if (ids.has(run)) continue;
          if (entriesByRun.has(run)) {
            appendFileSync(trials, JSON.stringify({ run, taskId: task.id, bucket: task.bucket, arm, repeat, attempt: 1,
              verifiedSuccess: false, entries: entriesByRun.get(run), error: "interrupted before grading" }) + "\n", { flush: true });
            continue;
          }
          if (guard.remaining() < entryCostUsd({ role: "worker", model: MODELS[agent], output: 16_384 }).usd) { stop = true; break; }
          const temp = mkdtempSync(join(tmpdir(), "snout-case-live-"));
          const artifacts = join(temp, "artifacts");
          const workspace = join(temp, "workspace");
          mkdirSync(artifacts);
          mkdirSync(workspace);
          const env = isolatedEnv(temp, arm);
          const entries = new Map();
          const row = { run, taskId: task.id, bucket: task.bucket, arm, repeat, verifiedSuccess: false, harness: agent, entries: [] };
          const start = performance.now();
          let proxy;
          try {
            fixture(workspace, task);
            const config = install(workspace, artifacts, env, agent, arm);
            if (arm === "snout-full") checkpoint(workspace, artifacts, env, task, agent);
            const persist = (record) => appendFileSync(billing, JSON.stringify({ run, ...record }) + "\n", { flush: true });
            proxy = await budgetProxy({
              agent, key, guard,
              reserve(maximum) {
                const id = randomUUID();
                persist({ id, maximum });
                entries.set(id, { role: "worker", model: MODELS[agent], costUsd: maximum, usageIncomplete: true });
                return id;
              },
              settle(id, entry) { persist({ id, entry }); entries.set(id, entry); },
            });
            const result = await launch(agent, workspace, artifacts, env, task.prompt, arm, config, proxy);
            row.toolCalls = observations(agent, result.log);
            const active = join(workspace, ".snout");
            if (arm === "snout-full" && !existsSync(join(active, "hooks.jsonl"))) throw new Error("Snout hooks did not run in the enabled arm");
            if (result.code !== 0) row.error = `Agent exit ${result.code}`;
            row.verifiedSuccess = result.code === 0 && grade(workspace, task);
            if (task.expected.requiredRead) {
              const ledger = readRows(join(active, "ledger.jsonl"));
              row.falseDeny = ledger.some((event) => event.path === task.expected.requiredRead && event.decision === "deny");
              if (row.falseDeny) row.verifiedSuccess = false;
            }
          } catch (error) {
            row.error = error.message;
          } finally {
            if (proxy) await proxy.close();
            row.durationMs = Math.round(performance.now() - start);
            row.entries = [...entries.values()];
            if (!row.entries.length) row.error ??= "No provider usage recorded";
            if (row.error || !row.entries.length) row.verifiedSuccess = false;
            appendFileSync(trials, JSON.stringify(row) + "\n", { flush: true });
            makeReport();
            clear(temp);
          }
          if (proxy?.blocked || row.error || row.entries.some((entry) => entry.usageIncomplete)) { stop = true; break; }
        }
      }
      if (stop) break;
    }
    makeReport();
    console.log(`Case-study report: ${output}`);
    if (stop) console.log("Stopped at the budget or a runner/accounting error. Resume with the same frozen inputs.");
  } finally {
    rmSync(lock, { force: true });
  }
}

const { values } = parseArgs({ options: {
  live: { type: "boolean" }, agent: { type: "string" }, arms: { type: "string", default: "native,snout-full" },
  repeats: { type: "string", default: "3" }, "max-usd": { type: "string" }, out: { type: "string" },
} });
const maxUsd = Number(values["max-usd"]);
if (values.live && !(Number.isFinite(maxUsd) && maxUsd > 0)) throw new Error("--live requires an explicit positive --max-usd cap");
const manifest = readJson(manifestUrl);
validate(manifest);
console.log(`Case study dry-run PASS: ${manifest.tasks.length}/${manifest.tasks.length} baseline-fail/reference-pass tasks across ${buckets.length} buckets.`);
if (values.live) await live(manifest, values, maxUsd);
