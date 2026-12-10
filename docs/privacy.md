# Privacy

## Everything stays on your machine

Snout is **100% local-only** and makes no external network calls. Classification, shell output squeezing, Index-First MCP trimming, Living Repo Profile distillation, and `<450`-token drift-checked cross-session handoffs all run deterministically on your machine with zero telemetry, zero cloud APIs, and zero background model calls.

*(The only optional network command is `snout import github on`, which calls your own local `gh` CLI read-only to import your repository's PRs and failed CI runs into your local user config folder.)*

## Notes and handoffs

Session records, handoff packets, and notes are written locally by fixed deterministic rules with no model call. Who may see a note is stored with it as hashes of your git email and of the repository, never the email or path itself.

- **Private notes** are kept in your user config folder (`%APPDATA%\snout\memory\` on Windows, `~/.config/snout/memory/` elsewhere), never in the repository. They reach only your own sessions across Claude Code, Codex, Antigravity, and Gemini CLI.
- **Shared notes** exist only when you explicitly ask for one (`snout memory add --shared` or `snout memory share <id>`). They are kept in `.snout/memory/obs/` and reach teammates only if you choose to commit them.
- **Handoff packets** (`.snout/handoffs/`) keep your objective, verified decisions, changed files, file hashes for drift checks, open tasks, and test status strictly on disk. Secrets matching credential patterns are scrubbed before saving.
- **Local SQLite index.** On Node 22.13 or later, Snout keeps a local SQLite FTS/BM25 index of this project's notes and session cards in your user config folder (`%APPDATA%\snout\index\` on Windows, `~/.config/snout/index/` elsewhere). Deleting it loses nothing; it rebuilds from the JSON files (`snout memory reindex`). `SNOUT_INDEX=off` turns it off.

The MCP memory tools (`snout mcp`) read and write the same notes under the same rules. An agent's note is saved only when you asked it to remember something.

## What is always protected (never read silently)

Anything matching a `redact` pattern — `.env` and its variants, private keys (`*.pem`, `id_rsa*`, `*.p12`), `.npmrc`, `.netrc`, `.pgpass`, `credentials.json`, service-account JSON, and everything under `.ssh/`, `.aws/` and `.gnupg/` — short-circuits at the first rule and is never silently allowed in any mode. `redact` always outranks `alwaysAllow`.

`redactExempt` carves out documented sample files (`.env.example`, `.env.sample`) that hold no real secrets.

## What is stored, and where

`.snout/` in your project (automatically added to local `.git/info/exclude` on creation so `git status` stays clean and `.gitignore` is never dirtied):

| File / Folder | Contents |
| --- | --- |
| `ledger.jsonl` | One row per hook decision: path, rule, verdict, byte count, estimated tokens, latency. |
| `turns.jsonl` | One row per turn. |
| `config.json` | Only keys you explicitly changed. |
| `state.json` | Turn counter, prompt hash, and scrubbed non-secret prompt terms for Index-First MCP trimming. |
| `errors.jsonl` | Local diagnostics if anything failed. |
| `handoffs/` | Compact drift-checked handoff packets for cross-session and cross-agent continuity. |
| `profile.json` | Evidence-backed Living Repo Profile (verified test/build commands, layout, key files). |
| `squeeze/` | Full raw copies of squeezed shell outputs and trimmed MCP payloads (searchable via `Grep` or bounded `Read`). |
| `memory/<session>.json` | Local session records (`snout memory off` disables). |
| `recall.jsonl` | Memory recall receipts (queries up to 120 chars and record IDs shown). |
| `memory/obs/` | Shared notes, only those you explicitly shared. |

**File paths are recorded; file contents are not**, except saved outputs under `.snout/squeeze/` (capped to the newest few files) and request summaries in session records. Nothing is uploaded, and `telemetry: "local-only"` is the only permitted value.
