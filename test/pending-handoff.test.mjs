import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runThreadTurn, writeHandoff, loadLatestHandoff, targetHandoff, adaptiveHandoffBudget } from "../dist/lib.mjs";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "snout-pending-")), dir = join(root, ".snout");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, "agent.cjs");
  writeFileSync(cli, `
    const [agent, text] = process.argv.slice(2);
    require("node:fs").writeFileSync("prompt.txt", process.argv.at(-1));
    const emit = obj => console.log(JSON.stringify(obj));
    if (agent === "codex") {
      emit({type:"thread.started", thread_id:"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"});
      emit({type:"item.completed",item:{type:"agent_message",text}});
      emit({type:"turn.completed",usage:{}});
    } else {
      emit({event:"init",conversation_id:"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"});
      emit({event:"result",result:{status:"SUCCESS",response:text,usage:{}}});
    }
  `);
  let threadId;
  const send = async (agent, reply, extra = {}) => {
    const r = await runThreadTurn(root, {agent, threadId, prompt:"Review checkout readiness."}, {
      projectOnly:true, rejoin:true, resolveBin:name=>({file:process.execPath,args:[cli,name,reply]}), ...extra,
    });
    assert.ok(r.turn.ok && r.turn.postHandoffId, r.turn.error);
    threadId = r.thread.id;
    const loaded = loadLatestHandoff(root,dir,{id:r.turn.postHandoffId});
    return { ...r, ...loaded, prompt:readFileSync(join(root,"prompt.txt"),"utf8") };
  };
  return {root, dir, send};
}

test("the release reply keeps all four actions and four blockers through two switches", async t => {
  const {send,dir} = project(t);
  const tasks = ["Review changes", "Run CI", "Record install", "Update claims"];
  const blockers = ["Pending edits", "No macOS runner", "No receipt", "Stale stamp"];
  const first = await send("antigravity", [
    "Background. ".repeat(95), "### Ordered Next Actions", "",
    ...tasks.map((s,i)=> (i+1)+". "+s), "", "### Maintainer Blockers", "",
    ...blockers.map(s=>"- "+s),
  ].join("\n"));
  assert.deepEqual(first.packet.openTasks,tasks);
  assert.deepEqual(first.packet.blockers,blockers);
  assert.match(readFileSync(join(dir,"HANDOFF.md"),"utf8"),/## Blockers/);
  const second = await send("codex","No changes.");
  const third = await send("antigravity","No changes.");
  for (const received of [second,third]) {
    assert.deepEqual(received.packet.openTasks,tasks);
    assert.deepEqual(received.packet.blockers,blockers);
    for (const item of [...tasks,...blockers]) assert.ok(received.prompt.includes(item),item);
  }
  assert.equal(third.turn.handoffId,second.packet.id);
  assert.ok(third.turn.rejoined);
});

test("a checkpoint recap keeps nested field values out of the task list",async t=>{
  const {send}=project(t);
  const {packet}=await send("antigravity",[
    "### Next Step", "- `openTasks`, `nextPointers`, and `unresolvedErrors` are all empty.",
    "- The previous review was already captured in `agentSteps`:","  - **Review ID:** CHECK-42",
    "  - Threshold: 2 attempts","- Verify the open review","  - [ ] Check timing"
  ].join("\n"));
  assert.deepEqual(packet.openTasks,["Verify the open review","Check timing"]);
  assert.match(packet.agentSteps[0],/CHECK-42/);
});

test("partial updates, explicit resolutions and checked items do not revive stale work", async t => {
  const {send} = project(t);
  await send("codex","**Open tasks:**\n- [ ] PAY-1 Test retries\n- [ ] Keep cart\n**Blocker:** QA-9 Waiting on review");
  const b = await send("antigravity","## Completed\n- PAY-1\n## Next steps\n- Keep cart.\n- Verify totals\nResolved blockers: QA-9");
  assert.deepEqual(b.packet.openTasks,["Keep cart","Verify totals"]);
  assert.deepEqual(b.packet.blockers ?? [],[]);
  const c = await send("codex","- [x] Keep cart\nBlockers: None.");
  assert.doesNotMatch(c.prompt,/Waiting on review|Test retries/);
  assert.deepEqual(c.packet.openTasks,["Verify totals"]);
  assert.deepEqual((await send("antigravity","Open tasks: none")).packet.openTasks,[]);
});

test("skip fenced examples, quotes and unrelated lists, scrub paths and secrets",async t=>{
  const {send}=project(t);
  const secret="ghp_"+"k".repeat(36);
  const {packet}=await send("codex",[
    "~~~md","## Next steps","- Publish", "~~~","> Blocker: example","## Summary","- All good",
    "### Blockers","- C:/Users/example/dev/code.ts "+secret,"## Notes","- other"
  ].join("\n"));
  assert.deepEqual(packet.openTasks,[]);
  assert.equal(packet.blockers?.length,1);
  assert.doesNotMatch(packet.blockers[0],/Users|ghp_|example|other/);
});

test("a fresh provider hook keeps its evidence alongside carried tasks without replacing the hook",async t=>{
  const {root,dir,send}=project(t);
  await send("antigravity","Next step: Exercise retry\nBlocker: Missing approval",{
    attachedWork:{openTasks:[],blockers:[],hardConstraints:["Never change the public API."]},
  });
  let hook;
  const b=await send("codex","Blocker: Missing data",{onEvent(event){
    if(event.type==="session") hook=writeHandoff(root,dir,{sourceHarness:"codex",objective:"Check",
      decisions:["Use cents"],hardConstraints:["Keep changes local."],openTasks:["Check totals"],unresolvedErrors:["Test failed"]},{sessionId:event.sessionId});
  }});
  assert.deepEqual(b.packet.unresolvedErrors,["Test failed"]);
  assert.deepEqual(b.packet.openTasks,["Exercise retry","Check totals"]);
  assert.deepEqual(b.packet.blockers,["Missing approval","Missing data"]);
  assert.equal(b.packet.decisions[0].text,"Use cents");
  assert.deepEqual(b.packet.hardConstraints,["Keep changes local.","Never change the public API."]);
  assert.deepEqual(loadLatestHandoff(root,dir,{id:hook.id}).packet,hook);
});

test("bounded working brief keeps blockers and next steps ahead of repetitive turn history",t=>{
  const {root,dir}=project(t);
  const packet=writeHandoff(root,dir,{sourceHarness:"codex",objective:"Review checkout",
    decisions:Array.from({length:8},(_,i)=>i+" "+"discussion ".repeat(50)),
    blockers:["Missing signature"],openTasks:["Check retry"]});
  const loaded=loadLatestHandoff(root,dir,{id:packet.id});
  const budget=adaptiveHandoffBudget(packet);
  const view=targetHandoff("antigravity",loaded,root,undefined,dir,budget);
  assert.match(view.prompt,/Missing signature/);
  assert.match(view.prompt,/Check retry/);
  assert.ok(view.tokensEst<=budget && budget<=1800);
});
