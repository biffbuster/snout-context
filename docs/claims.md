# Snout 0.7.1 release claims

The install check below used the clean 0.7.1 bundle at `af2c07c`. The strict claims check verifies its build stamp and bundle hash.

Compact previews are excerpts. Use `snout handoff load --id <id> --json` for the saved packet and drift checks. A saved finding can include details omitted from the preview.

## What the earlier checks established

- **Django 11951.** In one Claude Code to Codex comparison with one attempt per arm, the patch produced with the handoff passed the grader. The baseline patch also passed.
- **Separate live 0.7.1 review.** The Claude Code Stop hook captured the review automatically. An exact-ID preview showed the verdict and key finding. A trailing verification code appeared only in the saved finding.

Offline fixtures cover ordinary `continue` after implementation and review. Neither earlier check exercised that path. These examples establish no typical change in speed, token use or cost. Snout reports usage in tokens and estimates API-equivalent cost by applying API prices to that usage. Actual charges depend on the account.

## Fresh install

All 26 checks passed with Node 24 on Windows. The test installed the packed `usesnout@0.7.1` offline in an empty home. It verified the CLI version, plugin manifests, Codex MCP pin and byte-identical CLI bundle, then exercised the shipped Claude Code hooks and `snout init codex` with stand-in sessions.

- The package starts in observe mode. The session-start hint appears and automatic notes stay hidden.
- With enforce and notes enabled, Claude Code and Codex receive the verified test command and its source.
- Antigravity (13/13) and Gemini CLI (10/10) pass all packed continuity fixtures with zero failures or skips.
- No hook failed or wrote to stderr. The local index stayed in the config folder.

The [install receipt](../bench/ab-results/fresh-install-1797043008077.json) includes 16 handoff tests. Claude Code and Codex fixtures both recovered the work and review excerpt on `continue`, kept exact-ID previews separate and flagged a changed file. Other packed tests cover recovery, compaction, Codex plugin coexistence, shell and MCP output, local Git exclusion, the harness library and the workbench.
