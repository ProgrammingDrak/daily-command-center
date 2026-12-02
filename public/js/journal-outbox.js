// The journal save writer. One per page, above every journal editor.
//
// A journal save is two steps, in this order:
//   1. Local: the newest copy is written to this device (IndexedDB), with what
//      is needed to send it. This takes a few milliseconds.
//   2. Server: the copy is sent in the background. The editor may already be
//      closed, the tab hidden, or the page reloaded; the write still happens.
//
// Rules (building-blocks-book: local-first-sync, save queue lifetime):
// - One ordered writer per journal. Writes for a journal never overlap, and
//   only the newest copy is sent.
// - A local copy is removed only after the server accepted that exact copy.
// - A failed send keeps the copy and retries (backoff, then again when the
//   device is back online or the app is shown). Nothing is asked of the user.
// - A conflict (the journal changed elsewhere) stops and is reported. The
//   local copy is never dropped silently.
// - Copies belong to one account. Another account's copies are left alone.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.JournalOutbox = api.create();
})(typeof window === "undefined" ? null : window, function () {
  "use strict";
  const RETRY = [5000, 15000, 60000, 300000];
  // Browsers finish a "keepalive" request after the page is gone, up to 64 KB.
  const KEEPALIVE_LIMIT = 60000;
  const KEPT = "kept-copy", KEPT_FOR = 30 * 24 * 60 * 60 * 1000;

  // A short fingerprint of a body, to recognise our own earlier write.
  function digest(text) {
    let h = 2166136261;
    const s = String(text ?? "");
    for (let n = 0; n < s.length; n++) { h ^= s.charCodeAt(n); h = Math.imul(h, 16777619); }
    return s.length + ":" + (h >>> 0).toString(36);
  }

  function browserStore(indexedDB = globalThis.indexedDB) {
    if (!indexedDB) return null;
    let database = null;
    const open = () => (database ||= new Promise((resolve, reject) => {
      const request = indexedDB.open("dcc-journal-outbox", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("writes", { keyPath: "id" });
      request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Local journal storage is busy"));
    }));
    const run = async (mode, work) => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("writes", mode), store = tx.objectStore("writes");
        let result;
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => reject(tx.error || new Error("Local journal save failed"));
        work(store, (value) => { result = value; });
      });
    };
    return {
      put: (row) => run("readwrite", (s) => { s.put(row); }),
      // Remove only the exact copy that was accepted; a newer one stays.
      remove: (id, revision) => run("readwrite", (s) => {
        const r = s.get(id);
        r.onsuccess = () => { if (r.result && r.result.revision === revision) s.delete(id); };
      }),
      all: () => run("readonly", (s, done) => { const r = s.getAll(); r.onsuccess = () => done(r.result || []); })
    };
  }

  function browserOwner() {
    const KEY = "dcc-library-owner";
    // A stalled network must not hold the device copy: fall back after 4 s.
    return fetch("/api/me", { credentials: "same-origin", cache: "no-store", signal: globalThis.AbortSignal?.timeout?.(4000) })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("signed out"))))
      .then((me) => {
        const owner = String(me.workspaceId || (me.userId ? `user-${me.userId}` : ""));
        if (!owner) throw new Error("no account");
        try { localStorage.setItem(KEY, owner); } catch { /* optional */ }
        return owner;
      })
      .catch(() => { try { return localStorage.getItem(KEY) || null; } catch { return null; } });
  }

  function create({ store, owner, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), env = globalThis } = {}) {
    const kinds = new Map(), writers = new Map(), listeners = new Set();
    let storage, account;
    const getStore = () => (storage === undefined ? (storage = store === undefined ? browserStore() : store) : storage);
    const getOwner = () => (account ||= Promise.resolve(owner === undefined ? browserOwner() : typeof owner === "function" ? owner() : owner).catch(() => null));

    function writer(key) {
      let w = writers.get(key);
      if (!w) {
        w = { key, base: null, pending: null, sending: null, last: null, prior: new Set(), revision: 0,
          failures: 0, timer: null, conflict: null, waiters: [], ours: [], rowId: null };
        writers.set(key, w);
      }
      return w;
    }
    const emit = (w, state, detail) => { for (const fn of [...listeners]) { try { fn(w.key, state, detail); } catch { /* display only */ } } };
    const idle = (w) => !w.pending && !w.sending;
    // Unique across tabs: one tab must never remove another tab's newer copy.
    const nextRevision = (w) => (w.revision = Math.max(w.revision + 1, now() * 1000 + Math.floor(Math.random() * 1000)));
    // The server will refuse this copy every time: changed elsewhere (409),
    // gone (404, 410) or too large (413). Stop, keep the copy, tell a person.
    // Everything else can pass with time (signed out, locked, busy): retry.
    const refused = (error) => [409, 404, 410, 413].includes(error?.status);
    function release(w) {
      if (!idle(w) && !w.conflict) return;
      for (const done of w.waiters.splice(0)) done();
    }

    async function persist(w, job) {
      const db = getStore(), who = await getOwner();
      if (!db || !who || job.send) throw new Error("No local journal storage");
      job.owner = who;
      job.id = w.rowId = who + "\n" + w.key;
      // "ours": bodies this device has sent or is sending. After a reload they
      // tell our own earlier write apart from a change made elsewhere.
      await db.put({ id: job.id, owner: who, key: w.key, kind: job.kind, payload: job.payload, base: w.base,
        revision: job.revision, ours: [...w.ours.slice(-6), digest(job.payload?.body)], updated: now() });
    }

    async function pump(w) {
      if (w.sending || !w.pending || w.conflict) return;
      clearTimer(w.timer);
      const job = (w.sending = w.pending);
      w.pending = null;
      const send = job.send || kinds.get(job.kind);
      try {
        if (!send) throw new Error(`No journal writer for "${job.kind}"`);
        // Local first: the copy is on this device before it leaves it.
        await job.local.catch(() => {});
        w.ours.push(digest(job.payload?.body));
        if (w.ours.length > 8) w.ours.shift();
        const hidden = env.document?.visibilityState === "hidden";
        const next = await send(job.payload, w.base, { keepalive: hidden && JSON.stringify(job.payload).length < KEEPALIVE_LIMIT, ours: job.ours || null });
        if (w.base?.hash) w.prior.add(w.base.hash);
        if (next !== undefined) w.base = next;
        w.last = job.payload;
        w.failures = 0;
        w.sending = null;
        if (job.id) getStore()?.remove(job.id, job.revision).catch(() => {});
        // A newer copy is waiting: its device row must carry what the server
        // holds now, so a reload does not send it from the older state.
        if (w.pending && !w.pending.send) { const next = w.pending; next.local = next.local.catch(() => {}).then(() => (w.pending === next || w.sending === next ? persist(w, next) : null)).catch(() => {}); }
        job.done();
        emit(w, w.pending ? "pending" : "synced", { base: w.base });
        if (w.pending) pump(w); else release(w);
      } catch (error) {
        w.sending = null;
        if (refused(error)) {
          // Changed elsewhere, or refused. Keep our copy; a person decides.
          const copy = w.pending || job;
          w.pending = null;
          w.conflict = { payload: copy.payload, at: now(), error };
          job.fail(error);
          if (copy !== job) copy.fail(error);
          emit(w, "conflict", { payload: copy.payload, error });
          release(w);
          return;
        }
        // Not sent. The newest copy waits and is tried again.
        if (!w.pending) w.pending = job; else w.pending.sent.then(job.done, job.fail);
        emit(w, "waiting", { error });
        w.timer = setTimer(() => pump(w), RETRY[Math.min(w.failures++, RETRY.length - 1)]);
        w.timer?.unref?.();
      }
    }

    // Save a journal. Returns at once:
    //   local  resolves when the copy is on this device (rejects when this
    //          device cannot keep one; the send still runs)
    //   sent   resolves when the server has this copy or a newer one
    function put(key, kind, payload, { base, send } = {}) {
      const w = writer(key);
      if (w.conflict) {
        // Still stopped. The newest words join the kept copy on this device,
        // so nothing written after the conflict is lost.
        const error = w.conflict.error || Object.assign(new Error("This journal changed on another device"), { status: 409 });
        w.conflict = { ...w.conflict, payload, at: now() };
        const local = persist(w, { kind, payload, send, revision: nextRevision(w) });
        local.catch(() => {});
        const failed = Promise.reject(error);
        failed.catch(() => {});
        return { local, sent: failed };
      }
      if (base !== undefined && idle(w) && !w.base) w.base = base;
      const job = { kind, payload, send, revision: nextRevision(w), stored: false };
      const earlier = w.pending;
      job.sent = new Promise((resolve, reject) => { job.done = resolve; job.fail = reject; });
      job.sent.catch(() => {});
      // An older copy that never left is covered by this newer one.
      if (earlier) job.sent.then(earlier.done, earlier.fail);
      w.pending = job;
      job.local = persist(w, job).then(() => { job.stored = true; });
      job.local.catch(() => {});
      emit(w, "pending", {});
      job.local.then(() => emit(w, "local", {}), () => {});
      pump(w);
      return { local: job.local, sent: job.sent };
    }

    // The newest copy this page knows of, against what the server just gave.
    // Guards the quick close-and-reopen: a save may still be on its way.
    function freshest(key, server) {
      const w = writer(key);
      const waiting = w.pending || w.sending;
      if (waiting) return { body: waiting.payload.body, payload: waiting.payload, base: w.base || server.base, local: true };
      if (w.last && server.base?.hash && w.prior.has(server.base.hash)) return { body: w.last.body, payload: w.last, base: w.base, local: true };
      w.base = server.base;
      return { ...server, local: false };
    }

    function settled(key, ms = 0) {
      const w = writers.get(key);
      if (!w || idle(w) || w.conflict) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = ms ? setTimer(() => resolve(false), ms) : null;
        w.waiters.push(() => { clearTimer(timer); resolve(true); });
      });
    }

    // After a reload: send what an earlier visit left behind.
    async function resume() {
      const db = getStore(), who = await getOwner();
      if (!db || !who) return 0;
      let rows = [];
      try { rows = await db.all(); } catch { return 0; }
      keeps = true;
      let count = 0;
      for (const row of rows.sort((a, b) => a.updated - b.updated)) {
        // Copies kept after a conflict stay a month, then go.
        if (row.kind === KEPT) { if (row.owner === who && now() - row.updated > KEPT_FOR) db.remove(row.id, row.revision).catch(() => {}); continue; }
        if (row.owner !== who || !kinds.has(row.kind)) continue;
        const w = writer(row.key);
        if (!idle(w) || w.last) continue;
        w.base = row.base;
        w.revision = Math.max(w.revision, row.revision);
        const job = { kind: row.kind, payload: row.payload, revision: row.revision, stored: true, id: row.id, owner: who,
          ours: row.ours || [], local: Promise.resolve() };
        w.rowId = row.id;
        job.sent = new Promise((resolve, reject) => { job.done = resolve; job.fail = reject; });
        job.sent.catch(() => {});
        w.pending = job;
        count++;
        pump(w);
      }
      return count;
    }

    function wake() {
      for (const w of writers.values()) if (w.pending && !w.sending) { w.failures = 0; pump(w); }
    }
    env.addEventListener?.("online", wake);
    env.document?.addEventListener?.("visibilitychange", () => { if (env.document.visibilityState === "visible") wake(); });

    let resumed = null, keeps = false;
    return {
      register(kind, send) { kinds.set(kind, send); },
      put, freshest, settled, resume, wake, digest,
      // Resolves once what an earlier visit left behind is back in the
      // writer. Await it before showing a journal, so `freshest` sees it.
      ready: () => (resumed ||= resume().catch(() => 0)),
      // Whether this device can keep a copy (known before the first save).
      durable() { return this.ready().then(() => keeps); },
      base: (key) => writers.get(key)?.base || null,
      // Set what the server holds, after a write made outside the writer.
      seed(key, base) { const w = writer(key); if (idle(w)) { if (w.base?.hash) w.prior.add(w.base.hash); w.base = base; w.conflict = null; } },
      unsaved: (key) => { const w = writers.get(key); return !!w && !idle(w); },
      conflict: (key) => writers.get(key)?.conflict || null,
      // A person was handed the conflicted copy. It also stays on this device
      // (kind "kept-copy", one month): a blocked download must not lose it.
      clearConflict(key, { keep = true } = {}) {
        const w = writers.get(key);
        if (!w) return;
        const db = getStore(), id = w.rowId, revision = w.revision, copy = w.conflict;
        if (id && db) {
          const drop = () => db.remove(id, revision).catch(() => {});
          if (keep && copy) db.put({ id: KEPT + "\n" + id + "\n" + now(), owner: id.split("\n")[0], key, kind: KEPT, payload: copy.payload, base: null, revision, ours: [], updated: now() }).then(drop, () => {});
          else drop();
        }
        w.conflict = null; w.base = null; w.last = null;
      },
      onState(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    };
  }
  return { create, digest, browserStore };
});
