import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const sandbox = {};
runInNewContext(readFileSync(new URL("../src/ui/presentation.browser.js", import.meta.url), "utf8"), sandbox);
const { lastContext, latestTurn, tokenCount } = sandbox.snoutPresentation({});
const chat = (turns, live = []) => ({ view: { thread: { turns } }, live });

test("a restored conversation displays the latest reported context", () => {
  assert.equal(lastContext(chat([{ agent: "gemini", contextTokens: 800 }])), 800);
});

test("a switch to a provider with unknown context does not reuse the prior count", () => {
  const turns = [{agent: "codex", contextTokens: 4200}, {agent: "grok"}];
  assert.equal(lastContext(chat(turns)), 0);
});

test("an in-progress turn with no report hides the old agent's context", () => {
  const live = [{agent: "grok", state: "working", contextTokens: 0}];
  const state = chat([{agent: "codex", contextTokens: 4200, tokens: {input: 4300}}], live);
  assert.equal(lastContext(state), 0);
  assert.equal(tokenCount(latestTurn(state)?.tokens), 0);
  state.view.thread.turns.push({agent: "grok", tokens: {output: 37}});
  live[0].index = 1;
  assert.equal(tokenCount(latestTurn(state)?.tokens), 37);
});

test("an unindexed live turn takes precedence even without a context count", () => {
  const turns = [{contextTokens: 4200}];
  for (const live of [{state: "working"}, {index: null, state: "working"}]) {
    assert.equal(lastContext(chat(turns, [{index: 0, contextTokens: 4200}, live])), 0);
  }
  assert.equal(lastContext(chat(turns, [{contextTokens: 1200}])), 1200);
});

test("saved history takes precedence over an already saved live entry", () => {
  const live = [{index: 0, contextTokens: 1200}];
  assert.equal(lastContext(chat([{contextTokens: 2400}], live)), 2400);
  assert.equal(lastContext(chat([{contextTokens: 2400}, {contextTokens: 4800}], live)), 4800);
  assert.equal(lastContext(chat([{contextTokens: 2400}, {}], live)), 0);
});

test("a live entry beyond the saved history is current", () => {
  const turns = [{contextTokens: 4200}];
  for (const index of [1, 2]) {
    assert.equal(lastContext(chat(turns, [{index, contextTokens: 1200}])), 1200);
    assert.equal(lastContext(chat(turns, [{index}])), 0);
  }
  assert.equal(lastContext(chat([], [{index: 0, contextTokens: 1200}])), 1200);
});

test("empty and partially restored histories return unknown without throwing", () => {
  for (const value of [undefined, null, {}, {live: []}, {live: null}, {view: {}},
    {live: [], view: {thread: {}}}, {view: {thread: null}},
    {view: {thread: {turns: null}}}, chat([]), chat([null], [null])]) {
    assert.equal(lastContext(value), 0);
  }
  assert.equal(lastContext({view: {thread: {turns: [{contextTokens: 800}]}}}), 800);
  assert.equal(lastContext({live: [{index: 0, contextTokens: 1200}], view: {}}), 1200);
});

test("absent, invalid and non-positive newest counts never reuse older counts", () => {
  for (const contextTokens of [undefined, null, 0, -1, NaN, Infinity, -Infinity, "1200", true]) {
    const turns = [{contextTokens: 4200}, {contextTokens}];
    assert.equal(lastContext(chat(turns)), 0);
    assert.equal(lastContext(chat([{contextTokens: 4200}], [{contextTokens}])), 0);
    assert.equal(lastContext(chat(turns, [{index: 0, contextTokens: 1200}])), 0);
  }
});

test("positive finite counts are preserved", () => {
  for (const contextTokens of [1, 1200, 1.5, Number.MAX_VALUE]) {
    assert.equal(lastContext(chat([{contextTokens}])), contextTokens);
    assert.equal(lastContext(chat([], [{contextTokens}])), contextTokens);
  }
});
