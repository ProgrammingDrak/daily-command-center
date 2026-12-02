// DCC Cloud journal store and routes, the local vault upgrade, and the sync
// target wiring in the Library.
/* global TextEncoder, TextDecoder */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const express = require("express");

const cloud = require("./journal-vault-store");
const mountJournalVault = require("./routes/journal-vault");
const JournalExport = require("./public/js/journal-export");
const JournalTargets = require("./public/js/journal-targets");
const JournalNotebook = require("./public/js/journal-notebook");
const { storeContract } = require("./scripts/journal-vault-contract.cjs");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const DAY = "journal/2026/2026-12-02";

test("memory store obeys the store contract", async (t) => {
  await storeContract(t, (options) => cloud.createMemoryStore(options));
});

test("the hash does not depend on the order of frontmatter keys", () => {
  assert.equal(cloud.hashOf({ a: 1, b: { c: 2, d: 3 } }, "x"), cloud.hashOf({ b: { d: 3, c: 2 }, a: 1 }, "x"));
  assert.notEqual(cloud.hashOf({ a: 1 }, "x"), cloud.hashOf({ a: 1 }, "y"));
});

// A small real server: the routes, a fake session, and no vault at all. A
// route that touched the personal vault would throw here.
async function server({ admin = false } = {}) {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use((req, _res, next) => {
    const userId = Number(req.get("x-test-user") || 0);
    req.session = userId ? { userId, username: `user${userId}` } : {};
    req.workspaceId = userId ? `ws-${userId}` : null;
    next();
  });
  const store = cloud.createMemoryStore();
  mountJournalVault(app, { journalVaultStore: store, isAdminSession: () => admin, getTodayStr: () => "2026-12-02" });
  const listener = http.createServer(app);
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${listener.address().port}/api/journal-vault`;
  const call = async (method, url, { user = 1, body, headers = { "X-DCC-Journal": "1" } } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(user ? { "x-test-user": String(user) } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, store, close: () => new Promise((resolve) => listener.close(resolve)) };
}

test("routes: sign-in, write guard, and the journal life cycle", async (t) => {
  const { call, close } = await server();
  t.after(close);

  await t.test("a request with no session gets 401", async () => {
    assert.equal((await call("GET", "/nodes", { user: 0 })).status, 401);
    assert.equal((await call("POST", "/daily", { user: 0, body: { date: "2026-12-02" } })).status, 401);
  });

  await t.test("a write needs the Library header and must not be cross-site", async () => {
    assert.equal((await call("POST", "/daily", { body: { date: "2026-12-02" }, headers: {} })).status, 403);
    assert.equal((await call("POST", "/daily", { body: { date: "2026-12-02" }, headers: { "X-DCC-Journal": "1", "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await call("PUT", "/settings", { body: { syncTarget: "device" }, headers: {} })).status, 403);
    assert.deepEqual((await call("GET", "/nodes")).body, []);
  });

  await t.test("a day journal is made once, then found", async () => {
    const made = await call("POST", "/daily", { body: { date: "2026-12-02" } });
    assert.equal(made.status, 201);
    assert.equal(made.body.created, true);
    assert.equal(made.body.slug, DAY);
    assert.deepEqual(made.body.node.frontmatter, { type: "journal", title: "2026-12-02", date: "2026-12-02" });
    const again = await call("POST", "/daily", { body: { date: "2026-12-02" } });
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    assert.equal(again.body.node.hash, made.body.node.hash);
    assert.equal((await call("POST", "/daily", { body: { date: "2026-02-30" } })).status, 400);
  });

  await t.test("a save needs the current hash; a stale hash is a conflict", async () => {
    const node = (await call("GET", `/node/${DAY}`)).body;
    const saved = await call("PUT", `/node/${DAY}`, { body: { frontmatter: node.frontmatter, body: "First words", expectedHash: node.hash } });
    assert.equal(saved.status, 200);
    assert.notEqual(saved.body.hash, node.hash);
    const stale = await call("PUT", `/node/${DAY}`, { body: { frontmatter: node.frontmatter, body: "Old device", expectedHash: node.hash } });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { error: "conflict", currentHash: saved.body.hash });
    assert.equal((await call("GET", `/node/${DAY}`)).body.body, "First words");
    assert.equal((await call("PUT", `/node/${DAY}`, { body: { frontmatter: {}, body: "x" } })).status, 400);
    assert.equal((await call("PUT", "/node/journal/2026/2026-01-01", { body: { frontmatter: {}, body: "x", expectedHash: "none" } })).status, 404);
  });

  await t.test("a notebook keeps an address that a device made offline", async () => {
    const slug = "journal/2026/notebooks/field-notes-a1b2c3";
    const made = await call("POST", "/journal", { body: { kind: "notebook", title: "  Field   notes ", slug } });
    assert.equal(made.status, 201);
    assert.equal(made.body.slug, slug);
    assert.equal(made.body.node.frontmatter.title, "Field notes");
    assert.equal(made.body.node.frontmatter.journal_kind, "notebook");
    assert.equal((await call("POST", "/journal", { body: { kind: "notebook", title: "Field notes", slug } })).body.created, false);
    const auto = await call("POST", "/journal", { body: { kind: "notebook", title: "Ideas" } });
    assert.match(auto.body.slug, /^journal\/2026\/notebooks\/ideas-[0-9a-f]{6}$/);
    assert.equal((await call("POST", "/journal", { body: { kind: "notebook", title: "x", slug: "people/someone" } })).status, 400);
    assert.equal((await call("POST", "/journal", { body: { kind: "task", title: "x" } })).status, 400);
  });

  await t.test("drawing pages go from one journal to another", async () => {
    const pages = JournalNotebook.pack("", [[{ color: "#292722", size: 3, points: [[2, 4], [8, 10]] }]]);
    const out = await call("POST", "/journal-pages", { body: { target: DAY, pages, position: "end" } });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.added, 1);
    assert.equal(JournalNotebook.unpack(out.body.node.body).pages.length, 1);
    assert.match(out.body.node.body, /^First words/);
    assert.equal((await call("POST", "/journal-pages", { body: { target: "journal/2026/2026-01-01", pages, position: "end" } })).status, 404);
    assert.equal((await call("POST", "/journal-pages", { body: { target: DAY, pages, position: "middle" } })).status, 400);
  });

  await t.test("a second account cannot read, change, or delete the first account's journals", async () => {
    assert.deepEqual((await call("GET", "/nodes", { user: 2 })).body, []);
    assert.equal((await call("GET", `/node/${DAY}`, { user: 2 })).status, 404);
    assert.equal((await call("DELETE", `/node/${DAY}`, { user: 2 })).status, 404);
    const mine = (await call("GET", `/node/${DAY}`)).body;
    assert.equal((await call("PUT", `/node/${DAY}`, { user: 2, body: { frontmatter: mine.frontmatter, body: "taken", expectedHash: mine.hash } })).status, 404);
    // The same address is a different note for the second account.
    const theirs = await call("POST", "/daily", { user: 2, body: { date: "2026-12-02" } });
    assert.equal(theirs.body.created, true);
    assert.equal(theirs.body.node.body, "");
    assert.equal((await call("GET", `/node/${DAY}`)).body.hash, mine.hash);
  });

  await t.test("delete removes the note; the address can be used again", async () => {
    // A delete from a device that saw an older version does not remove this one.
    assert.equal((await call("DELETE", `/node/${DAY}?expectedHash=an-older-hash`)).status, 409);
    assert.equal((await call("GET", `/node/${DAY}`)).status, 200);
    assert.equal((await call("DELETE", `/node/${DAY}`)).status, 200);
    assert.equal((await call("GET", `/node/${DAY}`)).status, 404);
    assert.equal((await call("DELETE", `/node/${DAY}`)).status, 404);
    assert.equal((await call("POST", "/daily", { body: { date: "2026-12-02" } })).body.created, true);
    assert.equal((await call("GET", `/node/${DAY}`, { user: 2 })).status, 200);
  });

  await t.test("settings: DCC Cloud by default, the account can choose device only", async () => {
    const first = (await call("GET", "/settings")).body;
    assert.equal(first.syncTarget, "cloud");
    assert.equal(first.fixed, false);
    assert.equal(first.usage.quota, 250 * 1024 * 1024);
    assert.ok(first.usage.bytes > 0);
    assert.equal((await call("PUT", "/settings", { body: { syncTarget: "device" } })).body.syncTarget, "device");
    assert.equal((await call("GET", "/settings")).body.syncTarget, "device");
    assert.equal((await call("GET", "/settings", { user: 2 })).body.syncTarget, "cloud");
    for (const bad of ["vault", "github", "", null]) assert.equal((await call("PUT", "/settings", { body: { syncTarget: bad } })).status, 400);
  });
});

test("the owner's target is the personal vault and it is fixed", async (t) => {
  const { call, close } = await server({ admin: true });
  t.after(close);
  const settings = (await call("GET", "/settings")).body;
  assert.equal(settings.syncTarget, "vault");
  assert.equal(settings.fixed, true);
});

test("a full quota refuses the write with a clear reason", async (t) => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use((req, _res, next) => { req.session = { userId: 1 }; req.workspaceId = "ws-1"; next(); });
  mountJournalVault(app, { journalVaultStore: cloud.createMemoryStore({ quotaBytes: 400 }), getTodayStr: () => "2026-12-02" });
  const listener = http.createServer(app);
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const url = `http://127.0.0.1:${listener.address().port}/api/journal-vault`;
  const headers = { "Content-Type": "application/json", "X-DCC-Journal": "1" };
  const made = await (await fetch(`${url}/daily`, { method: "POST", headers, body: JSON.stringify({ date: "2026-12-02" }) })).json();
  const res = await fetch(`${url}/node/${DAY}`, {
    method: "PUT", headers, body: JSON.stringify({ frontmatter: made.node.frontmatter, body: "x".repeat(500), expectedHash: made.node.hash })
  });
  assert.equal(res.status, 413);
  const body = await res.json();
  assert.equal(body.code, "quota");
  assert.equal(body.quota, 400);
  assert.match(body.error, /safe on this device/);
});

test("export: a stored zip with correct checksums and one file for each journal", () => {
  assert.equal(JournalExport.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const files = JournalExport.libraryFiles([
    { slug: DAY, frontmatter: { date: "2026-12-02" }, body: "Day text", dirty: false },
    { slug: "journal/2026/notebooks/ideas-a1b2c3", frontmatter: { title: "Ideas / plans" }, body: "Notebook text", dirty: true },
    { slug: "journal/2026/notebooks/ideas-d4e5f6", frontmatter: { title: "Ideas / plans" }, body: "Second", dirty: false }
  ]);
  assert.deepEqual(files.map((f) => f.name), [
    "journals/2026-12-02.md", "notebooks/Ideas - plans.md", "notebooks/Ideas - plans-ideas-d4e5f6.md", "index.json"
  ]);
  const zip = JournalExport.zip(files, new Date(2026, 11, 2, 9, 30, 0));
  const view = new DataView(zip.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50, "starts with a local file header");
  const end = zip.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50, "ends with the end record");
  assert.equal(view.getUint16(end + 10, true), 4);
  const central = view.getUint32(end + 16, true);
  assert.equal(view.getUint32(central, true), 0x02014b50);
  assert.equal(view.getUint32(central + 16, true), JournalExport.crc32(new TextEncoder().encode("Day text")));
  assert.equal(new TextDecoder().decode(zip.slice(30 + 22, 30 + 22 + 8)), "Day text");
});

test("sync targets: four targets, one wording constant", async () => {
  assert.deepEqual(Object.keys(JournalTargets.DEFS), ["vault", "cloud", "device", "github"]);
  assert.ok(JournalTargets.COPY_SETS[JournalTargets.SYNC_COPY]);
  assert.ok(Object.keys(JournalTargets.COPY_SETS).length >= 3);
  for (const set of Object.values(JournalTargets.COPY_SETS))
    assert.deepEqual(Object.keys(set), Object.keys(JournalTargets.copy), "each wording set has the same keys");
  // The owner's status text does not change.
  assert.equal(JournalTargets.COPY_SETS.plain.synced("vault"), "Synced to vault");
  assert.equal(JournalTargets.COPY_SETS.plain.connected("vault"), "Vault connected");

  const calls = [];
  const request = async (url, options = {}) => { calls.push({ url, ...options }); return {}; };
  const cloudTarget = JournalTargets.create("cloud", { request });
  await cloudTarget.write({ slug: DAY, frontmatter: { type: "journal" }, body: "b", hash: "h" });
  await cloudTarget.createDay("2026-12-02");
  await cloudTarget.list();
  assert.equal(calls[0].url, "/api/journal-vault/node/journal/2026/2026-12-02");
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].headers["X-DCC-Journal"], "1");
  assert.equal(JSON.parse(calls[0].body).expectedHash, "h");
  assert.equal(calls[1].url, "/api/journal-vault/daily");
  assert.ok(calls.every((call) => !call.url.startsWith("/api/vault")), "DCC Cloud never calls the personal vault");
  const vaultTarget = JournalTargets.create("vault", { request });
  await vaultTarget.createNotebook({ title: "T" });
  assert.equal(calls.at(-1).url, "/api/vault/journal");
  const device = JournalTargets.create("device", { request });
  assert.equal(device.remote, false);
  assert.equal(device.write, undefined, "device only has no remote calls");
  // A note that is already gone counts as deleted.
  const gone = JournalTargets.create("cloud", { request: async () => { throw Object.assign(new Error("not found"), { status: 404 }); } });
  await gone.remove(DAY);
  await assert.rejects(JournalTargets.create("cloud", { request: async () => { throw Object.assign(new Error("down"), { status: 503 }); } }).remove(DAY));
  assert.throws(() => JournalTargets.create("dropbox", { request }));
});

test("the local vault upgrade adds a store and keeps every version 1 record", () => {
  const drafts = read("public/js/journal-drafts.js");
  assert.match(drafts, /indexedDB\.open\(name, 2\)/);
  assert.match(drafts, /if \(!db\.objectStoreNames\.contains\("records"\)\) db\.createObjectStore\("records", \{ keyPath: "slug" \}\)/);
  assert.match(drafts, /if \(!db\.objectStoreNames\.contains\("meta"\)\) db\.createObjectStore\("meta", \{ keyPath: "key" \}\)/);
  assert.doesNotMatch(drafts, /deleteObjectStore|\.clear\(\)/, "the upgrade never deletes local journals");
});

test("the Library is open to each account and talks to its own target only", () => {
  const serverSource = read("server.js"), workspace = read("public/js/library-workspace.js");
  assert.match(serverSource, /app\.get\(\["\/library", "\/library\.html"\], \(_req, res\) =>/);
  assert.match(serverSource, /require\("\.\/routes\/journal-vault"\)\(app, ctx\);/);
  assert.match(read("pg-schema.js"), /require\("\.\/journal-vault-store"\)\.SCHEMA_SQL/);
  // Journal reads and writes go through the target. The only direct vault URLs
  // left are owner-only tools: attachments and the old Ink conversion.
  const direct = [...workspace.matchAll(/"\/api\/vault\/([a-z-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(direct)].sort(), ["attach", "journal", "journal-ink-convert"]);
  assert.match(workspace, /if \(!navigator\.onLine \|\| blocked \|\| !window\.InkMigration \|\| !target\.oldInk\) return;/);
  assert.match(workspace, /upload: target\.attach \? upload : undefined/);
  assert.match(workspace, /if \(me\.personalVault === true\) id = "vault";/);
  // An account without the vault is sent to its own Library for the day journal.
  assert.match(read("public/js/vault-tab.js"), /window\.location\.assign\("\/library" \+ day\)/);
  const html = read("library.html"), worker = read("library-sw.js");
  for (const file of ["journal-targets.js", "journal-export.js"]) {
    assert.match(html, new RegExp(file.replace(".", "\\.")));
    assert.match(worker, new RegExp(`"/public/js/${file.replace(".", "\\.")}"`));
  }
  assert.ok(html.indexOf("journal-targets.js") < html.indexOf("library-workspace.js"));
});
