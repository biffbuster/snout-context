import script from "./client.browser.js";
import desktop from "./desktop.browser.js";
import presentation from "./presentation.browser.js";
import style from "./style.css";
import snout from "./brand/snout.png";
import claude from "./brand/claude.png";
import openai from "./brand/openai.png";
import antigravity from "./brand/antigravity.png";
import geist from "./fonts/geist.woff2";
import geistMono from "./fonts/geist-mono.woff2";

/** Brand marks served same-origin at /brand/<name>.png: Snout's own, and each provider's for its models. */
export const BRAND_IMAGES: Readonly<Record<string, Uint8Array>> = Object.freeze({ snout, claude, openai, antigravity });

/** Self-hosted UI fonts served same-origin at /fonts/<name>.woff2 with zero external requests. */
export const UI_FONTS: Readonly<Record<string, Uint8Array>> = Object.freeze({ geist, "geist-mono": geistMono });

/** Return minified UI assets inlined deterministically at build time. */
export async function uiAssets() {
  return { script: desktop + "\n" + presentation + "\n" + script, style };
}

const icon = (d: string) => `<svg class="nav-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

export function page(token: string): string {
  return `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="snout-token" content="${token}"><title>Snout · Context Workbench</title><link rel="icon" href="/brand/snout.png"><link rel="stylesheet" href="/ui.css"><script src="/ui.js" defer></script></head>
<body><div id="shell" class="shell">
<aside id="sidebar" class="sidebar" aria-label="Snout navigation">
<div class="brand-row"><div class="brand"><img class="mark" src="/brand/snout.png" alt="" width="22" height="22"><strong>Snout</strong></div>
<button type="button" id="hide-sidebar" class="icon-btn" aria-label="Collapse sidebar" title="Collapse sidebar">${icon("M3 4h18v16H3zM10 4v16")}</button></div>
<div id="navigation" class="sidebar-body">
<div class="rail-top nav">
<button type="button" id="project" class="project" aria-expanded="false" aria-controls="rail-picker">
${icon("M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z")}
<span class="project-identity grow"><strong id="rail-project">Loading project…</strong><span class="rail-branch">${icon("M6 3v12M6 15a3 3 0 1 1 0 6a3 3 0 0 1 0-6M9 17q9 0 9-8M18 3a3 3 0 1 0 0 6a3 3 0 0 0 0-6")}<span id="rail-branch" class="mono"></span></span></span>
${icon("m8 9 4-4 4 4m-8 6 4 4 4-4")}</button>
<label class="rail-search">${icon("M21 21l-5-5M18 10a8 8 0 1 1-16 0a8 8 0 1 1 16 0")}<input type="search" id="find-session" placeholder="Search sessions" aria-label="Search sessions" aria-keyshortcuts="Control+K Meta+K" maxlength="160" autocomplete="off"><kbd>Ctrl K</kbd></label>
<button type="button" id="new-task" aria-expanded="false" aria-controls="rail-picker">${icon("M12 5v14M5 12h14")}<span class="grow">New session</span>${icon("m6 9 6 6 6-6")}</button>
<button type="button" data-tab="memory">${icon("M12 3 2 8l10 5 10-5M2 12l10 5 10-5M2 16l10 5 10-5")}<span class="grow">Context library</span>${icon("m9 6 6 6-6 6")}</button>
</div>
<div class="rail-heading"><span id="rail-heading">Sessions</span><span id="rail-count"></span><span class="grow"></span>
<button type="button" id="rail-filter" aria-expanded="false" aria-controls="rail-picker">${icon("M3 6h18M6 12h12M10 18h4")}<span id="rail-filter-label">All</span></button>
<button type="button" data-tab="chat" id="rail-back" hidden>${icon("m14 6-6 6 6 6")}Sessions</button></div>
<div class="sidebar-scroll" id="rail-scroll">
<div id="thread-rail" class="thread-rail"></div>
<div id="session-rail" class="session-rail" hidden></div>
</div>
<div id="rail-picker" class="rail-picker" hidden></div>
<section id="usage-rail" class="usage-rail" aria-label="Agent and model usage"></section>
<div class="tail"><details class="project-tools nav" id="project-tools"><summary>${icon("M4 7h16M4 17h16M8 4v6m8 4v6")}Setup</summary><button type="button" id="setup" class="rail-action">${icon("M4 7h16M4 17h16M8 4v6m8 4v6")}<span>Connect agents</span></button>
<button type="button" data-tab="overview">${icon("M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z")}<span>Activity</span></button>
<button type="button" data-tab="handoffs">${icon("M7 7h11l-3-3M17 17H6l3 3")}<span>Handoffs</span></button>
<button type="button" data-tab="audit">${icon("M4 6h16M4 12h10M4 18h6")}<span>Context audit</span></button>
<button type="button" id="check-neon">${icon("M9 11l3 3 8-8M20 12a8 8 0 1 1-8-8")}<span>Check Neon session</span></button></details><button type="button" id="refresh" class="icon-btn" aria-label="Refresh workspace" title="Refresh workspace">${icon("M20 7v5h-5M4 17v-5h5M5.5 9a7 7 0 0 1 11.7-3L20 9M4 15l2.8 3A7 7 0 0 0 18.5 15")}</button><button type="button" id="theme" class="icon-btn" aria-label="Switch to light theme" title="Switch theme">${icon("M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z")}<span id="theme-label" class="sr-only">Light mode</span></button>
<button type="button" id="context-toggle" class="toolbar-btn" aria-label="Toggle session inspector" title="Session inspector" aria-controls="panel" aria-expanded="false">${icon("M15 4v16M4 4h16v16H4z")}<span>Context</span></button></div></div></aside>
<div class="sash" id="rail-sash" role="separator" aria-label="Sidebar width" aria-orientation="vertical" tabindex="0"></div>
<main id="main"><section class="workspace-surface" aria-label="Coordinator">
<header class="topbar"><button type="button" id="nav-toggle" class="icon-btn" aria-label="Show sidebar" title="Show sidebar">${icon("M3 4h18v16H3zM10 4v16")}</button><div id="primary-tabs" class="pane-tabs"></div><div id="heading" class="heading"></div>
<button type="button" class="back-session" id="return-session" hidden>← Back to session</button>
<button type="button" id="toggle-changes" class="view-switch" aria-controls="changes-dock" aria-pressed="false" title="Review local changes">${icon("M4 4h16v16H4zM12 4v16M6 9h4M8 7v4M14 15h4")}Changes</button>
<button type="button" id="toggle-workers" class="view-switch" aria-label="Toggle agent panes" title="Toggle agent panes">${icon("M3 4h18v16H3zM13 4v16M13 12h8")}Agents</button></header>
<div id="status" role="status" aria-live="polite"></div><div id="content"></div></section></main>
<div class="sash" id="main-sash" role="separator" aria-label="Coordinator width" aria-orientation="vertical" tabindex="0"></div>
<aside id="changes-dock" aria-label="Local changes" hidden></aside>
<section id="workers" aria-label="Agent panes">
<div class="worker" id="upper"><header class="topbar"><div id="upper-tabs" class="pane-tabs"></div><button type="button" id="upper-zoom" class="icon-btn" aria-label="Expand or restore upper agent" title="Expand or restore upper agent">${icon("M4 10V4h6M14 4h6v6M4 14v6h6M14 20h6v-6")}</button></header><div id="upper-body" class="pane-body"></div></div>
<div class="sash horizontal" id="worker-sash" role="separator" aria-label="Agent pane height" aria-orientation="horizontal" tabindex="0"></div>
<div class="worker" id="lower"><header class="topbar"><div id="lower-tabs" class="pane-tabs"></div><button type="button" id="lower-zoom" class="icon-btn" aria-label="Expand or restore lower agent" title="Expand or restore lower agent">${icon("M4 10V4h6M14 4h6v6M4 14v6h6M14 20h6v-6")}</button></header><div id="lower-body" class="pane-body"></div></div>
</section>
<footer class="statusbar"><div id="meter" class="meter"></div><div id="runtime"></div><button type="button" id="inspect" class="icon-btn" aria-label="Inspect repository and activity" title="Inspect repository and activity">${icon("M3 4h18v16H3zM15 4v16")}</button></footer>
<button type="button" id="panel-backdrop" class="panel-backdrop" tabindex="-1" aria-hidden="true" hidden></button>
<aside id="panel" class="panel" aria-label="Context inspector" hidden></aside></div>
<dialog id="dialog" aria-labelledby="dialog-title"></dialog></body></html>`;
}
