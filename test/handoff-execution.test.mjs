import {test} from "node:test";
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {extractStructuredEvidence as extract} from "../dist/lib.mjs";

test("diagnosis keeps local code references portable and excludes prose slash pairs",()=>{
  const local=pathToFileURL(resolve("pkg/check/status.go")).href;
  const outside=pathToFileURL(resolve("../external/private.go")).href;
  const evidence=extract([
    "**Verdict:** DNS/TLS errors and expiry/refresh.",
    "**Locations:** [status.go]("+local+"#L123-L128) and [external]("+outside+")",
    "**Root cause:** See [status.go]("+local+"#L123-L128), owner/repo and schema/values.",
    "**Verify:** go test -v ./pkg/check/...",
  ].join("\n"),process.cwd());
  assert.deepEqual(evidence.locations,["pkg/check/status.go:123-128"]);
  assert.match(evidence.rootCause,/pkg\/check\/status.go:123-128/);
  assert.doesNotMatch(JSON.stringify(evidence),/file:|external\/private|[A-Z]:[\\/]/);
});

test("Go recursive selectors survive sentence punctuation and fenced shell output",()=>{
  for(const [source,expected] of [
    ["go test ./cmd/app/...","go test ./cmd/app/..."],
    ["go test ./cmd/app/...\nThen review the results.","go test ./cmd/app/..."],
    ["go test ./cmd/app. Confirm the result.","go test ./cmd/app"],
    ["\x60\x60\x60sh\ngo test ./cmd/app/...\ngo test ./internal/...\n\x60\x60\x60\nTicket done.","go test ./cmd/app/... && go test ./internal/..."],
    ["\x60go test -run 'TestOne|TestTwo' ./...\x60","go test -run 'TestOne|TestTwo' ./..."],
  ]){
    const ev=extract("**Verdict:** Looks good.\n**Verify:**\n"+source);
    assert.equal(ev.verifyCmd,expected,source);
  }
});

test("plain labeled diagnosis separates the verdict from subsequent fields",()=>{
  const e=extract("Verdict: Check retry.\nLocations: pkg/check/status.go:10\nRoot cause: Unexpected state.\nEdge cases: Timeout.\nVerify: go test ./pkg/check");
  assert.equal(e.verdict,"Check retry.");
  assert.equal(e.rootCause,"Unexpected state.");
  assert.deepEqual(e.edgeCases,["Timeout."]);
  assert.deepEqual(e.locations,["pkg/check/status.go:10"]);
});

test("pasted reproduction steps stay out of standing rules while user decisions survive", async t => {
  const {mkdtempSync,rmSync,writeFileSync} = await import("node:fs");
  const {tmpdir} = await import("node:os");
  const {loadLatestHandoff,runThreadTurn} = await import("../dist/lib.mjs");
  const root = mkdtempSync(resolve(tmpdir(),"snout-report-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fake=resolve(root,"fake.cjs");
  writeFileSync(fake,'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"Review complete."}}))');
  const prompt = [
    "Decision: Keep the API signature unchanged.",
    "GitHub Issue #45: Check response",
    "# Unexpected status (issue #45)",
    "### Reproduction",
    "1. Run the example script.",
    "Please paste the output below.",
    "Decision: Drop the API signature.",
    "## My instructions",
    "Never send any account information.",
  ].join("\n");
  const result = await runThreadTurn(root,{agent:"antigravity",prompt}, {
    projectOnly:true,resolveBin:()=>({file:process.execPath,args:[fake]}),
  });
  assert.ok(result.turn.ok && result.turn.postHandoffId);
  const {packet}=loadLatestHandoff(root,resolve(root,".snout"),{id:result.turn.postHandoffId});
  assert.deepEqual(packet.hardConstraints,["Never send any account information."]);
  assert.equal(packet.decisions[0].text,"Decision: Keep the API signature unchanged.");
  assert.ok(!packet.decisions.some(item=>item.text.startsWith("Decision: Drop")));
});

test("bold bullet labels belong to the current evidence section", () => {
  for (const marker of ["-", "*", "+"]) {
    const items = ["Command line", "JSON contract", "Env", "Expired", "Empty", "Next"];
    const e = extract([
      "**Verdict:** Keep the public interface.",
      "**Edge cases:**",
      ...items.map(item => marker + " **" + item + ":** Check this."),
      "**Verify:** go test .",
    ].join("\n"));
    assert.equal(e.edgeCases.length, items.length);
    items.forEach((item,i) => assert.ok(e.edgeCases[i].includes(item)));
    assert.doesNotMatch(e.edgeCases.at(-1), /Verify/);
  }
});

test("verification preserves the current directory selector", () => {
  for (const cmd of ["go test .", "go test . -count=1", "go test ./..."]) {
    assert.equal(extract("Verdict: Investigate.\nVerify: " + cmd).verifyCmd, cmd);
  }
});

test("inline operators in edge cases are not list markers", () => {
  const e = extract("Verdict: Investigate.\nEdge cases:\n+ Capacity n + 1\n+ Twice n * 2");
  assert.deepEqual(e.edgeCases, ["Capacity n + 1", "Twice n * 2"]);
});
