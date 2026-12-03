"use strict";
// The dashboard opens with no network: the shared service worker keeps the page
// and its static files, never API data, and sign-out removes the copy.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = __dirname;
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const ORIGIN = "https://dcc.test";

function loadWorker() {
  const stores = new Map();
  const listeners = {};
  let online = true;
  const fetched = [];
  const makeCache = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    const keyOf = (req) => new URL(typeof req === "string" ? req : req.url, ORIGIN).href;
    return {
      put: async (req, res) => { store.set(keyOf(req), res); },
      match: async (req, opts = {}) => {
        const key = keyOf(req);
        if (store.has(key)) return store.get(key);
        if (opts.ignoreSearch) {
          const bare = key.split("?")[0];
          for (const [k, v] of store) if (k.split("?")[0] === bare) return v;
        }
        return undefined;
      },
    };
  };
  const response = (url, extra = {}) => ({ ok: true, redirected: false, type: "basic", url, clone() { return this; }, ...extra });
  const context = {
    URL, Promise, Array, Set, console,
    Response: { error: () => ({ error: true }) },
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting() {}, clients: { claim: async () => {} }, registration: {},
    },
    caches: {
      open: async (name) => makeCache(name),
      delete: async (name) => stores.delete(name),
      keys: async () => [...stores.keys()],
      match: async (req) => makeCache("dcc-library-shell-v8").match(req),
    },
    fetch: async (req) => {
      const url = typeof req === "string" ? req : req.url;
      fetched.push(url);
      if (!online) throw new TypeError("offline");
      if (url.endsWith("/login-redirect")) return response(url, { redirected: true });
      return response(url);
    },
  };
  vm.runInNewContext(read("library-sw.js"), context);
  const dispatch = async (type, data) => {
    const waits = [];
    let answer;
    listeners[type]({
      ...data,
      waitUntil: (p) => waits.push(p),
      respondWith: (p) => { answer = p; },
    });
    await Promise.all(waits);
    const result = await answer;
    await new Promise((r) => setTimeout(r, 0));
    return result;
  };
  const get = (url) => dispatch("fetch", { request: { url: new URL(url, ORIGIN).href, method: "GET" } });
  return { stores, dispatch, get, fetched, setOnline: (v) => { online = v; } };
}

test("the dashboard page and its files open offline after one online visit", async () => {
  const sw = loadWorker();
  assert.ok((await sw.get("/")).ok);
  assert.ok((await sw.get("/public/js/boot.js?v=3")).ok);
  sw.setOnline(false);
  assert.ok((await sw.get("/")).ok, "page served from cache");
  assert.ok((await sw.get("/public/js/boot.js?v=3")).ok, "script served from cache");
  assert.ok((await sw.get("/public/js/boot.js?v=4")).ok, "another version is better than a broken page");
  assert.ok((await sw.get("/?device=glasses")).ok, "page variants fall back to the saved page");
  assert.deepStrictEqual(await sw.get("/public/js/never-loaded.js"), { error: true });
});

test("the page can warm the cache with the files it already loaded", async () => {
  const sw = loadWorker();
  await sw.dispatch("message", { data: { type: "WARM_APP_SHELL", urls: [
    "/", `${ORIGIN}/public/css/dashboard-extra.css?v=1`, "/api/state/day", "https://cdn.example/x.js", "/admin",
  ] } });
  const saved = [...sw.stores.get("dcc-app-shell-v1").keys()];
  assert.deepStrictEqual(saved.sort(), [`${ORIGIN}/`, `${ORIGIN}/public/css/dashboard-extra.css?v=1`].sort());
});

test("API responses, redirects, and other pages never enter the dashboard cache", async () => {
  const sw = loadWorker();
  assert.strictEqual(await sw.get("/api/state/day"), undefined, "worker does not handle API requests");
  assert.strictEqual(await sw.get("/admin"), undefined, "only the dashboard page is cached");
  assert.strictEqual(await sw.get("https://other.example/public/x.js"), undefined);
  await sw.dispatch("message", { data: { type: "WARM_APP_SHELL", urls: ["/public/login-redirect"] } });
  assert.strictEqual(sw.stores.get("dcc-app-shell-v1")?.size || 0, 0, "a sign-in redirect is not saved as the page");
});

test("sign-out removes the saved dashboard and account context", async () => {
  const sw = loadWorker();
  await sw.get("/public/js/app-config.js");
  assert.strictEqual(sw.stores.get("dcc-app-shell-v1").size, 1);
  await sw.dispatch("message", { data: { type: "CLEAR_APP_SHELL" } });
  assert.strictEqual(sw.stores.has("dcc-app-shell-v1"), false);
  const tour = read("public/js/onboarding-tour.js");
  assert.match(tour, /DCCOfflineShell\.clear\(\)/);
  assert.match(tour, /Promise\.allSettled\(\[dccLogout, clerkLogout, shellCleared\]\)/);
});

test("the dashboard registers the same worker as the Library", () => {
  const html = read("index.html");
  assert.match(html, /<script src="\/public\/js\/offline-shell\.js\?v=[^"]+"><\/script>/);
  assert.match(read("public/js/offline-shell.js"), /serviceWorker\.register\(WORKER\)/);
  assert.match(read("public/js/offline-shell.js"), /var WORKER = "\/library-sw\.js";/);
});

test("offline, the Tasks page Journal and Sketchbook buttons open the day in the Library", () => {
  const tab = read("public/js/vault-tab.js");
  // No network: skip the vault and use the Library, which saves on the device and syncs later.
  assert.match(tab, /if \(navigator\.onLine === false\) \{ openDailyInLibrary\(date, sketch\); return; \}/);
  assert.match(tab, /catch \(_networkError\) \{ openDailyInLibrary\(date, sketch\); return; \}/);
  assert.match(tab, /window\.location\.assign\(`\/library\?day=\$\{day\}\$\{sketch \? "&sketch=1" : ""\}`\)/);
  const library = read("public/js/library-workspace.js");
  assert.match(library, /if \(params\.get\("sketch"\) === "1"\) entry\?\.openSketchbook\?\.\(\);/);
});
