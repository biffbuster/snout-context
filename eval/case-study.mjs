#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { codexRequests, compareArms, entryCostUsd, estimateTokens, readTrialLog, renderEconomicsReport } from "../dist/lib.mjs";
import { budgetProxy, MODELS, spendGuard } from "./case-study-budget.mjs";
import { applyPostSessionChanges, definition, fixture, targetPath } from "./case-study-fixtures.mjs";

const manifestUrl = new URL("case-study-manifest.json", import.meta.url);
const harness = new URL(import.meta.url);
const cli = fileURLToPath(new URL("../dist/snout.mjs", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const buckets = ["coding", "handoff", "noncoding", "negative-control"];
const armsAvailable = ["native", "snout-full", "snout-hooks"];
const mcpTools = ["snout_read", "snout_code_search", "snout_doc_search", "snout_context_query", "snout_handoff_read"];
const mcpApprovalError = "MCP tool call requires approval, but approval policy is never";
const clear = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
const toPath = (p) => p.replaceAll("\\", "/");

function workspaceFile(root, path) {
  if (!lstatSync(path).isFile()) return null;
  const real = realpathSync(path);
  const rel = relative(root, real);
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) ? real : null;
}

export function grade(root, task) {
  const file = join(root, task.fixture.symbol ? targetPath(task) : "answer.json");
  try {
    const realRoot = realpathSync(root);
    const realFile = workspaceFile(realRoot, file);
    if (!realFile) return false;
    if (task.fixture.symbol) {
      // Resolve symlinks (macOS /var -> /private/var) so Node --permission matches ESM realpath reads.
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
    const answer = readJson(realFile);
    if (answer.value !== task.expected.value || typeof answer.source !== "string") return false;
    if (answer.value === "UNKNOWN") return answer.source === "";
    const ref = /^(.+):(\d+)(?:-(\d+))?$/.exec(answer.source);
    const source = targetPath(task);
    if (ref?.[1] !== source) return false;
    const realSource = workspaceFile(realRoot, join(root, source));
    if (!realSource) return false;
    const lines = readFileSync(realSource, "utf8").trimEnd().split(/\r?\n/);
    const first = Number(ref[2]);
    const last = Number(ref[3] ?? ref[2]);
    if (first < 1 || last < first || last > lines.length || last - first + 1 > 25) return false;
    return lines.slice(first - 1, last).some((line) => containsValue(line, answer.value));
  } catch {
    return false;
  }
}

function containsValue(line, value) {
  return /^\d+$/.test(value) ? line.split(/\D+/).includes(value) : line.includes(value);
}

function reference(root, task) {
  const path = targetPath(task);
  if (task.fixture.symbol) {
    const file = join(root, path);
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace(definition(task, task.fixture.initial), definition(task, task.reference.body)));
  } else {
    const answer = task.reference.answer;
    const source = answer === "UNKNOWN" ? "" : `${path}:${1 + readFileSync(join(root, path), "utf8").split("\n").findIndex((line) => containsValue(line, answer))}`;
    writeJson(join(root, "answer.json"), { value: answer, source });
  }
}

function isolatedEnv(temp, arm, plan = false) {
  // Carry only OS paths. In API mode, the child receives empty agent dirs; in --plan mode it keeps the user's subscription auth.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(?:path|os|windir|systemroot|comspec|pathext|temp|tmp|userprofile|appdata|localappdata|homedrive|homepath|home)$/i.test(k)));
  return {
    ...env,
    ...(plan
      ? { ...(process.env.CODEX_HOME ? { CODEX_HOME: resolve(process.env.CODEX_HOME) } : {}), ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}) }
      : { CODEX_HOME: join(temp, "codex-config"), CLAUDE_CONFIG_DIR: join(temp, "claude-config") }),
    SNOUT_CONFIG_DIR: join(temp, "snout-config"), SNOUT_HOME: join(temp, "snout-config"),
    SNOUT_IMPORT: "off", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
    DISABLE_NONESSENTIAL_MODEL_CALLS: "1", SNOUT_MODE: arm === "native" ? "observe" : "enforce",
  };
}

function validate(manifest) {
  assert.equal(manifest.version, 3);
  assert.equal(manifest.tasks.length, 12);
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
      applyPostSessionChanges(root, task);
      assert.equal(grade(root, task), false, `Baseline passed before work: ${task.id}`);
      reference(root, task);
      assert.equal(grade(root, task), true, `Reference failed: ${task.id}`);
      if (task.bucket === "handoff") {
        for (const [agent, arm] of [["codex", "snout-full"], ["claude", "snout-full"], ["codex", "snout-hooks"]]) {
          const profile = join(temp, `${agent}-${arm}`);
          const workspace = join(profile, "workspace");
          const env = isolatedEnv(profile, arm);
          const prior = fixture(workspace, task, agent);
          install(workspace, artifacts, env, agent, arm);
          checkpoint(workspace, env, task, prior);
          applyPostSessionChanges(workspace, task);
          const args = agent === "codex" ? ["hook", "codex", "UserPromptSubmit"] : ["prompt-submit"];
          const hook = spawnSync(process.execPath, [cli, ...args], {
            cwd: workspace, env, encoding: "utf8", timeout: 20_000,
            input: JSON.stringify({ cwd: workspace, session_id: `receiver-${agent}-${arm}`, prompt: task.prompt, hook_event_name: "UserPromptSubmit" }),
          });
          assert.equal(hook.status, 0, hook.stderr);
          const message = JSON.parse(hook.stdout).hookSpecificOutput?.additionalContext ?? "";
          assert.match(message, /Snout Handoff v2/);
          assert.ok(message.includes(task.fixture.decision), `Decision missing from first prompt: ${task.id}`);
          assert.ok(estimateTokens(Buffer.byteLength(message), "x.md") <= 600);
          if (task.fixture.drift) assert.match(message, /src\/limits\.mjs \[modified since handoff\]/);
        }
      }
      if (task.bucket === "noncoding") {
        const file = join(root, "answer.json");
        const { value, source } = readJson(file);
        const [path, line] = source.split(":");
        writeJson(file, { value, source: `${path}:${Number(line) - 1}-${line}` });
        assert.equal(grade(root, task), true, `Cited span failed: ${task.id}`);
        writeJson(file, { value, source: `${path}:${Number(line) - 1}` });
        assert.equal(grade(root, task), false, `Citation outside evidence passed: ${task.id}`);
        for (const bad of [`${path}:${line}-1`, `${path}:1-9999999`, `../${path}:${line}`]) {
          writeJson(file, { value, source: bad });
          assert.equal(grade(root, task), false, `Invalid citation passed: ${task.id}`);
        }
      }
    } finally {
      clear(temp);
    }
  }
}

export function install(root, artifacts, env, agent, arm) {
  assert.ok(arm !== "snout-hooks" || agent === "codex", "The snout-hooks arm is available only for Codex");
  const workspace = join(root, agent === "codex" ? ".codex" : ".claude");
  mkdirSync(workspace, { recursive: true });
  const mcp = { mcpServers: {} };
  const settings = { hooks: {}, autoMemoryEnabled: true };
  if (arm !== "native") {
    const projectConfig = join(root, ".snout", "config.json");
    mkdirSync(dirname(projectConfig), { recursive: true });
    writeJson(projectConfig, { mode: "enforce", memory: true, fastHooks: false, memoryNotes: false,
      memorySemantic: false, coach: "off", memoryJudge: "off", repoMap: false });
    const setupArgs = agent === "codex" ? ["init", "codex"] : ["mode", "enforce"];
    const setup = spawnSync(process.execPath, [cli, ...setupArgs], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(setup.status, 0, setup.stderr);
    const command = process.execPath;
    if (arm === "snout-hooks") {
      // `snout init codex` installs hooks, a skill, and an MCP server. This fixture uses the hooks and skill.
      writeFileSync(join(workspace, "config.toml"), "[mcp_servers]\n");
    } else {
      mcp.mcpServers.snout = { command, args: [cli, "mcp", root, "--tools", mcpTools.join(",")] };
    }
    if (arm === "snout-full" && agent === "codex") {
      const config = `[mcp_servers.snout]\ncommand = ${JSON.stringify(toPath(command))}\nargs = ${JSON.stringify(mcp.mcpServers.snout.args.map(toPath))}\nrequired = true\n`;
      const approvals = mcpTools.map((tool) => `\n[mcp_servers.snout.tools.${tool}]\napproval_mode = "approve"\n`).join("");
      writeFileSync(join(workspace, "config.toml"), config + approvals);
    } else if (agent === "claude") {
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
function checkpoint(root, env, task, prior) {
  if (!prior) return;
  const { agent, session, transcript } = prior;
  const hookArgs = agent === "claude" ? ["stop"] : ["hook", "codex", "Stop"];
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
  assert.ok(packet?.auto && packet.sessionId === session && packet.sourceHarness === agent &&
    packet.objective.includes(task.fixture.decision), "Source hook did not write the expected handoff");
}

function codexCommand() {
  if (process.platform !== "win32") return ["codex"];
  const appdata = process.env.APPDATA ?? "";
  const script = process.env.CODEX_CLI_JS ?? join(appdata, "npm/node_modules/@openai/codex/bin/codex.js");
  return [process.execPath, resolve(script)];
}

function codexPreflight() {
  const temp = mkdtempSync(join(tmpdir(), "snout-case-codex-"));
  try {
    const [bin, ...prefix] = codexCommand();
    const opts = { cwd: temp, env: isolatedEnv(temp, "native"), encoding: "utf8", timeout: 10_000, windowsHide: true };
    const version = spawnSync(bin, [...prefix, "--version"], opts);
    assert.equal(version.status, 0, "Unable to read the Codex CLI version");
    assert.ok(version.stdout.trim(), "Codex CLI did not report its version");
    const servers = spawnSync(bin, [...prefix, "mcp", "list", "--json"], opts);
    assert.equal(servers.status, 0, "Unable to check inherited Codex MCP servers");
    assert.ok(JSON.parse(servers.stdout).every((server) => server.enabled === false),
      "Enabled system Codex MCP servers detected. Use an installation without inherited MCP servers.");
    return version.stdout.trim();
  } finally {
    clear(temp);
  }
}

function launch(agent, workspace, artifacts, env, prompt, arm, config, proxy, opts = {}) {
  const model = opts.model || MODELS[agent];
  const plan = Boolean(opts.plan);
  const codex = agent === "codex";
  const [bin, ...prefix] = codex ? codexCommand() : [process.env.CLAUDE_BIN ?? (process.platform === "win32"
    ? join(process.env.APPDATA ?? "", "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe") : "claude")];
  const args = codex ? [
    ...prefix,
    "-a", "never", "exec", "--json", "--ignore-user-config", "--sandbox", "workspace-write", "--skip-git-repo-check",
    "-C", workspace, "-m", model,
    "-c", `model_reasoning_effort=${JSON.stringify(opts.effort ?? "xhigh")}`,
    "-c", "features.plugins=false",
    "-c", "features.apps=false",
    "-c", "features.skill_mcp_dependency_install=false",
    "-c", "agents.enabled=false",
    "-c", 'web_search="disabled"',
    ...(plan ? [] : [
      "-c", 'model_provider="case-study"',
      "-c", "model_providers.case-study.name=\"Case study\"",
      "-c", `model_providers.case-study.base_url=${JSON.stringify(proxy.url + "/v1")}`,
      "-c", 'model_providers.case-study.env_key="SNOUT_CASE_PROXY_TOKEN"',
      "-c", 'model_providers.case-study.wire_api="responses"',
      "-c", "disable_response_storage=true",
      "-c", "model_providers.case-study.request_max_retries=0",
      "-c", "model_providers.case-study.stream_max_retries=0",
    ]),
    ...(process.platform === "win32" ? ["-c", 'windows.sandbox="unelevated"'] : []),
    "-c", `projects={${JSON.stringify(realpathSync(workspace))}={trust_level="trusted"}}`,
    ...(arm !== "native" ? ["--dangerously-bypass-hook-trust"] : []),
    prompt,
  ] : ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", model, "--effort", opts.effort ?? "low",
    ...(plan ? ["--setting-sources", ""] : ["--restricted"]), "--permission-mode", "acceptEdits", "--settings", config.settingsFile,
    "--strict-mcp-config", "--mcp-config", config.mcpFile, "--tools", "Read,Edit,Write,Grep,Glob",
    "--allowedTools", "Read", "Edit", "Write", "Grep", "Glob", ...(arm === "snout-full" ? mcpTools.map((tool) => `mcp__snout__${tool}`) : []),
  ];
  const launchEnv = plan
    ? { ...env }
    : { ...env, SNOUT_CASE_PROXY_TOKEN: proxy.token, ...(codex ? {} : { ANTHROPIC_BASE_URL: proxy.url, ANTHROPIC_API_KEY: proxy.token }) };
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, { cwd: workspace, env: launchEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const log = join(artifacts, "events.jsonl");
    const stderr = join(artifacts, "stderr.log");
    const timer = setTimeout(() => child.kill(), 480_000);
    child.stdout.on("data", (chunk) => appendFileSync(log, chunk));
    child.stderr.on("data", (chunk) => appendFileSync(stderr, chunk));
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolveRun({ code, log, stderr }); });
  });
}

async function completedRollout(codexHome, threadId, waitMs) {
  const sessions = join(codexHome, "sessions");
  const deadline = performance.now() + waitMs;
  let reason = "Missing matching Codex rollout";
  do {
    const files = existsSync(sessions) ? readdirSync(sessions, { recursive: true }).filter((file) =>
      basename(file).startsWith("rollout-") && file.endsWith(`-${threadId}.jsonl`)) : [];
    assert.ok(files.length <= 1, "Ambiguous matching Codex rollout");
    if (files.length === 1) {
      const path = join(sessions, files[0]);
      assert.ok(lstatSync(path).isFile(), "Matching Codex rollout is not a regular file");
      const text = readFileSync(path, "utf8");
      let rows;
      try {
        rows = parseRows(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        reason = "Malformed matching Codex rollout";
      }
      if (rows) {
        const terminals = rows.filter((row) => row.type === "event_msg" && ["task_complete", "turn_aborted"].includes(row.payload?.type));
        assert.ok(terminals.length <= 1, "Multiple completed turns in the matching Codex rollout");
        if (terminals.length === 1) return { text, rows, terminal: terminals[0].payload };
        reason = "Matching Codex rollout did not finish";
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(100, remaining));
  } while (true);
  throw new Error(reason);
}

/** Recover and reconcile Codex subscription receipts for one fresh exec thread. */
export async function codexPlanEntries(log, codexHome = resolve(process.env.CODEX_HOME || join(homedir(), ".codex")),
  { waitMs = 3000, expectedModel } = {}) {
  const cliRows = readRows(log);
  const threads = cliRows.filter((row) => row.type === "thread.started");
  const threadId = threads[0]?.thread_id;
  assert.ok(threads.length === 1 && typeof threadId === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId),
    "Expected one exact Codex thread ID");
  const turns = cliRows.filter((row) => ["turn.completed", "turn.failed"].includes(row.type));
  assert.ok(turns.length <= 1, "Multiple terminal Codex turn events");
  const turn = turns[0];
  const { text, rows, terminal } = await completedRollout(codexHome, threadId, waitMs);
  const metadata = rows.filter((row) => row.type === "session_meta");
  assert.ok(metadata.length === 1 && metadata[0].payload?.id === threadId, "Codex rollout thread ID differs from the CLI thread");

  const records = rows.filter((row) => row.type === "token_usage_record").map((row) => row.payload);
  const counts = rows.filter((row) => row.type === "event_msg" && row.payload?.type === "token_count").map((row) => row.payload.info);
  let usageRecords = [];
  if (records.length) {
    const ids = new Set(records.map((record) => record?.response_id));
    assert.ok(ids.size === records.length && [...ids].every((id) => typeof id === "string" && id), "Missing or duplicate Codex response ID");
    assert.ok(records.every((record) => (record.thread_id === undefined || record.thread_id === threadId) &&
      (record.turn_id === undefined || terminal.turn_id === undefined || record.turn_id === terminal.turn_id)),
    "Codex request receipt belongs to a different thread or turn");
    usageRecords = records.map((record) => record.usage);
  } else {
    // Older clients record each request through a change in the cumulative token count.
    let previous = -1;
    for (const count of counts) {
      const total = count?.total_token_usage?.total_tokens;
      if (!count?.last_token_usage || total === previous) continue;
      assert.ok(Number.isSafeInteger(total) && total > previous, "Invalid cumulative Codex request usage");
      previous = total;
      usageRecords.push(count.last_token_usage);
    }
  }
  const { reqs } = codexRequests(text);
  assert.ok(usageRecords.length && reqs.length === usageRecords.length, "Missing or ambiguous Codex request-level usage");
  const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
  const entries = reqs.map((request, i) => {
    const usage = usageRecords[i];
    const reasoning = usage?.reasoning_output_tokens;
    assert.ok([usage?.input_tokens, usage?.cached_input_tokens, usage?.output_tokens, usage?.cache_write_input_tokens ?? 0,
      reasoning ?? 0].every(tokenCount) && (reasoning ?? 0) <= usage.output_tokens &&
      request.input + request.cacheRead + request.cacheWrite5m + request.cacheWrite1h === usage.input_tokens,
    "Invalid Codex request usage");
    if (usage.total_tokens !== undefined) {
      assert.equal(usage.total_tokens, usage.input_tokens + usage.output_tokens, "Codex request total usage mismatch");
    }
    const entry = {
      role: "worker", model: request.model, input: request.input, cacheRead: request.cacheRead,
      cacheWrite5m: request.cacheWrite5m, cacheWrite1h: request.cacheWrite1h,
      output: request.output - (reasoning ?? 0), ...(reasoning !== undefined ? { reasoning } : {}),
    };
    const { usd, unpriced } = entryCostUsd(entry);
    assert.ok(request.model !== "unknown" && !unpriced, "Missing priced model in Codex request usage");
    return { ...entry, costUsd: usd };
  });

  const sum = (field) => usageRecords.reduce((total, usage) => total + (usage[field] ?? 0), 0);
  const input = sum("input_tokens");
  const output = sum("output_tokens");
  const finished = turn?.type === "turn.completed";
  if (finished) {
    assert.equal(terminal.type, "task_complete", "Codex rollout aborted despite a completed CLI turn");
    assert.ok(turn.usage, "Completed Codex CLI turn has no usage");
  }
  // A terminal failed trial may still have exact receipts and a cumulative usage total in its rollout.
  const aggregate = turn?.usage ?? records.at(-1)?.turn_token_usage ?? counts.findLast((count) => count?.total_token_usage)?.total_token_usage;
  assert.ok(aggregate, "No Codex usage total for reconciliation");
  const required = { input_tokens: input, cached_input_tokens: sum("cached_input_tokens"), output_tokens: output };
  const optional = { cache_write_input_tokens: sum("cache_write_input_tokens"), total_tokens: input + output };
  if (usageRecords.every((usage) => usage.reasoning_output_tokens !== undefined)) {
    optional.reasoning_output_tokens = sum("reasoning_output_tokens");
  }
  for (const [field, value] of Object.entries({ ...required, ...optional })) {
    if (field in required || aggregate[field] !== undefined) assert.equal(aggregate[field], value, `Codex aggregate usage mismatch for ${field}`);
  }
  if (!finished) return { entries, error: "Codex trial did not emit turn.completed" };
  if (expectedModel && entries.some((entry) => entry.model !== expectedModel)) {
    return { entries, error: "Codex request model differs from the requested model" };
  }
  return { entries };
}

function claudePlanEntries(model, log) {
  const rows = readRows(log);
  const res = rows.findLast((row) => row.type === "result");
  if (res?.modelUsage && typeof res.modelUsage === "object") {
    const out = [];
    for (const [m, u] of Object.entries(res.modelUsage)) {
      const entry = {
        role: "worker",
        model: m.replace(/-\d{8}$/, ""),
        input: Number(u.inputTokens ?? 0),
        cacheRead: Number(u.cacheReadInputTokens ?? 0),
        cacheWrite5m: Number(u.cacheCreationInputTokens ?? 0),
        output: Number(u.outputTokens ?? 0),
      };
      entry.costUsd = typeof u.costUSD === "number" ? u.costUSD : entryCostUsd(entry).usd;
      out.push(entry);
    }
    if (out.length) return out;
  }
  if (res?.usage) {
    const u = res.usage;
    const entry = {
      role: "worker",
      model,
      input: Number(u.input_tokens ?? 0),
      cacheRead: Number(u.cache_read_input_tokens ?? 0),
      cacheWrite5m: Number(u.cache_creation_input_tokens ?? 0),
      output: Number(u.output_tokens ?? 0),
    };
    entry.costUsd = typeof res.total_cost_usd === "number" ? res.total_cost_usd : entryCostUsd(entry).usd;
    return [entry];
  }
  return [];
}

function readRows(path) {
  return existsSync(path) ? parseRows(readFileSync(path, "utf8")) : [];
}

const parseRows = (text) => text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

export function observations(agent, log) {
  const calls = new Set();
  const snout = new Map();
  let approvalDenied = false;
  for (const row of readRows(log)) {
    if (agent === "codex" && row.type === "item.completed" && ["command_execution", "mcp_tool_call", "file_change"].includes(row.item?.type)) {
      const { id, type, server, tool, status, error } = row.item;
      calls.add(id);
      if (type === "mcp_tool_call" && (server === "snout" || tool?.startsWith("mcp__snout__"))) {
        snout.set(id, status);
        approvalDenied ||= status === "failed" && error?.message === mcpApprovalError;
      }
    }
    if (agent === "claude" && row.type === "assistant") {
      for (const item of row.message?.content ?? []) if (item.type === "tool_use") {
        calls.add(item.id);
        if (item.name?.startsWith("mcp__snout__")) snout.set(item.id, undefined);
      }
    }
  }
  const counts = { toolCalls: calls.size, snoutToolCalls: snout.size };
  if (agent !== "codex") return counts;
  const outcomes = [...snout.values()];
  return {
    ...counts,
    snoutToolSuccesses: outcomes.filter((status) => status === "completed").length,
    snoutToolFailures: outcomes.filter((status) => status === "failed").length,
    ...(approvalDenied ? { error: mcpApprovalError } : {}),
  };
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
    const outcomes = picked.some((row) => row.snoutToolSuccesses !== undefined)
      ? `${total(picked.map((row) => row.snoutToolSuccesses ?? 0))} / ${total(picked.map((row) => row.snoutToolFailures ?? 0))}`
      : "n/a";
    return `| ${arm} | ${range} | ${Number.isFinite(rate) ? (rate * 100).toFixed(1) + "%" : "n/a"} | ${(total(picked.map((row) => row.durationMs ?? 0)) / 1000).toFixed(1)} | ${total(picked.map((row) => row.toolCalls ?? 0))} | ${total(picked.map((row) => row.snoutToolCalls ?? 0))} | ${outcomes} | ${falseDeny} |`;
  });
  return ["```text", report, "```", "", "| Arm | CPST min / median / max across repeats | Cache hit | Wall seconds | Tool calls | Snout tool calls | Codex Snout calls succeeded / failed | False denies |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |", ...metrics].join("\n");
}

async function live(manifest, options, maxUsd) {
  const agent = options.agent;
  const plan = Boolean(options.plan);
  const model = options.model || MODELS[agent];
  const arms = options.arms.split(",");
  const repeats = Number(options.repeats);
  assert.ok(agent === "codex" || agent === "claude", "Live mode requires --agent codex or claude");
  assert.ok(arms.length === 2 && arms.includes("native") && new Set(arms).size === 2 && arms.every((arm) => armsAvailable.includes(arm)),
    "Live mode requires native and one of snout-full or snout-hooks");
  assert.ok(agent === "codex" || !arms.includes("snout-hooks"), "The snout-hooks arm is available only for Codex");
  assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 20, "Repeats must be 1–20");
  if (agent === "codex") {
    // --ignore-user-config skips config.toml but can still discover standalone hooks.json.
    // Only the generated project's hooks may run in this comparison.
    const systemDir = process.platform === "win32"
      ? join(process.env.ProgramData ?? "C:/ProgramData", "OpenAI/Codex") : "/etc/codex";
    const hookDirs = [systemDir, ...(plan ? [resolve(process.env.CODEX_HOME || join(homedir(), ".codex"))] : [])];
    assert.ok(hookDirs.every((dir) => !existsSync(join(dir, "hooks.json"))),
      "Standalone Codex hooks detected. Use an isolated installation or authenticated Codex home for this comparison.");
  }
  const key = process.env[agent === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"];
  if (!plan) {
    assert.equal(model, MODELS[agent], "API mode requires the pinned model for request-level budget accounting");
    assert.ok(key, "Set the selected provider API key in the parent process (or pass --plan to use logged-in subscription auth)");
  }
  const codexCliVersion = agent === "codex" ? codexPreflight() : undefined;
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
    const snapshot = { agent, model, effort: options.effort ?? (agent === "claude" ? "low" : "xhigh"), plan, arms, repeats,
      ...(codexCliVersion ? { codexCliVersion } : {}),
      manifest: sha(manifestUrl), fixtures: sha(new URL("case-study-fixtures.mjs", harness)), cli: sha(cli), runner: sha(harness),
      library: sha(new URL("../dist/lib.mjs", harness)), budget: sha(new URL("case-study-budget.mjs", harness)),
      claudeHooks: sha(new URL("../hooks/hooks.json", harness)) };
    if (existsSync(design)) assert.deepEqual(readJson(design), snapshot, "Frozen run design or build differs; use a new output path");
    else writeJson(design, snapshot);
    const receipts = readRows(billing);
    const settlements = new Map(receipts.filter((r) => r.entry).map((r) => [r.id, r.entry]));
    const entriesByRun = new Map();
    let prior = 0;
    if (plan) {
      for (const row of existing) {
        for (const e of row.entries ?? []) prior += entryCostUsd(e).usd;
      }
    } else {
      for (const { id, run, maximum } of receipts.filter((r) => r.maximum !== undefined)) {
        const entry = settlements.get(id) ?? { role: "worker", model, costUsd: maximum, usageIncomplete: true };
        prior += entry.costUsd;
        const list = entriesByRun.get(run) ?? [];
        list.push(entry);
        entriesByRun.set(run, list);
      }
    }
    const guard = spendGuard(maxUsd, prior);
    let planSpent = prior;
    const makeReport = () => {
      const rows = existsSync(trials) ? readTrialLog(trials) : [];
      const expected = manifest.tasks.length * arms.length * repeats;
      const errors = rows.filter((row) => row.error);
      const billingNote = plan
        ? "Billing uses logged-in subscription usage valued at API-equivalent prices. The threshold applies between trials."
        : "Billing uses API receipts and conservative reservations when usage is incomplete.";
      const parts = ["# Snout case study", "", `Receiver: ${agent} · ${model}. ${billingNote} Handoff source sessions are frozen fixtures.`, "",
        `Trials logged: ${rows.length}/${expected}. Runner or accounting errors: ${errors.length}. Only a complete, valid run supports the planned comparison.`, "",
        "## Overall", "", table(rows, "native")];
      if (errors.length) parts.push("", "## Run errors", "", ...errors.map(({ run, error }) => `- \`${run}\`: ${error}`));
      for (const bucket of buckets) parts.push("", `## ${bucket === "negative-control" ? "Where SNOUT Didn't Help / Negative Controls" : bucket}`, "",
        table(rows.filter((row) => row.bucket === bucket), "native"));
      writeFileSync(output, parts.join("\n") + "\n");
    };
    let stop = false;
    let invalid = false;
    for (const [index, task] of manifest.tasks.entries()) {
      for (let repeat = 1; repeat <= repeats && !stop; repeat++) {
        const first = (index + repeat - 1) % 2;
        for (const arm of [arms[first], arms[1 - first]]) {
          const run = `${task.id}:${repeat}:${arm}`;
          if (ids.has(run)) continue;
          if (!plan && entriesByRun.has(run)) {
            appendFileSync(trials, JSON.stringify({ run, taskId: task.id, bucket: task.bucket, arm, repeat, attempt: 1,
              verifiedSuccess: false, entries: entriesByRun.get(run), error: "interrupted before grading" }) + "\n", { flush: true });
            continue;
          }
          if (plan ? planSpent >= maxUsd : guard.remaining() < entryCostUsd({ role: "worker", model, output: 16_384 }).usd) { stop = true; break; }
          const temp = mkdtempSync(join(tmpdir(), "snout-case-live-"));
          const artifacts = join(temp, "artifacts");
          const workspace = join(temp, "workspace");
          mkdirSync(artifacts);
          mkdirSync(workspace);
          const env = isolatedEnv(temp, arm, plan);
          const entries = new Map();
          const row = { run, taskId: task.id, bucket: task.bucket, arm, repeat, attempt: 1, verifiedSuccess: false, harness: agent, entries: [] };
          const start = performance.now();
          let proxy;
          try {
            const prior = fixture(workspace, task, agent);
            const config = install(workspace, artifacts, env, agent, arm);
            if (arm !== "native") checkpoint(workspace, env, task, prior);
            applyPostSessionChanges(workspace, task);
            if (!plan) {
              const persist = (record) => appendFileSync(billing, JSON.stringify({ run, ...record }) + "\n", { flush: true });
              proxy = await budgetProxy({
                agent, key, guard,
                reserve(maximum) {
                  const id = randomUUID();
                  persist({ id, maximum });
                  entries.set(id, { role: "worker", model, costUsd: maximum, usageIncomplete: true });
                  return id;
                },
                settle(id, entry) { persist({ id, entry }); entries.set(id, entry); },
              });
            }
            const result = await launch(agent, workspace, artifacts, env, task.prompt, arm, config, proxy, { plan, model, effort: options.effort });
            Object.assign(row, observations(agent, result.log));
            if (plan) {
              const priced = agent === "codex"
                ? await codexPlanEntries(result.log, env.CODEX_HOME, { expectedModel: model })
                : { entries: claudePlanEntries(model, result.log) };
              priced.entries.forEach((entry, i) => { entries.set(`plan-${i}`, entry); planSpent += entry.costUsd ?? 0; });
              row.error ??= priced.error;
            }
            if (arm !== "snout-full" && row.snoutToolCalls) row.error ??= "Snout MCP call observed in an arm without Snout MCP";
            const active = join(workspace, ".snout");
            if (!row.error && result.code !== 0) {
              const stderr = existsSync(result.stderr) ? readFileSync(result.stderr, "utf8") : "";
              const reason = stderr.match(/invalid transport|error loading config|unknown model|rate limit|authentication|sandbox/gi)?.at(-1);
              row.error = `Agent exit ${result.code}${reason ? ` (${reason})` : ""}`;
            }
            if (!row.error) {
              const heartbeats = readRows(join(active, "hooks.jsonl"));
              if (arm !== "native" && !heartbeats.some((event) => event.event === "session-start" && event.session !== prior?.session)) {
                throw new Error("Snout SessionStart did not run in the receiver");
              }
              if (arm === "native" && heartbeats.length) throw new Error("Snout hooks ran in the native arm");
              if (prior && arm !== "native") {
                row.handoffDelivered = readRows(join(active, "recall.jsonl")).some((event) =>
                  event.handoff && event.leftShown && event.turn === 1 && event.session !== prior.session);
                if (!row.handoffDelivered) throw new Error("First-prompt handoff was missing in the receiver");
              }
              row.verifiedSuccess = grade(workspace, task);
            }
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
            const runCost = row.entries.reduce((s, e) => s + entryCostUsd(e).usd, 0);
            console.log(`[${run}] ok=${row.verifiedSuccess} tools=${row.toolCalls ?? 0} cost=$${runCost.toFixed(4)} (${(row.durationMs / 1000).toFixed(1)}s)${row.error ? ` err=${row.error}` : ""}`);
            appendFileSync(trials, JSON.stringify(row) + "\n", { flush: true });
            makeReport();
            clear(temp);
          }
          invalid = !proxy?.blocked && Boolean(row.error || row.entries.some((entry) => entry.usageIncomplete));
          if (proxy?.blocked || invalid || (plan && planSpent >= maxUsd)) { stop = true; break; }
        }
      }
      if (stop) break;
    }
    makeReport();
    console.log(`Case-study report: ${output}`);
    if (stop) console.log("Stopped at the budget or a runner/accounting error. Resume with the same frozen inputs.");
    if (invalid) process.exitCode = 1;
  } finally {
    rmSync(lock, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(harness)) {
  const { values } = parseArgs({ options: {
    live: { type: "boolean" }, plan: { type: "boolean" }, agent: { type: "string" }, model: { type: "string" },
    effort: { type: "string" }, arms: { type: "string", default: "native,snout-full" },
    repeats: { type: "string", default: "3" }, "max-usd": { type: "string" }, out: { type: "string" },
  } });
  const maxUsd = Number(values["max-usd"]);
  if (values.live && !(Number.isFinite(maxUsd) && maxUsd > 0)) throw new Error("--live requires an explicit positive --max-usd cap");
  const manifest = readJson(manifestUrl);
  validate(manifest);
  console.log(`Case study dry-run PASS: ${manifest.tasks.length}/${manifest.tasks.length} baseline-fail/reference-pass tasks across ${buckets.length} buckets.`);
  if (values.live) await live(manifest, values, maxUsd);
}
