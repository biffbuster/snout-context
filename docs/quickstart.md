# Quickstart

Snout lets you resume a coding task in a fresh session or another agent in the same project.
Start in the default observe mode. It records work locally and leaves output unchanged.

## Start in the Windows Workbench preview

If you have the local preview bundle, double-click **Snout Workbench.exe**, select the project folder and click **Open Snout**. You need Node.js and a signed-in supported agent CLI on the machine.

- Choose **New session** and an agent to start fresh.
- Choose **From a saved handoff…** to inspect a checkpoint and open a draft.
- Choose **Hand off** in a conversation to switch agents. Review the context, then choose **Prepare handoff** and **Send**.
- In the sidebar, select a local conversation. **Open draft** copies its reviewed brief into a separate chat. **Open linked chat** returns to the saved Workbench thread.
- **Resume original** prepares a read-only reply in an eligible provider conversation. Check the agent, project and message before choosing **Send**. Finish work in the other app first. Reopen the original after two quiet minutes if you see recent activity.
- After restarting Workbench, open the same project and select the saved chat. The latest handoff follows the thread when you switch agents. Each returning agent resumes its own provider session.

Snout reads recent local excerpts and uses installed CLIs to send messages. A desktop window may need to reload to display the provider's latest history. Older or unverified sessions remain available for a separate draft when Snout can find their transcripts. [See scope and validation](workbench-milestone.md).

## Connect one agent

For Claude Code, install the plugin.

```bash
claude plugin marketplace add biffbuster/snout-context
claude plugin install snout@snout-context
```

Restart Claude Code, or run `/reload-plugins`.

For Codex with the Snout CLI, run these commands in the project you want to resume.

```bash
npm install -g usesnout
snout init codex
```

Open Codex in the project, review and approve the Snout hooks in `/hooks`, then start a fresh
session. If you already use the Codex plugin, follow [its setup](integrations.md#codex-cli).

To switch between Codex and Antigravity, run `snout init agy` in the **same checkout**
and review `/hooks` in Antigravity. Each linked worktree has separate local records.

## Try your first recovery

1. Ask the agent for a small edit in a project with a test. Give it a decision to keep
   and one thing to leave open. For example, “Fix tax rounding. Keep prices in cents.
   Run the pricing test and leave refunds for later.”
2. Let the agent finish. Open a fresh session in the same project and say
   `continue`. You can also switch to another connected agent.
3. Check the goal, decision, changed files, last test result and next step. If a file
   changed since the checkpoint, inspect it before editing. Rerun the test on the current files.

In either terminal, run `snout handoff list`, then `snout handoff load --id <id>` to
read the selected checkpoint. Use `--json` for the full record. Preview a transfer with
`snout handoff to agy --id <id> --print` or replace `agy` with `codex`. Check the ID
in the preview before sharing it.

A checkpoint summarizes work. Each agent keeps its own chat history. To see both sides
of a new conversation together, start it in `snout ui` and switch agents in that thread.
Reopen Workbench from the same checkout to read it again.

Before the first hook runs, `snout doctor` may show `.snout MISSING`. Snout creates its
records when work starts. If the list is still empty after an edit, check the project
path in `snout doctor` and confirm hook approval in both agents.
To save a goal by hand, use `snout handoff export --objective "Check refunds"`.
Only include a test if you have its command, result and explicit pass or fail status.
A manual report records what you entered. Snout does not run that command.

## Setup details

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

In `snout doctor`, `decisions` counts file-read decisions. If it stays at 0 after several reads, see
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
