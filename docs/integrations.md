# Using Snout with other agents

Snout's rules are the same for every agent. What differs is how much each agent's hooks let
it do.

| Agent | How Snout connects | What it can do | Status |
| --- | --- | --- | --- |
| Claude Code | Plugin hooks | Trims bulk reads, attaches an outline | Tested live |
| Gemini CLI | Six project hooks | Bounded reads, cross-agent handoffs and recovery after compression | Verified with local hook fixtures |
| Antigravity | Five project hooks | Bounded reads, session capture and cross-agent handoffs | Tested live on Windows (all five hooks and cross-agent handoff) |
| Codex CLI | `PreToolUse` / `PostToolUse` / `SessionStart` / `UserPromptSubmit` / `PreCompact` / `Stop` hooks | Denies ambiguous bulk prints; trims a single literal PowerShell generated/vendored read; session memory | Deny, 60-line trim and manual compaction tested live on Windows |
| Cursor | `beforeReadFile` / `beforeShellExecution` hooks | Denies bulk reads (Cursor hooks can't trim) | Tested against the documented hook format |
| Copilot, Windsurf, Cline, Zed and other MCP clients | MCP server | Offers `snout_read`, which returns bulk files as head plus outline | Tested with a scripted MCP session |

All of them record to `.snout/` in the project, so `snout report` works the same way.

## Install the CLI

```bash
npm install -g usesnout
```

`snout init` writes hook commands that point at the installed bundle, so a global install
keeps them valid. Every agent starts in observe mode; `snout mode enforce` turns the gate on.

## Gemini CLI

```bash
cd your-project
snout init gemini        # writes .gemini/settings.json
```

Trust the project in Gemini CLI and review the commands in `/hooks`. Re-running
setup replaces Snout's entries while preserving other hooks. It also installs
the workspace skill at `.gemini/skills/snout-memory/SKILL.md` and registers
Snout's MCP tools. `snout init gemini --remove` removes the integration and
keeps existing session records.

- `BeforeTool` and `AfterTool` apply the read gate and record tool use.
- `SessionStart` handles startup, resume and `/clear`. `BeforeAgent` gives a
  new session a short handoff when its first prompt continues the earlier work.
- `AfterAgent` saves a session card and checkpoints substantive work locally.
  `PreCompress` checkpoints before manual or automatic compression. The next
  prompt in the same session restores the saved facts once. Gemini exposes no
  post-compression hook among these six, so recovery waits for that prompt.

Claude Code, Codex and Gemini CLI can pick up one another's handoffs in the same
project. Snout carries forward the prior task, constraints and failed approaches
and checks the saved file hashes against the live checkout before presenting the
handoff. For example, after Gemini updates a retry policy, open Claude Code or
Codex in the project and ask “Pick up where the earlier session left off.” See
the [Gemini CLI hook reference](https://geminicli.com/docs/hooks/reference/).

## Antigravity

```bash
cd your-project
snout init antigravity  # snout init agy also works
```

Open the workspace in Antigravity and check `/hooks`. Setup writes the
`snout` group in `.agents/hooks.json` and the shared skill in
`.agents/skills/snout-memory/SKILL.md`. Re-running it preserves other hook
groups. `snout init agy --remove` preserves the skill while Codex uses it.

`SessionStart` loads memory discovery context. `PreInvocation` checks the
first user prompt for a handoff and skips repeated calls during the tool loop.
`PreToolUse` gates reads and shell commands. `PostToolUse` records reads
and successful edits. `Stop` saves the card and handoff locally from the
conversation transcript, without requesting another model turn.

A handoff can move between Antigravity, Claude Code, Codex and Gemini CLI in
the same project. Start a new conversation and ask to pick up where the
previous session left off. Snout checks the recorded file hashes against
the live workspace before showing the handoff.

For on-demand memory tools, configure `snout mcp <workspace>` in the
workspace `.agents/mcp_config.json` or the global
`~/.gemini/config/mcp_config.json`. Hook setup leaves MCP settings alone.
See the [hook reference](https://antigravity.google/docs/hooks) and
the [MCP configuration guide](https://antigravity.google/docs/cli/mcp/).

## Codex CLI

As a plugin, for every project:

```bash
codex plugin marketplace add biffbuster/snout-context
codex plugin add snout@snout-context
```

The plugin runs the same six hooks as `snout init codex` from its own copy of Snout, gives Codex the
memory skill, and starts Snout's MCP server with `npx usesnout@<plugin version>`, so the first
session needs Node and a network connection. (Codex fills in the plugin's folder in hook commands
but not in a plugin's MCP server command, so the server can't run from the plugin's copy.) Codex
skips the plugin's hooks until you approve them with `/hooks`. In a project that also has
`snout init codex`, the plugin's hooks do nothing and the project's run, and Codex starts the
project's MCP server in place of the plugin's, so Snout runs once either way. The plugin doesn't add
the `snout` command; use `npx usesnout` or install it with npm. Plugins with hooks can't be listed
in OpenAI's public plugin directory, so it installs from this repository.

Or per project:

```bash
cd your-project
snout init codex         # writes .codex/hooks.json
```

`snout init codex` installs PreToolUse, PostToolUse, SessionStart, UserPromptSubmit, PreCompact and Stop.
Stop writes the session's record from its transcript. Stop and PreCompact save a handoff when
the transcript contains substantive work. SessionStart adds one line when earlier
sessions are on record, and Snout's MCP server (`snout_memory_search` and `snout_memory_fetch`) lets
Codex search and open them ([memory](memory.md)). Re-running it
replaces Snout's own entries and keeps other tools' hooks. Codex loads project hooks only in a
trusted folder, and runs a new hook only after you approve it. Open Codex in the project once,
trust the folder, and approve the six Snout hooks with `/hooks`. Until then the hooks are skipped
without any error. A `codex exec --ephemeral` session has no transcript, so it leaves no record.

Codex reads files through shell commands, so Snout gates whole-file prints such as
`cat package-lock.json` and points the agent to a targeted search. On Windows, a single
literal `Get-Content -LiteralPath` of a generated or vendored file can instead be
rewritten to a 60-line read; a live Codex session received only those lines. Compound
commands and credentials remain on the deny path. Codex can't replace a command's output
after it runs (a replaced result is shown to the model as a failed script), so command
output is not trimmed in Codex. Codex can truncate output on its own, so use the agent's
reported usage rather than Snout's file-size estimate for savings.

## Cursor

```bash
cd your-project
snout init cursor        # writes .cursor/hooks.json
```

Cursor's read hook can allow or deny but not shorten a file, so a read Snout would trim in
Claude Code is denied here. Shell prints get a search hint the agent can act on.

## MCP clients

Add Snout as an MCP server. It runs `snout mcp` in the project directory.

VS Code (Copilot agent mode), `.vscode/mcp.json`:

```json
{ "servers": { "snout": { "command": "snout", "args": ["mcp"] } } }
```

Cursor, Windsurf, Cline and Claude Desktop use the `mcpServers` key:

```json
{ "mcpServers": { "snout": { "command": "snout", "args": ["mcp"] } } }
```

The server offers three tools. `snout_read` reads a file inside the project: source comes back
whole; generated, vendored, minified and build files come back as the first lines,
an outline and a search command. `snout_classify` says what kind of file a path is and what a
whole read would cost. `snout_audit_context` reports which agent instructions and skills
cost context and may need review. Agents pick tools by their description, so an MCP client uses
`snout_read` when it decides to, not on every read. Where the agent has read hooks, use them.

## The MCP servers your agent connects to

In Claude Code, every MCP server's results pass through Snout, whatever the server: an issue
tracker, a wiki, a browser, a database. Large results come back as their structure and first
items (the full result is saved under `.snout/squeeze/`), and a result identical to one the agent
already received comes back as a pointer to it. Savings are tracked per server:

```bash
snout audit             # each server: calls, tokens that reached context, tokens saved;
                        # plus servers that are configured but never used
```

