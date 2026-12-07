# Local repository profile

`snout profile show` detects root manifests without writing project state. `--json` returns the version 1 schema; the Markdown view stays within 300 estimated tokens. Stored facts live in `.snout/profile.json` (or the explicitly selected Snout directory).

```sh
snout profile show --json
snout profile refresh --json
snout profile pin "Keep schema migrations reversible."
snout profile pin "npm test"
snout profile clear --json
snout send codex "Implement the parser" --write --dry-run --json
```

Detection reads bounded root manifests and lockfile metadata. It never marks manifest scripts as verified commands. Stop hooks for Claude Code, Codex, Antigravity and Gemini CLI merge actual passing test/build/lint/typecheck results, changed source file hashes and attributable user constraints. A command pin is an explicit user assertion. Other pins become concise constraints. Refresh preserves verified facts and refreshes detected entrypoints; clear removes the stored profile.

The JSON schema carries `v`, `project`, optional `packageManager`, `toolchain`, `verifiedCommands`, `entrypoints`, `gotchas` and `updatedAt`. Commands carry their kind, verification time, zero exit code and optional source session. Storage caps commands at eight, entrypoints at six and gotchas at five (140 characters each). Rendering omits dates, reserves drift space and recomputes SHA-256 hashes against live files. Secret and binary files and escaping symlinks are refused; strings are scrubbed before storage and display. Atomic profile writes fail without overwriting the previous file if replacement remains locked.

Fresh coding tasks in enforce mode receive missing verified commands and constraints once, without a manual memory save. Resume handoffs can carry missing profile facts in either mode; existing memory switches and budgets still apply. Greetings add no profile context. The opt-in automatic notes flow retains its relevance checks. A recovery followed by passing tests can produce one private lesson proposal, backed by the session record, deduplicated across sessions and awaiting human review. This uses fixed rules and makes no model or network calls.

Library callers can import `detectRepoProfile`, `loadRepoProfile`, `saveRepoProfile`, `updateRepoProfileFromFacts`, `renderRepoProfile` and `clearRepoProfile` from the library bundle. Updates accept `SessionFacts`, optional `sourceSession`, and explicit user `pins`. `verifiedCommands` accepts actual process results with `command`, `kind` and `exitCode: 0`; extracted facts populate these automatically. Legacy facts with a passing test verdict remain supported. These APIs are suitable for a later editor; this slice adds no visual editor or MCP tools.

Routing now includes fast `lookup` tasks and deterministic `estimatedTierCost` guidance. Fast routes include a savings note; wide refactors and handoff drift checks use deep reasoning. Existing custom route providers remain valid. `snout send codex --write` adds `-s workspace-write` to `codex exec`; the default invocation keeps the CLI's default sandbox. The flag works before or after the quoted task and is rejected for other targets.
