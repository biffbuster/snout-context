import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { entryCostUsd } from "../dist/lib.mjs";

export const MODELS = { codex: "gpt-6.2-sol", claude: "claude-sonnet-5-5" };
const MAX_OUTPUT = 16_384;
const INPUT_LIMIT = 90_000;

export function spendGuard(maxUsd, prior = 0) {
  if (!(Number.isFinite(maxUsd) && maxUsd > 0) || !Number.isFinite(prior) || prior < 0) throw new Error("Invalid spend cap or prior spend");
  let spent = prior;
  let held = 0;
  return {
    remaining: () => Math.max(0, maxUsd - spent - held),
    reserve(entry) {
      const cost = entryCostUsd(entry);
      if (cost.unpriced || !Number.isFinite(cost.usd) || cost.usd <= 0 || spent + held + cost.usd > maxUsd) return null;
      held += cost.usd;
      let settled = false;
      return {
        maximum: cost.usd,
        settle(actual = cost.usd) {
          if (settled || !Number.isFinite(actual) || actual < 0 || actual > cost.usd) throw new Error("Invalid budget settlement");
          settled = true;
          held -= cost.usd;
          spent += actual;
        },
      };
    },
  };
}

const select = (body, keys) => Object.fromEntries(keys.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
const anthropicInput = ["model", "messages", "system", "tools", "tool_choice", "thinking", "output_config"];
const openaiInput = ["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "text", "reasoning"];
const maxEntry = (model, input, output) => ({ role: "worker", model, cacheWrite1h: input, output });

function usageEntries(claude, payload, model, response) {
  const events = response.startsWith("{") ? [JSON.parse(response)] : response.split(/\r?\n/)
    .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  const returned = events.map((event) => event.response?.model ?? event.message?.model ?? event.model).filter(Boolean);
  if (!returned.length || returned.some((id) => id.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "") !== model)) return null;
  if (claude) {
    const usage = Object.assign({}, ...events.map((event) => event.message?.usage ?? event.usage ?? {}));
    if (!Number.isInteger(usage.input_tokens) || !Number.isInteger(usage.output_tokens)) return null;
    const cacheWrite1h = usage.cache_creation
      ? usage.cache_creation.ephemeral_1h_input_tokens ?? 0
      : usage.cache_creation_input_tokens ?? 0;
    return { role: "worker", model, observedModel: returned.at(-1), input: usage.input_tokens,
      cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite1h,
      cacheWrite5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? 0, output: usage.output_tokens };
  }
  const usage = events.findLast((event) => event.response?.usage || event.usage);
  const u = usage?.response?.usage ?? usage?.usage;
  if (!Number.isInteger(u?.input_tokens) || !Number.isInteger(u?.output_tokens)) return null;
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const written = u.input_tokens_details?.cache_write_tokens ?? u.input_tokens_details?.cache_written_tokens;
  const reasoning = u.output_tokens_details?.reasoning_tokens ?? 0;
  const entry = { role: "worker", model, observedModel: returned.at(-1), input: u.input_tokens - cached - (written ?? 0),
    cacheRead: cached, output: u.output_tokens - reasoning, reasoning };
  if (written !== undefined) entry[payload.prompt_cache_retention === "12h" ? "cacheWrite1h" : "cacheWrite5m"] = written;
  // Usage payloads without a split for cache writes cannot establish exact dollars.
  if (written === undefined) {
    entry.costUsd = entryCostUsd(maxEntry(model, u.input_tokens, u.output_tokens)).usd;
    entry.conservativeCost = true;
  }
  return entry;
}

/** Only this process has the provider key. The isolated CLI receives a disposable loopback token. */
export async function budgetProxy({ agent, key, guard, reserve, settle, providerFetch = fetch }) {
  const claude = agent === "claude";
  const model = MODELS[agent];
  const upstream = claude ? "https://api.anthropic.com" : "https://api.openai.com";
  const route = claude ? "/v1/messages" : "/v1/responses";
  const countRoute = claude ? "/v1/messages/count_tokens" : "/v1/responses/input_tokens";
  const token = randomBytes(24).toString("hex");
  const headers = claude
    ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { "content-type": "application/json", authorization: `Bearer ${key}` };
  const pending = new Set();
  let stopped = false;
  let rejectedForBudget = false;
  const json = (res, status, message) => {
    if (!res.destroyed && !res.headersSent) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
  };
  const post = (path, body) => providerFetch(upstream + path, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000), redirect: "error",
  });
  async function handle(req, res) {
    let hold;
    let receipt;
    try {
      if (req.headers.authorization !== `Bearer ${token}` && req.headers["x-api-key"] !== token) return json(res, 401, "Unknown case-study client");
      const path = new URL(req.url, "http://localhost").pathname;
      if (stopped || req.method !== "POST" || ![route, countRoute].includes(path)) return json(res, 403, "Unsupported case-study API request");
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1_000_000) return json(res, 413, "Case-study request too large");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.model !== model || body.previous_response_id || body.conversation || body.background ||
          (body.tools ?? []).some((tool) => claude ? tool.type && tool.type !== "custom" : tool.type !== "function")) {
        return json(res, 400, "The case study uses the pinned model, self-contained prompts, and local function tools");
      }
      const input = select(body, claude ? anthropicInput : openaiInput);
      const counted = await post(countRoute, input);
      if (!counted.ok) return json(res, 502, "Provider input-token check failed before generation");
      const count = (await counted.json()).input_tokens;
      if (!Number.isInteger(count) || count < 0) return json(res, 502, "Provider returned no input token count");
      if (path === countRoute) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: count }));
      // Room for count-token rounding and provider-added framing. Stay below the short-context tier.
      const maxInput = Math.ceil(count * 1.10) + 1024;
      if (maxInput > INPUT_LIMIT) return json(res, 400, "Input exceeds the benchmark's short-context budget");
      const outputField = claude ? "max_tokens" : "max_output_tokens";
      const maxOutput = Math.min(MAX_OUTPUT, Number.isInteger(body[outputField]) && body[outputField] > 0 ? body[outputField] : MAX_OUTPUT);
      hold = guard.reserve(maxEntry(model, maxInput, maxOutput));
      if (!hold) {
        rejectedForBudget = true;
        return json(res, 402, "The next model request would exceed the approved case-study cap");
      }
      receipt = reserve(hold.maximum);
      const payload = { ...input, stream: body.stream === true, [outputField]: maxOutput,
        ...(claude ? { service_tier: "standard_only" } : {
          store: false, service_tier: "default",
          ...(body.prompt_cache_key ? { prompt_cache_key: body.prompt_cache_key } : {}),
          ...(body.include?.includes("reasoning.encrypted_content") ? { include: ["reasoning.encrypted_content"] } : {}),
        }),
      };
      const result = await post(route, payload);
      const content = await result.text();
      const entry = result.ok ? usageEntries(claude, payload, model, content) : null;
      const cost = entry ? entryCostUsd(entry).usd : hold.maximum;
      if (cost > hold.maximum) throw new Error("Provider usage exceeded its reservation");
      settle(receipt, entry ? { ...entry, costUsd: cost } : { role: "worker", model, costUsd: cost, usageIncomplete: true });
      hold.settle(cost);
      hold = undefined;
      if (!entry) {
        stopped = true;
        return json(res, 502, "The case-study provider returned no verified model and usage receipt");
      }
      if (!res.destroyed) res.writeHead(result.status, { "content-type": result.headers.get("content-type") ?? "application/json" }).end(content);
    } catch {
      // A dispatched request with no usable receipt may have been billed. Keep its full reservation.
      if (hold) hold.settle(receipt ? hold.maximum : 0);
      if (receipt) stopped = true;
      json(res, 502, "Case-study model request or usage accounting failed");
    }
  }
  const server = createServer((req, res) => {
    const running = handle(req, res);
    pending.add(running);
    running.finally(() => pending.delete(running));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`, token,
    get blocked() { return rejectedForBudget; },
    async close() {
      stopped = true;
      await Promise.allSettled([...pending]);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
