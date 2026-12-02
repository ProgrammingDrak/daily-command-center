"use strict";
// DCC Cloud journal routes: the sync target for accounts that do not have the
// personal vault. The request and response shapes are the same as the vault
// journal routes, so the Library uses one client for both targets.
//
// Privacy rule: these routes use journal-vault-store only. They never touch
// the owner's Mycelium vault. Each request is scoped by the session user.
const multer = require("multer");
const JournalNotebook = require("../public/js/journal-notebook");
const cloud = require("../journal-vault-store");

const PREFIX = "/api/journal-vault";

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const when = new Date(value + "T12:00:00Z");
  return Number.isFinite(when.getTime()) && when.toISOString().slice(0, 10) === value;
}
const cleanTitle = (raw) => String(raw || "").replace(/\s+/g, " ").trim().slice(0, 120);
const slugWord = (title) =>
  String(title).toLowerCase().replace(/['"]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "untitled";

// Reduced copies go to the private object storage when it is configured.
// If it is not, they are database rows with a lower quota.
function defaultStore(pool) {
  const storage = require("../lib/task-attachment-storage").createStorage();
  return cloud.createPgStore(pool, storage.configured ? { blobs: cloud.createObjectBlobs(storage) } : {});
}

module.exports = function mount(app, ctx = {}) {
  const store = ctx.journalVaultStore || defaultStore(ctx.pool);
  const today = () => (typeof ctx.getTodayStr === "function" ? ctx.getTodayStr() : new Date().toISOString().slice(0, 10));
  const randomTail = () => require("node:crypto").randomBytes(3).toString("hex");

  function route(run, { write = false } = {}) {
    return async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      res.set("Vary", "Cookie");
      try {
        const userId = Number(req.session?.userId);
        if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: "Sign in first" });
        // A write must come from the Library page itself, not from another site.
        if (write && (req.get("x-dcc-journal") !== "1" || req.get("sec-fetch-site") === "cross-site"))
          return res.status(403).json({ error: "Use the Library to change a journal" });
        await run(req, res, userId);
      } catch (error) {
        if (!error.statusCode) console.error("[journal-vault]", error.message);
        const body = { error: error.statusCode ? error.message : "DCC Cloud is not available now. Your writing is safe on this device" };
        for (const field of ["code", "usage", "quota"]) if (error[field] !== undefined) body[field] = error[field];
        res.status(error.statusCode || 503).json(body);
      }
    };
  }
  const slugOf = (req) => String(req.params[0] || "").replace(/^\/+|\/+$/g, "");

  async function settings(userId, req) {
    const fixed = typeof ctx.isAdminSession === "function" && ctx.isAdminSession(req) === true;
    return {
      // The owner's journals stay in the personal vault. That target is fixed.
      syncTarget: fixed ? "vault" : (await store.getSyncTarget(userId)) || cloud.DEFAULT_SYNC_TARGET,
      fixed,
      targets: cloud.SYNC_TARGETS,
      usage: { bytes: await store.usage(userId), quota: cloud.QUOTA_BYTES },
      mediaUsage: { bytes: await store.mediaUsage(userId), quota: store.mediaQuota },
      noteMaxBytes: cloud.NOTE_MAX_BYTES
    };
  }

  app.get(`${PREFIX}/settings`, route(async (req, res, userId) => res.json(await settings(userId, req))));
  app.put(`${PREFIX}/settings`, route(async (req, res, userId) => {
    await store.setSyncTarget(userId, req.body?.syncTarget);
    res.json(await settings(userId, req));
  }, { write: true }));

  app.get(`${PREFIX}/nodes`, route(async (_req, res, userId) => res.json(await store.list(userId))));

  app.get(`${PREFIX}/node/*`, route(async (req, res, userId) => {
    const found = await store.read(userId, slugOf(req));
    if (!found) return res.status(404).json({ error: "not found" });
    res.json(found);
  }));

  app.put(`${PREFIX}/node/*`, route(async (req, res, userId) => {
    const b = req.body || {};
    if (typeof b.expectedHash !== "string" || !b.expectedHash) return res.status(400).json({ error: "expectedHash required" });
    const out = await store.write(userId, { slug: slugOf(req), frontmatter: b.frontmatter, body: b.body, expectedHash: b.expectedHash });
    if (out.missing) return res.status(404).json({ error: "not found" });
    if (out.conflict) return res.status(409).json({ error: "conflict", currentHash: out.currentHash });
    res.json({ slug: out.node.slug, hash: out.node.hash });
  }, { write: true }));

  app.delete(`${PREFIX}/node/*`, route(async (req, res, userId) => {
    const expectedHash = typeof req.query.expectedHash === "string" && req.query.expectedHash ? req.query.expectedHash : null;
    const out = await store.remove(userId, slugOf(req), expectedHash);
    if (out === "conflict") return res.status(409).json({ error: "conflict" });
    if (!out) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
  }, { write: true }));

  // Find or make the day journal for a date.
  app.post(`${PREFIX}/daily`, route(async (req, res, userId) => {
    const date = req.body?.date === undefined ? today() : req.body.date;
    if (!validDate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    const slug = `journal/${date.slice(0, 4)}/${date}`;
    const out = await store.create(userId, req.workspaceId, { slug, frontmatter: { type: "journal", title: date, date }, body: "" });
    res.status(out.created ? 201 : 200).json({ slug, node: out.node, created: out.created });
  }, { write: true }));

  // Make a notebook. A device can supply its own address for a notebook that
  // it made while offline.
  app.post(`${PREFIX}/journal`, route(async (req, res, userId) => {
    const b = req.body || {};
    if (b.kind !== "notebook") return res.status(400).json({ error: "kind must be notebook" });
    const title = cleanTitle(b.title);
    if (!title) return res.status(400).json({ error: "title required" });
    const created = today();
    let slug = b.slug;
    if (slug !== undefined && !cloud.NOTEBOOK_RE.test(String(slug))) return res.status(400).json({ error: "slug is not a notebook address" });
    if (slug === undefined) slug = `journal/${created.slice(0, 4)}/notebooks/${slugWord(title)}-${randomTail()}`;
    const out = await store.create(userId, req.workspaceId, {
      slug, frontmatter: { type: "journal", journal_kind: "notebook", title, created }, body: typeof b.body === "string" ? b.body : ""
    });
    res.status(out.created ? 201 : 200).json({ slug, node: out.node, created: out.created });
  }, { write: true }));

  // Add drawing pages from one journal to another journal of the same account.
  app.post(`${PREFIX}/journal-pages`, route(async (req, res, userId) => {
    const b = req.body || {};
    if (!cloud.isCloudSlug(b.target)) return res.status(400).json({ error: "target must be a journal" });
    if (typeof b.pages !== "string" || !b.pages) return res.status(400).json({ error: "pages required" });
    const position = b.position === "start" ? "start" : b.position === "end" ? "end" : null;
    if (!position) return res.status(400).json({ error: "position must be start or end" });
    let added;
    try { added = JournalNotebook.unpack(b.pages).pages.length; }
    catch (e) { return res.status(400).json({ error: e.message }); }
    // A second device can save between the read and the write. Try again once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await store.read(userId, b.target);
      if (!current) return res.status(404).json({ error: "target journal not found" });
      if (b.expectedHash && current.hash !== b.expectedHash) return res.status(409).json({ error: "conflict", currentHash: current.hash });
      let body;
      try { body = JournalNotebook.insertPages(current.body || "", b.pages, position); }
      catch (e) { return res.status(400).json({ error: e.message }); }
      const out = await store.write(userId, { slug: b.target, frontmatter: current.frontmatter, body, expectedHash: current.hash });
      if (out.missing) return res.status(404).json({ error: "target journal not found" });
      if (out.node) return res.json({ slug: b.target, node: out.node, added });
    }
    res.status(409).json({ error: "conflict" });
  }, { write: true }));

  // Media. The full-resolution file stays on the person's devices. These routes
  // keep the manifest, the list of devices that hold the file, and a reduced
  // JPEG copy. They never receive the original.
  const hashOf = (req) => {
    const hash = String(req.params.hash || "").toLowerCase();
    if (!cloud.HASH_RE.test(hash)) throw Object.assign(new Error("A SHA-256 hash is required"), { statusCode: 400 });
    return hash;
  };
  const lowresUpload = multer({
    storage: multer.memoryStorage(), limits: { fileSize: cloud.LOWRES_MAX_BYTES, files: 1, fields: 12, fieldSize: 1024, parts: 14 }
  }).single("lowres");
  const readForm = (req, res) => new Promise((resolve, reject) => lowresUpload(req, res, (error) => {
    if (!error) return resolve();
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    reject(Object.assign(new Error(tooLarge ? "The reduced copy is larger than 500 KB" : "The photo form is not valid"),
      { statusCode: tooLarge ? 413 : 400, code: tooLarge ? "lowres_too_large" : undefined }));
  }));
  const mediaUsage = async (userId) => ({ bytes: await store.mediaUsage(userId), quota: store.mediaQuota });

  app.get(`${PREFIX}/media`, route(async (_req, res, userId) =>
    res.json({ media: await store.listMedia(userId), usage: await mediaUsage(userId), lowresMaxBytes: cloud.LOWRES_MAX_BYTES })));

  app.get(`${PREFIX}/media/:hash/manifest`, route(async (req, res, userId) => {
    const found = await store.getMedia(userId, hashOf(req));
    if (!found) return res.status(404).json({ error: "not found" });
    res.json(found);
  }));

  // The reduced copy. One hash is always the same picture, so the browser can keep it.
  app.get(`${PREFIX}/media/:hash`, route(async (req, res, userId) => {
    const bytes = await store.readLowres(userId, hashOf(req));
    if (!bytes) return res.status(404).json({ error: "not found" });
    res.set({
      "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Content-Disposition": "inline"
    });
    res.send(bytes);
  }));

  // Add or refresh a manifest. `lowres` is optional: a second device that
  // already holds the file sends only its device id.
  app.put(`${PREFIX}/media/:hash`, route(async (req, res, userId) => {
    const hash = hashOf(req);
    await readForm(req, res);
    const b = req.body || {};
    const device = b.deviceId ? { id: b.deviceId, label: b.deviceLabel } : null;
    const media = await store.putMedia(userId,
      { hash, name: b.name, mime: b.mime, bytes: b.bytes, width: b.width, height: b.height }, req.file?.buffer || null, device);
    res.json({ media, usage: await mediaUsage(userId) });
  }, { write: true }));

  // The relay. A device asks for the full file of a photo. A device that holds
  // the file sends it. The server keeps the bytes until the pickup, 7 days at most.
  const relayUpload = multer({
    storage: multer.memoryStorage(), limits: { fileSize: cloud.RELAY_FILE_MAX_BYTES, files: 1, fields: 4, fieldSize: 1024, parts: 6 }
  }).single("file");
  const readRelayForm = (req, res) => new Promise((resolve, reject) => relayUpload(req, res, (error) => {
    if (!error) return resolve();
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    reject(Object.assign(new Error(tooLarge ? "The file is larger than 25 MB. Use Export all to move it" : "The file form is not valid"),
      { statusCode: tooLarge ? 413 : 400, code: tooLarge ? "relay_too_large" : undefined }));
  }));
  const deviceOf = (value) => {
    if (!cloud.DEVICE_RE.test(String(value || ""))) throw Object.assign(new Error("A device id is required"), { statusCode: 400 });
    return String(value);
  };

  // A relay file is large. One account moves one file at a time, so a few
  // requests cannot fill the server's memory.
  const moving = new Set();
  const oneAtATime = (run) => async (req, res, userId) => {
    if (moving.has(userId)) return res.status(429).set("Retry-After", "5").json({ error: "One file at a time. Try again", code: "relay_busy" });
    moving.add(userId);
    try { await run(req, res, userId); }
    finally { moving.delete(userId); }
  };
  // Expired bytes are removed when the server starts and then one time each hour.
  const purgeRelay = () => Promise.resolve().then(() => store.relayPurge()).catch((error) => console.error("[journal-vault] relay purge:", error.message));
  purgeRelay();
  setInterval(purgeRelay, 60 * 60 * 1000).unref();

  app.get(`${PREFIX}/relay`, route(async (req, res, userId) => {
    const list = await store.relayList(userId, deviceOf(req.query.device));
    res.json({ ...list, usage: { bytes: await store.relayUsage(userId), quota: store.relayQuota }, fileMaxBytes: cloud.RELAY_FILE_MAX_BYTES });
  }));

  app.post(`${PREFIX}/relay/requests`, route(async (req, res, userId) => {
    const b = req.body || {};
    res.json(await store.relayRequest(userId, b.hashes, { id: deviceOf(b.deviceId), label: "" }));
  }, { write: true }));

  app.put(`${PREFIX}/relay/:hash`, route(oneAtATime(async (req, res, userId) => {
    const hash = hashOf(req);
    // The body is read only when a device asked for this photo and the size is correct.
    const slot = await store.relaySlot(userId, hash);
    if (!slot) return res.status(404).json({ error: "No device asked for this photo" });
    if (slot.filled) return res.json({ stored: false });
    const length = Number(req.get("content-length"));
    if (!Number.isFinite(length) || length > slot.bytes + 4096)
      return res.status(400).json({ error: "The file is not the photo that was asked for", code: "hash_mismatch" });
    await readRelayForm(req, res);
    const out = await store.relayPut(userId, hash, req.file?.buffer || null, { id: deviceOf(req.body?.deviceId), label: "" });
    if (out.missing) return res.status(404).json({ error: "No device asked for this photo" });
    res.json(out);
  }), { write: true }));

  // The bytes are sent as a download, never as a page or a picture.
  app.get(`${PREFIX}/relay/:hash`, route(oneAtATime(async (req, res, userId) => {
    const bytes = await store.relayRead(userId, hashOf(req));
    if (!bytes) return res.status(404).json({ error: "not found" });
    res.set({
      "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox", "Content-Disposition": "attachment"
    });
    res.send(bytes);
  })));

  app.delete(`${PREFIX}/relay/:hash`, route(async (req, res, userId) => {
    if (!(await store.relayRemove(userId, hashOf(req)))) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
  }, { write: true }));

  app.delete(`${PREFIX}/media/:hash/holders/:device`, route(async (req, res, userId) => {
    if (!cloud.DEVICE_RE.test(String(req.params.device || ""))) return res.status(400).json({ error: "A device id is required" });
    if (!(await store.removeHolder(userId, hashOf(req), req.params.device))) return res.status(404).json({ error: "not found" });
    res.json(await store.getMedia(userId, hashOf(req)));
  }, { write: true }));
};
module.exports.PREFIX = PREFIX;
