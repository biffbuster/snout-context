"use strict";

// Native app links are ordinary user clicks. Opening a preview never launches an app or sends a turn.
function desktopLink(label, href) {
  const link = document.createElement("a");
  link.className = "btn";
  link.textContent = label;
  link.href = href;
  link.referrerPolicy = "no-referrer";
  return link;
}
function codexLink(id) {
  return desktopLink("Open in Codex","codex://threads/"+encodeURIComponent(id));
}
function resumeHint(session) {
  if (session.codexBusy) return "Codex still has this chat open. Use Open draft to continue in Snout with the latest replies.";
  if (session.canResume) return "Finish work in the other app first. Resume original prepares a read-only message in the same conversation.";
  return session.active ? "Recent activity. Check again after two quiet minutes or start a separate draft." :
    "The original conversation is unavailable for this project. You can still share a brief.";
}
function openDesktop({codexId,codexTurn,codexKey,checkpointTurn,prompt},count,project,ui) {
  const {el,description,button,copy,editDialog,openTerminalMirror} = ui;
  const codex = codexId ? (codexTurn === checkpointTurn
    ? "Continue in Codex or review its latest replies here."
    : "Codex last worked on turn "+codexTurn+". Paste the checkpoint into that chat to include newer work.")
    : "To continue in Codex, copy the checkpoint into a chat in the same project.";
  const draft = desktopLink("New Antigravity draft","antigravity://open?prompt="+encodeURIComponent(prompt));
  const preview = el("details","handoff-prompt",el("summary","","Review checkpoint prompt"),el("pre","result-preview",prompt));
  const feedback = el("span","note");
  feedback.setAttribute("role","status");
  const copyPrompt = async () => {
    try { await copy(prompt,"Checkpoint prompt copied."); feedback.textContent = "Copied"; }
    catch { preview.open = true; feedback.textContent = "Select the prompt above and copy it manually."; }
  };
  editDialog("Continue on desktop",el("div","stack work-dialog",
    el("strong","",project || "Current project"),
    ui.task ? el("p","text",ui.task) : null,
    checkpointTurn < count ? description("Last successful checkpoint from turn "+checkpointTurn+". Review later attempts before continuing.") : null,
    description(codex),
    codexId ? el("div","actions",codexLink(codexId),button("View Codex replies",() => openTerminalMirror(codexKey),"ghost")) : null,
    description("In Antigravity, select this project and Gemini Neon. Choose Local if prompted."),
    description("First time? Click + next to Projects, then Add Folder. Select this project’s folder and click Create."),
    description("The draft asks the agent to check this handoff and summarize next steps and deferred work without editing files."),
    preview,
    el("div","actions",draft,button("Copy checkpoint",copyPrompt,"ghost"),feedback),
    description("If the draft is empty, paste the checkpoint into the chat. Send once and check Agent history in Snout for the reply.")));
}
globalThis.snoutDesktop = { codexLink, open: openDesktop, resumeHint };
