"use strict";
/* global self, caches, Response */
// The one service worker for the whole DCC origin (scope "/"). A scope can hold
// only one worker, so the Library and the main dashboard share this file.
//
// Library shell cache. Private journal bodies, API responses, and media never
// enter Cache Storage: only the static files the Library needs to open offline.
const CACHE = "dcc-library-shell-v8";
// Dashboard shell cache. The dashboard loads about 160 versioned files, so it is
// filled at runtime (network first) and warmed by the page, not by a fixed list.
// It holds only the page and static files under /public/. Task data lives in the
// page's own offline store (Today snapshot + write-ahead log), never here.
const APP_CACHE = "dcc-app-shell-v1";
const APP_PAGES = new Set(["/", "/index.html"]);
const SHELL = [
  "/library", "/public/library.webmanifest",
  "/public/css/tokens.css", "/public/css/dashboard.css", "/public/css/core-ui.css",
  "/public/css/ui-optimization.css", "/public/css/completion-memories.css",
  "/public/css/journal-sketchbook.css", "/public/css/library.css",
  "/public/js/vendor/marked.min.js", "/public/js/vendor/purify.min.js",
  "/public/js/ink/strokes.js", "/public/js/ink/canvas.js", "/public/js/ink/shapes.js",
  "/public/js/journal-notebook.js", "/public/js/journal-sketchbook.js", "/public/js/journal-ai-handoff.js", "/public/js/journal-drafts.js",
  "/public/js/journal-github.js", "/public/js/journal-targets.js", "/public/js/journal-media.js", "/public/js/journal-export.js",
  "/public/js/journal-outbox.js", "/public/js/journal-surface.js", "/public/js/ink-migration.js",
  "/public/js/library-workspace.js", "/public/js/core-ui.js", "/public/js/completion-memories.js", "/public/js/journal-blocks.js",
  "/public/fonts/Poppins-Regular.ttf", "/public/fonts/Poppins-Medium.ttf",
  "/public/fonts/Poppins-SemiBold.ttf", "/public/fonts/Poppins-Bold.ttf",
  "/public/icons/favicon.ico", "/public/icons/icon-192.png", "/public/icons/icon-512.png"
];
// Old addresses that now redirect to the Library.
const ALIASES = new Set(["/ink", "/ink.html", "/library/notebook"]);
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(async cache => {
    for (const url of SHELL) {
      const response = await fetch(url, { cache:"reload", credentials:"same-origin" });
      if (!response.ok || response.redirected) throw new Error("Incomplete Library shell: " + url);
      await cache.put(url,response);
    }
  }));
});
function isAppFile(url) {
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return false;
  return APP_PAGES.has(url.pathname) || url.pathname.startsWith("/public/");
}
async function keepAppCopy(key, response) {
  if (!response.ok || response.redirected || response.type === "opaque") return;
  const cache = await caches.open(APP_CACHE);
  await cache.put(key, response);
}
async function appCopy(request, url) {
  const cache = await caches.open(APP_CACHE);
  // Same version first. A different version is better than no page at all.
  return (await cache.match(request)) || (await cache.match(url.href, { ignoreSearch: true }))
    || (APP_PAGES.has(url.pathname) ? (await cache.match("/")) || (await cache.match("/index.html")) : undefined);
}
self.addEventListener("message", event => {
  if (event.data?.type === "ACTIVATE_LIBRARY_UPDATE") self.skipWaiting();
  // The dashboard sends the files it already loaded, so one online visit is
  // enough to open it offline later.
  if (event.data?.type === "WARM_APP_SHELL" && Array.isArray(event.data.urls)) {
    event.waitUntil(Promise.all(event.data.urls.slice(0, 400).map(async raw => {
      try {
        const url = new URL(raw, self.location.origin);
        if (!isAppFile(url)) return;
        const response = await fetch(url.href, { credentials: "same-origin", cache: "no-store" });
        await keepAppCopy(url.href, response);
      } catch { /* offline or refused: try again on the next visit */ }
    })));
  }
  // Sign-out removes the page copy and the cached account context.
  if (event.data?.type === "CLEAR_APP_SHELL") event.waitUntil(caches.delete(APP_CACHE));
});
self.addEventListener("activate", event => {
  // Also clears the retired Mycelium Ink shell caches.
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => ((key.startsWith("dcc-library-shell-") || key.startsWith("mycelium-ink-shell-")) && key !== CACHE)
      || (key.startsWith("dcc-app-shell-") && key !== APP_CACHE))
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  const alias = ALIASES.has(url.pathname);
  if (!alias && !SHELL.includes(url.pathname)) {
    if (!isAppFile(url)) return;
    // Dashboard: always try the network first so online use stays current.
    event.respondWith(fetch(event.request).then(response => {
      event.waitUntil(keepAppCopy(url.href, response.clone()).catch(() => {}));
      return response;
    }).catch(() => appCopy(event.request, url).then(hit => hit || Response.error())));
    return;
  }
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok && !response.redirected && !alias)
      caches.open(CACHE).then(cache => cache.put(url.pathname,response.clone()));
    return response;
  }).catch(() => caches.match(alias ? "/library" : url.pathname).then(hit => hit || Response.error())));
});
