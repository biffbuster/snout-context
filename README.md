# Snout

[![npm](https://img.shields.io/npm/v/usesnout)](https://www.npmjs.com/package/usesnout)
[![CI](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml/badge.svg)](https://github.com/biffbuster/snout-context/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Local-first context, compact handoffs, and session continuity for coding agents.**
Works with **Claude Code**, **Codex**, **Antigravity**, **Gemini CLI**, and **Cursor** — no account, cloud sync, or API key required.

![Snout, the pixel anteater](art/snout-preview.gif)

---

## What Snout Does

| Capability | How it works |
|---|---|
| **Cross-session & cross-agent handoffs** | Records your requests, decisions, changed files, test outcomes, and read-only review findings locally. Say `continue` in a fresh Claude Code or Codex session, or pick an exact checkpoint with `snout handoff to <agent> --id <id>` with live SHA-256 file drift checks. |
| **Compaction recovery & local memory** | Restores key recorded facts (goal, decisions, test command, changed files, open to-dos) after compaction in Claude Code, Codex, and Gemini CLI. Exposes cited `snout_memory_search`, `snout_memory_fetch`, and `snout_memory_propose` over MCP. |
| **Opt-in output control & workbench UI** | Starts in **observe** mode (records activity and spend with zero intervention). Opt into **enforce** mode to trim bulky logs, generated files, diffs, and large MCP payloads while keeping source code intact. Inspect context and switch agents locally with `snout ui`. |

> Every number Snout publishes is backed by tracked receipts in [Release checks](docs/claims.md). Usage reports show token counts and estimated API-equivalent costs; actual billing depends on your provider plan.

---

## Install (under 2 minutes)

**Claude Code** (plugin):

```bash
claude plugin marketplace add biffbuster/snout-context
claude plugin install snout@snout-context
```

**Codex** (plugin — approve hooks with `/hooks` on first run; [details](docs/integrations.md#codex-cli)):

```bash
codex plugin marketplace add biffbuster/snout-context
codex plugin add snout@snout-context
```

**CLI + per-project setup** (Codex, Antigravity, Gemini CLI, Cursor):

```bash
npm install -g usesnout
snout init antigravity   # or agy, codex, gemini, cursor
```

**Try it right away (no install needed for `scan`):**

```bash
npx usesnout scan        # see what in this repo crowds an agent's context
snout doctor             # verify hooks, mode, and local setup
snout ui                 # open the local loopback workbench
```

---

## How It Fits Together

```text
  Claude Code · Codex · Antigravity · Gemini CLI · Cursor
                       │
          Lifecycle Hooks + Local MCP (`snout mcp`)
                       │
      ┌────────────────┴────────────────┐
      ▼                                 ▼
  Local `.snout/` (git-excluded)   Read Gate & Output Squeeze
  • Handoff v2 packets + drift     • Observe by default (0 blocking)
  • Session cards & repo profile   • Enforce trims logs/diffs/MCP
  • SQLite/FTS5 index (in config)  • Source files always pass whole
```

- **Local records by default:** When Snout creates `.snout/`, it adds `.snout/` to `.git/info/exclude` if writable, leaving `.gitignore` untouched. See [Privacy](docs/privacy.md).
- **Safe fail-open:** Your own code, config, and instruction files always pass through whole. If Snout is unsure or hits an error, tool calls proceed unchanged.
- **On-demand memory:** A new session receives a one-line pointer to recorded history and searches on demand via MCP. Automatic note injection (`snout memory notes on`) stays off by default. See [Memory](docs/memory.md).
- **Compaction tuning:** Compaction recovery runs once per compaction (`snout compact note off` disables it). Optional `snout compact 300k` lowers the auto-compaction window (`snout compact off` restores default).

---

## Common Commands

```bash
snout report                   # what each session read, kept out, and spent
snout spend                    # API-equivalent spend by model and project
snout handoff list             # list saved checkpoints and review packets
snout handoff to codex --id <id> --print  # render a bounded handoff with live drift
snout handoff load --id <id> --json       # inspect the full saved packet
snout memory                   # inspect session records and agent recall usage
snout import                   # index past commits and sessions locally
snout audit context            # audit loaded instructions, skills, and overlap
snout explain <file>           # explain a classification; `snout allow <file>` exempts it
snout ui                       # local 3-pane workbench (threads, chat, context inspector)
```

---

## Snout in Claude Code

With Claude Code `2.1.287+`, the plugin includes the optional Snout Pink theme and above-prompt status line showing context usage, withheld token estimates, and recorded memory counts.

- `/snout` opens Snout in a pane; `/snout off` and `/snout on` toggle the mascot.
- `/snout pink off` restores your prior theme; `/snout pink on` re-enables it.
- Both toggles are also available in `/config`. Codex does not use themes or mods.

---

## Uninstall

```bash
snout mode observe
claude plugin uninstall snout@snout-context   # Claude Code
codex plugin remove snout@snout-context       # Codex plugin
snout init codex --remove                     # per-project hooks (codex, cursor, gemini, agy)
npm uninstall -g usesnout
```

Project records live in `.snout/`. [Workbench conversations](docs/configuration.md#workbench-conversations) are saved separately in your local Snout configuration folder. In Claude Code, run `/snout pink off` before uninstalling to restore your previous theme.

---

## Documentation

| Guide | Covers |
|---|---|
| [Windows Workbench preview](docs/workbench-milestone.md) | Start an agent, review a handoff and return to the original conversation |
| [Quickstart](docs/quickstart.md) | 2-minute setup, observe vs enforce, and first checks |
| [Integrations](docs/integrations.md) | Claude Code, Codex, Antigravity, Gemini CLI, Cursor, Desktop |
| [Memory](docs/memory.md) & [Lessons](docs/memory-lessons.md) | Session records, MCP tools, approvals, and history import |
| [Architecture](docs/architecture.md) | Codebase module map for contributors |
| [Configuration](docs/configuration.md) & [Repo Profile](docs/repo-profile.md) | Settings, budgets, compaction points, and living profiles |
| [Release checks](docs/claims.md) | Verified install receipts and scoped claims |
| [Privacy](docs/privacy.md) & [Security](SECURITY.md) | Local-only defaults, scrubbing, and vulnerability reporting |
| [Troubleshooting](docs/troubleshooting.md) | Fixing hook, plugin, and environment issues |
| [Contributing](CONTRIBUTING.md) & [Changelog](CHANGELOG.md) | How to open PRs and version history |

MIT licensed.
