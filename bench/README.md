# Benchmarks & Verification Harnesses

This directory contains only the active verification harnesses, stand-in agent fixtures, and the current release's install receipt required by tests, CI, and [`docs/claims.md`](../docs/claims.md).

Historical benchmark runs, legacy corpus fixtures, and archived experiments from `0.3.x`–`0.7.0` are preserved in the git tag **`bench-archive-2026-12`** (`git show bench-archive-2026-12:bench/`).

## What Lives Here

| Path | Purpose |
|---|---|
| `fresh-install.mjs` | Offline packed-tarball install verification for Claude Code, Codex, Antigravity, and Gemini CLI |
| `ab-results/fresh-install-1797043008077.json` | Cited `0.7.1` fresh-install receipt verified by `npm run check:claims` |
| `ab.mjs`, `long.mjs`, `swe.mjs`, `swelong.mjs` | A/B and long-session benchmark harnesses (used by `.github/workflows/eval-smoke.yml` and harness tests) |
| `handoff-check.mjs`, `memseed.mjs`, `study-checks.mjs`, `test-verdict.mjs` | Handoff, memory seeding, validity, and verdict scoring helpers covered by unit tests |
| `fast-sprint/` | Frozen fast-sprint harness and regression cases covered by `test/fast-sprint.test.mjs` |
| `fake-claude.mjs`, `fake-codex.mjs`, `fake-mcp.mjs` | Zero-cost offline stand-in agents and MCP server for deterministic dry runs and E2E tests |
| `shipped-hooks.mjs`, `isolated-snout.mjs`, `codex-toolchain.mjs`, `snout-guard.cjs` | Isolated hook, toolchain, and workspace-guard helpers shared across harnesses |
| `report.mjs`, `stamp.mjs`, `stats.mjs`, `price-codex.mjs` | Result stamping, statistical summaries, API-equivalent pricing, and report generation |

## Local Verification Commands

```powershell
npm run check:bench         # Syntax-check every bench/*.mjs entry point
npm run check:claims        # Verify docs/claims.md cites tracked receipt files
node bench/fresh-install.mjs # Run the offline packed-tarball install check
```
