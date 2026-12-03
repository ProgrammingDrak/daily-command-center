// ======== OFFLINE SHELL ========
// Lets the dashboard open with no network. The service worker keeps a copy of
// the page and its static files. Task data already works offline on its own:
// BlockStore saves Today on the device and queues writes in its write-ahead log,
// then replays them when the browser is back online.
(function offlineShell() {
  "use strict";
  if (!("serviceWorker" in navigator) || !window.caches) return;
  // One worker serves the whole origin, so register the same file as the Library.
  var WORKER = "/library-sw.js";

  function loadedFiles() {
    var urls = [location.pathname + location.search, "/public/js/app-config.js"];
    try {
      performance.getEntriesByType("resource").forEach(function (entry) { urls.push(entry.name); });
    } catch (_error) { /* older browsers: the worker still caches files as they load */ }
    document.querySelectorAll("script[src], link[rel='stylesheet'][href], link[rel='manifest'][href], link[rel~='icon'][href]")
      .forEach(function (node) { urls.push(node.src || node.href); });
    return urls.filter(function (url, index) { return urls.indexOf(url) === index; });
  }

  async function start() {
    // Some browsers refuse a service worker (for example, in a private window).
    // The dashboard still works online without it.
    var registration = await navigator.serviceWorker.register(WORKER).catch(function () { return null; });
    if (!registration) return;
    var ready = await navigator.serviceWorker.ready.catch(function () { return null; });
    if (navigator.onLine && ready && ready.active) ready.active.postMessage({ type: "WARM_APP_SHELL", urls: loadedFiles() });
    navigator.storage?.persist?.().catch(function () {});
  }

  // Remove the saved page and account context when this person signs out.
  window.DCCOfflineShell = {
    clear: function () {
      var worker = navigator.serviceWorker.controller;
      if (worker) worker.postMessage({ type: "CLEAR_APP_SHELL" });
      return caches.keys().then(function (keys) {
        return Promise.all(keys.filter(function (key) { return key.indexOf("dcc-app-shell-") === 0; })
          .map(function (key) { return caches.delete(key); }));
      }).catch(function () {});
    }
  };

  // Wait until the page has loaded so warming the cache never slows the first paint.
  if (document.readyState === "complete") setTimeout(start, 3000);
  else window.addEventListener("load", function () { setTimeout(start, 3000); }, { once: true });
})();
