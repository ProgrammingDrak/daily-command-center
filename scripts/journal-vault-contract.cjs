// One contract for both DCC Cloud journal stores (memory and Postgres).
"use strict";
const { Buffer } = require("node:buffer");
const crypto = require("node:crypto");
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

  await t.test("media: a manifest, a reduced copy, and the devices that hold the full file", async () => {
    const hash = "a".repeat(64);
    const photo = { hash, name: "Beach\u0000 day.png", mime: "image/png", bytes: 4200000, width: 4000, height: 3000 };
    const made = await store.putMedia(1, photo, jpeg(900), PHONE);
    assert.equal(made.name, "Beach day.png");
    assert.equal(made.lowres, true);
    assert.deepEqual(made.holders.map((h) => [h.device, h.label]), [[PHONE.id, "Phone"]]);
    assert.ok(Date.parse(made.holders[0].verified_at));
    assert.equal(await store.mediaUsage(1), 900);
    assert.deepEqual(await store.readLowres(1, hash), jpeg(900));

    // A second device holds the same file. It sends no copy. Nothing is counted twice.
    const second = await store.putMedia(1, photo, null, LAPTOP);
    assert.deepEqual(second.holders.map((h) => h.device).sort(), [LAPTOP.id, PHONE.id].sort());
    // The first reduced copy is kept. A different copy of the same hash changes nothing.
    await store.putMedia(1, photo, jpeg(1200), PHONE);
    assert.equal(await store.mediaUsage(1), 900);
    assert.equal((await store.getMedia(1, hash)).holders.length, 2);

    assert.equal(await store.removeHolder(1, hash, LAPTOP.id), true);
    assert.equal(await store.removeHolder(1, hash, LAPTOP.id), false);
    assert.deepEqual((await store.getMedia(1, hash)).holders.map((h) => h.device), [PHONE.id]);
    assert.deepEqual((await store.listMedia(1)).map((m) => m.hash), [hash]);
  });

  await t.test("media: each account has its own photos", async () => {
    const hash = "a".repeat(64);
    assert.equal(await store.getMedia(2, hash), null);
    assert.equal(await store.readLowres(2, hash), null);
    assert.deepEqual(await store.listMedia(2), []);
    assert.equal(await store.mediaUsage(2), 0);
    assert.equal(await store.removeHolder(2, hash, PHONE.id), false);
    // The same hash in a second account is a separate photo.
    await store.putMedia(2, { hash, name: "theirs.jpg", mime: "image/jpeg", bytes: 10 }, jpeg(300), LAPTOP);
    assert.equal((await store.getMedia(1, hash)).name, "Beach day.png");
    assert.deepEqual(await store.readLowres(1, hash), jpeg(900));
    assert.deepEqual((await store.getMedia(2, hash)).holders.map((h) => h.device), [LAPTOP.id]);
  });

  await t.test("media: bad input is refused", async () => {
    const good = { hash: "b".repeat(64), name: "x.jpg", mime: "image/jpeg", bytes: 10 };
    const bad = [
      [{ ...good, hash: "abc" }, jpeg(10), PHONE],
      [{ ...good, hash: "B".repeat(64) }, jpeg(10), PHONE],
      [{ ...good, mime: "video/mp4" }, jpeg(10), PHONE],
      [{ ...good, mime: "text/html" }, jpeg(10), PHONE],
      [{ ...good, bytes: 0 }, jpeg(10), PHONE],
      [good, Buffer.from("<html>not a picture</html>"), PHONE],
      [good, Buffer.alloc(0), PHONE],
      [good, jpeg(10), { id: "x", label: "short id" }],
      [good, jpeg(10), { id: "../../etc/passwd", label: "path" }]
    ];
    for (const [input, lowres, device] of bad)
      await assert.rejects(store.putMedia(1, input, lowres, device), (e) => e.statusCode === 400, JSON.stringify(input) + device.id);
    await assert.rejects(store.putMedia(1, good, jpeg(500 * 1024 + 1), PHONE), (e) => e.statusCode === 413 && e.code === "lowres_too_large");
    await assert.rejects(store.putMedia(0, good, jpeg(10), PHONE), (e) => e.statusCode === 401);
    assert.equal(await store.getMedia(1, good.hash), null, "a refused photo leaves no manifest");
  });

  await t.test("media: a full quota refuses a new copy and keeps the old photos", async () => {
    const small = makeStore({ mediaQuotaBytes: 1000 });
    const one = { hash: "c".repeat(64), name: "1.jpg", mime: "image/jpeg", bytes: 10 };
    const two = { hash: "d".repeat(64), name: "2.jpg", mime: "image/jpeg", bytes: 10 };
    const before = await small.mediaUsage(3);
    await small.putMedia(3, one, jpeg(700), PHONE);
    await assert.rejects(small.putMedia(3, two, jpeg(400), PHONE), (e) => e.statusCode === 413 && e.code === "media_quota" && e.quota === 1000);
    assert.equal(await small.mediaUsage(3), before + 700);
    assert.deepEqual(await small.readLowres(3, one.hash), jpeg(700));
    assert.equal(await small.readLowres(3, two.hash), null);
    // A device can still add itself to a photo that the cloud already has.
    assert.equal((await small.putMedia(3, one, null, LAPTOP)).holders.length, 2);
  });

  await t.test("media: a new photo needs a copy or a device, and the photo count has a limit", async () => {
    const few = makeStore({ mediaMaxItems: (await store.listMedia(3)).length + 1 });
    const empty = { hash: "1".repeat(64), name: "none.jpg", mime: "image/jpeg", bytes: 10 };
    await assert.rejects(few.putMedia(3, empty, null, null), (e) => e.statusCode === 400);
    assert.equal(await few.getMedia(3, empty.hash), null);
    await few.putMedia(3, empty, null, PHONE);
    await assert.rejects(few.putMedia(3, { ...empty, hash: "2".repeat(64) }, jpeg(10), PHONE),
      (e) => e.statusCode === 413 && e.code === "media_count");
    assert.equal(await few.getMedia(3, "2".repeat(64)), null);
    // The limit does not stop a change to a photo that the account already has.
    assert.equal((await few.putMedia(3, empty, jpeg(10), LAPTOP)).holders.length, 2);
  });

  await t.test("relay: one device asks, a holder sends, the first device picks up", async () => {
    let clock = Date.parse("2026-12-02T12:00:00Z");
    const relay = makeStore({ now: () => clock, relayQuotaBytes: 5000 });
    const file = Buffer.from("the full-resolution bytes of one photo");
    const hash = crypto.createHash("sha256").update(file).digest("hex");
    const other = Buffer.from("a second photo, with different bytes");
    const otherHash = crypto.createHash("sha256").update(other).digest("hex");
    const USER = 3;
    await relay.putMedia(USER, { hash, name: "full.jpg", mime: "image/jpeg", bytes: file.length, width: 40, height: 30 }, jpeg(20), PHONE);
    await relay.putMedia(USER, { hash: otherHash, name: "other.jpg", mime: "image/jpeg", bytes: other.length }, jpeg(20), PHONE);

    // Only photos of the account get a slot. A second request changes nothing.
    assert.deepEqual(await relay.relayRequest(USER, [hash, "0".repeat(64), "not-a-hash"], LAPTOP), { requested: 1 });
    assert.deepEqual(await relay.relayRequest(USER, [hash], LAPTOP), { requested: 0 });
    const phone = await relay.relayList(USER, PHONE.id);
    assert.deepEqual(phone.wanted, [{ hash, bytes: file.length }]);
    assert.deepEqual(phone.ready, []);
    const laptop = await relay.relayList(USER, LAPTOP.id);
    assert.deepEqual([laptop.wanted, laptop.ready, laptop.waiting], [[], [], 1]);
    assert.equal(await relay.relayRead(USER, hash), null, "no bytes before the upload");
    // The slot facts have no bytes. The route reads them before it accepts an upload.
    assert.deepEqual(await relay.relaySlot(USER, hash), { filled: false, bytes: file.length });
    assert.equal(await relay.relaySlot(USER, otherHash), null);
    assert.equal(await relay.relaySlot(1, hash), null);
    // A photo larger than the relay limit gets no slot.
    const bigHash = "b".repeat(64);
    await relay.putMedia(USER, { hash: bigHash, name: "big.jpg", mime: "image/jpeg", bytes: 25 * 1024 * 1024 + 1 }, null, PHONE);
    assert.deepEqual(await relay.relayRequest(USER, [bigHash], LAPTOP), { requested: 0 });

    // The server checks the bytes: wrong content, wrong size, and no request are refused.
    await assert.rejects(relay.relayPut(USER, hash, Buffer.from("x".repeat(file.length)), PHONE), (e) => e.statusCode === 400 && e.code === "hash_mismatch");
    await assert.rejects(relay.relayPut(USER, hash, other, PHONE), (e) => e.code === "hash_mismatch");
    await assert.rejects(relay.relayPut(USER, hash, Buffer.alloc(0), PHONE), (e) => e.statusCode === 400);
    assert.deepEqual(await relay.relayPut(USER, otherHash, other, PHONE), { missing: true });
    assert.equal(await relay.relayUsage(USER), 0);

    assert.deepEqual(await relay.relayPut(USER, hash, file, PHONE), { stored: true });
    assert.deepEqual(await relay.relaySlot(USER, hash), { filled: true, bytes: file.length });
    assert.deepEqual(await relay.relayPut(USER, hash, file, PHONE), { stored: false }, "a second upload changes nothing");
    assert.equal(await relay.relayUsage(USER), file.length);
    const ready = (await relay.relayList(USER, LAPTOP.id)).ready;
    assert.deepEqual(ready, [{ hash, size: file.length, name: "full.jpg", mime: "image/jpeg", bytes: file.length, width: 40, height: 30 }]);
    assert.deepEqual((await relay.relayList(USER, PHONE.id)).wanted, []);
    assert.deepEqual(await relay.relayRead(USER, hash), file);

    // A second account cannot see, read, fill, or remove the slot.
    assert.deepEqual(await relay.relayList(1, LAPTOP.id), { wanted: [], ready: [], waiting: 0 });
    assert.equal(await relay.relayRead(1, hash), null);
    assert.deepEqual(await relay.relayRequest(1, [hash], LAPTOP), { requested: 0 });
    assert.deepEqual(await relay.relayPut(1, hash, file, PHONE), { missing: true });
    assert.equal(await relay.relayRemove(1, hash), false);
    assert.deepEqual(await relay.relayRead(USER, hash), file);

    // Pickup removes the bytes at once.
    assert.equal(await relay.relayRemove(USER, hash), true);
    assert.equal(await relay.relayRead(USER, hash), null);
    assert.equal(await relay.relayUsage(USER), 0);
    assert.equal(await relay.relayRemove(USER, hash), false);

    // Bytes that nobody picks up are removed after 7 days. A request ends after 30 days.
    await relay.relayRequest(USER, [hash, otherHash], LAPTOP);
    await relay.relayPut(USER, hash, file, PHONE);
    clock += 6 * 24 * 60 * 60 * 1000;
    assert.deepEqual(await relay.relayRead(USER, hash), file);
    clock += 2 * 24 * 60 * 60 * 1000;
    // Expired bytes do not count, also before the purge removes them.
    assert.equal(await relay.relayRead(USER, hash), null);
    assert.equal(await relay.relayUsage(USER), 0);
    assert.equal(await relay.relaySlot(USER, hash), null);
    await relay.relayPurge();
    assert.equal(await relay.relayUsage(USER), 0);
    assert.equal((await relay.relayList(USER, LAPTOP.id)).waiting, 1, "the open request is still there");
    // The expired address can be asked for again.
    assert.deepEqual(await relay.relayRequest(USER, [hash], LAPTOP), { requested: 1 });
    assert.equal(await relay.relayRemove(USER, hash), true);
    clock += 23 * 24 * 60 * 60 * 1000;
    assert.equal((await relay.relayList(USER, LAPTOP.id)).waiting, 0);
  });

  await t.test("relay: the account quota limits the bytes that wait for pickup", async () => {
    const relay = makeStore({ relayQuotaBytes: 60 });
    const files = ["first", "second"].map((word) => Buffer.from(word.repeat(8)));
    const hashes = files.map((file) => crypto.createHash("sha256").update(file).digest("hex"));
    for (const [i, file] of files.entries())
      await relay.putMedia(3, { hash: hashes[i], name: i + ".jpg", mime: "image/jpeg", bytes: file.length }, null, PHONE);
    await relay.relayRequest(3, hashes, LAPTOP);
    const before = await relay.relayUsage(3);
    assert.deepEqual(await relay.relayPut(3, hashes[0], files[0], PHONE), { stored: true });
    await assert.rejects(relay.relayPut(3, hashes[1], files[1], PHONE), (e) => e.statusCode === 413 && e.code === "relay_quota");
    assert.equal(await relay.relayUsage(3), before + files[0].length);
    // After the pickup there is space for the next file.
    await relay.relayRemove(3, hashes[0]);
    assert.deepEqual(await relay.relayPut(3, hashes[1], files[1], PHONE), { stored: true });
    await relay.relayRemove(3, hashes[1]);
    for (const bad of [{ id: "x" }, null])
      await assert.rejects(relay.relayRequest(3, hashes, bad), (e) => e.statusCode === 400);
  });
}

// The smallest thing that the store accepts as a JPEG: the three magic bytes.
function jpeg(size) {
  const bytes = Buffer.alloc(size, 7);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes;
}
const PHONE = { id: "phone-0001-aaaa", label: "Phone" };
const LAPTOP = { id: "laptop-0002-bbbb", label: "Laptop" };

module.exports = { storeContract, jpeg, PHONE, LAPTOP };
