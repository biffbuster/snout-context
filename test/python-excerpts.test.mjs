import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSymbolIndex, queryContext } from "../dist/lib.mjs";

function inspect(t, code, query) {
  const projectDir = mkdtempSync(join(tmpdir(), "snout-python-snippet-"));
  const configDir = join(projectDir, ".snout");
  t.after(() => {
    closeSymbolIndex(projectDir, configDir);
    rmSync(projectDir, { recursive: true, force: true });
  });
  writeFileSync(join(projectDir, "example.py"), code);
  return (opts={}) => queryContext({projectDir, snoutDir:configDir}, {
    query, files:["example.py"], configDir, maxItems:3, stage:"locate",
    includeDocs:false, includeMemory:false, scope:"code", budgetTokens:1200, ...opts,
  });
}

test("long Python documentation does not displace the implementation or falsify its citation", t => {
  const code = ['def resolve(', '    value,', '):', '    """',
    ...Array(95).fill("    descriptive text"), '    """', '    return value.strip()', 'def neighbor():', '    pass'].join("\n");
  const query = inspect(t, code, "resolve");
  const item = query().items[0];
  assert.equal(item.citation, "example.py:101-101");
  assert.match(item.snippet, /example\.py:101-101\n101:     return value\.strip\(\)/);
  assert.ok(!item.snippet.includes("neighbor"));
  assert.ok(!query({alreadyRead:[item.id]}).items.some(a=>a.id===item.id));
  assert.ok(query({budgetTokens:10}).tokensEst <= 10);
});

test("a small token budget still returns the body when a complete docstring would crowd it out", t => {
  const code = ['def normalize(x):', '    """' + "long text ".repeat(50) + '"""', "    return x.strip()"];
  const query = inspect(t, code.join("\n"), "normalize");
  const result = query({budgetTokens:80});
  assert.equal(result.items[0].citation, "example.py:3-3");
  assert.match(result.items[0].snippet, /return x\.strip/);
  assert.ok(result.tokensEst <= 80);
  assert.equal(query().items[0].citation, "example.py:1-3");
});

test("same-name methods in a cited Python module stay in source order even with shorter stubs", t => {
  const src = ["class Real:", "    def plans(self):", "        items = list(range(4))", "        return [i*i for i in items]",
    ...["Empty","Blank","Skip"].flatMap(n=>["class "+n+":", "    def plans(self):", "        return []"])];
  const result = inspect(t, src.join("\n"), "plans")();
  assert.equal(result.items[0].citation, "example.py:2-4");
  assert.match(result.items[0].snippet,/i\*i/);
  assert.ok(result.tokensEst<=1200);
});
