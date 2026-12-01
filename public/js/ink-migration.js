// One-time move of old Mycelium Ink notebooks into Library journals.
//
// Mycelium Ink kept each notebook on the device (IndexedDB) and only a backup
// copy in the vault. This reads that device database READ-ONLY, converts each
// notebook to a journal notebook (JournalNotebook.packInk) and creates it in the
// vault. The server returns the existing journal when a notebook was converted
// before (from this device, another device, or the vault-only conversion), so
// running it again never makes a copy. The old device data is never changed or
// deleted: it stays as a fallback.
//
// TEMPORARY. Remove this file, its <script> tag and its call in
// library-workspace.js once every device has opened the Library once.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.InkMigration = api;
})(typeof window === "undefined" ? null : window, function () {
  "use strict";
  const MIGRATED_KEY = "dcc-ink-migrated:";

  // Same name the old InkStore used: "mycelium-ink-" + FNV-1a-style hash of owner.
  function hashOf(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(16);
  }
  const databaseName = (owner) => `mycelium-ink-${hashOf(String(owner))}`;

  // Open only if it already exists. A fresh open would create an empty database,
  // so the upgrade is aborted and "no database" is reported instead.
  function openExisting(name, indexedDB) {
    return new Promise((resolve) => {
      let request;
      try { request = indexedDB.open(name); } catch { return resolve(null); }
      request.onupgradeneeded = () => request.transaction.abort();
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("notebooks") || !db.objectStoreNames.contains("pages")) {
          db.close();
          return resolve(null);
        }
        resolve(db);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
  }
  function readAll(db, store) {
    return new Promise((resolve, reject) => {
      const request = db.transaction(store, "readonly").objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
  }

  // Old notebooks on this device, each with its pages in order.
  async function read(owner, indexedDB = globalThis.indexedDB) {
    if (!owner || !indexedDB) return [];
    const db = await openExisting(databaseName(owner), indexedDB);
    if (!db) return [];
    try {
      const [notebooks, pages] = await Promise.all([readAll(db, "notebooks"), readAll(db, "pages")]);
      return notebooks.map((nb) => ({
        id: nb.id,
        title: String(nb.title || "Untitled"),
        pages: pages.filter((p) => p.notebookId === nb.id).sort((a, b) => a.index - b.index).map((p) => p.data || null)
      }));
    } finally {
      db.close();
    }
  }

  // Convert and create each notebook not yet done on this device.
  //   create({ title, migratedFrom, body }) -> resolves { slug, created }
  async function run({ owner, create, normalizePaper, storage = globalThis.localStorage, indexedDB = globalThis.indexedDB }) {
    const results = [];
    const isDone = (id) => { try { return !!storage?.getItem(MIGRATED_KEY + id); } catch { return false; } };
    for (const nb of await read(owner, indexedDB)) {
      if (!/^nb_[a-z0-9]{12,96}$/i.test(nb.id) || isDone(nb.id)) continue;
      try {
        // A journal holds up to 100 drawing pages; a longer notebook becomes parts.
        const max = globalThis.JournalNotebook.MAX_PAGES;
        const parts = [];
        for (let at = 0; at < Math.max(1, nb.pages.length); at += max) parts.push(nb.pages.slice(at, at + max));
        let first;
        for (const [n, chunk] of parts.entries()) {
          const body = globalThis.JournalNotebook.packInk("", chunk, normalizePaper);
          const title = n ? `${nb.title} (part ${n + 1})` : nb.title;
          // Only part 1 carries the old id: it is what makes a rerun safe.
          const result = await create(n ? { title, body } : { title, migratedFrom: nb.id, body });
          if (!n) first = result;
          if (!n && !result.created) break; // converted before: its parts were too
        }
        try { storage?.setItem(MIGRATED_KEY + nb.id, first.slug); } catch { /* the server dedupes anyway */ }
        results.push({ id: nb.id, title: nb.title, slug: first.slug, created: !!first.created, parts: parts.length });
      } catch (error) {
        results.push({ id: nb.id, title: nb.title, error: error.message });
      }
    }
    return results;
  }

  return { read, run, databaseName };
});
