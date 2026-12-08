# Snout

[![npm](https://img.shields.io/npm/v/usesnout)](https://www.npmjs.com/package/usesnout)
[![CI](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml/badge.svg)](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Smarter context for coding agents, carried across sessions. Snout saves your project's decisions,
failed approaches, and changed files so a new session can pick up the work. Handoffs work in the
same local project across Claude Code, Codex, Antigravity, and Gemini CLI. Snout flags files that
changed since the handoff so the receiver knows what to check.

Compaction recovery is available in Claude Code, Codex, and Gemini CLI. Spend reporting uses
the usage records from Claude Code and Codex. See the [integration guide](docs/integrations.md)
for setup and verification details.

Runs locally, no account. On 20 handoffs written for Snout, a new Claude Code session finished the
next step with both of the earlier session's decisions in 38 of 40 runs with Snout 0.3.5 and in 0 of
40 without. A new Codex session picking up Claude Code's work did it in 36 of 40, and in 0 of 40
without ([details](docs/archive/0.3.5/claims.md)). Those tasks were built to need the earlier session.

In the **0.7.0 paid Anthropic API study** (`144` trials: `3` repeats × `12` tasks × `4` arms, `$2.56`
total billed), BYOI tier-routed Snout cut cost per successful task (CPST) by **43.6%**
(`95% CI: [−55.9%, −32.9%]`) vs. plain Claude Code and **46.7%** (`[−58.3%, −37.0%]`) vs.
`@modelcontextprotocol/server-memory@2.2.2` (which regressed `+5.9%`), with `36/36` (`100%`) solved
per arm and `0` false denies. Without model routing (same Sonnet model), Snout cut CPST **17.0%**
overall (`[−22.9%, −10.3%]`) and **27.8%** on cross-session handoffs (`[−33.2%, −22.3%]`). Across
a 4-session real external open-source workflow on `tj/commander.js` (`v15.1.0`, paid API) with live
file drift, Snout cut CPST **26.4%** (`8/8` vs. `7/8` solved). Earlier Codex paired runs cut handoff
CPST **58.2%** (`25.9%` overall, `12/12` vs. `10/12` solved). See [release claims](docs/claims.md)
for the current release's evidence and build verification.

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

**Trimming is a safety net.** Snout can keep lockfiles, generated code, long logs, bulky MCP results
and repeat reads out of the agent's context. It starts in observe mode, which records what it would
trim and trims nothing; `snout mode enforce` (or `/snout:mode enforce` in Claude Code) turns it on.
It saves the most where an agent's path crosses that kind of output: on our 14-task benchmark,
built with such files, Snout 0.3.3 cut Claude Code's cost per solved task by 25.0%
([details](docs/archive/0.3.3/claims.md); not rerun since). Everyday fix work on real projects
rarely has it, so expect little from trimming there. A short tip also comes when a prompt doesn't
say which file or what should happen (`snout coach off` stops it).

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
