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
`;

const MB = 1024 * 1024;
// Text and drawings only. Media gets its own budget in a later change.
const QUOTA_BYTES = 250 * MB;
// The server reads JSON bodies up to 5 MB, so one note stays below that.
const NOTE_MAX_BYTES = 4 * MB;
const FRONTMATTER_MAX_BYTES = 16 * 1024;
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
const node = (row) => ({ slug: row.slug, frontmatter: row.frontmatter, body: row.body, hash: row.hash });
const overQuota = (usage) =>
  fail("Your DCC Cloud storage is full. Your writing is safe on this device", 413, { code: "quota", usage, quota: QUOTA_BYTES });
const userOf = (userId) => {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) throw fail("Sign in first", 401);
  return id;
};

// The same contract as createPgStore. Tests and the Library review server use it.
function createMemoryStore({ quotaBytes = QUOTA_BYTES } = {}) {
  const notes = new Map(); // `${userId}\n${slug}` -> row
  const settings = new Map();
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

function createPgStore(pool, { quotaBytes = QUOTA_BYTES } = {}) {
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
  isCloudSlug, hashOf, normalizeNote, createMemoryStore, createPgStore
};
