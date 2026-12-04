---
name: Snout
description: Use when investigating a Snout classification, changing gate policy, interpreting a context report, or working on the plugin's classifier.
license: MIT
---

# Snout

For a file decision, run `snout explain <path>`. Use its winning rule and confidence to explain the result. The other label scores help explain competing rules. If the user needs a flagged file for the task, ask before changing its allow list.

Use `snout scan` to estimate a folder's exposure and `snout report` to review observed reads. Keep estimates and measured usage distinct. A large estimate from a static scan cannot establish a savings claim. Inspect overridden decisions when judging whether enforcement helped.

When a new rule is ambiguous, favor letting necessary context through. Keep credential policy separate from token value. To check a change, run `npm run verify`.
