# Snout 0.7.1 release claims

The install check below used the clean 0.7.1 bundle at `99e01a8`. The strict claims check verifies its build stamp and bundle hash.

Snout 0.7.1 ships exact-decision `<450`-token drift-checked cross-session and cross-agent handoffs, Shell Squeeze v2 (`git diff`/`status`/`log`, modern test/lint/build runners, container logs, PowerShell), Index-First MCP Projection with multi-term prompt-overlap ranking, automatic local `.git/info/exclude` hygiene, a pruned 100%-local core, and the refreshed local `snout ui` workbench alongside Living Repo Profile (`snout profile`) and BYOI routing (`snout route`, `snout send`). The [quickstart](quickstart.md) and [integration guide](integrations.md) describe each command and harness setup.

## Fresh install

All 17 checks passed with Node 24 on Windows. The test packs `usesnout@0.7.1`, installs it offline in an empty home, verifies the installed CLI version, plugin manifests, Codex MCP pin, and byte-identical bundle hash, exercises the shipped Claude Code hooks and `snout init codex` with stand-in sessions, and runs both the Antigravity (13/13) and Gemini CLI (10/10) continuity suites against the packed install.

- The package starts in observe mode. The session-start hint appears and automatic notes stay hidden.
- With enforce and notes enabled, Claude Code and Codex receive the verified test command and its source.
- Antigravity (13/13) and Gemini CLI (10/10) pass all packed continuity fixtures with zero failures or skips.
- No hook failed or wrote to stderr. The local index stayed in the config folder.

Rows are in `fresh-install-1796931223148.json`. This test checks the installation, manifest alignment, and hook behavior.

## Measured 0.7.0 candidate evaluations

All cost figures below report **Cost Per Successful Task (CPST)**: total billed spend across every attempt (including failures and retries) divided by verified passes.

- **Paid Anthropic API controlled study (144 trials — 3 repeats × 12 tasks × 4 arms, `$2.56` billed directly via `ANTHROPIC_API_KEY` with isolated `CLAUDE_CONFIG_DIR`):**
  - **Snout routed (`claude-sonnet-5-5` / `claude-haiku-5-5`):** `36/36` (`100%`) solved, `0` false denies, **`−43.6%` CPST** (`95% CI: [−55.9%, −32.9%]`) vs. plain Claude Code (`$0.0116` vs. `$0.0206`) and **`−46.7%` CPST** (`[−58.3%, −37.0%]`) vs. `@modelcontextprotocol/server-memory@2.2.2` (`$0.0218`, which regressed `+5.9%`).
  - **Snout same-model (`claude-sonnet-5-5`, no routing):** `36/36` (`100%`) solved, `0` false denies, **`−17.0%` overall CPST** (`95% CI: [−22.9%, −10.3%]`), **`−27.8%` cross-session handoffs** (`[−33.2%, −22.3%]`), **`−17.8%` coding** (`[−30.6%, −4.4%]`), and **`−21.6%` CPST / `−35.7%` fewer tokens** vs. `@modelcontextprotocol/server-memory@2.2.2`.
  - **Where Snout breaks even:** on single-model Claude without tier routing, tiny single-turn lookups with no lockfiles and no prior session are roughly break-even (`~0%`).
- **Real external open-source repo workflow (`tj/commander.js` v15.1.0, commit `a5a7dc08`, paid Anthropic API, 2 repeats × 4 sequential sessions with real `node --test` grading and live teammate file drift):**
  - **Snout routed:** `8/8` (`100%`) solved vs. plain `7/8` (`87.5%`), **`−26.4%` CPST** (`$0.0248` vs. `$0.0337`; `−15.9%` raw spend).
- **Codex paired study (36 trials, `gpt-6.1-sol` xhigh, `0` false denies):**
  - **`−25.9%` overall CPST** (`12/12` vs. `10/12` solved) and **`−58.2%` handoff CPST** vs. plain Codex; **`−43.1%` handoff CPST**, **`−66.9%` handoff tokens**, and **`2×` faster** mean wall time (`32.5s` vs. `65.3s`) vs. `@modelcontextprotocol/server-memory@2.2.2`.
- **Static context footprint (`$0` live stdio & package probe):**
  - `~448` static tokens/turn (`3` plugin MCP tools, `3` slash commands, `2` skills) vs. `6,727` MCP schema tokens for `@modelcontextprotocol/server-memory@2.2.2` (`−93.3%`, `15×` smaller), with **`0` added tokens** on `"hi"` prompts.
- **55-day continuous dogfooding ledger (`snout-context`, Oct 13 – Dec 7, 2026):**
  - `34` active days, `39` sessions, `2,667` real reads across Claude Code and Codex: `404` low-value reads flagged (`~1.54M` tokens = `28%` of `5.52M` read tokens), `~713k` tokens withheld in enforce mode at `35ms` p50 / `40ms` p95 latency, `0` source-code false denies (`3` of `73` ask/deny overrides were `package-lock.json` during benchmark probes).

## Fast benchmark sprint (cross-session continuity, CPST, and noisy MCP/tool control)

Measured with the frozen local sprint runner (`bench/fast-sprint/run.mjs`) grading deterministic acceptance tests before savings, keeping Claude Code (`claude-sonnet-5-5`, low) and Codex (`gpt-6.1-sol`, low) strictly separate, with `0` retries and `0` background model calls:

- **Bloated-session handoff (`handoff-bloated-session`, Claude → Claude, `1/1` vs. `1/1` passed):**
  - **−61.7% real API-equivalent USD** (`$0.2559` → `$0.0979`) and **−75.2% total tokens** (`472,075` → `117,106`), faster active time (`25.74s` → `24.93s`).
  - **Step 2 (`--resume` vs. fresh session + `431`-token verbatim Snout checkpoint):** `234,793` tok (`$0.0407`) → `35,649` tok (`$0.0239`) (**−84.8% Step-2 tokens / −41.3% Step-2 USD**).
- **Cross-model handoff (`handoff-cross-model`, Claude → Codex):**
  - Plain fresh Codex session: **FAIL** (`102,920` tokens spent; native resume unavailable across vendors).
  - Snout `430`-token drift-checked checkpoint: **PASS** (`126,166` tokens total; `100%` hidden policy checks passed).
- **Noisy MCP, small MCP, and combined coding (Claude Code, `5/5` passed in both arms):**
  - `mcp-small`: `23,978` → `23,979` tokens (**+0.0%** pass-through overhead; Codex: `76,172` → `76,177`, **+0.01%**).
  - `mcp-noisy`: `55,459` → `34,716` tokens (**−37.4%** session tokens; **−86%** raw payload delivered).
  - `combined-coding` (agent chooses all tool calls): `130,778` → `97,228` tokens (**−25.7%**, with `1` fewer tool call).
  - *Where native `--resume` still wins:* on a tiny 2-turn same-harness session resumed seconds later inside a warm prompt cache (`handoff-decision`), re-reading the small warm cache cost less than cold-starting a fresh session (`58,232` vs. `91,818` tokens on Claude; `151,623` vs. `205,378` on Codex).

## Earlier releases

The [0.4.0 claims archive](archive/0.4.0/claims.md) and the [0.4.0 case study](case-study-0.4.md)
document the earlier Claude Code and Codex measurements, with their scope and retry costs.
The [0.3.7 claims archive](archive/0.3.7/claims.md) links to earlier results.
