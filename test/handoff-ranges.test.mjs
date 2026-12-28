import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { targetHandoff, renderHandoff, ratioFor, extractStructuredEvidence } from "../dist/lib.mjs";

function setup(t, content) {
  const root = mkdtempSync(join(tmpdir(), "snout-ranges-"));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const file = join(root, "source.py");
  writeFileSync(file,content);
  const packet = {v:2,id:"ho_20260701000000_123456",createdAt:"2026-07-01T00:00:00Z",
    sourceHarness:"codex", sourceModel:"local",objective:"Inspect subtotal.", hardConstraints:["Keep tax separate."],
    changedFiles:[],unresolvedErrors:[],openTasks:[],decisions:[{text:"Use cents."}],triedAndFailed:[],
    testStatus:{command:"npm test",passed:false,result:"one failed"},nextPointers:["Investigated source.py"]};
  const drift={branchChanged:false,commitChanged:false,driftedFiles:[],driftedDecisions:[]};
  const show=(p={},d={},budget=600)=>targetHandoff("codex",{packet:{...packet,...p},drift:{...drift,...d}},root,undefined,join(root,".snout"),budget).prompt;
  return {root,file,show,packet,drift};
}

test("a bounded resume uses the current definition, keeps metadata and leaves the packet untouched", t=>{
  const code=['# module','def subtotal(', '    amount,', '):', '    return amount + sentinel', 'def other():', '    pass'].join("\n");
  const {show,packet,drift,root,file}=setup(t,code);
  const before=JSON.stringify(packet);
  const text=show();
  assert.match(text,/Read only source\.py:2-5 first/);
  assert.match(text,/Require nonempty output and exit 0\. Expand only for gaps or conflicts/);
  assert.match(text,/Keep tax separate/);
  assert.match(text,/Last test run \(FAIL\)/);
  assert.doesNotMatch(text,/sentinel|def other/);
  assert.equal(readFileSync(file,"utf8"),code);
  assert.equal(existsSync(join(root,".snout","index")),false);
  writeFileSync(file,"\n\n"+code);
  assert.match(show(),/source\.py:4-7 first/);
  const auto=renderHandoff(packet,drift,1550,{dirty:new Set(),utf8:true,project:{root}});
  assert.match(auto,/source\.py:4-7 first/);
  assert.equal(JSON.stringify(packet),before);
});

test("long Python documentation cannot displace first implementation lines",t=>{
  const code=["def subtotal():",'    """',...Array(90).fill('    x'),'    """',...Array(80).fill("    count += 1")].join("\n");
  const {show}=setup(t,code);
  assert.match(show(),/Read only source\.py:94-129 first/);
});

test("explicit ranges are bounded, validated and suppressed after drift",t=>{
  const {show}=setup(t,"# test\n".repeat(120));
  const explicit={nextPointers:["source.py:12-110"]};
  assert.match(show(explicit),/source\.py:12-47 first/);
  assert.match(show({nextPointers:["source.py:22"]}),/source\.py:17-30 first/);
  for(const p of ["source.py:0","source.py:9-8","source.py:1000","../source.py:1","source.py:30-999999999999999999"]) {
    assert.doesNotMatch(show({nextPointers:[p]}),/Read only .* first/);
  }
  for(const d of [{commitChanged:true},{branchChanged:true},{driftedFiles:[{path:"source.py",reason:"modified"}]}]){
    const txt=show(explicit,d);
    assert.doesNotMatch(txt,/Read only .* first/);
    assert.match(txt,/Drift warning/);
  }
});

test("structured evidence can refer to a root file with a line number",t=>{
  const {show}=setup(t,"# test\n".repeat(50));
  const evidence=extractStructuredEvidence("Verdict: A calculation failed.\nWhere: source.py:14-18\nRoot cause: A stale argument.\nVerify: npm test");
  assert.ok(evidence?.locations?.includes("source.py:14-18"));
  assert.match(show({nextPointers:[],evidence}, {}, 900),/Read only source\.py:14-18 first/);
});

test("no invented lines on ambiguous, missing or ineligible sources",t=>{
  const {show,file,root}=setup(t,"def subtotal(): pass\nclass Other:\n    def subtotal(self): pass");
  assert.doesNotMatch(show(),/Read only .* first/);
  assert.match(show(),/Start narrow|Locate relevant lines/);
  for(const f of ["absent.py",".env","oversized.py","binary.py","giant.py"]){
    if(f!=="absent.py")writeFileSync(join(root,f),f==="oversized.py"?"x".repeat(530000):f==="binary.py"?"\0hi":f==="giant.py"?"a".repeat(5000):"hidden");
    assert.doesNotMatch(show({nextPointers:[f+":1"]}),/Read only .* first/);
  }
  writeFileSync(file,"def unrelated(): pass");
  assert.doesNotMatch(show(),/Read only .* first/);
});

test("selected context and drift warnings survive tight UTF-8 budgets", t=>{
  const {show}=setup(t,"def subtotal():\n    return 1\n");
  for (const limit of [175,210,260,330,450,600]){
    const body=show({objective:"Inspect subtotal. 延期 🧾.",openTasks:["Check currency."]},{},limit);
    assert.ok(Buffer.byteLength(body)<=Math.floor(limit*ratioFor("resume.md")));
    assert.doesNotMatch(body,/\uFFFD/);
    if(limit>=330)for(const text of ["Use cents.","Keep tax separate.","Check currency.","Last test run (FAIL)"]) assert.ok(body.includes(text),text);
  }
});

test("nearby Python imports and the direct helper take one bounded read", t => {
  const source = ["from rates import OldRate as Rate", "import decimal", "",
    "def subtotal(x):", "    return normalize(Rate(x))", "",
    "def normalize(x):", "    return round(x)", "", "def other():", "    pass"].join("\r\n");
  const {show,packet}=setup(t,source);
  const before=JSON.stringify(packet);
  const text=show();
  assert.match(text,/Read only source\.py:1-8 first/);
  assert.match(text,/newly unused imports.*lint/);
  assert.doesNotMatch(text,/OldRate|normalize|decimal/);
  assert.equal(JSON.stringify(packet),before);
  assert.match(show({nextPointers:["source.py:4-5"]}),/source\.py:4-5 first/);
  assert.doesNotMatch(show({}, {driftedFiles:[{path:"source.py",reason:"modified"}]}),/Read only|unused imports/);
  for(const n of [200,270,330,380,450,600]){
    const out=show({}, {}, n);
    assert.ok(Buffer.byteLength(out)<=Math.floor(n*ratioFor("resume.md")));
    if (n>=330) for(const fact of ["Keep tax separate.", "Use cents.", "Last test run (FAIL)"]) assert.ok(out.includes(fact));
  }
});

test("direct helper hint avoids unrelated code and ambiguous matches",t=>{
  const {file,show}=setup(t,"def subtotal(x):\n    return tax(x)\n\ndef tax(x):\n    return x\n");
  assert.match(show(),/source\.py:1-5 first.*helper/);
  const head="def subtotal(x):\n    return tax(x)\n";
  const dep="def tax(x):\n    return x\n";
  for(const code of [head+dep+dep,head+"a=1\n"+dep,head+"\n".repeat(60)+dep,
    head+"def tax(x):\n    return "+ "9".repeat(5000),
    head+"def tax(x):\n"+"    x += 1\n".repeat(70),
    head.replace("tax(x)","obj.tax(x)")+dep,
    head.replace("tax(x)","x # tax(x)")+dep,
    head.replace("tax(x)", "'tax(x)'")+dep]){
    writeFileSync(file,code);
    assert.match(show(),/source\.py:1-2 first/);
    assert.doesNotMatch(show(),/helper is included/);
  }
  writeFileSync(file,"class Invoice:\n    def subtotal(self):\n        return self.tax()\n\n    def tax(self):\n        return 1");
  assert.match(show(),/source\.py:2-6 first.*helper/);
});

test("imports mentioned only in strings, comments or another scope never widen the read",t=>{
  const {show,file}=setup(t,"");
  for (const row of ["    return 'Price'", "    return 1 # Price", "    return 0"]) {
    writeFileSync(file,"from m import Price\n\ndef subtotal():\n"+row);
    assert.match(show(),/source\.py:3-4 first/);
    assert.doesNotMatch(show(),/unused imports/);
  }
  writeFileSync(file,'"""\nfrom m import Price\n"""\ndef subtotal():\n    return Price()');
  assert.doesNotMatch(show(),/unused imports/);
  writeFileSync(file,"from m import Price\nother=3\ndef subtotal():\n    return Price()");
  assert.doesNotMatch(show(),/unused imports/);
  writeFileSync(file,"from m import Price\n"+"\n".repeat(50)+"def subtotal():\n    return Price()");
  assert.match(show(),/source\.py:52-53 first/);
});

test("local import hints count external mentions and never disclose identifiers",t=>{
  const {file,show}=setup(t,"");
  const src=["from store import Quote as Rate", "import shared", "", "def subtotal(amount):", "    return shared.f(Rate(amount))", "", "x = shared.f(1)"].join("\n");
  writeFileSync(file,src);
  assert.match(show(),/lines 1 had no literal matches outside this range.*Reuse this scan unless the file changed/);
  assert.doesNotMatch(show(),/Rate|Quote|store|shared|lines 1,2/);
  for(const extra of ["other = Rate", "# Rate", "exported = ['Rate']"]){
    writeFileSync(file,src+"\n"+extra);
    assert.doesNotMatch(show(),/no literal matches/);
    assert.match(show(),/newly unused imports/);
  }
  writeFileSync(file,"from old import Rate\n"+src);
  assert.doesNotMatch(show(),/no literal matches/);
  writeFileSync(file,src);
  assert.doesNotMatch(show({},{commitChanged:true}),/no literal matches/);
});

test("a tight handoff retains the nearby import before dropping back to the function alone",t=>{
  const {show}=setup(t,"from m import Tax\n\ndef subtotal(x):\n    return Tax(x)");
  const text=show({}, {},310);
  assert.match(text,/source\.py:1-4 first/);
  assert.ok(Buffer.byteLength(text)<=Math.floor(310*ratioFor("resume.md")));
  assert.match(show(),/Reuse this scan/);
});
