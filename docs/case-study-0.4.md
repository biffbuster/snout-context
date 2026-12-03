# Snout 0.4.0 case study

Snout lowered the estimated cost of resuming work in the tested handoffs. Each setup solved all
nine handoff trials on each agent. Claude Code used less time and fewer tokens. Codex used fewer
tokens and slightly more time. Results for ordinary coding and document lookups varied by agent.

## Confirmation on the 0.4.0 release candidate

Measured on December 3, 2026, on Windows with Node 24.12.0 and clean release checkpoint
`a612d4264b5c0ac73fad5844723fb5712cc0ef2c`. The suite uses 12 fixed tasks: three ordinary coding
tasks, three handoffs, three document lookups, and three controls. Each task ran three times per
arm and per agent, for 144 valid trials. The runner alternated arm order across tasks and repeats.
Both sides received the same task prompt, project fixture and raw prior-session record where
applicable. The Snout arms also received the handoff produced by replaying the source session's
checkpoint. The results measure the receiving sessions.

| Receiver | Native arm | Snout arm |
| --- | --- | --- |
| Claude Code 2.1.306, Sonnet 5.5, low effort | Plain Claude Code | Hooks and the five fixture MCP tools |
| Codex CLI 0.172.0, GPT-6.2 Sol, xhigh effort | Plain Codex | Hooks and the memory skill, with an empty Snout MCP registry |

Both runs used logged-in subscriptions. Dollars are API-equivalent estimates of recorded model
usage, including observed cache hits. Codex prices each request separately and reconciles the
rollout receipts with CLI totals. Cost per solve is total included cost divided by verified solves.
Wall time includes tool calls and benchmark overhead. The before-and-after grader checks program
behavior or an answer with a citation, including a handoff where the live setting changed.

| Receiver | Solves, native / Snout | Estimated cost per solve, native / Snout | Tokens per solve, native / Snout | Wall time, native / Snout |
| --- | ---: | ---: | ---: | ---: |
| Claude Code | 36/36 · 36/36 | $0.02828 · $0.02412 (**14.7% lower**) | 31.5k · 27.8k (**11.7% fewer**) | 388s · 376s (**3.1% faster**) |
| Codex, valid results | 36/36 · 36/36 | $0.05426 · $0.04924 (**9.3% lower**) | 104.0k · 106.4k (**2.3% more**) | 1,193s · 1,389s (**16.5% longer**) |

Every task that passed in a native repeat also passed in its matched Snout repeat. Snout delivered
the first-prompt handoff in all 18 Snout handoff trials. The required-read control recorded zero
Snout denials in three repeats on each agent.

### Results by task type

Each row contains nine trials per arm. Every arm solved all nine. Cost changes use the native arm
for that agent as the baseline.

| Task type | Claude Code cost per solve | Codex cost per solve |
| --- | ---: | ---: |
| Ordinary coding | 1.0% lower | 15.3% higher |
| **Handoffs** | **31.2% lower** | **38.5% lower** |
| Document lookups | 3.2% higher | 4.4% lower |
| Controls | 4.8% lower | 1.5% lower |

On handoffs, Claude Code used 34.2% fewer tokens per solve and took 29.7% less time. Its tool
calls fell from 52 to 31. Codex used 27.8% fewer tokens and took 4.7% more time. Its tool calls
fell from 113 to 89. Codex's overall cache-hit rate was 81.7% for native and 85.1% for hooks-only.

Estimated cost per solved task, minimum / median / maximum across the three complete repeats:

| Receiver | Native | Snout |
| --- | ---: | ---: |
| Claude Code | $0.02717 / $0.02827 / $0.02941 | $0.02341 / $0.02404 / $0.02490 |
| Codex | $0.04831 / $0.05520 / $0.05927 | $0.04611 / $0.04822 / $0.05338 |

### Codex retries and their effect

Codex took 78 launches to fill its 72 valid slots. The first hooks-only repeat of the required
config read timed out twice with Windows tool calls still pending. Four other launches were
refused before a model request because the subscription hit its usage limit. Those four slots
passed after the reset. The same required-read slot passed on a later retry with the frozen
inputs. The two timeouts and four quota rejections are preserved separately.

The valid Codex runs cost an estimated $1.9533 native and $1.7725 hooks-only. The first timeout
had $0.1056 of reconciled usage. The second logged at least $0.1970 in individual receipts and
lacked a final total. **Including this recorded timeout usage puts overall Codex hooks-only cost
per solve at least 6.2% above native.** The 18 Codex handoff trials themselves completed without
retries, and their results are unchanged. A small team pilot should measure the cost and
frequency of interruptions as well as the benefit of completed handoffs.

## One real Snout repository handoff

A separate development replay used the approval fix for the Snout benchmark's Codex MCP tools.
Both GPT-6.2 Sol xhigh receivers started from the same repository snapshot and had access to the
same earlier diagnostic. The independent grader verified all five fixture-specific approvals,
native isolation, and the global approval policy in both results.

Snout put the earlier decision in the first prompt. The hooks-only receiver checked the current
installer without opening the diagnostic record. Plain Codex opened the record and its supporting
receipts.

| Measure | Plain Codex | Snout hooks only | Change |
| --- | ---: | ---: | ---: |
| Verified solves | 1/1 | 1/1 | Equal |
| Shell calls before the edit | 4 | 3 | One fewer |
| Tokens | 456,359 | 274,382 | 39.9% fewer |
| Wall time | 184.1s | 142.4s | 22.7% faster |
| Estimated cost per solve, observed cache | $0.19101 | $0.16090 | 15.8% lower |
| Estimated cost per solve, common 75% cache | $0.33044 | $0.20939 | 36.6% lower |

The real-repo replay used a pre-release build. Both receivers encountered a Windows sandbox
issue with subprocess pipes during verification. The separate grader passed for both. It is
one replay of real work with a documented prior decision.

## Reproduce and interpret

The [case-study runner](../eval/case-study.mjs) and [fixed manifest](../eval/case-study-manifest.json)
define the inputs. The [evaluation README](../eval/README.md) describes the run and receipts.
CLI 0.172.0 needs the empty temporary `CODEX_HOME` directory to exist before the runner's
`mcp list --json` preflight. This run used a local launcher that created just that directory
and delegated every command to the pinned CLI. The bundle, arm behavior and preflight check
were the same across the Codex runs.

Three repeats measure consistency on these same 12 fixtures. The results support a scoped
handoff claim on the tested builds and models. A team pilot will measure how often that benefit
appears on everyday work and across repositories.
