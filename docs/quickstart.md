# Quickstart

## Install

```bash
claude plugin marketplace add biffbuster/snout-context
claude plugin install snout@snout-context
```

Restart Claude Code, or run `/reload-plugins`.

Local capture needs no Snout account or API key. When Snout first creates `.snout/`, it adds
`.snout/` to the local `.git/info/exclude` if that file exists and is writable. Setup leaves
`.gitignore` unchanged. In linked worktrees or existing installations, run
`git check-ignore .snout/` and add a local exclusion if needed.

From a project with the Snout CLI installed, use `snout init --dry-run --json` to preview
detected harnesses and their config files. Run `snout init` to apply the plan. Claude Code
still needs the plugin for lifecycle hooks. Run `snout init desktop` explicitly to add
the project's MCP server to Claude Desktop. `SNOUT_CLAUDE_DESKTOP_CONFIG` overrides its
config path.

Use `snout --help` for core commands and `snout help --all` for the full reference.
Re-run `snout init` to apply the current project MCP profile after updating Snout.

## Check it is working

```text
snout doctor
```

`decisions` climbs as the agent reads files. If it stays at 0 after several reads, see
[troubleshooting.md](troubleshooting.md).

## See what it found

Run `snout ui` to send tasks, switch AI, set model tiers and edit the living Repo Profile alongside spend, handoffs, memory and context audits.
Use `snout ui --no-open` to print the loopback URL without launching a browser.

```text
/snout:report
```

Read a handful of files first — the report has nothing to say about a session that has not
read anything.

## Put the counter on screen

To show the counter in Claude Code, use `snout statusline` as the command for
`statusLine` in `~/.claude/settings.json`. If you already have a status line, add
the Snout counter to that command to keep both.

## Turn it on

The default mode, observe, records what Snout would trim and trims nothing. After your first session
Snout tells you what it would have kept out. When you trust the numbers:

```text
/snout:mode enforce    # trim low-value reads and results; your code still comes through whole
```

Snout installs its gate hook itself, in your project's `.claude/settings.local.json`; there is
nothing to edit. New sessions pick it up, a running one after `/reload-plugins`. By default,
gated calls go to Snout's local server on `127.0.0.1`, started with the session. If the server
is unavailable, the agent continues without gating. If you also installed the CLI,
`snout fast off` switches to command hooks, which start Node for each gated call.

`/snout:mode observe` removes the hook again. `snout doctor` tells you whether it is installed and
whether that matches your mode.

## Memory between sessions

Nothing to set up. Each session leaves a record in `.snout/memory/`. In either mode, a new session
starts with one line saying earlier sessions are on record. The agent searches and opens them with
Snout's two memory tools when its task may build on them. Ask a new session to pick up where the last
one left off and its first prompt also gets a short note on where that session stopped
(`snout memory leftoff off` turns it off). `snout memory` lists the records and shows
whether agents used them. Using Codex in the same project too? `snout init codex` gives it the same
memory, and each agent can search the other's records. More in [memory](memory.md).

Use `snout route "debug the intermittent test" --from claude` for a local profile
recommendation. After implementation and a read-only review in one session, try `continue`
in a fresh Claude Code or Codex session. When both checkpoints qualify, the work appears
with a review excerpt. To choose explicitly, use `snout handoff list` and
`snout handoff to codex --id <id> --print`. Inspect the saved packet and drift with
`snout handoff load --id <id> --json`.

Run `snout send codex "Continue the retry fix"` to dispatch the task with the latest checkpoint.
Use `auto` to route to an installed CLI, `--dry-run` to preview, or `--no-handoff` to send just the task.

Run `snout audit context --json` for the health score and estimated tokens per session.
The score uses instruction size, flagged waste and cross-harness overlap. The estimate
uses the largest single-harness session. Copies read by different harnesses contribute to
the overlap report without counting twice in one session.

## When it gets something wrong

```text
snout explain path/to/file      # why was this classified that way?
snout allow path/to/file        # exempt a file from low-value gating
```

An override is our false positive, and `/snout:report` lists them. If that list is long,
the classifier is not ready for `enforce` on your repository — that is what the list is
for.
