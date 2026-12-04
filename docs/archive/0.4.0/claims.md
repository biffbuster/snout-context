# Snout 0.4.0 release claims

The install check below used the clean 0.4.0 bundle at `a612d42`. The strict claims check verifies its build stamp and bundle hash.

## Fresh install

All 12 checks passed with Node 24 on Windows. The test packs the package, installs it offline in an empty home, and exercises the shipped Claude Code hooks and `snout init codex` with stand-in sessions.

- The package starts in observe mode. The session-start hint appears and automatic notes stay hidden.
- With enforce and notes enabled, both agents receive the verified test command and its source.
- No hook failed or wrote to stderr. The local index stayed in the config folder.

Rows are in `fresh-install-1796318956046.json`. This test checks the installation and hook behavior.

## Agent case study

The [0.4.0 case study](../../case-study-0.4.md) reports the 144 valid trials, the separate real-repo
replay, and the Codex retry costs. On the handoff fixtures both agents solved all tasks with
and without Snout. Estimated cost per solved handoff fell 31.2% on Claude Code and 38.5% on Codex.
These figures apply to the named task set and model configurations.

## Earlier releases

Earlier measurements are in the [0.3.7 archive](../0.3.7/claims.md). They describe the versions named there.
