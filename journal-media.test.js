// Journal photos for accounts without the personal vault: the DCC Cloud media
// routes, the device helpers, and the wiring in the Library.
/* global FormData, Blob */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const express = require("express");

const cloud = require("./journal-vault-store");
const mountJournalVault = require("./routes/journal-vault");
const JournalMedia = require("./public/js/journal-media");
const JournalTargets = require("./public/js/journal-targets");
const { jpeg, PHONE, LAPTOP } = require("./scripts/journal-vault-contract.cjs");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const HASH = "a".repeat(64);

// The real routes, a fake session, and no vault. A route that touched the
// personal vault would throw here.
async function server(storeOptions) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const userId = Number(req.get("x-test-user") || 0);
    req.session = userId ? { userId } : {};
    req.workspaceId = userId ? `ws-${userId}` : null;
    next();
  });
  const store = cloud.createMemoryStore(storeOptions);
  mountJournalVault(app, { journalVaultStore: store, isAdminSession: () => false });
  const listener = http.createServer(app);
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${listener.address().port}/api/journal-vault`;
  const call = async (method, url, { user = 1, form, headers = { "X-DCC-Journal": "1" } } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(user ? { "x-test-user": String(user) } : {}), ...headers }, body: form });
    const type = res.headers.get("content-type") || "";
    return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { call, store, close: () => new Promise((resolve) => listener.close(resolve)) };
}
function photoForm({ lowres = jpeg(800), device = PHONE, ...fields } = {}) {
  const form = new FormData();
  const all = { name: "beach.png", mime: "image/png", bytes: "4200000", width: "4000", height: "3000", ...fields };
  for (const [key, value] of Object.entries(all)) form.append(key, value);
  if (device) {
    form.append("deviceId", device.id);
    form.append("deviceLabel", device.label);
  }
  if (lowres) form.append("lowres", new Blob([lowres], { type: "image/jpeg" }), "lowres.jpg");
  return form;
}

test("media routes: a photo's reduced copy, manifest and holders", async (t) => {
  const { call, close } = await server();
  t.after(close);

  await t.test("no session gets 401; a write needs the Library header", async () => {
    assert.equal((await call("GET", "/media", { user: 0 })).status, 401);
    assert.equal((await call("GET", `/media/${HASH}`, { user: 0 })).status, 401);
    assert.equal((await call("PUT", `/media/${HASH}`, { user: 0, form: photoForm() })).status, 401);
    assert.equal((await call("PUT", `/media/${HASH}`, { form: photoForm(), headers: {} })).status, 403);
    assert.equal((await call("PUT", `/media/${HASH}`, { form: photoForm(), headers: { "X-DCC-Journal": "1", "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await call("DELETE", `/media/${HASH}/holders/${PHONE.id}`, { headers: {} })).status, 403);
    assert.deepEqual((await call("GET", "/media")).body.media, []);
  });

  await t.test("a device adds a photo; the cloud serves the reduced copy as a JPEG", async () => {
    const put = await call("PUT", `/media/${HASH}`, { form: photoForm() });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body.media.holders.map((h) => [h.device, h.label]), [[PHONE.id, "Phone"]]);
    assert.deepEqual(put.body.usage, { bytes: 800, quota: cloud.MEDIA_QUOTA_BYTES });
    const got = await call("GET", `/media/${HASH}`);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, jpeg(800));
    assert.equal(got.headers.get("content-type"), "image/jpeg");
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.match(got.headers.get("cache-control"), /^private, .*immutable/);
    assert.match(got.headers.get("content-security-policy"), /sandbox/);
    const manifest = (await call("GET", `/media/${HASH}/manifest`)).body;
    assert.deepEqual({ hash: manifest.hash, name: manifest.name, mime: manifest.mime, bytes: manifest.bytes, width: manifest.width, lowres: manifest.lowres },
      { hash: HASH, name: "beach.png", mime: "image/png", bytes: 4200000, width: 4000, lowres: true });
  });

  await t.test("a second device adds itself with no copy; a holder can leave", async () => {
    const second = await call("PUT", `/media/${HASH}`, { form: photoForm({ lowres: null, device: LAPTOP }) });
    assert.equal(second.body.media.holders.length, 2);
    assert.equal(second.body.usage.bytes, 800);
    const left = await call("DELETE", `/media/${HASH}/holders/${LAPTOP.id}`);
    assert.deepEqual(left.body.holders.map((h) => h.device), [PHONE.id]);
    assert.equal((await call("DELETE", `/media/${HASH}/holders/${LAPTOP.id}`)).status, 404);
  });

  await t.test("a second account cannot see, read, or change the photo", async () => {
    assert.deepEqual((await call("GET", "/media", { user: 2 })).body.media, []);
    assert.equal((await call("GET", `/media/${HASH}`, { user: 2 })).status, 404);
    assert.equal((await call("GET", `/media/${HASH}/manifest`, { user: 2 })).status, 404);
    assert.equal((await call("DELETE", `/media/${HASH}/holders/${PHONE.id}`, { user: 2 })).status, 404);
    assert.equal((await call("GET", `/media/${HASH}/manifest`)).body.holders.length, 1);
  });

  await t.test("bad input is refused with a reason", async () => {
    assert.equal((await call("GET", "/media/not-a-hash")).status, 400);
    assert.equal((await call("PUT", "/media/" + "b".repeat(64), { form: photoForm({ mime: "video/mp4" }) })).status, 400);
    assert.equal((await call("PUT", "/media/" + "b".repeat(64), { form: photoForm({ lowres: Buffer.from("<script>alert(1)</script>") }) })).status, 400);
    const big = await call("PUT", "/media/" + "b".repeat(64), { form: photoForm({ lowres: jpeg(cloud.LOWRES_MAX_BYTES + 1) }) });
    assert.equal(big.status, 413);
    assert.equal(big.body.code, "lowres_too_large");
    assert.equal((await call("GET", "/media/" + "b".repeat(64) + "/manifest")).status, 404);
  });

  await t.test("settings report photo usage", async () => {
    const settings = (await call("GET", "/settings")).body;
    assert.deepEqual(settings.mediaUsage, { bytes: 800, quota: cloud.MEDIA_QUOTA_BYTES });
  });
});

test("a full photo quota refuses the copy with a code that the device understands", async (t) => {
  const { call, close } = await server({ mediaQuotaBytes: 1000 });
  t.after(close);
  assert.equal((await call("PUT", `/media/${HASH}`, { form: photoForm({ lowres: jpeg(700) }) })).status, 200);
  const full = await call("PUT", "/media/" + "c".repeat(64), { form: photoForm({ lowres: jpeg(400) }) });
  assert.equal(full.status, 413);
  assert.equal(full.body.code, "media_quota");
  assert.equal(full.body.quota, 1000);
  assert.match(full.body.error, /safe on this device/);
  assert.match(read("public/js/journal-media.js"), /\["media_quota", "media_count"\]\.includes\(error\.data\?\.code\)/);
});

test("a new photo needs a copy or a device; the device id in a delete is checked", async (t) => {
  const { call, close } = await server();
  t.after(close);
  const empty = await call("PUT", `/media/${HASH}`, { form: photoForm({ lowres: null, device: null }) });
  assert.equal(empty.status, 400);
  assert.deepEqual((await call("GET", "/media")).body.media, [], "no empty manifest is made");
  assert.equal((await call("DELETE", `/media/${HASH}/holders/x`)).status, 400);
});

test("export keeps photos as references and makes the same archive as the byte version", async () => {
  const JournalExport = require("./public/js/journal-export");
  const now = new Date(2026, 11, 2, 10, 30, 0);
  const photo = jpeg(5000);
  const asBytes = JournalExport.zip([{ name: "journals/2026-12-02.md", text: "hello" }, { name: "photos/a.jpg", bytes: new Uint8Array(photo) }], now);
  const blob = await JournalExport.zipBlob([{ name: "journals/2026-12-02.md", text: "hello" }, { name: "photos/a.jpg", blob: new Blob([photo]) }], now);
  assert.equal(blob.type, "application/zip");
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.from(asBytes));
  // The photo store gives the export a reference, not a copy of the bytes.
  assert.match(read("public/js/journal-media.js"), /out\.push\(\{ name: exportName\(record\), blob: record\.full \}\)/);
});

test("the schema keeps photos apart for each account and is safe to run again", () => {
  for (const table of ["journal_media", "journal_media_holders", "journal_media_lowres"])
    assert.match(cloud.SCHEMA_SQL, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`));
  assert.match(cloud.SCHEMA_SQL, /PRIMARY KEY \(user_id, hash\)/);
  assert.match(cloud.SCHEMA_SQL, /PRIMARY KEY \(user_id, hash, device_id\)/);
  assert.doesNotMatch(cloud.SCHEMA_SQL, /\b(DROP|ALTER|DELETE|TRUNCATE)\b/i);
  // Each media query is scoped by the account.
  const sql = read("journal-vault-store.js").match(/"(?:SELECT|INSERT|UPDATE|DELETE)[^"]*journal_media[^"]*"|`\s*INSERT INTO journal_media[^`]*`/g);
  assert.ok(sql.length >= 8);
  for (const query of sql) assert.match(query, /user_id/, query);
});

test("device helpers: reduced size, device name, export name", () => {
  assert.deepEqual(JournalMedia.fit(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(JournalMedia.fit(3000, 4000, 1600), { width: 1200, height: 1600 });
  assert.deepEqual(JournalMedia.fit(800, 600, 1600), { width: 800, height: 600 }, "a small photo is not made larger");
  assert.deepEqual(JournalMedia.fit(10000, 1, 1600), { width: 1600, height: 1 });
  assert.equal(JournalMedia.LOWRES_MAX_BYTES, cloud.LOWRES_MAX_BYTES);
  assert.equal(JournalMedia.deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), "iPhone (Safari)");
  assert.equal(JournalMedia.deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36 Edg/142.0"), "Windows computer (Edge)");
  assert.equal(JournalMedia.deviceLabel("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/142.0 Mobile Safari/537.36"), "Android phone (Chrome)");
  assert.equal(JournalMedia.deviceLabel(""), "Device");
  for (const label of [JournalMedia.deviceLabel("x".repeat(500)), JournalMedia.deviceLabel("Macintosh Firefox/140")])
    assert.ok(label.length > 0 && label.length <= 60, label);
  assert.equal(JournalMedia.exportName({ hash: HASH, name: "Beach: day?.PNG", mime: "image/png" }), "photos/aaaaaaaaaaaa-Beach- day-.PNG");
  assert.equal(JournalMedia.exportName({ hash: HASH, name: "../../evil", mime: "image/jpeg" }), "photos/aaaaaaaaaaaa-evil.jpeg");
  assert.equal(JournalMedia.exportName({ hash: HASH, name: "", mime: "image/webp" }), "photos/aaaaaaaaaaaa-photo.webp");
  assert.match(JournalMedia.safetyLine(1), /^Full file on 1 device only: 1 photo\./);
  assert.match(JournalMedia.safetyLine(3), /3 photos\. Export all to make a backup$/);
  assert.match(JournalMedia.safetyLine(2, false), /open the Library on that device/);
});

test("the full file stays on the device: only the reduced copy is in the upload", () => {
  const source = read("public/js/journal-media.js");
  const sync = source.slice(source.indexOf("async function sync()"), source.indexOf("async function want("));
  assert.match(sync, /form\.append\("lowres", record\.lowres/);
  assert.doesNotMatch(sync, /record\.full[,)]/, "the full file is never put in a request");
  assert.doesNotMatch(source, /api\/vault\//, "this module never talks to the personal vault");
  // The routes have no way to take an original.
  const routes = read("routes/journal-vault.js");
  assert.match(routes, /fileSize: cloud\.LOWRES_MAX_BYTES/);
  assert.match(routes, /\.single\("lowres"\)/);
  assert.doesNotMatch(routes, /require\("[^"]*(?:routes\/vault|\/vault-|mycelium)[^"]*"\)/i);
});

test("the Library uses the device store for accounts without the vault", () => {
  const workspace = read("public/js/library-workspace.js");
  assert.equal(JournalTargets.DEFS.vault.attach, true);
  assert.equal(JournalTargets.DEFS.cloud.attach, "device");
  assert.equal(JournalTargets.DEFS.device.attach, "device");
  // The vault upload is not reached when the target keeps photos on the device.
  const upload = workspace.slice(workspace.indexOf("const upload = async (file)"), workspace.indexOf("entry = JournalSurface.mount("));
  assert.ok(upload.indexOf('target.attach === "device"') < upload.indexOf("/api/vault/attach"));
  assert.match(upload, /await media\.add\(file\)[\s\S]*return \{ ref: "media:sha256:" \+ saved\.hash \}/);
  // Only DCC Cloud gets the reduced copies. "Device only" sends nothing.
  assert.match(workspace, /async function syncMedia\(\) \{\s*if \(!media \|\| target\.id !== "cloud" \|\| /);
  // The resolver follows the target. The vault account has no resolver.
  assert.match(workspace, /if \(!media \|\| target\.id === "vault"\) \{\s*delete window\.DCCJournalMedia;\s*return;/);
  assert.match(workspace, /target = Targets\.create\(id, \{ request: api, github: [^\n]+\}\);\s*await useMedia\(\);/);
  // The account is checked before a delete or a photo goes to the target.
  const run = workspace.slice(workspace.indexOf("syncing = (async () => {"));
  assert.ok(run.indexOf("await checkAccount();") > 0);
  assert.ok(run.indexOf("await checkAccount();") < run.indexOf("await sendDeletes();"));
  assert.ok(run.indexOf("await sendDeletes();") < run.indexOf("await syncMedia();"));
  assert.match(workspace, /await media\.exportFiles\(\)/);
  // The display asks one resolver for the address, with the vault as the default.
  assert.match(read("public/js/completion-memories.js"), /const resolve = window\.DCCJournalMedia\?\.src;/);
  assert.match(read("public/js/journal-sketchbook.js"), /window\.DCCJournalMedia\?\.src\?\.\(hash\) \|\| "\/api\/vault\/media\/" \+ hash \+ "\?variant=auto"/);
  assert.equal((read("public/js/journal-sketchbook.js").match(/\/api\/vault\/media\//g) || []).length, 1);
  // The page loads the module, and the offline shell has it.
  assert.match(read("library.html"), /journal-targets\.js\?v=github-1"><\/script>\s*<script src="\/public\/js\/journal-media\.js\?v=relay-1">/);
  assert.match(read("library-sw.js"), /dcc-library-shell-v7/);
  assert.match(read("library-sw.js"), /"\/public\/js\/journal-media\.js"/);
});
