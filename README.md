# Snout

[![npm](https://img.shields.io/npm/v/usesnout)](https://www.npmjs.com/package/usesnout)
[![CI](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml/badge.svg)](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Carry decisions and review findings between coding sessions.** Snout runs locally with Claude Code, Codex, Antigravity and Gemini CLI.

1. **Continue unfinished work.** If a read-only review follows implementation in the same session, start a new Claude Code or Codex session and say `continue`. When both checkpoints qualify, Snout shows the work with an excerpt of the review verdict. Review-only instructions stay with the review.
2. **Choose the evidence.** Run `snout handoff list` and select either checkpoint with `snout handoff to codex --id <id>`. A compact preview is an excerpt. Inspect the saved packet and live drift checks with `snout handoff load --id <id> --json`.
3. **Control large outputs.** Enforce mode can shorten logs, generated diffs and bulky tool results. Observe mode records activity without trimming.

Compaction recovery works in Claude Code, Codex, and Gemini CLI. Use `snout ui` to inspect context and switch agents in a local thread. Usage reports show tokens and estimated API-equivalent costs. See the [integration guide](docs/integrations.md) and [release checks](docs/claims.md).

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
an unresolved error and tools that were missing. The note appears once per compaction
(`snout compact note off` turns it off). `snout compact 300k` makes this project's sessions compact
at about 300k tokens instead of near the limit; it is off by default, and `snout compact off`
puts back what you had.

**Local records.** When Snout first creates `.snout/`, it adds that directory to the repository's
local `.git/info/exclude` if the file exists and is writable. Setup leaves `.gitignore` alone.
For an existing directory or a linked worktree, check `git check-ignore .snout/` before staging.
The directory can contain [parts of your requests](docs/privacy.md).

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
[Configuration](docs/configuration.md) · [Release checks](docs/claims.md) ·
[Privacy](docs/privacy.md) · [Troubleshooting](docs/troubleshooting.md) ·
[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

MIT licensed.
