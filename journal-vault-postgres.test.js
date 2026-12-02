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

  await t.test("the hash is the same after Postgres reorders frontmatter keys", async () => {
    const store = cloud.createPgStore(pool);
    const slug = "journal/2026/notebooks/order-a1b2c3";
    const made = await store.create(1, "ws-1", { slug, frontmatter: { zebra: 1, type: "journal", alpha: { y: 1, b: 2 } }, body: "b" });
    const back = await store.read(1, slug);
    assert.equal(back.hash, made.node.hash);
    assert.equal(cloud.hashOf(back.frontmatter, back.body), back.hash);
  });
});
