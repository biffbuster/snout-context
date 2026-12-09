import script from "./client.browser.js";
import style from "./style.css";
import snout from "./brand/snout.png";
import claude from "./brand/claude.png";
import openai from "./brand/openai.png";
import antigravity from "./brand/antigravity.png";

/** Brand marks served same-origin at /brand/<name>.png: Snout's own, and each provider's for its models. */
export const BRAND_IMAGES: Readonly<Record<string, Uint8Array>> = Object.freeze({ snout, claude, openai, antigravity });

/** Return minified UI assets inlined deterministically at build time. */
export async function uiAssets() {
  return { script, style };
}

const icon = (d: string) => `<svg class="nav-svg" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

export function page(token: string): string {
  return `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="snout-token" content="${token}"><title>Snout · Workbench</title><link rel="icon" href="/brand/snout.png"><link rel="stylesheet" href="/ui.css"><script src="/ui.js" defer></script></head>
<body><div class="shell"><aside id="sidebar" class="sidebar" aria-label="Snout navigation">
<div class="brand-row"><div class="brand"><img class="mark" src="/brand/snout.png" alt="" width="32" height="32"><strong>Snout</strong></div>
<button type="button" id="nav-toggle" class="icon-btn menu-toggle" aria-label="Toggle workspace navigation" aria-controls="navigation" aria-expanded="false">${icon("M4 6h16M4 12h16M4 18h16")}</button></div>
<div id="navigation" class="sidebar-body">
<div id="project" class="project" aria-label="Workspace"><span class="muted">Loading project…</span></div>
<button type="button" id="new-task" class="new-task">${icon("M12 5v14M5 12h14")}New task</button>
<nav class="nav" aria-label="Workspace views"><div class="rail-heading">Workspace</div>
<button type="button" data-tab="chat" aria-current="page">${icon("M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z")}Chat</button>
<button type="button" data-tab="overview">${icon("M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z")}Shared sessions</button>
<button type="button" data-tab="handoffs">${icon("M7 7h11l-3-3M17 17H6l3 3")}Handoffs &amp; Route</button>
<button type="button" data-tab="memory">${icon("M5 4h14v16l-7-4-7 4z")}Memory &amp; Skills</button>
<button type="button" data-tab="audit">${icon("M4 6h16M4 12h10M4 18h6")}Context audit</button></nav>
<div class="sidebar-scroll">
<section class="threads-sidebar" aria-label="Recent threads"><div class="rail-heading">Recent threads</div><div id="thread-rail" class="thread-rail" aria-live="polite"></div></section>
<details class="sessions-sidebar"><summary class="rail-heading">Checkpoints</summary><div id="session-rail" class="session-rail" aria-live="polite"></div></details>
</div>
<div class="tail"><button type="button" id="setup" class="rail-action">${icon("M4 7h16M4 17h16M8 4v6m8 4v6")}Setup</button><button type="button" id="refresh" class="icon-btn" aria-label="Refresh workspace" title="Refresh workspace">${icon("M20 7v5h-5M4 17v-5h5M5.5 9a7 7 0 0 1 11.7-3L20 9M4 15l2.8 3A7 7 0 0 0 18.5 15")}</button></div>
</div></aside>
<main id="main"><div class="workspace-bar">
<button type="button" id="find-session" class="find-button" aria-controls="panel" aria-keyshortcuts="Control+K Meta+K">${icon("M21 21l-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z")}<span>Find sessions</span><kbd>Ctrl K</kbd></button>
<div class="workspace-actions"><span class="local-indicator">Local workspace</span>
<button type="button" id="theme" class="toolbar-btn" aria-label="Switch to light theme">${icon("M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z")}<span id="theme-label">Light mode</span></button>
<button type="button" id="context-toggle" class="toolbar-btn" aria-controls="panel" aria-expanded="false">${icon("M15 4v16M4 4h16v16H4z")}<span>Context</span></button>
</div></div>
<section class="workspace-surface" aria-label="Workspace view">
<header class="topbar"><div id="heading" class="heading"><h1>Chat</h1></div><div id="meter" class="meter"></div></header>
<div id="status" role="status" aria-live="polite"></div><div id="content"></div></section></main>
<button type="button" id="panel-backdrop" class="panel-backdrop" tabindex="-1" aria-hidden="true" hidden></button>
<aside id="panel" class="panel" aria-label="Context inspector" hidden></aside></div>
<dialog id="dialog" aria-labelledby="dialog-title"></dialog></body></html>`;
}
