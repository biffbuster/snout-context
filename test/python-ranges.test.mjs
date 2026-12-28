import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeSymbolIndex, extractFileSymbols, searchSymbols, symbolIndexFile } from "../dist/lib.mjs";

const ranges = (lines, file = "sample.py") =>
  extractFileSymbols(file, lines.join("\r\n")).map(s => [s.symbol, s.startLine, s.endLine]);

test("Python signature and expression continuations ignore physical dedents", () => {
  assert.deepEqual(ranges([
    "class Worker(",
    "    Base,",
    "):",
    "    async def handle(",
    "        self,",
    '        literal: str = ")]#(",  # unmatched (',
    "        data: tuple[int, ...] = (1, 2),",
    "    ) -> dict[",
    "        str, int",
    "    ]:",
    "        return {",
    '            "value": data[0],',
    "    }",
    "",
    "    # Another member",
    "    @staticmethod",
    "    def other(): return 0",
    "next_value = 42",
  ]), [["Worker", 1, 17], ["handle", 4, 13], ["other", 17, 17]]);
});

test("Python multiline strings are content, not declarations or boundaries", () => {
  assert.deepEqual(ranges([
    '"""An example:',
    "def fake(): pass",
    '"""',
    "def actual():",
    "    text = r'''",
    "class NotReal:",
    "    def another_fake(self): pass",
    "'''",
    "    return text + \\",
    "'suffix'",
    "def neighbor():",
    '    return "escaped \\"( #\\" "',
    "last = 1",
  ]), [["actual", 4, 10], ["neighbor", 11, 12]]);
});

test("Python stubs with tabs, single-line suites and trailing comments stop before siblings", () => {
  assert.deepEqual(ranges([
    "class Example:",
    "\tdef one(",
    "\t\tself,",
    "\t) -> int: ...",
    "\tdef two(self) -> int: ...",
    "\t# end",
    "def separate() -> str: ...",
  ], "api.pyi"), [["Example", 1, 5], ["one", 2, 4], ["two", 5, 5], ["separate", 7, 7]]);
});

test("Python range scans stay bounded and recover at the next declaration after an incomplete edit", () => {
  assert.deepEqual(ranges(["def pending(", "    value,", "def neighbor(): pass"]),
    [["pending", 1, 2], ["neighbor", 3, 3]]);
  assert.deepEqual(ranges(["def huge():", ...Array(450).fill("    pass"), "def end(): pass"]),
    [["huge", 1, 400], ["end", 452, 452]]);
});

test("Python index refreshes stale ranges even if the source mtime has not changed", async t => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite || process.env.SNOUT_INDEX === "off") return t.skip("SQLite disabled or unavailable");
  const root = mkdtempSync(join(tmpdir(), "snout-py-index-"));
  const configDir = join(root, ".cfg");
  try {
    writeFileSync(join(root, "sample.py"), "def original(\n    value,\n):\n    return value\n");
    const lookup = () => searchSymbols(root, "original", { configDir })[0];
    assert.equal(lookup()?.symbol, "original");
    closeSymbolIndex(root, configDir);
    const db = new sqlite.DatabaseSync(symbolIndexFile(root, configDir));
    try {
      db.exec("UPDATE meta SET v = '1' WHERE k = 'schema'; UPDATE symbols SET end_line = 2;");
    } finally {
      db.close();
    }
    assert.equal(lookup()?.endLine, 4);
  } finally {
    closeSymbolIndex(root, configDir);
    rmSync(root, { recursive: true, force: true });
  }
});
