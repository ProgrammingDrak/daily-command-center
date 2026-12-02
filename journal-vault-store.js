"use strict";
// DCC Cloud journal store: one small set of journal notes per account.
//
// This store is the sync target for accounts that do not have the personal
// vault. It never reads or writes the owner's Mycelium vault. Every query is
// scoped by user_id, so one account cannot reach the notes of another account.
//
// A note has the same shape as a vault journal note: { slug, frontmatter,
// body, hash }. Writes use an optimistic lock on `hash`. A delete keeps a
// tombstone row, so a second device learns that the note is gone.
const crypto = require("node:crypto");

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS journal_notes (
  user_id INTEGER NOT NULL REFERENCES users(id),
  workspace_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb,
  body TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, slug)
);
CREATE TABLE IF NOT EXISTS journal_vault_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  sync_target TEXT NOT NULL CHECK (sync_target IN ('device','cloud')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS journal_media (
  user_id INTEGER NOT NULL REFERENCES users(id),
  hash TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  bytes BIGINT NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  lowres_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, hash)
);
CREATE TABLE IF NOT EXISTS journal_media_holders (
  user_id INTEGER NOT NULL,
  hash TEXT NOT NULL,
  device_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, hash, device_id),
  FOREIGN KEY (user_id, hash) REFERENCES journal_media(user_id, hash)
);
CREATE TABLE IF NOT EXISTS journal_media_lowres (
  user_id INTEGER NOT NULL,
  hash TEXT NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (user_id, hash),
  FOREIGN KEY (user_id, hash) REFERENCES journal_media(user_id, hash)
);
CREATE TABLE IF NOT EXISTS journal_relay_slots (
  user_id INTEGER NOT NULL,
  hash TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL,
  size BIGINT NOT NULL DEFAULT 0,
  data BYTEA,
  uploaded_by TEXT,
  uploaded_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, hash),
  FOREIGN KEY (user_id, hash) REFERENCES journal_media(user_id, hash)
);
CREATE INDEX IF NOT EXISTS journal_relay_slots_expiry ON journal_relay_slots (expires_at);
`;

const MB = 1024 * 1024;
// Text and drawings only. Media gets its own budget in a later change.
const QUOTA_BYTES = 250 * MB;
// The server reads JSON bodies up to 5 MB, so one note stays below that.
const NOTE_MAX_BYTES = 4 * MB;
const FRONTMATTER_MAX_BYTES = 16 * 1024;
// Media: the cloud keeps a reduced copy only. The full-resolution file stays on
// the devices in the `holders` list.
const LOWRES_MAX_BYTES = 500 * 1024;
const MEDIA_QUOTA_BYTES = 250 * MB;
// Without object storage, reduced copies are database rows. The quota is lower.
const MEDIA_QUOTA_DB_BYTES = 50 * MB;
const MEDIA_ORIGINAL_MAX_BYTES = 4 * 1024 * MB;
const HOLDERS_MAX = 20;
// The most photos that one account can have in DCC Cloud.
const MEDIA_MAX_ITEMS = 5000;
// Advisory lock class: one photo write at a time for each account.
const MEDIA_LOCK = 7411;
// The relay moves a full file from one device to a second device of the same
// account. The server holds the bytes only between the upload and the pickup.
const RELAY_FILE_MAX_BYTES = 25 * MB;
const RELAY_QUOTA_BYTES = 100 * MB;
const RELAY_OPEN_MAX = 200;
const RELAY_REQUEST_DAYS = 30;
const RELAY_SLOT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const HASH_RE = /^[a-f0-9]{64}$/;
const DEVICE_RE = /^[A-Za-z0-9-]{8,64}$/;
const SYNC_TARGETS = Object.freeze(["device", "cloud"]);
const DEFAULT_SYNC_TARGET = "cloud";

const DAY_RE = /^journal\/\d{4}\/\d{4}-\d{2}-\d{2}$/;
const NOTEBOOK_RE = /^journal\/\d{4}\/notebooks\/[a-z0-9][a-z0-9-]{2,95}$/;
const isCloudSlug = (slug) => typeof slug === "string" && (DAY_RE.test(slug) || NOTEBOOK_RE.test(slug));

function fail(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

// Key order must not change the hash, because Postgres JSONB reorders keys.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function hashOf(frontmatter, body) {
  return crypto.createHash("sha256").update(JSON.stringify(canonical(frontmatter)) + "\n" + body).digest("hex").slice(0, 32);
}

// Returns a clean { slug, frontmatter, body, hash, bytes } or throws a 400/413.
function normalizeNote({ slug, frontmatter, body }) {
  if (!isCloudSlug(slug)) throw fail("This address is not a day journal or a notebook");
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) throw fail("frontmatter must be an object");
  if (typeof body !== "string") throw fail("body must be text");
  // Postgres cannot store this character in text or JSONB.
  if (body.includes("\u0000") || JSON.stringify(frontmatter).includes("\\u0000")) throw fail("The journal has a character that cannot be saved");
  const fm = { ...frontmatter, type: "journal" };
  const fmBytes = Buffer.byteLength(JSON.stringify(fm));
  if (fmBytes > FRONTMATTER_MAX_BYTES) throw fail("The journal details are too large");
  const bytes = fmBytes + Buffer.byteLength(body);
  if (bytes > NOTE_MAX_BYTES)
    throw fail("This journal is too large to sync. Remove a drawing page and try again", 413, { code: "note_too_large" });
  return { slug, frontmatter: fm, body, hash: hashOf(fm, body), bytes };
}
// eslint-disable-next-line no-control-regex
const cleanText = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const wholeNumber = (value, max) => (Number.isSafeInteger(value) && value > 0 && value <= max ? value : null);
function normalizeDevice(device) {
  if (!device || !DEVICE_RE.test(String(device.id || ""))) throw fail("A device id is required");
  return { id: String(device.id), label: cleanText(device.label, 60) || "A device" };
}
// The server never has the original, so it cannot check the hash. The hash is
// the account's own claim and is scoped to that account.
function normalizeMedia(input, lowres) {
  if (!HASH_RE.test(String(input?.hash || ""))) throw fail("A SHA-256 hash is required");
  const mime = cleanText(input.mime, 100).toLowerCase();
  if (!/^image\/[a-z0-9.+-]+$/.test(mime)) throw fail("Only images can be added to a journal now");
  const bytes = wholeNumber(Number(input.bytes), MEDIA_ORIGINAL_MAX_BYTES);
  if (!bytes) throw fail("The file size is required");
  if (lowres) {
    if (!Buffer.isBuffer(lowres) || !lowres.length) throw fail("The reduced copy is empty");
    if (lowres.length > LOWRES_MAX_BYTES) throw fail("The reduced copy is larger than 500 KB", 413, { code: "lowres_too_large" });
    if (!(lowres[0] === 0xff && lowres[1] === 0xd8 && lowres[2] === 0xff)) throw fail("The reduced copy must be a JPEG");
  }
  return {
    hash: input.hash, name: cleanText(input.name, 200), mime, bytes,
    width: wholeNumber(Number(input.width), 100000), height: wholeNumber(Number(input.height), 100000)
  };
}
const mediaView = (row, holders) => ({
  hash: row.hash, name: row.name, mime: row.mime, bytes: Number(row.bytes), width: row.width ?? null, height: row.height ?? null,
  lowres: Number(row.lowres_bytes ?? row.lowresBytes ?? 0) > 0,
  holders: holders.map((h) => ({ device: h.device_id ?? h.id, label: h.label, verified_at: new Date(h.verified_at).toISOString() }))
});
const sha256 = (bytes) => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
// The server has the bytes here, so it checks them: the size and the SHA-256
// must be those of the photo that the account asked for.
function checkRelayFile(hash, bytes, manifestBytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw fail("The file is empty");
  if (bytes.length > RELAY_FILE_MAX_BYTES) throw fail("The file is larger than 25 MB. Use Export all to move it", 413, { code: "relay_too_large" });
  if (bytes.length !== Number(manifestBytes) || sha256(bytes) !== hash)
    throw fail("The file is not the photo that was asked for", 400, { code: "hash_mismatch" });
}
const relayFull = (usage, quota) =>
  fail("The relay is full. Open the Library on the device that waits for photos", 413, { code: "relay_quota", usage, quota });
const cleanHashes = (hashes) => [...new Set((Array.isArray(hashes) ? hashes : []).map(String).filter((h) => HASH_RE.test(h)))].slice(0, 100);
const needsSource = () => fail("A reduced copy or a device is required for a new photo");
const tooMany = () => fail("Your DCC Cloud photo list is full. The photo is safe on this device", 413, { code: "media_count", quota: MEDIA_MAX_ITEMS });
const mediaFull = (usage, quota) =>
  fail("Your DCC Cloud photo storage is full. The photo is safe on this device", 413, { code: "media_quota", usage, quota });
const node = (row) => ({ slug: row.slug, frontmatter: row.frontmatter, body: row.body, hash: row.hash });
const overQuota = (usage) =>
  fail("Your DCC Cloud storage is full. Your writing is safe on this device", 413, { code: "quota", usage, quota: QUOTA_BYTES });
const userOf = (userId) => {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) throw fail("Sign in first", 401);
  return id;
};

// The same contract as createPgStore. Tests and the Library review server use it.
function createMemoryStore({ quotaBytes = QUOTA_BYTES, mediaQuotaBytes = MEDIA_QUOTA_BYTES, mediaMaxItems = MEDIA_MAX_ITEMS, relayQuotaBytes = RELAY_QUOTA_BYTES, now = Date.now } = {}) {
  const slots = new Map(); // `${userId}\n${hash}` -> { hash, requestedBy, data, size, expiresAt }
  const slotsOf = (id) => [...slots].filter(([key]) => key.startsWith(`${id}\n`)).map(([, slot]) => slot);
  const purge = () => { for (const [key, slot] of slots) if (slot.expiresAt <= now()) slots.delete(key); };
  const relayUsage = async (userId) => (purge(), slotsOf(userOf(userId)).reduce((sum, slot) => sum + slot.size, 0));
  const notes = new Map(); // `${userId}\n${slug}` -> row
  const settings = new Map();
  const media = new Map(); // `${userId}\n${hash}` -> { ...manifest, lowresBytes, lowres, holders: Map }
  const mediaOf = (userId, hash) => media.get(`${userOf(userId)}\n${hash}`) || null;
  const mediaUsage = async (userId) => {
    let total = 0;
    for (const [id, row] of media) if (id.startsWith(`${userOf(userId)}\n`)) total += row.lowresBytes;
    return total;
  };
  const viewOf = (row) => mediaView(row, [...row.holders.values()]);
  const key = (userId, slug) => `${userId}\n${slug}`;
  const live = (userId, slug) => {
    const row = notes.get(key(userId, slug));
    return row && !row.deleted ? row : null;
  };
  const usage = async (userId) => {
    let total = 0;
    for (const row of notes.values()) if (row.userId === userOf(userId) && !row.deleted) total += row.bytes;
    return total;
  };
  async function guard(userId, next, previous) {
    const total = (await usage(userId)) - (previous ? previous.bytes : 0) + next.bytes;
    if (total > quotaBytes) throw Object.assign(overQuota(total), { quota: quotaBytes });
  }
  return {
    usage,
    mediaUsage,
    mediaQuota: mediaQuotaBytes,
    async putMedia(userId, input, lowres, device) {
      const id = userOf(userId);
      const next = normalizeMedia(input, lowres), holder = device ? normalizeDevice(device) : null;
      let row = mediaOf(id, next.hash);
      const adds = lowres && !(row && row.lowresBytes) ? lowres.length : 0;
      if (adds && (await mediaUsage(id)) + adds > mediaQuotaBytes) throw mediaFull((await mediaUsage(id)) + adds, mediaQuotaBytes);
      if (row && holder && !row.holders.has(holder.id) && row.holders.size >= HOLDERS_MAX) throw fail("This photo has the maximum number of devices");
      if (!row) {
        if (!lowres && !holder) throw needsSource();
        if ([...media.keys()].filter((key) => key.startsWith(`${id}\n`)).length >= mediaMaxItems) throw tooMany();
        row = { ...next, lowresBytes: 0, lowres: null, holders: new Map() };
        media.set(`${id}\n${next.hash}`, row);
      }
      // The first reduced copy is kept. Each copy of one hash is the same picture.
      if (adds) Object.assign(row, { lowres: Buffer.from(lowres), lowresBytes: lowres.length });
      if (holder) row.holders.set(holder.id, { ...holder, verified_at: new Date() });
      return viewOf(row);
    },
    async getMedia(userId, hash) {
      const row = mediaOf(userId, hash);
      return row ? viewOf(row) : null;
    },
    async listMedia(userId) {
      const id = userOf(userId);
      return [...media].filter(([key]) => key.startsWith(`${id}\n`)).map(([, row]) => viewOf(row));
    },
    async readLowres(userId, hash) {
      return mediaOf(userId, hash)?.lowres || null;
    },
    async removeHolder(userId, hash, deviceId) {
      const row = mediaOf(userId, hash);
      return row ? row.holders.delete(String(deviceId)) : false;
    },
    relayUsage,
    relayQuota: relayQuotaBytes,
    async relayRequest(userId, hashes, device) {
      const id = userOf(userId), from = normalizeDevice(device);
      purge();
      let requested = 0;
      for (const hash of cleanHashes(hashes)) {
        const photo = mediaOf(id, hash);
        if (!photo || photo.bytes > RELAY_FILE_MAX_BYTES || slots.has(`${id}\n${hash}`) || slotsOf(id).length >= RELAY_OPEN_MAX) continue;
        slots.set(`${id}\n${hash}`, { hash, requestedBy: from.id, data: null, size: 0, expiresAt: now() + RELAY_REQUEST_DAYS * DAY_MS });
        requested++;
      }
      return { requested };
    },
    async relayPurge() {
      purge();
    },
    // The state of one slot, with no bytes. The route reads this before it accepts an upload.
    async relaySlot(userId, hash) {
      purge();
      const id = userOf(userId), slot = slots.get(`${id}\n${hash}`);
      return slot ? { filled: !!slot.data, bytes: mediaOf(id, hash).bytes } : null;
    },
    async relayList(userId, deviceId) {
      const id = userOf(userId);
      purge();
      const mine = slotsOf(id);
      return {
        wanted: mine.filter((s) => !s.data && s.requestedBy !== deviceId).map((s) => ({ hash: s.hash, bytes: mediaOf(id, s.hash).bytes })),
        ready: mine.filter((s) => s.data && s.requestedBy === deviceId).map((s) => {
          const m = mediaOf(id, s.hash);
          return { hash: s.hash, size: s.size, name: m.name, mime: m.mime, bytes: m.bytes, width: m.width, height: m.height };
        }),
        waiting: mine.filter((s) => !s.data && s.requestedBy === deviceId).length
      };
    },
    async relayPut(userId, hash, bytes, device) {
      const id = userOf(userId), from = normalizeDevice(device);
      purge();
      const slot = slots.get(`${id}\n${hash}`);
      if (!slot) return { missing: true };
      if (slot.data) return { stored: false };
      checkRelayFile(hash, bytes, mediaOf(id, hash).bytes);
      const total = (await relayUsage(id)) + bytes.length;
      if (total > relayQuotaBytes) throw relayFull(total, relayQuotaBytes);
      Object.assign(slot, { data: Buffer.from(bytes), size: bytes.length, uploadedBy: from.id, expiresAt: now() + RELAY_SLOT_DAYS * DAY_MS });
      return { stored: true };
    },
    async relayRead(userId, hash) {
      purge();
      return slots.get(`${userOf(userId)}\n${hash}`)?.data || null;
    },
    async relayRemove(userId, hash) {
      return slots.delete(`${userOf(userId)}\n${hash}`);
    },
    async list(userId) {
      const id = userOf(userId);
      return [...notes.values()].filter((row) => row.userId === id && !row.deleted)
        .map((row) => ({ slug: row.slug, frontmatter: row.frontmatter, hash: row.hash }));
    },
    async read(userId, slug) {
      const row = live(userOf(userId), slug);
      return row ? node(row) : null;
    },
    async create(userId, workspaceId, input) {
      const id = userOf(userId);
      const existing = live(id, input.slug);
      if (existing) return { created: false, node: node(existing) };
      const next = normalizeNote(input);
      await guard(id, next, null);
      const row = { ...next, userId: id, workspaceId, deleted: false };
      notes.set(key(id, next.slug), row);
      return { created: true, node: node(row) };
    },
    async write(userId, input) {
      const id = userOf(userId);
      const current = live(id, input.slug);
      if (!current) return { missing: true };
      if (current.hash !== input.expectedHash) return { conflict: true, currentHash: current.hash };
      const next = normalizeNote(input);
      await guard(id, next, current);
      Object.assign(current, next);
      return { node: node(current) };
    },
    // With `expectedHash`, a note that changed since is kept: returns "conflict".
    async remove(userId, slug, expectedHash = null) {
      const row = live(userOf(userId), slug);
      if (!row) return false;
      if (expectedHash && row.hash !== expectedHash) return "conflict";
      Object.assign(row, { deleted: true, body: "", bytes: 0 });
      return true;
    },
    async getSyncTarget(userId) {
      return settings.get(userOf(userId)) || null;
    },
    async setSyncTarget(userId, target) {
      if (!SYNC_TARGETS.includes(target)) throw fail("Choose a sync target from the list");
      settings.set(userOf(userId), target);
      return target;
    }
  };
}

// Where the reduced copies are kept. The default is a database table. The
// server passes an object-storage adapter when that storage is configured.
function createDatabaseBlobs(pool) {
  return {
    kind: "database",
    async put(db, userId, hash, bytes) {
      await db.query("INSERT INTO journal_media_lowres (user_id, hash, data) VALUES ($1,$2,$3) ON CONFLICT (user_id, hash) DO NOTHING", [userId, hash, bytes]);
    },
    async get(userId, hash) {
      const { rows } = await pool.query("SELECT data FROM journal_media_lowres WHERE user_id=$1 AND hash=$2", [userId, hash]);
      return rows[0] ? rows[0].data : null;
    }
  };
}
function createObjectBlobs(storage) {
  const key = (userId, hash) => `journal-media/${userId}/${hash}.jpg`;
  return {
    kind: "object",
    put: (_db, userId, hash, bytes) => storage.put(key(userId, hash), bytes, "image/jpeg"),
    async get(userId, hash) {
      try { return await storage.get(key(userId, hash)); }
      catch (error) { if (error.statusCode === 404) return null; throw error; }
    }
  };
}

function createPgStore(pool, { quotaBytes = QUOTA_BYTES, blobs = createDatabaseBlobs(pool), mediaQuotaBytes, mediaMaxItems = MEDIA_MAX_ITEMS, relayQuotaBytes = RELAY_QUOTA_BYTES, now = Date.now } = {}) {
  const at = (addMs = 0) => new Date(now() + addMs);
  // Expired slots of every account are removed. The index makes this a small query.
  const purgeRelay = (db) => db.query("DELETE FROM journal_relay_slots WHERE expires_at <= $1", [at()]);
  // Expired bytes do not count, also before the purge removes them.
  const relayUsageWith = async (db, id) =>
    Number((await db.query("SELECT COALESCE(SUM(size),0) AS total FROM journal_relay_slots WHERE user_id=$1 AND expires_at > $2", [id, at()])).rows[0].total);
  // Copies that were stored before object storage was configured stay readable.
  const olderBlobs = blobs.kind === "database" ? null : createDatabaseBlobs(pool);
  const mediaQuota = mediaQuotaBytes || (blobs.kind === "object" ? MEDIA_QUOTA_BYTES : MEDIA_QUOTA_DB_BYTES);
  const mediaUsageWith = async (db, id) =>
    Number((await db.query("SELECT COALESCE(SUM(lowres_bytes),0) AS total FROM journal_media WHERE user_id=$1", [id])).rows[0].total);
  const mediaCountWith = async (db, id) =>
    Number((await db.query("SELECT COUNT(*) AS n FROM journal_media WHERE user_id=$1", [id])).rows[0].n);
  async function mediaRows(db, id, hash = null) {
    const found = await db.query(
      "SELECT hash, name, mime, bytes, width, height, lowres_bytes FROM journal_media WHERE user_id=$1 AND ($2::text IS NULL OR hash=$2) ORDER BY created_at, hash", [id, hash]);
    if (!found.rows.length) return [];
    const holders = await db.query(
      "SELECT hash, device_id, label, verified_at FROM journal_media_holders WHERE user_id=$1 AND ($2::text IS NULL OR hash=$2) ORDER BY verified_at, device_id", [id, hash]);
    return found.rows.map((row) => mediaView(row, holders.rows.filter((h) => h.hash === row.hash)));
  }
  const usageWith = async (db, id) =>
    Number((await db.query("SELECT COALESCE(SUM(bytes),0) AS total FROM journal_notes WHERE user_id=$1 AND deleted_at IS NULL", [id])).rows[0].total);
  async function transaction(run) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  async function guard(db, id, next, previousBytes) {
    const total = (await usageWith(db, id)) - previousBytes + next.bytes;
    if (total > quotaBytes) throw Object.assign(overQuota(total), { quota: quotaBytes });
  }
  return {
    usage: (userId) => usageWith(pool, userOf(userId)),
    mediaUsage: (userId) => mediaUsageWith(pool, userOf(userId)),
    mediaQuota,
    async putMedia(userId, input, lowres, device) {
      const id = userOf(userId);
      const next = normalizeMedia(input, lowres), holder = device ? normalizeDevice(device) : null;
      // Object storage is slow. Its write is done before the transaction, so no
      // database connection or lock waits for it. The transaction checks the
      // quota again. A copy that loses that check stays unused under its key.
      if (lowres && blobs.kind === "object") {
        const known = (await pool.query("SELECT lowres_bytes FROM journal_media WHERE user_id=$1 AND hash=$2", [id, next.hash])).rows[0];
        if (!known && (await mediaCountWith(pool, id)) >= mediaMaxItems) throw tooMany();
        if (!known || !Number(known.lowres_bytes)) {
          const total = (await mediaUsageWith(pool, id)) + lowres.length;
          if (total > mediaQuota) throw mediaFull(total, mediaQuota);
          await blobs.put(null, id, next.hash, lowres);
        }
      }
      return transaction(async (db) => {
        // One photo write at a time for each account. The quota, the photo
        // count and the holder count are then correct for parallel requests.
        await db.query("SELECT pg_advisory_xact_lock($1, $2)", [MEDIA_LOCK, id]);
        let current = (await db.query("SELECT lowres_bytes FROM journal_media WHERE user_id=$1 AND hash=$2 FOR UPDATE", [id, next.hash])).rows[0];
        if (!current) {
          if (!lowres && !holder) throw needsSource();
          if ((await mediaCountWith(db, id)) >= mediaMaxItems) throw tooMany();
          await db.query(
            "INSERT INTO journal_media (user_id, hash, name, mime, bytes, width, height) VALUES ($1,$2,$3,$4,$5,$6,$7)",
            [id, next.hash, next.name, next.mime, next.bytes, next.width, next.height]);
          current = { lowres_bytes: 0 };
        }
        if (holder) {
          const count = Number((await db.query(
            "SELECT COUNT(*) AS n FROM journal_media_holders WHERE user_id=$1 AND hash=$2 AND device_id<>$3", [id, next.hash, holder.id])).rows[0].n);
          if (count >= HOLDERS_MAX) throw fail("This photo has the maximum number of devices");
        }
        if (lowres && !Number(current.lowres_bytes)) {
          const total = (await mediaUsageWith(db, id)) + lowres.length;
          if (total > mediaQuota) throw mediaFull(total, mediaQuota);
          // The bytes are stored before the row says that a copy exists.
          if (blobs.kind === "database") await blobs.put(db, id, next.hash, lowres);
          await db.query("UPDATE journal_media SET lowres_bytes=$3 WHERE user_id=$1 AND hash=$2", [id, next.hash, lowres.length]);
        }
        if (holder)
          await db.query(`
            INSERT INTO journal_media_holders (user_id, hash, device_id, label) VALUES ($1,$2,$3,$4)
            ON CONFLICT (user_id, hash, device_id) DO UPDATE SET label=EXCLUDED.label, verified_at=NOW()`, [id, next.hash, holder.id, holder.label]);
        return (await mediaRows(db, id, next.hash))[0];
      });
    },
    async getMedia(userId, hash) {
      return (await mediaRows(pool, userOf(userId), String(hash)))[0] || null;
    },
    listMedia: (userId) => mediaRows(pool, userOf(userId)),
    async readLowres(userId, hash) {
      const id = userOf(userId);
      const { rows } = await pool.query("SELECT lowres_bytes FROM journal_media WHERE user_id=$1 AND hash=$2", [id, String(hash)]);
      if (!rows[0] || !Number(rows[0].lowres_bytes)) return null;
      return (await blobs.get(id, String(hash))) || (olderBlobs ? olderBlobs.get(id, String(hash)) : null);
    },
    async removeHolder(userId, hash, deviceId) {
      const { rowCount } = await pool.query(
        "DELETE FROM journal_media_holders WHERE user_id=$1 AND hash=$2 AND device_id=$3", [userOf(userId), String(hash), String(deviceId)]);
      return rowCount > 0;
    },
    relayUsage: (userId) => relayUsageWith(pool, userOf(userId)),
    async relayPurge() {
      await purgeRelay(pool);
    },
    async relaySlot(userId, hash) {
      const { rows } = await pool.query(`
        SELECT (s.data IS NOT NULL) AS filled, m.bytes FROM journal_relay_slots s
        JOIN journal_media m ON m.user_id=s.user_id AND m.hash=s.hash
        WHERE s.user_id=$1 AND s.hash=$2 AND s.expires_at > $3`, [userOf(userId), String(hash), at()]);
      return rows[0] ? { filled: rows[0].filled, bytes: Number(rows[0].bytes) } : null;
    },
    relayQuota: relayQuotaBytes,
    async relayRequest(userId, hashes, device) {
      const id = userOf(userId), from = normalizeDevice(device), wanted = cleanHashes(hashes);
      if (!wanted.length) return { requested: 0 };
      return transaction(async (db) => {
        await db.query("SELECT pg_advisory_xact_lock($1, $2)", [MEDIA_LOCK, id]);
        // An expired slot of this account is removed here, so its address can be asked for again.
        await db.query("DELETE FROM journal_relay_slots WHERE user_id=$1 AND expires_at <= $2", [id, at()]);
        const open = Number((await db.query("SELECT COUNT(*) AS n FROM journal_relay_slots WHERE user_id=$1", [id])).rows[0].n);
        // Only photos of this account get a slot. The limit keeps the list small.
        const { rowCount } = await db.query(`
          INSERT INTO journal_relay_slots (user_id, hash, requested_by, requested_at, expires_at)
          SELECT m.user_id, m.hash, $3, $4, $5 FROM journal_media m
          WHERE m.user_id=$1 AND m.hash = ANY($2::text[]) AND m.bytes <= $7
          ORDER BY m.hash LIMIT $6
          ON CONFLICT (user_id, hash) DO NOTHING`,
          [id, wanted, from.id, at(), at(RELAY_REQUEST_DAYS * DAY_MS), Math.max(0, RELAY_OPEN_MAX - open), RELAY_FILE_MAX_BYTES]);
        return { requested: rowCount };
      });
    },
    async relayList(userId, deviceId) {
      const id = userOf(userId);
      // The bytes are never selected here.
      const { rows } = await pool.query(`
        SELECT s.hash, s.requested_by, s.size, (s.data IS NOT NULL) AS filled, m.name, m.mime, m.bytes, m.width, m.height
        FROM journal_relay_slots s JOIN journal_media m ON m.user_id=s.user_id AND m.hash=s.hash
        WHERE s.user_id=$1 AND s.expires_at > $2 ORDER BY s.requested_at, s.hash`, [id, at()]);
      return {
        wanted: rows.filter((r) => !r.filled && r.requested_by !== deviceId).map((r) => ({ hash: r.hash, bytes: Number(r.bytes) })),
        ready: rows.filter((r) => r.filled && r.requested_by === deviceId).map((r) =>
          ({ hash: r.hash, size: Number(r.size), name: r.name, mime: r.mime, bytes: Number(r.bytes), width: r.width ?? null, height: r.height ?? null })),
        waiting: rows.filter((r) => !r.filled && r.requested_by === deviceId).length
      };
    },
    async relayPut(userId, hash, bytes, device) {
      const id = userOf(userId), from = normalizeDevice(device);
      return transaction(async (db) => {
        await db.query("SELECT pg_advisory_xact_lock($1, $2)", [MEDIA_LOCK, id]);
        const slot = (await db.query(`
          SELECT (s.data IS NOT NULL) AS filled, m.bytes FROM journal_relay_slots s
          JOIN journal_media m ON m.user_id=s.user_id AND m.hash=s.hash
          WHERE s.user_id=$1 AND s.hash=$2 AND s.expires_at > $3 FOR UPDATE OF s`, [id, String(hash), at()])).rows[0];
        if (!slot) return { missing: true };
        if (slot.filled) return { stored: false };
        checkRelayFile(String(hash), bytes, slot.bytes);
        const total = (await relayUsageWith(db, id)) + bytes.length;
        if (total > relayQuotaBytes) throw relayFull(total, relayQuotaBytes);
        await db.query(
          "UPDATE journal_relay_slots SET data=$3, size=$4, uploaded_by=$5, uploaded_at=$6, expires_at=$7 WHERE user_id=$1 AND hash=$2",
          [id, String(hash), bytes, bytes.length, from.id, at(), at(RELAY_SLOT_DAYS * DAY_MS)]);
        return { stored: true };
      });
    },
    async relayRead(userId, hash) {
      const { rows } = await pool.query(
        "SELECT data FROM journal_relay_slots WHERE user_id=$1 AND hash=$2 AND expires_at > $3", [userOf(userId), String(hash), at()]);
      return rows[0]?.data || null;
    },
    async relayRemove(userId, hash) {
      const { rowCount } = await pool.query("DELETE FROM journal_relay_slots WHERE user_id=$1 AND hash=$2", [userOf(userId), String(hash)]);
      return rowCount > 0;
    },
    async list(userId) {
      const { rows } = await pool.query(
        "SELECT slug, frontmatter, hash FROM journal_notes WHERE user_id=$1 AND deleted_at IS NULL ORDER BY slug", [userOf(userId)]);
      return rows;
    },
    async read(userId, slug) {
      const { rows } = await pool.query(
        "SELECT slug, frontmatter, body, hash FROM journal_notes WHERE user_id=$1 AND slug=$2 AND deleted_at IS NULL", [userOf(userId), slug]);
      return rows[0] ? node(rows[0]) : null;
    },
    async create(userId, workspaceId, input) {
      const id = userOf(userId);
      return transaction(async (db) => {
        const found = await db.query(
          "SELECT slug, frontmatter, body, hash, deleted_at FROM journal_notes WHERE user_id=$1 AND slug=$2 FOR UPDATE", [id, input.slug]);
        if (found.rows[0] && !found.rows[0].deleted_at) return { created: false, node: node(found.rows[0]) };
        const next = normalizeNote(input);
        await guard(db, id, next, 0);
        // A tombstone row is used again, so a deleted address can have a new note.
        const { rows } = await db.query(`
          INSERT INTO journal_notes (user_id, workspace_id, slug, frontmatter, body, hash, bytes)
          VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)
          ON CONFLICT (user_id, slug) DO UPDATE SET workspace_id=EXCLUDED.workspace_id, frontmatter=EXCLUDED.frontmatter,
            body=EXCLUDED.body, hash=EXCLUDED.hash, bytes=EXCLUDED.bytes, created_at=NOW(), updated_at=NOW(), deleted_at=NULL
          WHERE journal_notes.deleted_at IS NOT NULL
          RETURNING slug, frontmatter, body, hash`,
          [id, String(workspaceId || ""), next.slug, JSON.stringify(next.frontmatter), next.body, next.hash, next.bytes]);
        if (rows[0]) return { created: true, node: node(rows[0]) };
        // A second request made this note at the same moment. That note is kept.
        const raced = await db.query(
          "SELECT slug, frontmatter, body, hash FROM journal_notes WHERE user_id=$1 AND slug=$2 AND deleted_at IS NULL", [id, next.slug]);
        return { created: false, node: node(raced.rows[0]) };
      });
    },
    async write(userId, input) {
      const id = userOf(userId);
      return transaction(async (db) => {
        const found = await db.query(
          "SELECT hash, bytes FROM journal_notes WHERE user_id=$1 AND slug=$2 AND deleted_at IS NULL FOR UPDATE", [id, input.slug]);
        const current = found.rows[0];
        if (!current) return { missing: true };
        if (current.hash !== input.expectedHash) return { conflict: true, currentHash: current.hash };
        const next = normalizeNote(input);
        await guard(db, id, next, Number(current.bytes));
        const { rows } = await db.query(`
          UPDATE journal_notes SET frontmatter=$3::jsonb, body=$4, hash=$5, bytes=$6, updated_at=NOW()
          WHERE user_id=$1 AND slug=$2 AND deleted_at IS NULL RETURNING slug, frontmatter, body, hash`,
          [id, next.slug, JSON.stringify(next.frontmatter), next.body, next.hash, next.bytes]);
        return { node: node(rows[0]) };
      });
    },
    async remove(userId, slug, expectedHash = null) {
      const id = userOf(userId);
      const { rowCount } = await pool.query(
        `UPDATE journal_notes SET deleted_at=NOW(), updated_at=NOW(), body='', bytes=0
         WHERE user_id=$1 AND slug=$2 AND deleted_at IS NULL AND ($3::text IS NULL OR hash=$3)`,
        [id, slug, expectedHash]);
      if (rowCount > 0) return true;
      if (!expectedHash) return false;
      const { rows } = await pool.query("SELECT 1 FROM journal_notes WHERE user_id=$1 AND slug=$2 AND deleted_at IS NULL", [id, slug]);
      return rows.length ? "conflict" : false;
    },
    async getSyncTarget(userId) {
      const { rows } = await pool.query("SELECT sync_target FROM journal_vault_settings WHERE user_id=$1", [userOf(userId)]);
      return rows[0] ? rows[0].sync_target : null;
    },
    async setSyncTarget(userId, target) {
      if (!SYNC_TARGETS.includes(target)) throw fail("Choose a sync target from the list");
      await pool.query(`
        INSERT INTO journal_vault_settings (user_id, sync_target) VALUES ($1,$2)
        ON CONFLICT (user_id) DO UPDATE SET sync_target=EXCLUDED.sync_target, updated_at=NOW()`, [userOf(userId), target]);
      return target;
    }
  };
}

module.exports = {
  SCHEMA_SQL, QUOTA_BYTES, NOTE_MAX_BYTES, SYNC_TARGETS, DEFAULT_SYNC_TARGET, DAY_RE, NOTEBOOK_RE,
  RELAY_FILE_MAX_BYTES, RELAY_QUOTA_BYTES, RELAY_OPEN_MAX, RELAY_REQUEST_DAYS, RELAY_SLOT_DAYS,
  LOWRES_MAX_BYTES, MEDIA_MAX_ITEMS, MEDIA_QUOTA_BYTES, MEDIA_QUOTA_DB_BYTES, HASH_RE, DEVICE_RE,
  isCloudSlug, hashOf, normalizeNote, normalizeMedia, createMemoryStore, createPgStore, createObjectBlobs
};
