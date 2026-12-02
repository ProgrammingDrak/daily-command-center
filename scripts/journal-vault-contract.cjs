// One contract for both DCC Cloud journal stores (memory and Postgres).
"use strict";
const assert = require("node:assert/strict");

const DAY = "journal/2026/2026-12-02";
const fm = { type: "journal", title: "2026-12-02", date: "2026-12-02" };

async function storeContract(t, makeStore) {
  const store = makeStore();

  await t.test("create is idempotent and each account has its own notes", async () => {
    const made = await store.create(1, "ws-1", { slug: DAY, frontmatter: fm, body: "one" });
    assert.equal(made.created, true);
    assert.deepEqual(made.node.frontmatter, fm);
    const again = await store.create(1, "ws-1", { slug: DAY, frontmatter: fm, body: "different" });
    assert.equal(again.created, false);
    assert.equal(again.node.body, "one");
    assert.equal(await store.read(2, DAY), null);
    assert.deepEqual(await store.list(2), []);
    assert.equal((await store.create(2, "ws-2", { slug: DAY, frontmatter: fm, body: "two" })).created, true);
    assert.equal((await store.read(1, DAY)).body, "one");
    assert.deepEqual((await store.list(1)).map((n) => n.slug), [DAY]);
    assert.equal((await store.list(1))[0].body, undefined, "the list has no bodies");
  });

  await t.test("write is a compare-and-swap on the hash", async () => {
    const current = await store.read(1, DAY);
    const out = await store.write(1, { slug: DAY, frontmatter: fm, body: "one, edited", expectedHash: current.hash });
    assert.equal(out.node.body, "one, edited");
    const stale = await store.write(1, { slug: DAY, frontmatter: fm, body: "lost update", expectedHash: current.hash });
    assert.deepEqual(stale, { conflict: true, currentHash: out.node.hash });
    assert.equal((await store.read(1, DAY)).body, "one, edited");
    assert.deepEqual(await store.write(1, { slug: "journal/2026/2026-01-01", frontmatter: fm, body: "", expectedHash: "x" }), { missing: true });
    // The second account's hash never unlocks the first account's note.
    const theirs = await store.read(2, DAY);
    assert.equal((await store.write(1, { slug: DAY, frontmatter: fm, body: "x", expectedHash: theirs.hash })).conflict, true);
  });

  await t.test("only day journals and notebooks are accepted; bad input is refused", async () => {
    for (const slug of ["people/someone", "journal/2026/tasks/abcdefgh-1234", "../journal/2026/2026-12-02", "journal/2026/2026-12-02/x", ""])
      await assert.rejects(store.create(1, "ws-1", { slug, frontmatter: fm, body: "" }), (e) => e.statusCode === 400, slug);
    await assert.rejects(store.create(1, "ws-1", { slug: "journal/2026/2026-12-03", frontmatter: "text", body: "" }), (e) => e.statusCode === 400);
    await assert.rejects(store.create(1, "ws-1", { slug: "journal/2026/2026-12-03", frontmatter: fm, body: 5 }), (e) => e.statusCode === 400);
    await assert.rejects(store.create(1, "ws-1", { slug: "journal/2026/2026-12-03", frontmatter: fm, body: "a\u0000b" }), (e) => e.statusCode === 400);
    await assert.rejects(store.create(0, "ws-1", { slug: "journal/2026/2026-12-03", frontmatter: fm, body: "" }), (e) => e.statusCode === 401);
    const forced = await store.create(1, "ws-1", { slug: "journal/2026/notebooks/typed-a1b2c3", frontmatter: { type: "person", title: "Typed" }, body: "" });
    assert.equal(forced.node.frontmatter.type, "journal");
  });

  await t.test("usage counts live notes of one account; a note has a size limit", async () => {
    const before = await store.usage(1);
    assert.ok(before > 0);
    const big = "journal/2026/notebooks/big-a1b2c3";
    await store.create(1, "ws-1", { slug: big, frontmatter: { type: "journal", title: "Big" }, body: "x".repeat(10000) });
    assert.ok((await store.usage(1)) >= before + 10000);
    assert.ok((await store.usage(2)) < 1000);
    await assert.rejects(
      store.create(1, "ws-1", { slug: "journal/2026/notebooks/huge-a1b2c3", frontmatter: fm, body: "x".repeat(4 * 1024 * 1024) }),
      (e) => e.statusCode === 413 && e.code === "note_too_large");
    assert.equal(await store.remove(1, big), true);
    assert.equal(await store.usage(1) < before + 10000, true, "a deleted note frees its space");
  });

  await t.test("delete leaves a tombstone; the address can be used again", async () => {
    // A delete that carries an old hash does not remove a newer version.
    const live = await store.read(1, DAY);
    assert.equal(await store.remove(1, DAY, "an-older-hash"), "conflict");
    assert.equal((await store.read(1, DAY)).body, live.body);
    assert.equal(await store.remove(1, "journal/2026/2026-01-01", "any"), false);
    assert.equal(await store.remove(1, DAY, live.hash), true);
    assert.equal(await store.remove(1, DAY), false);
    assert.equal(await store.read(1, DAY), null);
    assert.ok(!(await store.list(1)).some((n) => n.slug === DAY));
    assert.equal((await store.read(2, DAY)).body, "two", "the second account's note is not touched");
    const fresh = await store.create(1, "ws-1", { slug: DAY, frontmatter: fm, body: "new start" });
    assert.equal(fresh.created, true);
    assert.equal((await store.read(1, DAY)).body, "new start");
  });

  await t.test("the quota refuses growth and allows a smaller save", async () => {
    const small = makeStore({ quotaBytes: 600 });
    const slug = "journal/2026/2026-11-01";
    const made = await small.create(3, "ws-3", { slug, frontmatter: fm, body: "x".repeat(300) });
    await assert.rejects(small.create(3, "ws-3", { slug: "journal/2026/2026-11-02", frontmatter: fm, body: "x".repeat(300) }),
      (e) => e.statusCode === 413 && e.code === "quota" && e.quota === 600);
    await assert.rejects(small.write(3, { slug, frontmatter: fm, body: "x".repeat(700), expectedHash: made.node.hash }), (e) => e.code === "quota");
    assert.equal((await small.read(3, slug)).body.length, 300, "a refused save changes nothing");
    assert.ok((await small.write(3, { slug, frontmatter: fm, body: "short", expectedHash: made.node.hash })).node);
    await small.remove(3, slug);
  });

  await t.test("the sync target is stored for each account", async () => {
    assert.equal(await store.getSyncTarget(1), null);
    assert.equal(await store.setSyncTarget(1, "device"), "device");
    assert.equal(await store.getSyncTarget(1), "device");
    assert.equal(await store.setSyncTarget(1, "cloud"), "cloud");
    assert.equal(await store.getSyncTarget(2), null);
    for (const bad of ["vault", "github", undefined])
      await assert.rejects(store.setSyncTarget(1, bad), (e) => e.statusCode === 400);
  });
}

module.exports = { storeContract };
