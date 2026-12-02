// The DCC Cloud journal store on real Postgres: same contract as the memory
// store, plus the schema and a concurrent-save check.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureDb } = require("./scripts/task-attachment-test-db.cjs");
const cloud = require("./journal-vault-store");
const { storeContract } = require("./scripts/journal-vault-contract.cjs");

test("DCC Cloud journal store on Postgres", { skip: !(process.env.DCC_ATTACHMENT_TEST_DATABASE_URL || process.env.DCC_TEST_DATABASE_URL) }, async (t) => {
  const fixture = await createFixtureDb();
  t.after(fixture.cleanup);
  const { pool } = fixture;
  // The schema must be safe to run again on each server start.
  await pool.query(cloud.SCHEMA_SQL);
  await pool.query(cloud.SCHEMA_SQL);

  await storeContract(t, (options) => cloud.createPgStore(pool, options));

  await t.test("two saves with the same base hash: one wins, one is a conflict", async () => {
    const store = cloud.createPgStore(pool);
    const slug = "journal/2026/2026-10-10";
    const fm = { type: "journal", title: "2026-10-10", date: "2026-10-10" };
    const { node } = await store.create(1, "ws-1", { slug, frontmatter: fm, body: "" });
    const results = await Promise.all(["phone", "laptop"].map((body) => store.write(1, { slug, frontmatter: fm, body, expectedHash: node.hash })));
    assert.equal(results.filter((r) => r.node).length, 1);
    assert.equal(results.filter((r) => r.conflict).length, 1);
    assert.equal((await store.read(1, slug)).body, results.find((r) => r.node).node.body);
  });

  await t.test("a deleted note keeps a tombstone row with no body", async () => {
    const store = cloud.createPgStore(pool);
    const slug = "journal/2026/2026-10-11";
    await store.create(1, "ws-1", { slug, frontmatter: { type: "journal" }, body: "private words" });
    await store.remove(1, slug);
    const { rows } = await pool.query("SELECT body, bytes, deleted_at FROM journal_notes WHERE user_id=1 AND slug=$1", [slug]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].body, "");
    assert.equal(rows[0].bytes, 0);
    assert.ok(rows[0].deleted_at);
  });

  await t.test("media: object storage holds the copy, and older database copies stay readable", async () => {
    const { jpeg, PHONE } = require("./scripts/journal-vault-contract.cjs");
    const objects = new Map();
    const storage = {
      async put(key, bytes, mime) { objects.set(key, { bytes, mime }); },
      async get(key) {
        if (!objects.has(key)) throw Object.assign(new Error("Stored file is missing"), { statusCode: 404 });
        return objects.get(key).bytes;
      }
    };
    const old = { hash: "e".repeat(64), name: "old.jpg", mime: "image/jpeg", bytes: 10 };
    await cloud.createPgStore(pool).putMedia(1, old, jpeg(120), PHONE);
    const store = cloud.createPgStore(pool, { blobs: cloud.createObjectBlobs(storage) });
    assert.equal(store.mediaQuota, cloud.MEDIA_QUOTA_BYTES);
    assert.equal(cloud.createPgStore(pool).mediaQuota, cloud.MEDIA_QUOTA_DB_BYTES);
    const fresh = { hash: "f".repeat(64), name: "new.jpg", mime: "image/jpeg", bytes: 10 };
    await store.putMedia(1, fresh, jpeg(200), PHONE);
    assert.deepEqual([...objects.keys()], [`journal-media/1/${fresh.hash}.jpg`]);
    assert.equal(objects.get(`journal-media/1/${fresh.hash}.jpg`).mime, "image/jpeg");
    assert.deepEqual(await store.readLowres(1, fresh.hash), jpeg(200));
    assert.deepEqual(await store.readLowres(1, old.hash), jpeg(120));
    const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM journal_media_lowres WHERE hash=$1", [fresh.hash]);
    assert.equal(rows[0].n, 0, "the new copy is not in the database");
  });

  await t.test("media: two devices add one photo at the same time", async () => {
    const { jpeg, PHONE, LAPTOP } = require("./scripts/journal-vault-contract.cjs");
    const store = cloud.createPgStore(pool);
    const photo = { hash: "9".repeat(64), name: "same.jpg", mime: "image/jpeg", bytes: 10 };
    const before = await store.mediaUsage(2);
    await Promise.all([store.putMedia(2, photo, jpeg(300), PHONE), store.putMedia(2, photo, jpeg(300), LAPTOP)]);
    assert.equal(await store.mediaUsage(2), before + 300);
    assert.equal((await store.getMedia(2, photo.hash)).holders.length, 2);
  });

  await t.test("media: parallel photos cannot go over the quota together", async () => {
    const { jpeg, PHONE } = require("./scripts/journal-vault-contract.cjs");
    const used = await cloud.createPgStore(pool).mediaUsage(2);
    const store = cloud.createPgStore(pool, { mediaQuotaBytes: used + 1000 });
    const results = await Promise.allSettled(["3", "4", "5", "6"].map((digit) =>
      store.putMedia(2, { hash: digit.repeat(64), name: digit + ".jpg", mime: "image/jpeg", bytes: 10 }, jpeg(400), PHONE)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
    assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.code === "media_quota"));
    assert.equal(await store.mediaUsage(2), used + 800);
  });

  await t.test("the hash is the same after Postgres reorders frontmatter keys", async () => {
    const store = cloud.createPgStore(pool);
    const slug = "journal/2026/notebooks/order-a1b2c3";
    const made = await store.create(1, "ws-1", { slug, frontmatter: { zebra: 1, type: "journal", alpha: { y: 1, b: 2 } }, body: "b" });
    const back = await store.read(1, slug);
    assert.equal(back.hash, made.node.hash);
    assert.equal(cloud.hashOf(back.frontmatter, back.body), back.hash);
  });
});
