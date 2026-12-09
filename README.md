# Snout

[![npm](https://img.shields.io/npm/v/usesnout)](https://www.npmjs.com/package/usesnout)
[![CI](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml/badge.svg)](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Smarter context for coding agents — lower Cost Per Solved Task (CPST) and lossless cross-session handoffs across Claude Code, Codex, Antigravity, and Gemini CLI.**

Snout runs locally as an invisible hook layer with zero workflow lock-in and no account required. It does three things well:

1. **Cross-Session & Cross-Agent Continuity (`<450` tokens, drift-checked):** Auto-captures explicit decisions, failed approaches, verified test commands, and `SHA-256`-hashed changed files at every session stop. Resume cleanly in a fresh session — or switch from Claude Code to Codex/Antigravity — without re-sending bloated history, while flagging any files modified on disk since the handoff.
2. **Lower Cost Per Solved Task (CPST):** Grades outcomes before savings and cuts real API-equivalent spend with zero background LLM calls:
   - **−61.7% real USD / −75.2% total tokens** (**−84.8%** Step-2 tokens vs. native `--resume`, `1/1` vs. `1/1` passed, faster wall time) on bloated multi-step debugging handoffs.
   - **0% → 100% pass rate (`FAIL → PASS`)** on cross-model `Claude → Codex` handoffs using a `430`-token verbatim checkpoint.
   - **−43.6% CPST** (`95% CI: [−55.9%, −32.9%]`, `36/36` solved, `0` false denies) in the 144-trial paid Anthropic API study (`−26.4%` CPST on real `tj/commander.js` workflows with live file drift; `−58.2%` handoff CPST on Codex paired runs).
3. **Smarter Context (Noisy MCP & Output Control):** Automatically trims bulky MCP payloads (**−86%** payload size / **−37.4%** session tokens on noisy MCP queries; **−25.7%** session tokens and 1 fewer tool call on combined coding tasks), bounds long logs/lockfiles/test runs, and passes small tool calls through unchanged (`+0.0%` overhead).

Compaction recovery works in Claude Code, Codex, and Gemini CLI. Spend & savings reporting uses real session usage records, plus an optional local workbench (`snout ui`) for live spend, handoffs, and one-click setup. See the [integration guide](docs/integrations.md) and [verified claims](docs/claims.md).

## Install

Claude Code:

```bash
claude plugin marketplace add biffbuster/snout-context
claude plugin install snout@snout-context
```

Codex, as a plugin (approve Snout's hooks with `/hooks` in your first session;
[details](docs/integrations.md#codex-cli)):

```bash
codex plugin marketplace add biffbuster/snout-context
codex plugin add snout@snout-context
```

Codex per project, Antigravity, Gemini CLI or Cursor:

```bash
npm install -g usesnout
snout init antigravity  # or agy, codex, gemini, cursor
```

**Memory carries the work from one session to the next.** On this machine, Snout records each session: what was
asked (decisions included), what changed, the test command and its result, a failure it got past,
and what it left unfinished. It also keeps the notes you save. `snout import` adds the project's
history from before Snout was installed: six months of commits and earlier Claude Code and Codex
sessions, plus PRs and failed CI runs once you run `snout import github on`. Each record keeps its
date and a link to its source. An agent can propose a one-line lesson after a test passed, or from
a decision or correction you gave. It is shown to no session until you approve it with
`snout memory review` ([lessons](docs/memory-lessons.md)). Review also lists things you told an
agent that hold past the task, such as "ask before any push", for you to keep as notes or turn down.

In either mode, a new session starts with one line saying that earlier sessions are on record and
how to search them. When you ask a new session to pick up where the last one left off, or name a file
it left unfinished, its first prompt also gets a short note: what that session was asked, its
uncommitted changes and its last words (`snout memory leftoff off` turns it off). The agent then has `snout_memory_search`, `snout_memory_fetch` and
`snout_memory_propose`, plus a short skill that says when to search and when to skip. The Claude
Code plugin adds them, and the Codex plugin or `snout init codex` adds them for Codex. A search
returns up to five current records, approved lessons first, each with where it came from, and the
agent uses what helps.

Apart from that note, nothing from memory is added to a prompt on its own. `snout memory notes on`
does that, and it stays off by default because choosing a note for a prompt that didn't ask for one
wasn't reliable enough. What has been measured, and what hasn't, is in [memory](docs/memory.md#what-has-been-measured).

**The facts survive a compaction.** When Claude Code or Codex compacts a long session, its summary
keeps the gist and drops details. Snout then gives the agent the facts it recorded, taken from the
session itself rather than summarized: the task as first asked, the latest request, your
instructions as you typed them, the test command and how it last ended, files changed, open to-dos,
an unresolved error and tools that were missing. That is about 500 tokens, once per compaction
(`snout compact note off` turns it off). `snout compact 300k` makes this project's sessions compact
at about 300k tokens instead of near the limit (about 967K on 1M-context models); it is off by default, and `snout compact off`
puts back what you had.

**Smarter context & output control.** In enforce mode (`snout mode enforce`, or `/snout:mode enforce` in Claude Code), Snout keeps bulky MCP payloads, verbose test runs, long logs, lockfiles, generated code, and repeat file reads from crowding the window — while passing small tool results and your own source files through unchanged (`+0.0%` overhead on small MCP calls). On live Claude Code runs, Snout cut noisy MCP session tokens by **37.4%**, combined coding tokens by **25.7%** (with 1 fewer tool call), and bloated log-investigation + handoff cost by **61.7% USD / 75.2% tokens** (`1/1` passed in both arms). Snout starts in observe mode by default so you can inspect savings before enforcing.

Add `.snout/` to your `.gitignore`. It holds this project's session records, including the start of
your requests ([what is stored](docs/privacy.md)).

## Snout in Claude Code

![Snout, the pixel anteater](art/snout-preview.gif)

With Claude Code 2.1.287 or later, the plugin switches to the Snout Pink theme once (Snout Pink
(light) if your theme is light). Snout sits above the prompt until your first message of each
session. In a repo where Snout records, a dim line beside Snout shows how much context is used, the
tokens Snout kept out and what memory holds for the repo. While Claude works, a tongue flicks after
the spinner word.

- `/snout` opens Snout in a pane.
- `/snout off` hides Snout and the tongue. `/snout on` brings them back.
- `/snout pink off` puts back the theme you had before. `/snout pink on` turns pink on again.

Both switches are also in `/config`, as "Show Snout" and "Snout Pink theme". The Desktop app and
VS Code show Snout as colored text. If your organization turns mods off, both themes are still in
`/theme`. Codex has no themes or mods, so none of this applies there.

## Examples

```bash
npx usesnout scan              # what in this repo would crowd an agent's context (no install)
snout report                   # what each session read, kept out and spent
snout spend                    # API-equivalent spend by model and project
snout audit                    # MCP servers: which are used and what their results cost
snout audit context            # instructions, skills and docs loaded every session but never used
snout import                   # past commits and sessions into memory (PRs and CI runs with gh)
snout memory                   # session records, and whether agents searched them
snout symbols "<query>"        # exact SQLite symbol & code-block search (path:start-end)
snout handoff export|load|list # portable cross-model handoffs with live SHA-256 drift checks
snout economics <trials.jsonl> # CPST/TPST economic comparison across benchmark arms
snout explain <file>           # why a file was trimmed; `snout allow <file>` keeps it whole
```

Your own code, config and instruction files always come through in full. If Snout is unsure or
hits an error, the read goes through unchanged.

## Uninstall

```bash
snout mode observe
claude plugin uninstall snout@snout-context   # Claude Code
codex plugin remove snout@snout-context       # the Codex plugin
snout init codex --remove                     # Codex per project, Cursor, Gemini CLI
npm uninstall -g usesnout
```

Records live in `.snout/` in each project; delete the folder to remove them. In Claude Code, run
`/snout pink off` before you uninstall to get your earlier theme back.

## Docs

[Quickstart](docs/quickstart.md) · [Memory](docs/memory.md) · [Integrations](docs/integrations.md) ·
[Configuration](docs/configuration.md) · [Benchmark](docs/claims.md) ·
[Privacy](docs/privacy.md) · [Troubleshooting](docs/troubleshooting.md) ·
[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

MIT licensed.
