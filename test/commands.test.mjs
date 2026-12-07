import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("shipped slash commands invoke the bundled CLI once and pass the supplied arguments", () => {
  const commands = ["audit context", "mode", "report"];
  for (const command of commands) {
    const name = command.split(" ")[0];
    const markdown = readFileSync(new URL(`../commands/${name}.md`, import.meta.url), "utf8");
    const dispatches = markdown.split(/\r?\n/).filter((line) => line.startsWith("!`"));
    assert.deepEqual(dispatches, ['!`node "${CLAUDE_PLUGIN_ROOT}/dist/snout.mjs" ' + command + ' $ARGUMENTS`'], name);
  }
});
