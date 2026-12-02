// The relay: a full photo file goes from one device to a second device of the
// same account. The server holds the bytes only until the pickup.
/* global FormData, Blob */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");

const cloud = require("./journal-vault-store");
const mountJournalVault = require("./routes/journal-vault");
const { jpeg, PHONE, LAPTOP } = require("./scripts/journal-vault-contract.cjs");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const FILE = Buffer.from("full-resolution bytes ".repeat(200));
const HASH = crypto.createHash("sha256").update(FILE).digest("hex");

async function server(storeOptions) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const userId = Number(req.get("x-test-user") || 0);
    req.session = userId ? { userId } : {};
    next();
  });
  const store = cloud.createMemoryStore(storeOptions);
  mountJournalVault(app, { journalVaultStore: store, isAdminSession: () => false });
  const listener = http.createServer(app);
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${listener.address().port}/api/journal-vault`;
  const call = async (method, url, { user = 1, json, form, headers = { "X-DCC-Journal": "1" } } = {}) => {
    const res = await fetch(base + url, {
      method, body: json ? JSON.stringify(json) : form,
      headers: { ...(user ? { "x-test-user": String(user) } : {}), ...(json ? { "Content-Type": "application/json" } : {}), ...headers }
    });
    const type = res.headers.get("content-type") || "";
    return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { call, store, close: () => new Promise((resolve) => listener.close(resolve)) };
}
const fileForm = (bytes, device = PHONE) => {
  const form = new FormData();
  if (device) form.append("deviceId", device.id);
  form.append("file", new Blob([bytes]), "file");
  return form;
};

test("relay routes: ask, send, pick up, remove", async (t) => {
  const { call, store, close } = await server();
  t.after(close);
  await store.putMedia(1, { hash: HASH, name: "full.jpg", mime: "image/jpeg", bytes: FILE.length, width: 4000, height: 3000 }, jpeg(50), PHONE);

  await t.test("no session gets 401; a write needs the Library header", async () => {
    assert.equal((await call("GET", `/relay?device=${LAPTOP.id}`, { user: 0 })).status, 401);
    assert.equal((await call("GET", `/relay/${HASH}`, { user: 0 })).status, 401);
    assert.equal((await call("POST", "/relay/requests", { user: 0, json: { hashes: [HASH], deviceId: LAPTOP.id } })).status, 401);
    assert.equal((await call("POST", "/relay/requests", { json: { hashes: [HASH], deviceId: LAPTOP.id }, headers: {} })).status, 403);
    assert.equal((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE), headers: {} })).status, 403);
    assert.equal((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE), headers: { "X-DCC-Journal": "1", "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await call("DELETE", `/relay/${HASH}`, { headers: {} })).status, 403);
    assert.equal((await call("GET", "/relay")).status, 400, "a device id is required");
    assert.equal((await call("GET", "/relay?device=x")).status, 400);
  });

  await t.test("a file that nobody asked for is refused", async () => {
    assert.equal((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE) })).status, 404);
  });

  await t.test("the laptop asks; the phone sees the request and sends the file", async () => {
    assert.deepEqual((await call("POST", "/relay/requests", { json: { hashes: [HASH, "f".repeat(64)], deviceId: LAPTOP.id } })).body, { requested: 1 });
    const phone = (await call("GET", `/relay?device=${PHONE.id}`)).body;
    assert.deepEqual(phone.wanted, [{ hash: HASH, bytes: FILE.length }]);
    assert.deepEqual(phone.usage, { bytes: 0, quota: cloud.RELAY_QUOTA_BYTES });
    assert.equal(phone.fileMaxBytes, cloud.RELAY_FILE_MAX_BYTES);
    assert.equal((await call("GET", `/relay/${HASH}`)).status, 404, "no bytes before the upload");

    const wrong = await call("PUT", `/relay/${HASH}`, { form: fileForm(Buffer.from("x".repeat(FILE.length))) });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, "hash_mismatch");
    assert.equal((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE, null) })).status, 400, "a device id is required");
    assert.deepEqual((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE) })).body, { stored: true });
  });

  await t.test("the laptop picks up the exact bytes as a download", async () => {
    const laptop = (await call("GET", `/relay?device=${LAPTOP.id}`)).body;
    assert.deepEqual(laptop.ready.map((r) => [r.hash, r.size, r.mime, r.name]), [[HASH, FILE.length, "image/jpeg", "full.jpg"]]);
    assert.equal(laptop.usage.bytes, FILE.length);
    const got = await call("GET", `/relay/${HASH}`);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, FILE);
    assert.equal(got.headers.get("content-type"), "application/octet-stream");
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.equal(got.headers.get("content-disposition"), "attachment");
    assert.match(got.headers.get("cache-control"), /no-store/);
  });

  await t.test("a second account cannot see, read, fill, or remove the slot", async () => {
    assert.deepEqual((await call("GET", `/relay?device=${LAPTOP.id}`, { user: 2 })).body.ready, []);
    assert.equal((await call("GET", `/relay/${HASH}`, { user: 2 })).status, 404);
    assert.deepEqual((await call("POST", "/relay/requests", { user: 2, json: { hashes: [HASH], deviceId: LAPTOP.id } })).body, { requested: 0 });
    assert.equal((await call("PUT", `/relay/${HASH}`, { user: 2, form: fileForm(FILE) })).status, 404);
    assert.equal((await call("DELETE", `/relay/${HASH}`, { user: 2 })).status, 404);
    assert.equal((await call("GET", `/relay/${HASH}`)).status, 200);
  });

  await t.test("pickup removes the bytes at once", async () => {
    assert.equal((await call("DELETE", `/relay/${HASH}`)).status, 200);
    assert.equal((await call("GET", `/relay/${HASH}`)).status, 404);
    assert.equal((await call("GET", `/relay?device=${LAPTOP.id}`)).body.usage.bytes, 0);
    assert.equal((await call("DELETE", `/relay/${HASH}`)).status, 404);
  });
});

test("a full relay refuses the file with a code that the device understands", async (t) => {
  const { call, store, close } = await server({ relayQuotaBytes: FILE.length - 1 });
  t.after(close);
  await store.putMedia(1, { hash: HASH, name: "full.jpg", mime: "image/jpeg", bytes: FILE.length }, null, PHONE);
  await call("POST", "/relay/requests", { json: { hashes: [HASH], deviceId: LAPTOP.id } });
  const full = await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE) });
  assert.equal(full.status, 413);
  assert.equal(full.body.code, "relay_quota");
  assert.match(read("public/js/journal-media.js"), /error\.data\?\.code === "relay_quota"/);
});

test("one account moves one relay file at a time", async (t) => {
  const { call, store, close } = await server();
  t.after(close);
  await store.putMedia(1, { hash: HASH, name: "full.jpg", mime: "image/jpeg", bytes: FILE.length }, null, PHONE);
  await call("POST", "/relay/requests", { json: { hashes: [HASH], deviceId: LAPTOP.id } });
  assert.deepEqual((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE) })).body, { stored: true });
  assert.deepEqual((await call("PUT", `/relay/${HASH}`, { form: fileForm(FILE) })).body, { stored: false }, "a filled slot does not read the body again");
  // A slow read holds the account. The second request gets 429 and a code.
  const readNow = store.relayRead;
  store.relayRead = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return readNow(...args);
  };
  const both = await Promise.all([call("GET", `/relay/${HASH}`), call("GET", `/relay/${HASH}`)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
  assert.equal(both.find((r) => r.status === 429).body.code, "relay_busy");
  // A different account is not held.
  const [mine, other] = await Promise.all([call("GET", `/relay/${HASH}`), call("GET", `/relay/${HASH}`, { user: 2 })]);
  assert.deepEqual([mine.status, other.status], [200, 404]);
  assert.equal((await call("GET", `/relay/${HASH}`)).status, 200, "the hold ends with the request");
});

test("an upload that is too large for the photo is refused before the body is read", async (t) => {
  const { call, store, close } = await server();
  t.after(close);
  await store.putMedia(1, { hash: HASH, name: "full.jpg", mime: "image/jpeg", bytes: FILE.length }, null, PHONE);
  await call("POST", "/relay/requests", { json: { hashes: [HASH], deviceId: LAPTOP.id } });
  const large = await call("PUT", `/relay/${HASH}`, { form: fileForm(Buffer.alloc(FILE.length + 8192)) });
  assert.equal(large.status, 400);
  assert.equal(large.body.code, "hash_mismatch");
  const route = read("routes/journal-vault.js");
  const put = route.slice(route.indexOf("app.put(`${PREFIX}/relay/:hash`"));
  assert.ok(put.indexOf("store.relaySlot(userId, hash)") < put.indexOf("readRelayForm(req, res)"));
});

test("relay limits and schema", () => {
  assert.equal(cloud.RELAY_FILE_MAX_BYTES, 25 * 1024 * 1024);
  assert.equal(cloud.RELAY_SLOT_DAYS, 7);
  assert.match(cloud.SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS journal_relay_slots \(/);
  assert.match(cloud.SCHEMA_SQL, /CREATE INDEX IF NOT EXISTS journal_relay_slots_expiry/);
  assert.doesNotMatch(cloud.SCHEMA_SQL, /\b(DROP|ALTER|TRUNCATE)\b/i);
  // Each relay query is scoped by the account, except the removal of expired slots.
  const sql = read("journal-vault-store.js").match(/(?:"|`)\s*(?:SELECT|INSERT|UPDATE|DELETE)[^"`]*journal_relay_slots[^"`]*(?:"|`)/g);
  assert.ok(sql.length >= 7);
  for (const query of sql) assert.ok(/user_id/.test(query) || /^"DELETE FROM journal_relay_slots WHERE expires_at <= \$1"$/.test(query), query);
  assert.match(read("routes/journal-vault.js"), /fileSize: cloud\.RELAY_FILE_MAX_BYTES/);
});

test("the device checks the bytes, stores them, and only then removes the slot", () => {
  const source = read("public/js/journal-media.js");
  const relay = source.slice(source.indexOf("async function relay()"), source.indexOf("const list ="));
  const check = relay.indexOf('root.crypto.subtle.digest("SHA-256", buffer)) === item.hash');
  const put = relay.indexOf('store("readwrite"');
  const remove = relay.indexOf('method: "DELETE"');
  assert.ok(check > 0 && check < put && put < remove);
  assert.match(relay, /synced: false/, "the next sync adds the device to the holders list");
  // The Library runs the relay for DCC Cloud only, after the account check.
  const workspace = read("public/js/library-workspace.js");
  const tick = workspace.slice(workspace.indexOf("async function relayTick()"), workspace.indexOf("let mediaFullUntil"));
  assert.match(tick, /target\.id !== "cloud" \|\| !targetVerified \|\| blocked/);
  assert.ok(tick.indexOf("await checkAccount();") < tick.indexOf("await media.relay();"));
  assert.match(workspace, /await media\.want\(missing\)/);
});
