import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewVerdict } from "../dist/lib.mjs";

test("only an explicit findings verdict permits an actionable review", () => {
  const feedback = "Balance can go below zero. Clamp the result and test a credit larger than the price.";
  assert.equal(reviewVerdict("FINDINGS\n" + feedback), "findings");
  assert.equal(reviewVerdict(" \r\n FINDINGS \r\n\r\n- " + feedback), "findings");
  assert.equal(reviewVerdict("FINDINGS\nThe expiry check uses > instead of >=.\nI did not run tests."), "findings");
  assert.equal(reviewVerdict(feedback), "incomplete");
});

test("a clean review records a conclusion without enabling edits", () => {
  assert.equal(reviewVerdict("CLEAN\nThe fix covers both negative and zero balances."), "clean");
  assert.equal(reviewVerdict("CLEAN\r\nNo actionable issues. I did not run tests."), "clean");
  assert.equal(reviewVerdict("No changes are needed."), "incomplete");
});

test("empty, partial, ambiguous and quoted verdicts cannot complete a review", () => {
  for (const reply of [
    "", "FINDINGS", "CLEAN\n ", "FINDINGS\n**...**", "FINDINGS\nN/A",
    "INCOMPLETE\nI cannot see the patch.", "FINDINGS: Fix the boundary.",
    "Here is my review.\nCLEAN\nNo issues.", "> FINDINGS\nFix it.",
    "**FINDINGS**\nFix it.", "findings\nFix it.", "FINDINGS\nFix the guard.\nCLEAN",
    "CLEAN\nNo issues.\n**FINDINGS**\nFix the guard.", "CLEAN\nNo issues.\nINCOMPLETE: missing file",
    "FINDINGS\nMissing boundary.\nFINDINGS\nSecond answer.", "FINDINGS\nFix \u202Ethe guard.",
  ]) assert.equal(reviewVerdict(reply), "incomplete", reply);
});

test("a review label cannot turn an explicit refusal into a completed review", () => {
  for (const label of ["CLEAN", "FINDINGS"]) {
    for (const reply of [
      "I cannot review this patch because I don't have enough context.",
      "I’m unable to inspect this diff.", "I couldn’t assess the change.",
      "I can't access the submitted patch.", "No diff was provided.",
      "Review is incomplete. Please supply the patch.",
    ]) assert.equal(reviewVerdict(label + "\n" + reply), "incomplete", reply);
  }
});

test("explicitly declining changes under FINDINGS cannot authorize an Apply preview", () => {
  for (const reply of [
    "I reviewed the change. No issues found and no code changes are needed.",
    "No changes needed.", "No actionable findings.", "Looks good to me.",
    "There are no code changes required.", "Nothing to report.",
  ]) assert.equal(reviewVerdict("FINDINGS\n" + reply), "incomplete", reply);
});
