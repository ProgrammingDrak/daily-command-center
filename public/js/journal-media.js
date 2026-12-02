// Photos in journals for accounts that do not use the personal vault.
//
// The full-resolution file stays on this device, in the browser's own storage.
// DCC Cloud gets a reduced JPEG copy (500 KB or less), a manifest, and the list
// of devices that hold the full file. "Device only" accounts send nothing.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.JournalMedia = api;
})(typeof window === "undefined" ? null : window, function (root) {
  "use strict";
  const LOWRES_MAX_BYTES = 500 * 1024;
  const ORIGINAL_MAX_BYTES = 50 * 1024 * 1024;
  // A larger file does not go through the relay. It moves with "Export all".
  const RELAY_FILE_MAX_BYTES = 25 * 1024 * 1024;
  const REMOTE = "/api/journal-vault/media/";
  const RELAY = "/api/journal-vault/relay";
  const WRITE = { "X-DCC-Journal": "1" };
  // Each step is tried in sequence until the copy is small enough.
  const STEPS = [[1600, 0.82], [1600, 0.68], [1280, 0.72], [1024, 0.7], [800, 0.66], [640, 0.6], [480, 0.5]];
  const HASH_RE = /^[a-f0-9]{64}$/;

  // The size of the reduced copy: the longest side is `edge` or less.
  function fit(width, height, edge) {
    const scale = Math.min(1, edge / Math.max(width, height, 1));
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  }
  // A name for this device in the holders list. The person can change it.
  function deviceLabel(userAgent = "") {
    const ua = String(userAgent);
    const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
    const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet")
      : /Windows/.test(ua) ? "Windows computer" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux computer" : "Device";
    return browser ? `${device} (${browser})` : device;
  }
  const safeName = (value) => String(value || "photo").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[-. ]+|[-. ]+$/g, "").slice(0, 80) || "photo";
  // The file name of a full-resolution photo in an export.
  function exportName(record) {
    const name = safeName(record.name);
    return `photos/${record.hash.slice(0, 12)}-${/\.[A-Za-z0-9]{2,5}$/.test(name) ? name : name + "." + (String(record.mime).split("/")[1] || "bin").replace(/[^a-z0-9]/gi, "")}`;
  }
  // The safety signal from the design: a full file on one device is at risk.
  // `here` is true when this device is one that holds those files.
  const safetyLine = (count, here = true) =>
    `Full file on 1 device only: ${count} ${count === 1 ? "photo" : "photos"}. ` +
    (here ? "Export all to make a backup" : "To make a backup, open the Library on that device and export all");
  const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

  async function reduce(file) {
    let bitmap;
    try {
      bitmap = await root.createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      throw new Error("This browser cannot read this photo format. Use a JPEG or PNG file");
    }
    try {
      for (const [edge, quality] of STEPS) {
        const size = fit(bitmap.width, bitmap.height, edge);
        const canvas = root.document.createElement("canvas");
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext("2d");
        // A JPEG has no transparency. Clear areas become white, not black.
        context.fillStyle = "#fff";
        context.fillRect(0, 0, size.width, size.height);
        context.drawImage(bitmap, 0, 0, size.width, size.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (blob && blob.size <= LOWRES_MAX_BYTES) return { blob, width: bitmap.width, height: bitmap.height };
      }
      throw new Error("Could not make a reduced copy of this photo");
    } finally {
      bitmap.close?.();
    }
  }

  // `request(url, options)` is the Library's fetch. `device()` gives { id, label }.
  function create(owner, { request, device } = {}) {
    const name = `dcc-library-media-${owner}`;
    let opening = null;
    const urls = new Map(); // hash -> { lowres, full }
    const records = new Map(); // hash -> record without the blobs
    // Photos that DCC Cloud refused in this visit. They are sent again after a reload.
    const refused = new Set();
    // Relay items that failed in this visit. They are tried again after a reload.
    const relaySkip = new Set();
    function open() {
      opening = opening || new Promise((resolve, reject) => {
        const req = root.indexedDB.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore("files", { keyPath: "hash" });
        req.onblocked = () => reject(new Error("Close the other DCC tabs, then open the Library again"));
        req.onerror = () => reject(req.error || new Error("Photo storage is not available in this browser"));
        req.onsuccess = () => {
          req.result.onversionchange = () => { req.result.close(); opening = null; };
          resolve(req.result);
        };
      });
      opening.catch(() => { opening = null; });
      return opening;
    }
    async function store(mode, run) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("files", mode);
        const req = run(tx.objectStore("files"));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = tx.onabort = () => reject(tx.error || new Error("Could not save the photo on this device"));
      });
    }
    function remember(record) {
      const { full, lowres, ...facts } = record;
      records.set(record.hash, { ...facts, held: !!full });
      const old = urls.get(record.hash) || {};
      urls.set(record.hash, {
        lowres: old.lowres || (lowres ? URL.createObjectURL(lowres) : null),
        full: old.full || (full ? URL.createObjectURL(full) : null)
      });
    }
    // Read every photo on this device, so `src` can answer at once.
    async function ready() {
      for (const record of (await store("readonly", (files) => files.getAll())) || []) remember(record);
    }
    // The address to show for a photo. The local copy is first. If this device
    // does not have it, the reduced copy comes from DCC Cloud.
    function src(hash, variant) {
      const local = urls.get(hash);
      if (local) return (variant === "full" && local.full) || local.lowres || local.full;
      return REMOTE + hash;
    }
    async function add(file) {
      if (!file || !/^image\//.test(file.type || "")) throw new Error("Only photos can be added here now");
      if (file.size > ORIGINAL_MAX_BYTES) throw new Error("This photo is larger than 50 MB");
      const hash = hex(await root.crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
      const known = await store("readonly", (files) => files.get(hash));
      if (known && known.full) return records.get(hash) || (remember(known), records.get(hash));
      const reduced = await reduce(file);
      const record = {
        hash, name: String(file.name || "photo").slice(0, 200), mime: file.type, bytes: file.size,
        width: reduced.width, height: reduced.height, full: file, lowres: reduced.blob,
        addedAt: known?.addedAt || Date.now(), synced: false
      };
      await store("readwrite", (files) => files.put(record));
      remember(record);
      return records.get(hash);
    }
    // Send the reduced copy and the manifest of each new photo to DCC Cloud, and
    // add this device to its holders list. The full file is not sent.
    async function sync() {
      const out = { sent: 0, waiting: 0, full: false };
      const pending = ((await store("readonly", (files) => files.getAll())) || []).filter((r) => !r.synced && r.full && !refused.has(r.hash));
      if (!pending.length) return out;
      const me = await device();
      for (const record of pending) {
        if (out.full) { out.waiting++; continue; }
        const form = new FormData();
        for (const field of ["name", "mime", "bytes", "width", "height"]) form.append(field, String(record[field] ?? ""));
        form.append("deviceId", me.id);
        form.append("deviceLabel", me.label);
        if (record.lowres) form.append("lowres", record.lowres, "lowres.jpg");
        try {
          await request(REMOTE + record.hash, { method: "PUT", headers: { "X-DCC-Journal": "1" }, body: form });
          record.synced = true;
          out.sent++;
        } catch (error) {
          // A full cloud stops the run. A refused photo does not stop the others.
          if (error.status === 413 && ["media_quota", "media_count"].includes(error.data?.code)) { out.full = true; out.waiting++; continue; }
          if (![400, 413].includes(error.status)) throw error;
          refused.add(record.hash);
          continue;
        }
        await store("readwrite", (files) => files.put(record));
        remember(record);
      }
      return out;
    }
    // Ask for the full file of photos that this device does not hold. A device
    // that holds them sends them through the relay when its Library is open.
    async function want(hashes) {
      const me = await device();
      return request(RELAY + "/requests", {
        method: "POST", headers: { ...WRITE, "Content-Type": "application/json" },
        body: JSON.stringify({ hashes: hashes.filter((hash) => HASH_RE.test(hash) && !records.get(hash)?.held), deviceId: me.id })
      });
    }
    // One relay pass: send the full files that a different device asked for,
    // then get the full files that are ready for this device.
    async function relay() {
      const out = { sent: 0, received: 0, waiting: 0, full: false };
      const me = await device();
      const state = await request(RELAY + "?device=" + encodeURIComponent(me.id));
      out.waiting = state.waiting;
      // First get the files that are ready for this device. Each item has its
      // own error handling, so one bad item does not stop the others.
      for (const item of state.ready) {
        if (relaySkip.has(item.hash)) continue;
        try {
          // The file is here from an earlier pass. Only the slot is left to remove.
          if (!records.get(item.hash)?.held) {
            const res = await root.fetch(`${RELAY}/${item.hash}`, { credentials: "same-origin", cache: "no-store" });
            if (!res.ok) continue;
            const buffer = await res.arrayBuffer();
            // The bytes must be the photo. A wrong file is not stored.
            if (hex(await root.crypto.subtle.digest("SHA-256", buffer)) === item.hash) {
              const full = new Blob([buffer], { type: /^image\//.test(item.mime) ? item.mime : "application/octet-stream" });
              const known = await store("readonly", (files) => files.get(item.hash));
              const lowres = known?.lowres || (await reduce(full).catch(() => null))?.blob || null;
              const record = {
                hash: item.hash, name: item.name, mime: item.mime, bytes: item.bytes, width: item.width, height: item.height,
                ...known, full, lowres, addedAt: known?.addedAt || Date.now(),
                // Not synced: the next sync adds this device to the holders list.
                synced: false
              };
              await store("readwrite", (files) => files.put(record));
              remember(record);
              out.received++;
            }
          }
          // The slot is removed after the file is stored, or when the file is wrong.
          await request(`${RELAY}/${item.hash}`, { method: "DELETE", headers: WRITE });
        } catch {
          // The slot stays on the server. This visit does not download it again.
          relaySkip.add(item.hash);
        }
      }
      // Then send the full files that a different device asked for. A large
      // upload is not started on a connection that the person pays for by size.
      const link = root.navigator?.connection;
      if (link?.saveData || link?.type === "cellular") return out;
      let held = state.usage.bytes;
      for (const item of state.wanted) {
        if (relaySkip.has(item.hash)) continue;
        try {
          const record = await store("readonly", (files) => files.get(item.hash));
          if (!record?.full || record.full.size > state.fileMaxBytes) continue;
          // The relay has no space for this file now. It goes in a later pass.
          if (held + record.full.size > state.usage.quota) { out.full = true; continue; }
          const form = new FormData();
          form.append("deviceId", me.id);
          form.append("file", record.full, "file");
          if ((await request(`${RELAY}/${item.hash}`, { method: "PUT", headers: WRITE, body: form })).stored) {
            out.sent++;
            held += record.full.size;
          }
        } catch (error) {
          if (error.status === 413 && error.data?.code === "relay_quota") out.full = true;
          // A refused file is not sent again in this visit.
          else if ([400, 413].includes(error.status)) relaySkip.add(item.hash);
          else if (![404, 429].includes(error.status)) relaySkip.add(item.hash);
        }
      }
      return out;
    }
    const list = () => [...records.values()];
    function stats() {
      const held = list().filter((r) => r.held);
      return {
        count: held.length, bytes: held.reduce((sum, r) => sum + r.bytes, 0),
        waiting: held.filter((r) => !r.synced && !refused.has(r.hash)).length, refused: refused.size
      };
    }
    // Full-resolution files for "Export all".
    async function exportFiles() {
      const out = [];
      for (const record of (await store("readonly", (files) => files.getAll())) || [])
        if (record.full) out.push({ name: exportName(record), blob: record.full });
      return out;
    }
    return { ready, src, add, sync, want, relay, list, stats, exportFiles, has: (hash) => !!records.get(hash)?.held };
  }

  return { create, fit, deviceLabel, exportName, safetyLine, RELAY, RELAY_FILE_MAX_BYTES, LOWRES_MAX_BYTES, ORIGINAL_MAX_BYTES, HASH_RE, REMOTE };
});
