"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { create, digest } = require("./public/js/journal-outbox.js");

function memoryStore(rows = new Map()) {
  return {
    rows,
    async put(row) { rows.set(row.id, structuredClone(row)); },
    async remove(id, revision) { if (rows.get(id)?.revision === revision) rows.delete(id); },
    async all() { return [...rows.values()].map((row) => structuredClone(row)); }
  };
}
function harness({ store = memoryStore(), owner = "ws-1" } = {}) {
  const timers = [];
  const env = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, document: { visibilityState: "visible", addEventListener() {} } };
  const box = create({ store, owner, env, setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimer: (t) => { const n = timers.indexOf(t); if (n >= 0) timers.splice(n, 1); } });
  return { box, store, timers, env, fire: () => { const t = timers.shift(); t?.fn(); return t; } };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
function gate() { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; }

test("a save is on this device before it is sent", async () => {
  const { box, store } = harness();
  const order = [];
  const put = store.put.bind(store);
  store.put = async (row) => { await put(row); order.push("local"); };
  box.register("note", async () => { order.push("sent"); return { hash: "h1" }; });
  const { local, sent } = box.put("day", "note", { body: "one" }, { base: { hash: "h0" } });
  await local;
  await sent;
  assert.deepEqual(order, ["local", "sent"]);
  assert.equal(store.rows.size, 0, "the accepted copy leaves the device outbox");
  assert.deepEqual(box.base("day"), { hash: "h1" });
});

test("writes for one journal never overlap, only the newest copy is sent, and the hash is chained", async () => {
  const { box, store } = harness();
  const first = gate();
  const calls = [];
  let active = 0, most = 0;
  box.register("note", async (payload, base) => {
    active++; most = Math.max(most, active);
    calls.push([payload.body, base.hash]);
    if (payload.body === "A") await first.wait;
    active--;
    return { hash: "after-" + payload.body };
  });
  const a = box.put("day", "note", { body: "A" }, { base: { hash: "h0" } });
  await tick();
  const b = box.put("day", "note", { body: "B" });
  const c = box.put("day", "note", { body: "C" });
  assert.equal(box.unsaved("day"), true);
  first.open();
  await Promise.all([a.sent, b.sent, c.sent]);
  assert.deepEqual(calls, [["A", "h0"], ["C", "after-A"]]);
  assert.equal(most, 1);
  assert.equal(store.rows.size, 0);
  assert.equal(box.unsaved("day"), false);
});

test("a failed send keeps the local copy and retries without being asked", async () => {
  const { box, store, timers, fire } = harness();
  let attempts = 0;
  box.register("note", async () => { if (++attempts < 3) throw new Error("offline"); return { hash: "h1" }; });
  const states = [];
  box.onState((key, state) => states.push(state));
  const { local, sent } = box.put("day", "note", { body: "kept" }, { base: { hash: "h0" } });
  await local;
  await tick();
  assert.equal(store.rows.size, 1, "the copy stays on the device while unsent");
  assert.equal(timers[0].ms, 5000);
  fire(); await tick();
  assert.equal(timers[0].ms, 15000);
  fire();
  await sent;
  assert.equal(attempts, 3);
  assert.equal(store.rows.size, 0);
  assert.ok(states.includes("waiting") && states.at(-1) === "synced");
});

test("coming back online retries at once", async () => {
  const { box, env } = harness();
  let online = false;
  box.register("note", async () => { if (!online) throw new Error("offline"); return { hash: "h1" }; });
  const { sent } = box.put("day", "note", { body: "x" }, { base: { hash: "h0" } });
  await tick();
  online = true;
  env.listeners.online();
  await sent;
});

test("a conflict stops, keeps the local copy and refuses later saves until a person decides", async () => {
  const { box, store } = harness();
  box.register("note", async () => { throw Object.assign(new Error("changed"), { status: 409 }); });
  const states = [];
  box.onState((key, state, detail) => states.push([state, detail?.payload?.body]));
  const { sent } = box.put("day", "note", { body: "mine" }, { base: { hash: "h0" } });
  await assert.rejects(sent, { status: 409 });
  assert.equal(store.rows.size, 1, "our copy is still on the device");
  assert.deepEqual(states.at(-1), ["conflict", "mine"]);
  assert.equal(box.conflict("day").payload.body, "mine");
  await assert.rejects(box.put("day", "note", { body: "more" }).sent, { status: 409 });
  box.clearConflict("day");
  await tick();
  assert.equal(store.rows.size, 0);
  assert.equal(box.conflict("day"), null);
});

test("after a reload the next visit sends what was left, for this account only", async () => {
  const store = memoryStore();
  const before = harness({ store });
  before.box.register("note", () => new Promise(() => {})); // the page closes mid-send
  const { local } = before.box.put("day", "note", { body: "left behind" }, { base: { hash: "h0" } });
  await local;
  store.rows.set("ws-2\nother", { id: "ws-2\nother", owner: "ws-2", key: "other", kind: "note", payload: { body: "theirs" }, base: { hash: "z" }, revision: 1, ours: [], updated: 1 });

  const after = harness({ store });
  const seen = [];
  after.box.register("note", async (payload, base, context) => { seen.push([payload.body, base.hash, context.ours]); return { hash: "h1" }; });
  assert.equal(await after.box.resume(), 1);
  await after.box.settled("day");
  await tick();
  assert.deepEqual(seen, [["left behind", "h0", [digest("left behind")]]]);
  assert.deepEqual([...store.rows.keys()], ["ws-2\nother"], "another account's copy is untouched");
});

test("a quick close and reopen shows the newest copy, not the server's older one", async () => {
  const { box } = harness();
  const hold = gate();
  box.register("note", async (payload) => { await hold.wait; return { hash: "h1" }; });
  const { sent } = box.put("day", "note", { body: "new ink" }, { base: { hash: "h0" } });
  await tick();
  // Reopened while the save is on its way: the server still has the old copy.
  let shown = box.freshest("day", { body: "old", base: { hash: "h0" } });
  assert.equal(shown.body, "new ink");
  hold.open();
  await sent;
  // Reopened just after: a fetch that started earlier still carries the old hash.
  shown = box.freshest("day", { body: "old", base: { hash: "h0" } });
  assert.deepEqual([shown.body, shown.base.hash], ["new ink", "h1"]);
  // A hash we have never seen is a newer copy from elsewhere: the server wins.
  shown = box.freshest("day", { body: "elsewhere", base: { hash: "h9" } });
  assert.deepEqual([shown.body, shown.base.hash, shown.local], ["elsewhere", "h9", false]);
});

test("without local storage the send still runs, and local says so", async () => {
  const { box } = harness({ store: null });
  box.register("note", async () => ({ hash: "h1" }));
  const { local, sent } = box.put("day", "note", { body: "x" }, { base: { hash: "h0" } });
  await assert.rejects(local);
  await sent;
});

test("a hidden page sends small copies with keepalive", async () => {
  const { box, env } = harness();
  const flags = [];
  box.register("note", async (payload, base, context) => { flags.push(context.keepalive); return { hash: "h" + flags.length }; });
  await box.put("day", "note", { body: "small" }, { base: { hash: "h0" } }).sent;
  env.document.visibilityState = "hidden";
  await box.put("day", "note", { body: "small" }).sent;
  await box.put("day", "note", { body: "x".repeat(70000) }).sent;
  assert.deepEqual(flags, [false, true, false]);
});
