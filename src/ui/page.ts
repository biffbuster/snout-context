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
<body><div class="shell"><aside class="sidebar">
<div class="brand"><img class="mark" src="/brand/snout.png" alt="" width="34" height="34"><span class="brand-text"><strong>Snout</strong><small>Every model, one context</small></span></div>
<button type="button" id="new-task" class="new-task"><span class="plus" aria-hidden="true">+</span>New task</button>
<div id="project" class="project" aria-label="Workspace"><span class="muted">Loading project…</span></div>
<nav class="nav" aria-label="Workspace views"><div class="rail-heading"><span>MENU</span></div>
<button type="button" data-tab="chat">${icon("M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z")}Chat</button>
<button type="button" data-tab="overview">${icon("M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z")}Shared sessions</button>
<button type="button" data-tab="handoffs">${icon("M7 7h11l-3-3M17 17H6l3 3")}Handoffs &amp; Route</button>
<button type="button" data-tab="memory">${icon("M5 4h14v16l-7-4-7 4z")}Memory &amp; Skills</button>
<button type="button" data-tab="audit">${icon("M4 6h16M4 12h10M4 18h6")}Context audit</button></nav>
<section class="threads-sidebar" aria-label="Recent threads"><div class="rail-heading"><span>RECENT THREADS</span></div><div id="thread-rail" class="thread-rail" aria-live="polite"></div></section>
<section class="sessions-sidebar" aria-label="Shared sessions"><div class="rail-heading"><span>SHARED SESSIONS</span><span class="live-label">Live</span></div><div id="session-rail" class="session-rail" aria-live="polite"><p class="note">Loading shared sessions…</p></div></section>
<div class="tail"><button type="button" id="theme" class="btn" aria-label="Switch to light theme">Light</button><button type="button" id="setup" class="btn">Setup</button><button type="button" id="refresh" class="btn">Refresh</button></div></aside>
<main id="main"><header class="topbar"><div id="heading" class="heading"><h1>Chat</h1></div><div id="meter" class="meter"></div></header><div id="status" role="status" aria-live="polite"></div><div id="content"></div></main>
<aside id="panel" class="panel" aria-label="Context" hidden></aside></div>
<dialog id="dialog" aria-labelledby="dialog-title"></dialog></body></html>`;
}
