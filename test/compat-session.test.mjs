import assert from "node:assert/strict";
import test from "node:test";
import { missingSessionSources } from "../scripts/compat-session.mjs";

const schema = sources => `export declare type SessionStartHookInput = BaseHookInput & {
    hook_event_name: 'SessionStart';
    source: ${sources};
    agent_type?: string;
};`;

test("Claude session sources allow extra values, reordered values and line breaks", () => {
  assert.deepEqual(missingSessionSources(schema("'startup' | 'resume' | 'clear' | 'compact' | 'fork'")), []);
  assert.deepEqual(missingSessionSources(schema('"compact" | "clear" |\n"startup" | "resume"')), []);
});

test("each required source must appear in the correct hook, even if found elsewhere", () => {
  const all = ["startup", "resume", "clear", "compact"];
  for (const missing of all) {
    const others = all.filter(value => value !== missing).map(value => `'${value}'`);
    const types = schema(others.join(" | ")) + `\ntype Other = { source: '${missing}'; };`;
    assert.deepEqual(missingSessionSources(types), [missing]);
  }
});

test("an unreadable hook or source declaration cannot pass", () => {
  assert.throws(() => missingSessionSources(""), /SessionStartHookInput/);
  assert.throws(() => missingSessionSources(schema("'startup'").replace("source:", "other:")), /SessionStartHookInput/);
});
