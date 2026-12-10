# Changelog

## 0.7.1 (2026-12-10)

- **Exact-decision `<450`-token drift-checked handoffs**: fixed decision truncation, 3-character
  tail clipping, Turn-1 duplicate handoff injection, chained wrapper nesting, and `Stop` hook
  auto-capture so required decisions survive verbatim across sessions and across harnesses
  (Claude Code ↔ Codex ↔ Antigravity ↔ Gemini CLI). Verified **−61.7% real billed USD** and
  **−84.8% Step-2 tokens** on bloated Claude → Claude resume, and **FAIL → PASS** on Claude → Codex.
- **Shell Squeeze v2 (`PostToolUse`)**: expands deterministic shell compression to cover `git diff`
  (preserving 100% of source-code hunks verbatim while collapsing only lockfiles, minified bundles,
  generated files, and snapshots), `git status`, `git log`, modern test/build/lint runners (`uv`,
  `poetry`, `cargo nextest`, `eslint`, `biome`, `ruff`, `mypy`, `pyright`, `clippy`, `turbo`, `nx`),
  container/service logs (`docker logs`, `kubectl logs`, `journalctl`), and PowerShell recursive
  search/list commands, while preserving hard errors and exact `file:line` pointers.
- **Index-First MCP Projection**: upgrades large MCP JSON/text trimming with one-pass $O(n)$
  multi-term prompt-overlap ranking, 2+1 schema/tail exemplars, error/3σ-outlier/rare-key promotion,
  and a complete 1-line ID/title index for omitted rows with full searchable copies saved under
  `.snout/squeeze/` (cutting noisy 30-issue payloads by >80% with zero proxy and zero cache breaks).
- **Lean, 100%-local stack & git hygiene**: pruned 11 low-ROI/unused modules (`coach`, `map`,
  `system-one`, `embed`/`semantic`, `lessons`, `miniswe`, `audit/ci`, `audit/yaml`, `prefs`,
  `file-history`), refreshed `snout ui` workbench with same-origin embedded brand marks, cleaned
  `docs/configuration.md` and `docs/privacy.md`, and added automatic local `.git/info/exclude`
  registration for `.snout/` so `git status` stays spotless without modifying `.gitignore`.

## 0.7.0 (2026-12-08)

- **Living Repo Profile & Stop auto-distillation**: `snout profile show|refresh|pin|clear` maintains
  an evidence-backed, ≤300-token project profile (Node/Python/Rust/Go manifests, verified passing
  test/build commands, pinned gotchas, and SHA-256 drift markers across up to 6 key entrypoints).
  Session `Stop` hooks across Claude Code, Codex, Gemini CLI, and Antigravity automatically refresh
  verified commands and propose one deduplicated recovery lesson while adding zero tokens on
  greetings (`"hi"`).
- **BYOI Task-Tier Router v2 & outcome calibration**: `snout route` classifies bounded lookups
  (`fast`), coding/handoffs (`balanced`), and architecture/deep-debug/multi-file refactors (`deep`),
  emits cost-tier and savings notes, records compact scrubbed pass/fail receipts to
  `.snout/route-outcomes.jsonl` on live `snout send` runs (never storing prompts or child output),
  and auto-escalates `fast → balanced → deep` after repeated failures with automatic recovery after
  two consecutive passes. Adds `snout route --stats --json` and explicit opt-in
  `snout send codex --write` (`-s workspace-write`, never bypassing approvals).
- **Pluggable System-1 provider interface**: exports `SystemOneProvider`, `setSystemOneProvider`,
  `getSystemOneProvider`, and fail-open wrappers (`applySystemOneGate`, `applySystemOneRerank`,
  `applySystemOneRoute`). Default `localSystemOneProvider` makes zero network calls, enforces
  `confidence >= 0.85`, never denies, and preserves the hard source-code guard (`0.0%` false
  denies). See `docs/system-one.md`.
- **Shared Session Hub & 60-Second BYOI Setup UI (`snout ui`)**: upgraded the local loopback UI
  with 1-click Send & Switch AI (dry-run preview + native `<dialog>` confirmation), visual Fast /
  Balanced / Deep model-tier picker, Living Repo Profile editor, live Shared Sessions rail with
  inline SVG provider marks, multi-agent relay thread, light/dark theme toggle, and a 3-step BYOI
  setup wizard (`GET /api/sessions`, `GET /api/onboarding`, `POST /api/onboarding/connect`,
  `POST /api/beta/invite`). Zero external CDN assets and zero HTML-mutation sinks.

## 0.6.1 (2026-12-07)

- **Lower static per-turn overhead**: trimmed shipped Claude slash commands to the three core
  commands (`mode`, `report`, `audit`), shortened MCP tool schemas and server instructions, and
  removed redundant read/handoff MCP tools from hooked Claude Code and Codex activation profiles
  while keeping full read tools for Desktop and IDE clients.
- **Focused CLI help**: narrowed default `snout --help` to the core workflow commands and moved
  diagnostic and advanced commands under `snout help --all` with full backward compatibility.
- **Zero-noise enforce startup**: `SessionStart` in `enforce` mode now adds zero extraneous context
  on a clean project while preserving heartbeats, observe-mode hints, and explicit user preferences.
- **1-call cited search excerpts**: `snout_doc_search` and `snout_code_search` now return bounded,
  secret-masked, line-numbered excerpts (`path:start-end`) so agents can answer or edit without an
  extra file-read round-trip.

## 0.6.0 (2026-12-06)

- **Multi-harness `snout init` auto-detect**: running `snout init` (or `--all`, `--dry-run`, `--json`)
  detects installed workspaces and CLIs (`claude`, `codex`, `antigravity`/`agy`, `gemini`, `cursor`,
  `vscode`) and configures hooks, MCP, and skills safely without touching unrelated entries. Adds
  explicit opt-in Claude Desktop MCP registration (`snout init desktop` / `--desktop`, with
  `--remove` and `SNOUT_CLAUDE_DESKTOP_CONFIG` override).
- **Local task router & one-command handoffs**: `snout route "<task>"` (and read-only `snout_route`
  MCP tool) classifies task shape locally (`fast`, `balanced`, `deep`) and recommends a harness and
  configured model profile. `snout handoff to <agent>` renders a bounded ~450-token resume prompt
  with live SHA-256 file-drift warnings (`--print`, `--copy`, `--json`).
- **One-terminal multi-agent relay (`snout send`)**: `snout send <claude|codex|agy|gemini|auto> "<task>"`
  automatically attaches the latest drift-checked handoff packet, routes `auto` to a runnable CLI
  with explicit model profiles, parses Windows npm `.cmd` shims safely without `cmd.exe`, preserves
  native tool permissions, and refreshes the handoff on clean exit (`--dry-run`, `--no-handoff`, `--json`).
- **Local 4-tab Control Plane (`snout ui`)**: zero-dependency loopback web UI (`127.0.0.1`) with
  strict `Host`/`Origin`/`X-Snout-Token`/CSP hardening and four views — Overview & Spend, Handoffs &
  Route, Memory & Skills review inbox, and Context Audit with safe archive/restore.
- **Upgraded read-only `snout audit context --json` & MCP headers**: adds Antigravity and Gemini
  inventory, cross-harness duplicate detection (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`),
  a 0–100 health score with projected 100-session savings, concise MCP summary headers, and stricter
  symlink containment and secret/binary refusal even under `alwaysAllow`.
- **Leaner shipped skills & strict CI claims check**: trimmed shipped skill/command markdown,
  embedded the memory skill directly in the bundle, and enforced `npm run check:claims` in CI.

## 0.5.0 (2026-12-04)

- First-class **Antigravity** continuity (`snout init antigravity` / `snout init agy`): installs the
  `snout` hook group in `.agents/hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`,
  `PostToolUse`, `Stop`) and the shared `.agents/skills/snout-memory/SKILL.md` skill without
  touching other hook groups. Isolates per-conversation state, deduplicates `PreInvocation`
  handoff injection across tool-loop calls, abstains cleanly on `PreToolUse` so Antigravity's
  native permission policy is preserved, and parses Antigravity `transcript.jsonl` recordings
  (including `<USER_REQUEST>` extraction, JSON-encoded tool arguments, exit-code pairing, and
  strict `realpathSync` / 16 MB bounds). Verified live on Antigravity CLI on Windows.
- Full six-hook **Gemini CLI** continuity (`snout init gemini`): wires `BeforeTool`, `AfterTool`,
  `SessionStart`, `BeforeAgent`, `AfterAgent`, and `PreCompress` in `.gemini/settings.json` plus
  `.gemini/skills/snout-memory/SKILL.md`, with atomic pre-compression checkpointing restored on the
  next prompt and a hardened JSON / JSONL (`$set`, `$rewindTo`, `$patch`) session parser.
- Four-way local cross-agent handoffs across **Claude Code, Codex, Antigravity, and Gemini CLI**
  in the same repository, carrying verbatim constraints, prior failures, and live SHA-256 drift
  warnings with zero cloud requirement.

## 0.4.0 (2026-12-03)

- Claude Code and Codex automatically save a reusable local handoff when substantive work stops or
  compacts. Repeated checkpoints update one packet per session. When you ask to resume, the first
  prompt can include the earlier decision and next step, with a warning if the referenced files
  changed. The agent checks the live files and looks up earlier work only for missing details.
- `snout docs` retrieves cited sections from project runbooks, specs and configuration. MCP clients
  can opt in to `snout_doc_search`. Search recognizes common plurals and prefers the narrower
  section when it covers the same terms.
- Snout's MCP tool descriptions are shorter. Benchmark reporting can now compare Codex with
  Snout hooks alone and prices each model request separately.

- Snout installs as a Codex plugin: `codex plugin marketplace add biffbuster/snout-context`, then
  `codex plugin add snout@snout-context`. It runs the same hooks as `snout init codex`, adds the
  memory skill, and starts Snout's MCP server from npm at the plugin's version. In a project that
  also has `snout init codex`, the plugin's hooks stand down, so Snout runs once. See
  [Codex integration](docs/integrations.md#codex-cli) for account and hook setup.

- After a compaction, the agent gets the session's exact facts back: the task as first asked, the
  latest request, your instructions as typed, the test command and how it last ended, files
  changed, open to-dos, an unresolved error and missing tools. In Claude Code and Codex, in either
  mode, about 500 tokens once per compaction. `snout compact note off` turns it off. Offline, on 54
  compactions in real Claude Code sessions (`bench/retention.mjs`), the context after compaction
  held 46% of the facts the session had established with Claude Code's summary alone and 68% with
  the note added.
- `snout compact on` (or `snout compact 250k`) sets where Claude Code and Codex compact in this
  project: `autoCompactWindow` in `.claude/settings.local.json`, set 33k above the point because
  Claude Code compacts about that far below its window, and `model_auto_compact_token_limit` in
  `.codex/config.toml` where Snout's Codex hooks are. On their 1M-context models Claude Code
  compacts at about 967K tokens otherwise. Off by default; `snout compact off` removes only what
  Snout wrote, and a value you set is never replaced.
- Fixed: commands Claude Code ran through its PowerShell tool (Windows) now count for the test
  command, errors and missing tools in a session's record, so the left-off note has them too.

## 0.3.7 (2026-11-18)

Not measured on agents. Nothing below is covered by [docs/claims.md](docs/claims.md).

- Fixed: the left-off note after a session that was cut off. Snout writes a session's record when
  the session stops, and a session cut off before that (Esc, a crash, a closed terminal, a hook that
  ended it) had no record, so the next session got no note, or one about older work. A new session's
  first prompt now records the session before it from its transcript, for Claude Code and Codex.
  On a machine with about 900 Codex sessions this took about 0.2 s, once per session.
- Fixed: files a session changed through the shell (a script, `sed`, a patch) count as its changes.
  Snout counted only files changed with the agent's edit tools, so the note could say there was
  nothing to pick up. A file counts when it has uncommitted changes and was last written while the
  session ran; Snout's own files don't. A file you edit yourself in that time counts too.
- A file printed or searched after `cd dir &&` is no longer taken for a command that failed.
- The library reads mini-swe-agent trajectories into the same session facts
  (`minisweSessionFacts`).

## 0.3.6 (2026-11-16)

Not measured on agents. Nothing below is covered by [docs/claims.md](docs/claims.md).

- `snout spend` says what the reads Snout saw added to context, against all the input the agents
  sent, and why the two differ: every request sends the conversation so far again, while a read
  counts once. A share of spend under 1% kept out no longer reads as Snout doing almost nothing
  without saying why. It also says a token kept out is not sent again on later requests, so the
  saving is larger than counted once; Snout doesn't estimate by how much.
- The memory skill tells the agent to skip memory when Snout's memory tools are missing or say
  memory is off. In the 0.3.5 handoff benchmark, Codex with memory off read the skill in every
  session, where it was told to search records it had no tool for. Those sessions used more tokens
  than plain Codex (median 167,000 against 111,000); the skill may not be the only cause.
- The dashboard tour shows the Snout mark instead of a 1.4 MB animation, so the npm package is
  about 1.4 MB smaller. The dashboard page now allows only inline images.

## 0.3.5 (2026-11-14)

Nothing below is covered by [docs/claims.md](docs/claims.md).

- Fixed: files you keep in `.snout/` by hand, such as `.snout/notes/` or a progress file, are read
  like any other file. Enforce used to trim them to 60 lines, because everything in `.snout/` counted
  as generated. Snout's own files there (its JSON and JSONL records, session records, saved output
  and archived files) are still kept out.
- Snout suggests an instruction you gave as a note only when it holds past the task at hand: what an
  agent should ask you before doing, how you want answers, or a scope you gave ("before every
  commit"). It used to propose nearly every instruction, so steps of one task ("run this and report
  back") piled up for review. On 285 instructions from one person's real sessions, labeled by hand:
  258 steps of one task were proposed before, none now, with 11 of 12 lasting ones still suggested.
  The rule was written with those 285 in view. Proposals made by the old rule that are steps of one
  task are archived at the next session start.
- `snout memory review` lists these suggestions after any lessons. `approve <id>` keeps one as a
  note, and `reject <id>` turns it down so it isn't suggested again. `snout memory` counts them as
  suggested from what you said; it used to call them written by an agent.
- `snout memory list --all` says how many it didn't list past the first 40.
- Fixed: the left-off note no longer repeats where the last session was told to stop. It quoted
  the whole request, so "Stop after the first callback" reached the next session, which stopped
  there too instead of doing the follow-up. The note now leaves out such limits ("stop after...",
  "leave the rest for tomorrow", "and stop there") and says it did. The session's record keeps the
  request whole, labels the limit as that session's, and no longer lists it as a standing
  instruction. Limits on an action, such as "don't push yet", stay in the note.
- Fixed: the left-off note shortened a long request, to-do or last message at a fixed character, so
  a word could be cut in half ("as …ed"). It now cuts between words.

## 0.3.4 (2026-11-12)

Only the left-off note was measured on agents, with Claude Code, before this release
([memory](docs/memory.md#what-has-been-measured)). Nothing below is covered by
[docs/claims.md](docs/claims.md).

- Where the last session left off, on by default (`memoryLeftOff`; `snout memory leftoff off` turns it
  off): a new session's first prompt gets it, without the rest of the automatic notes, only when that
  work is still unfinished here and the prompt asks to continue it or names its files. Measured with
  Claude Code on 8 handoffs and 4 controls (docs/memory.md, "What has been measured").
- Memory reaches the agent in observe mode too: the session-start line and the left-off note. The mode
  decides trimming only. Automatic notes (`memoryNotes`) still show in enforce only.
- Fixed: a command whose output Claude Code saved to a file (it shows the agent a 2 KB preview past
  its own limit) no longer counts as reading the files it printed. Before, `cat` of a large file
  inside such a command blocked the next read of that file as a repeat the agent already had.
- History search ranks and answers in two separate steps. Every commit, PR and CI run visible at the
  search's date is ranked, by words weighted by rarity, by meaning when the optional local model is on,
  and by files the agent names. Then each of the first few needs evidence to be shown: a sha, PR,
  version or path the question gives, a close meaning, or enough of the question's rarer words. A
  question nothing answers gets "nothing in memory matches" more often than before, but one on the
  project's own topic with a false premise can still get related commits that don't answer it.
- A history line says how it was found: "(named)" when the question gave its sha, PR, version or path,
  "(related, may not answer)" when it matched on words or meaning. A bare two-part number such as
  "YAML 1.2" no longer counts as a version.
- `snout_memory_search` takes `files` (and `snout memory search` takes `--files`): files the agent is
  working on. They rank history records; they never make one count as an answer.
- With `memorySemantic` on, an import embeds the imported history, and a search embeds at most 256
  records still missing.
- The session-start line names the imported history by counts (commits, PRs, failed CI runs) once it
  holds 20 records or more, and says a search helps when a task fixes something that used to work.
  The line names the search tool without its server prefix, which differs between the plugin and
  `snout init`; it used to give the `snout init` name to plugin installs too.
- The memory skill says the project's history is searchable and when it helps: a fix for something
  that used to work, or for code that changed recently.
- `memoryRecent` (experiment, off by default): under the session-start line, an index of the newest
  other sessions here, three at most and 150 tokens in all, each with a short id that
  `snout_memory_fetch` opens, its date, agent and what it did, and "unfinished here" only when the
  project's state says so. Same in Claude Code and Codex. Automatic notes on prompts stay off.
- The left-off note keeps the whole ask up to 1,000 characters. It was cut at 200, and in the
  continuity check the user's decision sat 400 to 800 characters in, so 4 of 8 notes left it out. A
  request that repeats the ask is no longer shown a second time, notes or docs the session changed are
  named, and a note that had to cut something says where the rest is. It stays within the prompt's
  memory budget. A `continue` inside quoted code no longer reads as asking to continue.
- A session's record keeps a request that contains a long run of one character, such as
  "30.000000000000004" or a "------" divider. Any run of six used to mark the whole message as
  keys held down, so the record lost the task and any decision in it. Runs now count only when they
  make up a third of the message or more.
- A search that names a commit by seven all-digit characters finds that commit. One sha prefix in
  about 27 is all digits, and such a question used to answer nothing.

## 0.3.3 (2026-11-09)

Not measured yet. Nothing below is covered by [docs/claims.md](docs/claims.md).

- `snout import`: reads the project's history into memory. That means six months of commits, PRs
  with their reviews and failed or timed-out CI runs (through your `gh` login, read only), and
  earlier Claude Code and Codex sessions in the folder. Each record is dated and links to its
  source. A CI run shows the commit, PR and session behind it, and the last changes to its
  workflow file. `snout memory search "<words>" [--as-of <date>]` and `snout memory fetch <id>`
  give the same results agents get. A PR number or a sha works as a search on its own.
  Credentials are replaced before saving. A session start imports git and past sessions in the
  background, the first time in a project and then at most once a day. It reads GitHub only after
  `snout import github on`; until then, a repository with a GitHub remote gets one line, once,
  pointing to `snout import`. The local index is rebuilt once from the saved records on the first
  read after the update. A commit that a rebase or amend took off every branch leaves memory on the
  next import, and stashed work is never imported.

- Removed: Snout Cloud. The server (`cloud/`), `snout login`, `snout sync` and `snout logout`,
  the sync after each turn, and the dashboard's Cloud preview and hosted pages are gone. Nothing in
  Snout sends data anywhere now. Credentials saved by an earlier `snout login` are no longer read;
  delete `cloud.json` in Snout's config folder to remove them.
- CI logs: `gh run view --log` and `--log-failed` output is squeezed. Each step's job and name are
  shown once and timestamps are dropped; failing tests keep their error, location and stack, and
  each step keeps its summary and last lines. On a real failed run of this repo, the part around
  the failures went from 29 KB to 3.4 KB with all three failures intact. A TAP `not ok` line now
  counts as a problem in any squeezed test output.
- Fixed: output over Claude Code's own limit (30,000 characters by default) is left alone. Claude
  Code saves it to a file and gives the hook only its first 30,000 characters, so a squeeze
  described part of a 375 KB CI log as the whole log, and its saved copy held only that part.
- Fixed: a command that ran a tree-wide search and also printed a file (`grep -rn … ; cat file`)
  had its whole output grouped as search results, which dropped the file's blank lines and
  counted its tail "by directory". Output that isn't all search results is now left whole.
- Removed: the optional reranker (`snout memory reranker`, `memoryRerank`). It did not pass its
  recall test, so search and `snout recall` keep their own ranking.
- Snout in Claude Code: the plugin switches to a Snout Pink theme once (light and dark) and draws an
  animated pixel Snout above the prompt until the first message of each session, with the status
  line beside it. `/snout` opens Snout in a pane. `/snout off` and `/snout pink off` turn the
  character and the theme off (the earlier theme comes back), and both switches are in `/config`.
  The art source is `art/snout.frames.txt`; `python art/build-sprite.py` rebuilds `hooks/sprite.ts`.

- Lessons you review ([docs/memory-lessons.md](docs/memory-lessons.md)). An agent proposes a
  one-line lesson with `snout_memory_propose`, only after a test passed or when you gave a decision
  or made a correction (your words quoted). Each lesson keeps its source session, evidence, date,
  project and where it applies. At the session's Stop, Snout checks the session's record for that
  evidence. `snout memory review` lists proposals, and `approve`, `reject`, `edit` and `replace`
  decide them. Nothing else approves one. A search shows up to three approved lessons first, cited,
  and leaves out proposed, rejected, replaced, stale, weak and other projects' lessons;
  `snout_memory_fetch` opens a lesson's evidence. Lessons are never added to a prompt on their own.
  The opt-in lesson step (`snout memory lessons on`) now saves proposals too.
- A short memory skill, `snout-memory`, says when to search memory and when to skip it. It ships
  in the plugin, and `snout init codex` writes it to `.agents/skills/`. `snout memory promote <id>
  --name <skill>` turns approved lessons into a project skill: it prints a preview and writes only
  when run again with that preview's code.
- Repeat reads cover shell ranges and images. Lines printed with `sed -n '40,80p'`, `head -n 40` or
  PowerShell's `Get-Content -TotalCount` (and `| Select-Object -Skip -First`) count as in context.
  Printing or reading them again while the file is unchanged gets "unchanged since turn N" and a
  pointer to the earlier copy. This includes a Read of lines a shell printed, which Claude Code's
  own repeat check doesn't know about. An image read again is answered the same way.
  `bench/resend.mjs` measures, from this machine's session logs, which context gets re-sent most.
- Stricter writes to memory. An agent's `snout_memory_save` is kept only when you asked it to
  remember something; anything else goes through a lesson for you to review. Nothing is saved that
  `CLAUDE.md` or `AGENTS.md` already says, or that nearly repeats a note or lesson on record (a
  rejected lesson included). Proposals nobody reviewed in 30 days, and rule-saved notes unused for
  90, are archived at session start (`snout memory restore <id>` brings one back). Your own notes
  and approved lessons never decay. `snout memory list` and a fetch say what verified each note.
- With automatic notes on (`snout memory notes on`, still off by default), a prompt also gets the
  approved lessons that fit it on strong evidence, three notes at most, and the session-start line
  names approved lessons by where they apply. The same in Claude Code and Codex.
- Search: among several test commands (a project in several languages), the one sharing the
  question's words comes first, and "retried", "applied" and the like now match "retry" and
  "apply". The local index rebuilds once for the new word forms.
- How memory works now ([docs/memory.md](docs/memory.md)). Each session leaves a record. A new
  session, in enforce mode, gets one line saying earlier sessions are on record and how to search
  them (`memoryHint`). When the newest work is still unfinished here, that line also gives the
  session's id. The agent searches and opens records with `snout_memory_search` and
  `snout_memory_fetch`. Automatic notes on prompts are off (`snout memory notes on` turns them on), so
  the bullets below about notes shown on a prompt apply only with them on.
- A fetched session record now shows the to-dos it left open, and a failure it got past before a
  test run passed. A search leaves out the calling session's own record.
- Snout's MCP server logs each memory search and fetch in `.snout/recall.jsonl`. `snout memory` and
  the dashboard show how many session-start lines, searches and opened records there were, and how
  many agent-written notes are waiting for you. The dashboard's memory tiles and workflow nodes now
  show these in place of recalls and repo briefs.

- A new session no longer starts with a block of saved notes. A note is shown on the prompt it fits,
  once per session, with where it came from ("seen in a passing test run; claude, 2026-10-23"), and
  only if it is verified: a rule saw the evidence (a passing test run, a command-not-found), or you
  wrote or accepted it. A test command fits a task that involves tests; a missing tool fits a task
  that names it or whose test scripts call it; any other note fits a prompt that shares two of its
  words. Where the last session left off is shown on a new session's first prompt only when that
  prompt continues the work. The repo brief at session start is gone; `snout memory brief` still
  prints it. Agent-written lessons are never shown this way.
- Earlier sessions' summaries are no longer added to prompts or issue reads on their own: they are a
  record of what a session did, not verified facts. `snout recall "<request>"` and the
  `snout_memory_search` MCP tool find them on request, labeled as a record. The local memory model is
  no longer run on each prompt.
- Notes: an instruction tied to the task at hand ("don't push yet", "as part of this step") is never saved,
  and any other is kept only once a second session repeats it; instructions saved earlier are
  cleaned up the same way at the next session start. `go test` runs count as test runs, and cmd.exe
  and PowerShell "not recognized" errors as missing tools. A test command is saved in the form the
  next task can use: the runner, its flags and environment stay, and the tests one task picked
  (`-run TestX`, `-k name`, file and package paths) become `<tests>` or `<packages>`. A project's
  own test script counts as a test run when it prints a runner's results (`node scripts/test.mjs`,
  `./run-tests.sh`, `make test`, `manage.py test`).
- Lessons (opt-in, `snout memory lessons on`): when a session got past a failure (a command failed,
  then the tests passed), the agent is asked once, as it finishes, for a one-line lesson: the exact
  command, file or setting and why. It is kept as a private note, and your next session in Claude
  Code or Codex can see it in `snout memory list`; it is not shown to sessions as a verified note. Sessions
  with no failure are asked nothing. Off by default and not on the roadmap.
- Where the last session left off: a new session that continues the work gets what the last working session was
  asked, its changes not committed yet, the to-dos it hadn't finished, a failing test and an error
  it left unresolved, so the agent doesn't reread the diff to find its place. Only when that work is
  unfinished (uncommitted changes here, or open to-dos, a failing test or an error on the same
  branch) and under a week old. Works across agents: Codex picks up where Claude Code stopped, and
  the reverse.
- When the agent reads an issue through an MCP tool, with `snout map on`, Snout adds the files the
  repo map ranks for it (Claude Code). The whole issue is ranked, up to 50,000 characters.
- Repo map: a file the request names by path (`src/cart.ts`, `pkg/db/query.py:41`) ranks first.
  Names that appear only in pasted program output (log lines, version banners, `text` or console
  blocks) count a quarter and no longer fire the map on their own; tracebacks still count in full.
- An MCP result that reaches the hook as one string, as GitHub's server's do, is now trimmed and
  gets issue hints like any other; before, it passed through untouched.

## 0.3.2 (2026-10-25)

Agent cost is not measured on 0.3.2 yet. [docs/claims.md](docs/claims.md) has the offline recall
numbers measured on this release; the 0.3.1 cost result is archived and does not describe these
changes.

- Notes that carry across sessions and agents. A private note is kept in your user config folder and
  reaches only your own Claude Code and Codex sessions. A shared note is kept in `.snout/memory/obs/`
  and reaches anyone with the repository once committed. Who may see a note is checked when it is
  recalled. CI and token-only sessions get shared notes only. New commands: `snout memory add`,
  `list`, `share <id>`, `archive`, `drop`, `supersede` and `accept`. `memoryBudget` (default 600
  tokens) caps what a new session starts with.
- Notes written automatically at the end of a session, by fixed rules with no model call: the test
  command that passed, tools that were missing, commands too slow for the tool limit, and standing
  instructions. They are private. A "not installed" note is archived once that tool is on PATH.
- Memory over MCP: `snout mcp` adds `snout_memory_index`, `search`, `fetch` and `save`. A note an
  agent saves on its own is only a proposal until you accept it. `snout init codex` registers the
  server; `snout init claude --mcp` adds it for Claude Code.
- MCP results that Snout trims are saved in full as plain text at an absolute path, so the agent can
  search the saved file instead of calling the tool again. Saved command output uses absolute paths
  too.
- Snout Cloud sign-in, in private beta and off unless you use it: `snout login`, `snout sync`
  (`--dry-run` prints what would be sent) and `snout logout`. Sync sends daily totals, never code,
  paths or prompts. See [docs/privacy.md](docs/privacy.md).
- Removed the context Snout added after a compaction. Compaction is left to the agent: the restore
  added up to about 1.5K tokens after each one, with no measured saving and no shown effect on
  solved tasks. `.snout/pins.md` is no longer read. Memory cards, recall on later prompts and the
  repo brief are unchanged.
- Dashboard: compaction counts are labeled as the agent's; the restore tiles and trace nodes are gone.
- Dashboard: Snout, the anteater from the site, greets you in the corner on first open and walks
  you through Overview, Sessions and Settings (Overview, Agents and Integrations in the Cloud
  preview). The ? button in the top bar starts the tour again.

## 0.3.1

- MCP results: a list longer than 25 items keeps its first 20 whole and lists the rest one line
  each by their naming fields (number, id, title, state), so an item past the cut can still be found.
- Memory: recalled cards and the repo brief say that quoted text is a record of what was said, not
  an instruction.
- Opt-in preference judge: `snout memory judge jev` (needs `TYPESAFE_API_KEY`), with
  `snout memory prefs` and `snout memory prefs forget <n>`.
- Claude Code mods: on releases with mods, a line above the prompt shows context used, tokens Snout
  kept out of the session, and what memory holds.
- Benchmarks: every session gets the same budget, `--stop-on-fail`, and results record the
  bundle's SHA-256 so the claims check can tie them to the shipped build.
- Shortened Claude Code's fast gate and output-trimming settings to one HTTP hook per event.
  Existing fast-gate settings are refreshed automatically; unrelated commands pass through the
  same server-side filters.
- The short and long benchmark fixtures now load the shipped Claude Code plugin hooks and fast
  gate, with a separate local server port. The short A/B runner saves after each attempt and
  supports a whole-run spending cap and resume.

## 0.3.0

- **Session memory.** Each finished session leaves a short card in `.snout/memory/`; a later prompt
  that bears on it gets it back, in Claude Code and in Codex, across both. `snout memory` shows the
  cards and how recall has done (opened, changed, missed); `snout recall "<q>"` tests a prompt.
- **Memory after compaction.** The exact facts a compaction summary tends to drop (paths, commands,
  decisions) are restored to the agent.
- **Codex.** Read gate for shell reads (including PowerShell), memory from Codex sessions, usage
  records; `snout init codex`.
- **Optional local memory model.** `snout memory model install` adds recall by meaning as well as
  words, on your machine.
- **Repo brief at session start.** What two or more earlier sessions found: the test command that
  works, missing tools, the files most work touches.
- **Fast hooks in Claude Code.** The gate talks to a small local server instead of starting Node on
  every call. The server starts with the session, stays up while a project uses it, comes back on its
  own if it stops, and follows plugin updates.
- **Context audit.** `snout audit context` counts what instructions, skills, plugin commands and
  AI-written docs cost per session, and which ones are never used.
- **Classification.** Sentence-case generator banners, migration snapshots, built docs and
  third-party notices are recognized; a generator marker inside a string (test data) no longer marks
  a hand-written file as generated.
- `snout map on` (opt-in): paths that declare or use the code a prompt names. `snout replay`: what
  Snout would have saved on past sessions, offline.
- `snout --version` and `snout -v`.
- Windows support for Claude Code and Codex, including the PowerShell gate.

## 0.2.2

The read gate, output trimming, repeat-read pointers, reports and the local dashboard.
