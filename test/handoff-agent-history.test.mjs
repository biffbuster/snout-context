import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLatestHandoff, runThreadTurn, sessionFacts, targetHandoff, writeHandoff } from "../dist/lib.mjs";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "snout-step-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, dir: join(root, ".snout") };
}

test("a prior agent's implementation advice stays out of decisions across two switches", async t => {
  const { root, dir } = workspace(t);
  const fake = join(root, "agent.cjs");
  writeFileSync(fake, `
    const [agent, text] = process.argv.slice(2);
    require("node:fs").writeFileSync("received.txt", process.argv.at(-1));
    const emit = obj => console.log(JSON.stringify(obj));
    if (agent === "codex") {
      emit({type:"thread.started", thread_id:"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"});
      emit({type:"item.completed", item:{type:"agent_message",text}});
      emit({type:"turn.completed", usage:{}});
    } else {
      emit({event:"init", conversation_id:"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"});
      emit({event:"result", result:{status:"SUCCESS",response:text,usage:{}}});
    }
  `);
  let threadId;
  const goal = "Decision: Preserve matching across multiple header lines.";
  const advice = "Decision: Rewrite each line separately.";
  for (const [agent, prompt, reply] of [
    ["antigravity", goal, advice],
    ["codex", "Return these fields. The policy ID, deferred topic and review ID EXAMPLE-42.", "Still investigating."],
    ["antigravity", "Continue the review.", "No change."],
  ]) {
    const result = await runThreadTurn(root, { agent, threadId, prompt }, {
      projectOnly: true, resolveBin: name => ({ file: process.execPath, args: [fake, name, reply] }),
    });
    assert.ok(result.turn.ok && result.turn.postHandoffId, result.turn.error);
    const { packet } = loadLatestHandoff(root, dir, { id: result.turn.postHandoffId });
    assert.deepEqual(packet.decisions.map(d => d.text), [goal]);
    assert.ok(packet.agentSteps.some(step => step.includes(advice)));
    if (threadId) {
      const received = readFileSync(join(root, "received.txt"), "utf8");
      assert.ok(received.includes(goal));
      assert.match(received, /Agent history \(unverified\):[\s\S]*Rewrite each line separately/);
    }
    threadId = result.thread.id;
  }
  const markdown = readFileSync(join(dir, "HANDOFF.md"), "utf8");
  assert.match(markdown, /## Agent history \(unverified\)[\s\S]*Rewrite each line separately/);
  assert.doesNotMatch(markdown.split("## Decisions")[1].split("## ")[0], /Rewrite/);
});

test("long agent history cannot crowd the objective or hard constraints out of compact briefs", t => {
  const { root, dir } = workspace(t);
  const objective = "Check retry handling across output modes.";
  const rule = "Never change the public API.";
  const packet = writeHandoff(root, dir, {
    objective, hardConstraints: [rule],
    agentSteps: Array.from({ length: 9 }, (_, i) => `codex: ${i} ${"more detail ".repeat(55)}`),
  });
  assert.equal(packet.agentSteps?.length, 8);
  const loaded = loadLatestHandoff(root, dir, { id: packet.id });
  for (const budget of [450, 600]) {
    const { prompt, tokensEst } = targetHandoff("codex", loaded, root, undefined, dir, budget);
    assert.ok(tokensEst <= budget);
    assert.ok(prompt.includes(objective) && prompt.includes(rule));
    assert.match(prompt, /Agent history \(unverified\):\n  - codex: 0/);
    assert.doesNotMatch(prompt, /- Decisions:/);
  }
});

test("older checkpoints remain readable and malformed history is rejected", t => {
  const { root, dir } = workspace(t);
  const packet = writeHandoff(root, dir, { objective: "Review", decisions: ["Keep the default."] });
  assert.equal(packet.agentSteps, undefined);
  assert.deepEqual(loadLatestHandoff(root, dir, { id: packet.id }).packet.decisions, packet.decisions);
  writeFileSync(join(dir, "handoffs", packet.id + ".json"), JSON.stringify({ ...packet, agentSteps: [42] }));
  assert.equal(loadLatestHandoff(root, dir, { id: packet.id }), null);
});

test("a list of requested fields does not become policy, but real decisions survive", t => {
  const {root}=workspace(t), path=join(root,"fields.jsonl");
  const facts = ["The policy ID, once assigned, cannot change.", "The policy ID and the date need to match.",
    "The policy ID, when present, takes precedence over the old tag.", "The policy ID is required for every invoice.", "The contract number and date must match.", "Decision: Retain policy ID ABC-123."];
  const content = ["Return these fields.", "The policy ID, amount and status.", "The policy ID and review ID only.",
    "The policy ID, latest test result and outstanding work.", "The policy ID, deferred topic and review ID R42.", "The policy ID, deferred topic and review ID AUDIT-AFBC.", "Our contract number and review code.", "The policy ID and its effective date are all I need.", ...facts].join(" ");
  writeFileSync(path,JSON.stringify({type:"user",message:{content}})+"\n");
  assert.deepEqual(sessionFacts(path,root).decisions,facts);
});
