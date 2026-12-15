# Architecture

Snout is a single-bundle TypeScript CLI (`dist/snout.mjs`) and library (`dist/lib.mjs`) built with `esbuild`. Both the Claude Code plugin (`.claude-plugin/`) and Codex plugin (`.codex-plugin/`) run the committed bundle so installs work immediately with zero build step.

## High-Level Data Flow

```text
  Agent Harness (Claude Code / Codex / Antigravity / Gemini / Cursor)
        │
        ├── Hooks (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PreCompact, Stop)
        │       └──► src/cli.ts (or local loopback server via `snout serve`)
        │               ├──► src/gate/     Read classification & policy (enforce mode only)
        │               ├──► src/squeeze/  Shell, Grep, and MCP output trimming (enforce mode)
        │               ├──► src/compact/  Transcript parsing, session facts & compaction notes
        │               ├──► src/context/  Handoff v2 packets, drift checks, repo profile & routing
        │               ├──► src/memory/   Typed observations, SQLite/FTS5 index & retrieval
        │               └──► src/ledger/   Usage receipts, token estimates & spend summaries
        │
        └── MCP (`snout mcp`) ──► src/mcp.ts + src/memory/tools.ts
                                   (snout_memory_search, _fetch, _propose, code/doc search)
```

## Module Map (`src/`)

| Directory | Responsibility |
|---|---|
| `src/cli.ts` | Main CLI entry point, hook dispatch, subcommands, and loopback fast-gate server |
| `src/agents/` | Harness detection, `snout init` hook/MCP installation, and per-agent hook response adapters |
| `src/compact/` | Transcript readers for Claude Code, Codex, Antigravity, and Gemini CLI (`SessionFacts`, left-off notes, after-compaction facts) |
| `src/context/` | Portable Handoff v2 (`handoff.ts`), live SHA-256 drift checks, living Repo Profile (`profile.ts`), EVOI retrieval engine (`engine.ts`), BYOI routing (`route.ts`), and `snout send` (`send.ts`) |
| `src/gate/` | Deterministic Tier-0 file classifier (`tier0.ts`, `rules.ts`), Bash/PowerShell read parsers, long-doc outlining, compaction window settings (`compact.ts`), and hook installers |
| `src/squeeze/` | PostToolUse output condensers for Git/build/test shell logs, native Grep grouping, and index-first MCP projection (`mcp.ts`) |
| `src/memory/` | Local typed observation store (`store.ts`) with fail-closed `admit()` audience checks, SQLite+FTS5 index (`sqlite.ts`), git/session history import, lesson review (`review.ts`), and MCP memory tools (`tools.ts`) |
| `src/map/` | Syntax-aware symbol extraction (`symbols.ts`) and documentation section indexing (`docs.ts`) |
| `src/harness/` | Unified desktop harness library (`stream.ts`, `run.ts`, `thread.ts`) normalizing Claude Code and Codex streaming events |
| `src/ui/` | Zero-dependency local loopback workbench (`snout ui`): threads, streaming chat, context inspector, and session hub |
| `src/ledger/` & `src/spend/` | Local JSONL ledgers, token-ratio estimators, API-equivalent pricing, statusline output, and CPST economics |
| `src/audit/` | Context overhead and configured MCP server audits (`snout audit`) |
| `src/util/` | Atomic writes (`atomic.ts`), glob matching, path/symlink containment (`project-file.ts`), and text sanitization |

## Local Storage Boundaries

- **Per-repository state (`.snout/`):** Handoff packets (`handoffs/`), session cards (`memory/`), squeezed full outputs (`squeeze/`), repo profile (`profile.json`), and ledgers (`ledger.jsonl`, `hooks.jsonl`). Auto-excluded via `.git/info/exclude` on creation.
- **User-local config (`<configDir>/`):** Private observations, SQLite/FTS5 indexes, and imported git/session history — never written inside the tracked repo tree.
- **Security invariants:** Every file/store write checks symlink containment inside the workspace; hooks and tests make zero network calls by default; unknown or uncertain reads fail open.

## Verification Pipeline

Run `npm run verify` from the repository root (use **PowerShell** on Windows):

1. `npm run typecheck` — strict TypeScript check (`tsc --noEmit`)
2. `npm run build` — rebuilds `dist/snout.mjs` and `dist/lib.mjs`
3. `npm run check:bench` — syntax-checks active `bench/*.mjs` entry points
4. `npm run check:claims` — validates receipts cited by `docs/claims.md`
5. `npm test` — full offline unit and integration test suite (`test/*.test.mjs`)
6. `npm run eval` — 71-case deterministic Tier-0 classifier regression gate (`0%` false-deny bar)
7. `npm run bench` — in-process classifier delta (`< 1 ms p95`) and hook overhead (`< 75 ms` median)
