import script from "./client.browser.js";
import style from "./style.css";

/** Return minified UI assets inlined deterministically at build time. */
export async function uiAssets() {
  return { script, style };
}

export function page(token: string): string {
  return `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="snout-token" content="${token}"><title>Snout · Workspace</title><link rel="stylesheet" href="/ui.css"><script src="/ui.js" defer></script></head>
<body><div class="shell"><aside class="sidebar"><div class="brand"><span class="mark" aria-hidden="true">s</span><strong>Snout</strong><span class="local">Local</span></div>
<div class="sidebar-tools"><button type="button" id="theme" class="btn" aria-label="Switch to light theme">Light</button><button type="button" id="setup" class="btn">Setup</button></div>
<div id="project" class="project" aria-label="Workspace"><span class="muted">Loading project…</span></div>
<nav class="nav" aria-label="Workspace views"><button type="button" data-tab="overview" aria-current="page"><span class="nav-icon" aria-hidden="true">◫</span>Overview</button>
<button type="button" data-tab="handoffs"><span class="nav-icon" aria-hidden="true">⇄</span>Handoffs &amp; Route</button>
<button type="button" data-tab="memory"><span class="nav-icon" aria-hidden="true">▤</span>Memory &amp; Skills</button>
<button type="button" data-tab="audit"><span class="nav-icon" aria-hidden="true">◈</span>Context audit</button></nav>
<section class="sessions-sidebar" aria-label="Shared sessions"><div class="rail-heading"><span>SHARED SESSIONS</span><span class="live-label">Live</span></div><div id="session-rail" class="session-rail" aria-live="polite"><p class="note">Loading shared sessions…</p></div></section>
<div class="tail"><span class="note">Your AIs. One workspace.</span><button type="button" id="refresh" class="btn">Refresh</button></div></aside>
<main id="main"><header id="heading" class="heading"><h1>Overview</h1></header><div id="status" role="status" aria-live="polite"></div><div id="content"></div></main></div>
<dialog id="dialog" aria-labelledby="dialog-title"></dialog></body></html>`;
}
