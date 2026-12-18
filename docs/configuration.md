# Configuration

Everything is optional. `.snout/config.json` is created only when you change something, and
stores only the keys you set, so upgrades can move the defaults under you.

```jsonc
{
  "mode": "observe",              // observe | advise | enforce
  "sizeCapBytes": 200000,
  "alwaysAllow": ["README.md", "CLAUDE.md", "AGENTS.md"],
  "alwaysDeny":  ["**/*.lock"],
  "redact":      ["**/.env", "**/.env.*", "**/*.pem", "**/id_rsa*", "..."],
  "redactExempt": ["**/.env.example", "**/.env.sample", "..."],
  "repeatReads": true,            // what the agent already has, unchanged, is not sent again
  "longDocs": true,               // long docs: opening + section map; long logs: the tail
  "output": "normal",             // "concise" adds one short output-style instruction (opt-in)
  "memory": true,                 // a record per session in .snout/memory; agents search it on demand
  "memoryHint": true,             // one line at session start saying earlier sessions and history are on record
  "memoryRecent": false,          // experiment: an index of the three newest sessions under that line
  "memoryLeftOff": true,          // where the last session left off, on a first prompt that continues it
  "memoryCompact": true,          // the session's exact facts, right after each compaction
  "compactAt": 300000,            // written by `snout compact on`: the compaction point Snout set (unset by default)
  "memoryNotes": false,           // true: add a saved note to the prompt it fits (opt-in)
  "memoryBudget": 600             // tokens of automatic notes per prompt, when memoryNotes is on
}
```

`repeatReads` (enforce mode, default on): what an agent already has is not sent again. A read
of lines it already read (or of a file it read whole), a `cat` of a file it already read, and an
MCP or command result identical to one it already received come back as a short pointer to the
copy in its context. Claude Code already skips exact repeats of a Read itself, so for Claude Code
Snout handles the cases it misses; for other agents it handles all of them. Each agent and
subagent is tracked separately, and any edit, size or mtime change, or compaction gets the full text.

`longDocs` (enforce mode, default on): a whole-file read of a long markdown doc, spec or changelog
(over ~8k tokens) returns its opening and a map of its sections with line numbers; a long log
returns its last lines and the line numbers of earlier errors. Any ranged read comes back as
asked, and instruction files (CLAUDE.md, AGENTS.md, README, anything under `.claude/` and
similar) are always read whole.

Shell Squeeze & Index-First MCP Trim (enforce mode, default on): noisy passing shell outputs
(`git diff`, `git status`, `git log`, `pytest`, `vitest`, `jest`, `cargo`, `go test`, linters,
builds, container logs, recursive searches) and large MCP JSON/text payloads (`>= 3.2 KB`) can be
shortened before reaching the model. Snout prioritizes source hunks, errors, file locations and
multi-term prompt matches. An index can identify omitted rows. Inspect saved results under
`.snout/squeeze/` with `Grep` or a bounded `Read`.

`memory` (default on; `snout memory on|off`, or `SNOUT_MEMORY=0|1`): at the end of each turn Snout
writes one record per session to `.snout/memory/<session>.json` from the session's own transcript,
with no model call. The record holds:

- the task as the user first stated it, and the latest request;
- how the session ended, in the agent's own last words;
- the files it changed, and its commits (`git commit`s it ran, with subject and files);
- the last test command and its result, and a failure it got past before a test run passed;
- an error left unresolved, its open to-dos, standing instructions the user gave, and the branch.

Agents read the records through `snout_memory_search` and `snout_memory_fetch` (`snout mcp`), which
leave out a claim that no longer holds and mark it as out of date. `snout memory` lists the records and how agents used them, `snout memory forget <session>`
drops one, and `snout recall "<request>" [--as-of <date>]` shows what a search for a request finds.
There is one file per record, so committing `.snout/memory/` shares it with a team without merge
conflicts: `snout memory share` changes a `.snout/` line in `.gitignore` to `.snout/*` plus
`!.snout/memory/`, and stages nothing. Records hold the start of your prompts, so read them before
you commit them. Whether memory lowers spend per task is not measured yet ([memory](memory.md)).

`snout import` reads the project's history from before Snout was installed: commits on every branch
from the last six months (subject, message, file names, never a diff), PRs with their reviews and
comments, and CI runs that failed or timed out, with the jobs and steps that did (both through
your own `gh` login, read only), plus earlier Claude Code and Codex sessions in this folder, which
become session records like the ones above. Each record keeps its date and a link to its source,
`snout_memory_search` finds it, and `snout memory search "<words>" --as-of <date>` leaves out
anything later. Text that looks like a credential is replaced before anything is saved. Commits,
PRs and runs are kept in Snout's config folder, never in the repository, at most 3,000 per project
with the oldest dropped first. A later run reads only what is new. A session start runs a quiet import of git and past sessions
in the background, the first time in a project and then at most once a day (`SNOUT_IMPORT=off`
turns it off). It calls `gh` only after `snout import github on` (config key `importGithub`, off by
default). On a repository with a GitHub remote, after that first import, you see one line, once,
saying `snout import` adds PRs and CI runs. The agent doesn't see it. Without `gh`, `snout import`
reads git and past sessions only. `snout import status` shows when it last ran.

`memoryHint` (default on; `SNOUT_MEMORY_HINT=0|1`): in either mode, when this project has records
of other sessions or an imported history of 20 records or more, a new session (not a resumed or
compacted one) starts with one line. It says how many session records there are, the latest one's
date and agent, how many commits, PRs and failed CI runs the history holds, and to search them with
`snout_memory_search` if the task may build on earlier work or fixes something that used to work.
When the newest session with changes
left them unfinished here (uncommitted changes, open to-dos, a failing test or an error on this
branch), the line gives that session's id so the agent can fetch it. Nothing from the records is in
it. It exists because the MCP
server's own guidance doesn't reach every model: Codex leaves server instructions out, and Claude
Code defers MCP tools behind ToolSearch, so in a live check neither agent searched a record it was
never told about (archived under `bench-archive-2026-12`).

`memoryRecent` (default off; `SNOUT_MEMORY_RECENT=0|1`): an experiment. Under the session-start line,
an index of the newest other sessions here: three at most, 150 tokens in all, each with a short id
`snout_memory_fetch` opens, its date, agent and what it did, and "unfinished here" only when the
project's state shows its work unfinished. Recency picks the entries, so they may be unrelated to the
task; the header says they are records. It is off until it is measured against the line alone
([memory](memory.md#how-agents-get-it)).

`memoryLeftOff` (default on since 0.3.4; `snout memory leftoff on|off`, or
`SNOUT_MEMORY_LEFTOFF=0|1`): in either mode, a new session's first prompt gets a note on where the last working
session stopped: what it was asked (up to 1,000 characters), its uncommitted changes, notes or docs it
changed, open to-dos, a failing test or an unresolved error, and its last words. It is added only when
that work is still unfinished here (within 7 days) and the prompt asks to continue it or names one of
its files; any other prompt gets nothing. The note stays within `memoryBudget`. `memoryNotes` shows
it too. Measured with Claude Code against the session-start line alone
([memory](memory.md#what-has-been-measured)).

`memoryCompact` (default on since 0.3.8; `snout compact note on|off`, or `SNOUT_MEMORY_COMPACT=0|1`):
in either mode, right after Claude Code or Codex compacts a session, the agent gets that session's
exact facts from its transcript: the task, the latest request, your instructions as typed, the test
command and its last result, files changed, open to-dos, an unresolved error and missing tools. About
500 tokens, once per compaction ([memory](memory.md#how-agents-get-it)).

`compactAt` (unset by default; `snout compact on|off|<size>`): the compaction point Snout wrote into
this project's agent settings: for Claude Code `autoCompactWindow`, set 33k above it because Claude
Code compacts about that far below its window, and for Codex `model_auto_compact_token_limit`. Snout keeps it here so it replaces and removes only its own value. Edit it with the
command, not by hand: the agents read their own files, not this key.

`memoryNotes` (default off; `snout memory notes on|off`, or `SNOUT_MEMORY_NOTES=0|1`): in enforce mode,
add the saved notes that fit a prompt to it, each with where it came from, once per session. It is off
because choosing a note for a prompt that didn't ask for one was not accurate enough on fresh test
sets (archived under `bench-archive-2026-12`).

Notes (since 0.3.2, not measured): short observations, such as a convention, a gotcha or the
test command, that agents find with `snout_memory_search`, in Claude Code and Codex alike. `snout memory add
"<note>" [--kind gotcha] [--shared]` saves one, `snout memory list [--all]` shows the notes you may
see, and `snout memory share <id>`, `archive`, `drop`, `supersede` and `accept` manage them. A note is
private (your user config folder, only your sessions) unless you share it into `.snout/memory/obs/`.
At the end of a session Snout also writes private notes by fixed rules: the test command that passed,
missing tools (archived once the tool is on PATH), and commands too slow for the tool limit. An
instruction you gave that holds past the task (what to ask you first, how you want answers, a scope
such as "before every commit") is a suggestion until you approve it in `snout memory review`; a step
of one task is never saved. One worded only with "always" or "never" is kept once a second session
repeats it. An agent's `snout_memory_save` is kept only when you asked it to remember something; it
saves nothing on its own. A failed Python import is
not recorded as a missing tool unless the command runs that module. `memoryBudget` (default 600, at
most 4000) caps the tokens of automatic notes per prompt when `memoryNotes` is on; observe mode
records what it would add and adds nothing. See [privacy](privacy.md#notes-since-032).

History search (the commits, PRs and CI runs `snout import` reads) ranks every record you may see at
the search's date by lexical relevance (BM25 / rare terms weighted across that history) and by the
files the agent says it is working on (`files` in `snout_memory_search`, `--files a.ts,b.ts` on the
command line). Ranking is not answering: a record is shown only with evidence (a sha, PR number,
version, path, or strong lexical overlap). A file match alone never shows a record, and when nothing
meets the bar the search says so.

Classification runs locally without a cloud classifier or embedding download.

## Advanced commands

| Command | What it does |
| --- | --- |
| `snout handoff to <agent> --id <id>` | Preview an excerpt of a selected checkpoint with live drift warnings. Use `snout handoff load --id <id> --json` for the saved packet. |
| `snout profile [show\|refresh\|pin\|clear]` | Evidence-backed Living Repo Profile (verified test/build commands, layout, key files) |
| `snout route "<task>" [--stats]` | BYOI task-tier routing with local pass/fail outcome calibration |
| `snout send <agent> "<task>" [--write]` | Dispatch a task with the latest drift-checked handoff across installed harnesses |
| `snout ui` | Local workbench for setup, agent threads and context inspection |
| `snout spend [--all] [--days N]` | API-equivalent cost estimates by model from agent usage logs. Use `--all` for all local projects. |
| `snout apply` | Suggested changes from your own history, previewed, applied with `--yes`, undoable with `--undo` |
| `snout statusline` | A one-line counter for your terminal status bar |
| `snout doctor` | Checks that Snout is installed and its hooks are firing |
| `snout init <agent>` | Hook setup for Claude Code, Codex, Cursor, Gemini CLI, or Antigravity in this project |
| `snout mcp` | Local MCP server (`snout_read`, `snout_memory_*`, `snout_handoff_*`, `snout_code_search`, `snout_doc_search`) |
| `snout reset` | Clear this project's local records |
| `snout audit context [--days N] [--map] [--json] [--archive <paths>] [--restore [id]]` | Instruction files, skills, commands, subagents and AI-written docs for every agent: tokens each adds per session, last use, and flags for unused, duplicate, stale, and oversized files |
| `snout audit [--measure] [--days N]` | MCP servers your agents load, how often each was used, and unused servers still adding tool-list tokens |
| `snout output concise\|normal` | Opt-in concise output: one short instruction at session start to skip recaps and restated code. Off by default |

## User defaults and precedence

`~/.snout/config.json` (or `$SNOUT_HOME/config.json`) holds defaults every project inherits —
the same keys as the project file. Resolution, last wins, key by key: built-in defaults →
user file → project `.snout/config.json` → environment. A list key set in the project
replaces the user's list for that key rather than merging with it. `snout doctor` shows
which files exist and where the current mode comes from.

Commands write one key in one file and leave everything else as written: an environment
override is never persisted, and user defaults are never copied into a project.

## Suggested changes: `snout apply`

`snout apply` lists changes derived from your own ledger, each with the evidence, the exact
change and the expected effect. `snout apply <n>` previews one; nothing is written until
you run `snout apply <n> --yes`. Config tips accept `--user` to write to `~/.snout` instead.
`snout apply --undo` reverts the most recent change, and `snout apply` later shows what each
change measurably did (low-value tokens per session, before vs after).

## Environment variables

| Variable | Effect |
| --- | --- |
| `SNOUT_MODE` | Overrides `mode` for one session. |
| `SNOUT_DIR` | Where Snout keeps its records instead of the project's `.snout/` (for sandboxes and CI runs that must leave the project untouched). |
| `SNOUT_DISABLE` | Any value forces `observe`. The kill switch. |
| `SNOUT_DEBUG` | Diagnostics to stderr. |

## The three lists

They are evaluated in this order, and the order is the policy:

0. **`redactExempt`** — checked before everything. `.env.example` is committed on purpose,
   read constantly and holds nothing; treating it as a secret is pure friction.
1. **`redact`** — credential patterns. Highest authority. These files are never sent to any
   API and never silently allowed, in any mode. A `redact` match outranks `alwaysAllow`:
   you cannot allow-list your way into leaking a key.

   These name credential **file shapes**, not files that mention credentials. Two substring
   patterns (`secret` and `credential` anywhere in a path) used to be defaults and were
   wrong: they matched `src/secrets-manager.ts` and `docs/secret-handling.md`, ordinary
   source and docs you then got prompted about on every read — and because this rule ignores
   mode, there was no way to switch it off. A substring cannot tell a key from an essay
   about keys.
2. **`alwaysAllow`** — skips low-value rules, including the size cap. Credential and
   crafted-path checks still apply. `snout allow <path>` appends an entry and warns about
   recursive globs.
3. **`alwaysDeny`** — for things the built-in rules do not already cover. Adding something
   the rules handle is how two policies end up disagreeing, since the list runs first and
   overrides the rule's more nuanced verdict.

## Compaction

Compaction is the agent's own. Snout adds nothing to the context after one; Claude Code's or Codex's
summary carries the session on. What Snout keeps across sessions is memory: a record per session,
which a later session finds by searching ([memory](memory.md)).

## Ignore files

`.snoutignore` in the project root is read and appended to the deny list: one glob per line,
`#` starts a comment, 500 patterns maximum.

`.gitignore` is **not** read. An earlier version of this page said it was, which was false.
Implementing gitignore semantics properly — negation, directory-only suffixes, nested
files — is a project of its own, and approximating them would put a second, disagreeing
policy in front of the rules.

## Glob support, and its limits

`**`, `*`, `?` and `[abc]` classes, matched against a forward-slash path relative to the
project root. A bare directory name (`node_modules`) also matches everything beneath it.

This is **not** full gitignore syntax. Negation (`!pattern`), directory-only markers
(`build/`) and nested ignore files are not implemented. If you need exact behaviour, list
paths explicitly rather than relying on a clever pattern.

## Workbench conversations

Reopen `snout ui` from the same checkout to restore saved tabs, selected panes and
messages. Open a closed tab from Recent sessions or Context → Sessions. Each agent
continues using its own recorded conversation ID when the provider supports it.
Closing the browser during a turn stops that run. Wait for the response to finish
before quitting. Edit permission, attachments and unsent drafts reset.

For new workbench turns, Snout writes the sent message and visible reply blocks
as local JSON under `<configDir>/conversations/<checkout hash>/`. The default base
is `%APPDATA%/snout` on Windows or `$XDG_CONFIG_HOME/snout` (usually
`~/.config/snout`) elsewhere. `SNOUT_CONFIG_DIR` overrides it. These files are
unencrypted. Snout masks recognized credentials and local paths, but other
sensitive text may remain. Keep the configuration directory private and outside
your checkout. The UI reports a save failure if the store is unavailable or a
turn exceeds 16 MiB of serialized history. Individual CLI events have a one
million character limit.

The display history is separate from handoff packets, memory and provider
transcripts. Reopening a chat does not submit it to a model. Older turns may
only have checkpoint excerpts. Moving a checkout or changing the configuration
directory separates it from the previous display history.

## Turning it off

```text
/snout:mode observe            # stop blocking, keep reporting
export SNOUT_DISABLE=1         # force observe for a session
claude plugin uninstall snout@snout-context
```

Uninstalling leaves project records in `.snout/`. Private workbench messages and tab layouts remain under `<configDir>/conversations/`. Removing that folder clears workbench message history for all checkouts using that config directory. Provider transcripts are managed separately.
