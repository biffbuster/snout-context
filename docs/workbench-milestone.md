# Hand off work and return to the same conversation

**Goal** — start a task, hand it to a second agent, restart Snout and return to the first agent with the new result. Keep one visible chat and one independent provider conversation per participant.

## Try the Windows preview

1. Unpack the local preview and double-click **Snout Workbench.exe**. Choose **Browse…** and select your project folder. Choose **Open Snout**. Leave the launcher open while you work.
2. Choose **New session** and pick an installed agent. The agent uses its own account. Check the permissions and choose **Send**.
3. Choose **Hand off**. Pick a different agent, read the checkpoint and choose **Prepare handoff**. Edit the message as needed. Only **Send** starts a turn.
4. Wait for the reply. Stop Workbench, launch it again in the same project, open the saved chat and choose **Hand off** to return to the first agent. Check that both the original decision and the new result are present.
5. For an existing provider session, select its entry in the sidebar. **Open linked chat** returns to the shared timeline. **Open draft** starts a separate conversation from a reviewed excerpt. **Resume original** prepares a read-only request for the selected provider conversation when its identity can be verified.

The launcher starts a local browser UI on a private loopback port. It uses the Node.js installation in Program Files and the agent CLIs on your PATH. It does not install agents, add hooks, start a model on launch or take over other running windows. Sending to a provider uses that account's quota and sends it your message and selected context.

## Which agent should I choose?

**Auto** can choose Codex, Claude Code or Antigravity. Open **New session → Auto settings** to choose which accounts Auto may use across your projects on this computer. You can still pick any installed agent manually. Reopening an Auto chat keeps Auto selected and checks eligibility again on the next send.

You can also select either of these reviewers directly.

| Agent | What it can review in Workbench | Setup |
| --- | --- | --- |
| Gemini CLI | The text and handoff you share. It cannot inspect files or run tests. | Use a [supported Gemini CLI account](https://geminicli.com/docs/get-started/authentication/) and a CLI that supports plan mode. Antigravity has a separate sign-in. |
| Grok Build | The handoff and files it can read. It cannot edit files or run tests. | Install and sign in to the [Grok CLI](https://docs.grok.com/build/overview) before opening Workbench. |

Both use the CLI's default model. Workbench keeps one conversation per agent in the chat. These integrations currently support handoffs inside Workbench only. Desktop history import and desktop resume are unavailable for them.

## Review a change

1. Ask Codex to make one change and run the relevant tests after its last edit. Inspect the changed files. **Verify** checks whether a recorded test run matches the current patch. It does not rerun the tests.
2. Choose **Request review**. Select Neon 4, Gemini CLI or Grok Build. Check the diff and instructions before sending. The review is read-only.
3. For another opinion on the same patch, choose **Request review** again. Each reply stays in the timeline. Only the latest completed review with suggested changes can offer **Apply feedback**. An incomplete review can be retried.
4. Read the feedback before granting Codex permission to edit. Check the new diff and choose **Verify** again. If the files changed outside Workbench, start a fresh review of the current changes.

## When an agent says “Check access”

An installed CLI can appear in the picker before its account has permission to answer. Snout marks a confirmed access denial in this project and keeps that agent out of Auto until it answers successfully. The last successful checkpoint stays available.

1. Check the provider's account settings. Google [retired consumer sign-in for Gemini CLI](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals). A configured Gemini API key or Vertex AI account must also be the selected method in the CLI. If Claude reports that [the organization disabled subscription access](https://code.claude.com/docs/en/errors#your-organization-has-disabled-claude-subscription-access), ask the administrator to enable it. Keep keys out of chat and project files.
2. Choose that agent directly after fixing access, or choose another available agent. Check your draft and attached context. If the first message was blocked, an untouched draft can keep its starting handoff, brief, session excerpt and selected memories for a read-only retry.
3. Choose **Send**. Snout never resends a failed message automatically. A reply confirms delivery. Review its contents and run the relevant tests before relying on the result.

## When can I resume?

- Finish work in the original app first. Snout waits for two minutes without transcript activity before offering an original resume. Reopen the entry after that interval. The quiet period is a precaution and cannot guarantee another client has stopped working.
- Codex and Claude require a matching project folder and native session identity. Archived Codex records, secondary agents and other checkouts are preview-only when discovered.
- A Neon CLI conversation requires a matching Snout project receipt or automatic checkpoint and an idle provider status at send time. A transcript mentioning a folder is insufficient. If print mode omits the path, Snout can associate a recent successful turn with its exact private receipt in this checkout.
- Snout checks the reviewed transcript again on send. A changed preview must be reopened. A provider returning an unexpected ID cannot advance the handoff.
- Workbench shows recent excerpts from local provider logs, up to 60 events per session. Snout keeps its own saved chat. Individual desktop apps may require a refresh to show new turns in their own history. Snout does not copy another provider's full history into a desktop app.

## Checkpoint evidence

A live three-message Windows check in a disposable checkout used Codex Astra, Gemini 4 Neon and the same Codex session after a Workbench server restart. The final reply contained both independently generated codes. The check compared both checkpoint IDs, the returning Codex session ID and the three saved messages. Both native transcript entries linked to that same chat on a subsequent read. The live check used the Workbench HTTP interface. The original-session controls, refusal paths and restart flow have additional automated coverage with stand-in CLIs.

This checks continuity. It does not measure time saved, rereads or quality across a sample of tasks. Those need a separate comparison with equivalent tasks and verified results.

## Build a local preview

From a clean Windows checkout with the committed bundles, run `./scripts/build-workbench.ps1` in PowerShell. The script creates an unsigned x64 preview under `node_modules/.preview/Snout Workbench`. Pass `-Destination` with a new folder to change the output location. If you changed the source, rebuild the bundles with `npm ci` and `npm run build` first. Keep the executable, scripts, dist and license together. An optional local `projects.txt` can list absolute project folders, one per line. Keep personal project lists out of shared builds.
