# Snout 0.6.1 release claims

The install check below used the clean 0.6.1 bundle at `2793d2d`. The strict claims check verifies its build stamp and bundle hash.

Snout 0.6.1 trims shipped slash-command and MCP schema overhead, focuses default `snout --help` on the core workflow (with `snout help --all` for advanced commands), keeps clean `enforce` startups silent, and returns bounded line-numbered excerpts from `snout_doc_search` and `snout_code_search`. The [quickstart](quickstart.md) and [integration guide](integrations.md) describe each command and harness setup.

## Fresh install

All 17 checks passed with Node 24 on Windows. The test packs `usesnout@0.6.1`, installs it offline in an empty home, verifies the installed CLI version, plugin manifests, and byte-identical bundle hash, exercises the shipped Claude Code hooks and `snout init codex` with stand-in sessions, and runs both the Antigravity (13/13) and Gemini CLI (10/10) continuity suites against the packed install.

- The package starts in observe mode. The session-start hint appears and automatic notes stay hidden.
- With enforce and notes enabled, Claude Code and Codex receive the verified test command and its source.
- Antigravity (13/13) and Gemini CLI (10/10) pass all packed continuity fixtures with zero failures or skips.
- No hook failed or wrote to stderr. The local index stayed in the config folder.

Rows are in `fresh-install-1796663010901.json`. This test checks the installation, manifest alignment, and hook behavior.

## Earlier releases

The [0.4.0 claims archive](archive/0.4.0/claims.md) and the [0.4.0 case study](case-study-0.4.md)
document the earlier Claude Code and Codex measurements, with their scope and retry costs.
The [0.3.7 claims archive](archive/0.3.7/claims.md) links to earlier results.
