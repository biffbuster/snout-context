#!/usr/bin/env node
// Minimal deterministic stdio MCP server for Snout's fast benchmark sprint.
// Implements JSON-RPC 2.0 MCP handshake + `search_items` over newline-delimited JSON.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const itemsFile = process.argv[2];
if (!itemsFile) {
  process.stderr.write("Usage: inventory-mcp.mjs <items.json>\n");
  process.exit(2);
}

const ITEMS = JSON.parse(readFileSync(itemsFile, "utf8"));
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(value) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function searchItems(args = {}) {
  const createdFrom = args.created_from ?? args.createdFrom;
  const createdBefore = args.created_before ?? args.createdBefore;
  if (createdFrom !== undefined && createdFrom !== null && !isValidDate(createdFrom)) {
    throw new Error(`Invalid created_from date: ${String(createdFrom)}`);
  }
  if (createdBefore !== undefined && createdBefore !== null && !isValidDate(createdBefore)) {
    throw new Error(`Invalid created_before date: ${String(createdBefore)}`);
  }
  if (createdFrom && createdBefore && createdFrom > createdBefore) {
    throw new Error(`Reversed date range: ${createdFrom} > ${createdBefore}`);
  }
  return ITEMS.filter((row) => {
    if (createdFrom && row.created_on < createdFrom) return false;
    if (createdBefore && row.created_on >= createdBefore) return false;
    return true;
  }).sort((a, b) => a.created_on.localeCompare(b.created_on) || a.id - b.id);
}

const TOOL_SPEC = {
  name: "search_items",
  description: "Search read-only warehouse inventory items by optional ISO date range [created_from, created_before).",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: {
      created_from: { type: "string", description: "Inclusive lower bound YYYY-MM-DD" },
      created_before: { type: "string", description: "Exclusive upper bound YYYY-MM-DD" },
    },
    additionalProperties: false,
  },
};

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handle(req) {
  const { id, method, params } = req ?? {};
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "inventory", version: "1.0.0" },
      },
    });
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: [TOOL_SPEC] } });
  if (method === "tools/call") {
    if (params?.name !== "search_items") {
      return send({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: `Unknown tool: ${String(params?.name)}` }] },
      });
    }
    try {
      const rows = searchItems(params?.arguments ?? {});
      const payload = rows.length === 1 ? JSON.stringify(rows) : JSON.stringify(rows, null, 2);
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: payload }] },
      });
    } catch (err) {
      return send({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] },
      });
    }
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed));
  } catch (err) {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" } });
  }
});
