/** Workbench capabilities are deliberately separate from project hooks and one-shot sends. */
export const AGENT_CAPABILITIES = {
  claude:      { label: "Claude",      write: true,  auto: true,  model: true,  desktop: true  },
  codex:       { label: "Codex",       write: true,  auto: true,  model: true,  desktop: true  },
  antigravity: { label: "Antigravity", write: true,  auto: true,  model: true,  desktop: true  },
  gemini:      { label: "Gemini CLI",  write: false, auto: false, model: false, desktop: false },
  grok:        { label: "Grok Build",  write: false, auto: false, model: false, desktop: false },
} as const;

export type HarnessAgent = keyof typeof AGENT_CAPABILITIES;
export const isReviewer = (agent: unknown): agent is "antigravity" | "claude" | "gemini" | "grok" =>
  agent === "antigravity" || agent === "claude" || agent === "gemini" || agent === "grok";
export const HARNESS_AGENTS: readonly HarnessAgent[] = Object.freeze(Object.keys(AGENT_CAPABILITIES) as HarnessAgent[]);

/** Only inspect provider errors, never the content of a successful reply. */
export function claudeAccessError(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (value === "oauth_org_not_allowed" || /^Your organization has disabled Claude subscription access for Claude Code\b/i.test(value))
    return "Your organization has disabled Claude subscription access for Claude Code. Ask your admin to enable access or use an approved Console API key.";
  if (value === "authentication_failed" || /^(?:Not logged in\b|Invalid API key\b|Please run \/login\b)/i.test(value))
    return "Claude Code needs a valid sign-in. Check your account before sending again.";
}

type Flags = { model?: string; resume?: string; write?: boolean };
type Adapter = { transport: "jsonl" | "acp"; args: (flags: Flags) => string[] };

/** Keep argv here. A new agent cannot accidentally inherit another provider's flags. */
export const AGENT_ADAPTERS = {
  claude: { transport: "jsonl", args: ({model, resume, write}) => [
    "-p", "--output-format", "stream-json", "--verbose", ...(model ? ["--model", model] : []),
    ...(write ? ["--permission-mode", "acceptEdits"] : []), ...(resume ? ["--resume", resume] : []),
  ] },
  codex: { transport: "jsonl", args: ({model, resume, write}) => [
    "exec", ...(resume ? ["resume"] : []), "--json", ...(model ? ["-m", model] : []),
    "-c", write ? 'sandbox_mode="workspace-write"' : 'sandbox_mode="read-only"', ...(resume ? [resume] : []),
  ] },
  antigravity: { transport: "jsonl", args: ({model, resume, write}) => [
    "--output-format", "stream-json", "--sandbox", "--disable-slash-commands", "--mode", write ? "auto" : "plan",
    ...(model ? ["--model", model] : []), ...(resume ? ["--conversation", resume] : []), "--print",
  ] },
  gemini: { transport: "acp", args: () => [
    "--acp", "--approval-mode", "plan", "--extensions", "none",
  ] },
  grok: { transport: "acp", args: () => [
    "--no-auto-update", "--permission-mode", "dontAsk", "--tools", "Read", "--deny", "Bash", "--deny", "Edit",
    "--deny", "MCPTool", "--no-memory", "--no-subagents", "--disable-web-search", "agent", "stdio",
  ] },
} satisfies Record<HarnessAgent, Adapter>;

/** Gemini accepts numeric history indexes as well as IDs. Only a stable ID is safe to resume. */
export function validSessionId(agent: HarnessAgent, id: unknown): id is string {
  return typeof id === "string" && (agent === "gemini"
    ? /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
    : /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/).test(id);
}

export function validateAgentOptions(agent: HarnessAgent, options: Flags) {
  if (!Object.hasOwn(AGENT_CAPABILITIES, agent)) throw new Error("Choose an available coding agent.");
  const caps = AGENT_CAPABILITIES[agent];
  if (options.resume !== undefined && !validSessionId(agent, options.resume)) throw new Error("Invalid session id.");
  if (options.write && !caps.write) throw new Error(`${caps.label} is read-only in Workbench.`);
  if (options.model && !caps.model) throw new Error(`${caps.label} uses its own model settings.`);
}
