// Journal notes: one format for day, notebook and task journals, page transfer
// between them, and conversion of old Mycelium Ink notebooks.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const fsp = require("node:fs/promises");
const crypto = require("node:crypto");
const express = require("express");

const VaultStore = require("./vault-store");
const mountVault = require("./routes/vault");
const JournalNotebook = require("./public/js/journal-notebook.js");
const InkStrokes = require("./public/js/ink/strokes.js");

async function startVault({ admin = true } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "dcc-journal-notes-"));
  const vault = new VaultStore({ vaultDir: dir });
  await vault.init();
  const app = express();
  app.use(express.json({ limit: "25mb" }));
  mountVault(app, {
    vault,
    syncMgr: null,
    VAULT_REPO_URL: "",
    VAULT_SENSITIVE_PIN: "",
    isAdminSession: () => admin,
    getTodayStr: () => "2026-12-01",
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return {
    dir, vault, call,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await vault.close();
      await fsp.rm(dir, { recursive: true, force: true });
    },
  };
}

const stroke = (color) => ({ color, size: 3, tool: "fineliner", points: [[10, 10, 0.5], [40, 40, 0.5]] });
const book = (text, colors) => JournalNotebook.pack(text, colors.map((c) => (c ? [stroke(c)] : [])), colors.map(() => "dotted"), colors.map(() => []), colors.map(() => null));
const colorsOf = (body) => JournalNotebook.unpack(body).pages.map((page) => page[0]?.color || null);

test("pure helpers: slugs and kinds", () => {
  assert.strictEqual(mountVault.journalKindOf("journal/2026/2026-12-01", {}), "day");
  assert.strictEqual(mountVault.journalKindOf("journal/2026/notebooks/clever-ab12cd", {}), "notebook");
  assert.strictEqual(mountVault.journalKindOf("journal/2026/tasks/0f8fad5b-d9cb-469f-a165-70867728950e", {}), "task");
  assert.ok(mountVault.isJournalSlug("journal/2026/notebooks/clever-ab12cd"));
  assert.ok(!mountVault.isJournalSlug("notes/x"));
  assert.ok(!mountVault.isJournalSlug("journal/2026/notebooks/../../secrets"));
  assert.match(mountVault.notebookJournalSlug("2026", "Clever Project!", "abc123"), /^journal\/2026\/notebooks\/clever-project-abc123$/);
  assert.throws(() => mountVault.taskJournalSlug("2026", "../x"), /valid blockId/);
  // Must match what the old Ink sync used, or device conversion cannot mark it.
  const id = "nb_abcdefghijklmnop";
  assert.strictEqual(mountVault.inkNotebookSlug(id), `notebooks/ink-${crypto.createHash("sha256").update(id).digest("hex").slice(0, 16)}`);
});

test("page helpers: select, insert at start or end, remove", () => {
  const source = book("day text", ["#111111", "#222222", "#333333"]);
  const picked = JournalNotebook.selectPages(source, [2, 0]);
  assert.deepStrictEqual(colorsOf(picked), ["#111111", "#333333"]);
  assert.strictEqual(JournalNotebook.unpack(picked).text, "");

  const target = book("notebook text", ["#aaaaaa"]);
  assert.deepStrictEqual(colorsOf(JournalNotebook.insertPages(target, picked, "end")), ["#aaaaaa", "#111111", "#333333"]);
  const atStart = JournalNotebook.insertPages(target, picked, "start");
  assert.deepStrictEqual(colorsOf(atStart), ["#111111", "#333333", "#aaaaaa"]);
  assert.strictEqual(JournalNotebook.unpack(atStart).text, "notebook text");

  // A new notebook's single blank page is replaced, not kept in front.
  assert.deepStrictEqual(colorsOf(JournalNotebook.insertPages("", picked, "start")), ["#111111", "#333333"]);

  assert.deepStrictEqual(colorsOf(JournalNotebook.removePages(source, [0, 2])), ["#222222"]);
  // Removing every page leaves the text and one blank page.
  assert.strictEqual(JournalNotebook.removePages(source, [0, 1, 2]), "day text");
  assert.throws(() => JournalNotebook.selectPages(source, []), /at least one page/);
  const full = book("", Array(100).fill("#123456"));
  assert.throws(() => JournalNotebook.insertPages(full, picked, "end"), /up to 100/);
});

test("old Ink pages convert to journal pages and scale to fit", () => {
  const ink = { v: 1, w: 1275, h: 1650, strokes: [{ tool: "fountain", color: "#1b1b2f", size: 5, style: { v: 2, angle: 30 }, pts: [0, 0, 0.4, 1275, 1650, 0.9] }], paper: { type: "ruled", tint: "cream" } };
  const body = JournalNotebook.packInk("", [JSON.stringify(ink), null], InkStrokes.normalizePaper);
  const out = JournalNotebook.unpack(body);
  assert.strictEqual(out.pages.length, 2);
  const [s] = out.pages[0];
  assert.strictEqual(s.tool, "fountain");
  assert.deepStrictEqual(s.style, { v: 2, angle: 30 });
  // Scale = min(1000/1275, 1200/1650): the page keeps its aspect and fits.
  assert.ok(s.points[1][0] <= 1000 && s.points[1][1] <= 1200);
  assert.ok(Math.abs(s.points[1][1] - 1200) < 0.01);
  assert.deepStrictEqual(out.papers[0], { type: "ruled", tint: "cream", spacing: 7, margin: true });
  assert.strictEqual(out.papers[1], null);
});

test("non-admin sessions cannot use journal routes", async () => {
  const h = await startVault({ admin: false });
  try {
    assert.strictEqual((await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "X" })).status, 403);
    assert.strictEqual((await h.call("POST", "/api/vault/journal-pages", { target: "journal/2026/2026-12-01", pages: "", position: "end" })).status, 403);
    assert.strictEqual((await h.call("POST", "/api/vault/journal-ink-convert", {})).status, 403);
  } finally { await h.close(); }
});

test("a notebook is a journal note under the year it was made", async () => {
  const h = await startVault();
  try {
    const res = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Clever Project" });
    assert.strictEqual(res.status, 201);
    assert.match(res.body.slug, /^journal\/2026\/notebooks\/clever-project-[a-f0-9]{6}$/);
    assert.strictEqual(res.body.node.frontmatter.type, "journal");
    assert.strictEqual(res.body.node.frontmatter.journal_kind, "notebook");
    assert.strictEqual(res.body.node.frontmatter.title, "Clever Project");
    // The normal note editor can write it: the schema's journal dir accepts it.
    assert.ok(mountVault.typeDirOk({ types: { journal: { dir: "journal/YYYY/" } } }, res.body.slug, "journal"));
    // Two notebooks with one title are two notebooks.
    const again = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Clever Project" });
    assert.notStrictEqual(again.body.slug, res.body.slug);
    // A notebook made offline brings its own slug; sending it twice is safe.
    const offline = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Plane notes", slug: "journal/2026/notebooks/plane-notes-a1b2c3" });
    assert.strictEqual(offline.status, 201);
    assert.strictEqual(offline.body.slug, "journal/2026/notebooks/plane-notes-a1b2c3");
    const replay = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Plane notes", slug: "journal/2026/notebooks/plane-notes-a1b2c3" });
    assert.strictEqual(replay.body.created, false);
    assert.strictEqual((await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "x", slug: "notes/evil" })).status, 400);
    assert.strictEqual((await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Bad", body: "x\n\n<!-- dcc-journal-ink:v1\n{\"pages\":7}\n-->" })).status, 400);
  } finally { await h.close(); }
});

test("a task journal is found again, never duplicated", async () => {
  const h = await startVault();
  try {
    const blockId = "0F8FAD5B-D9CB-469F-A165-70867728950E";
    const peek = await h.call("POST", "/api/vault/journal", { kind: "task", blockId, peek: true });
    assert.deepStrictEqual(peek.body, { slug: null, node: null, created: false });
    assert.strictEqual(h.vault.list({ type: "journal" }).length, 0, "peek creates nothing");
    const first = await h.call("POST", "/api/vault/journal", { kind: "task", blockId, title: "Call Ben", body: "old reflection" });
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.body.slug, "journal/2026/tasks/0f8fad5b-d9cb-469f-a165-70867728950e");
    assert.strictEqual(first.body.node.body.trim(), "old reflection");
    const second = await h.call("POST", "/api/vault/journal", { kind: "task", blockId, title: "Renamed", body: "ignored" });
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.body.created, false);
    assert.strictEqual(second.body.slug, first.body.slug);
    assert.strictEqual(second.body.node.body.trim(), "old reflection");
    assert.strictEqual((await h.call("POST", "/api/vault/journal", { kind: "task", blockId, peek: true })).body.slug, first.body.slug);
    assert.strictEqual((await h.call("POST", "/api/vault/journal", { kind: "task", blockId: "../../x" })).status, 400);
  } finally { await h.close(); }
});

test("pages go to the start or end of another journal", async () => {
  const h = await startVault();
  try {
    const nb = (await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Clever", body: book("notes", ["#aaaaaa"]) })).body;
    const pages = JournalNotebook.selectPages(book("day", ["#111111", "#222222"]), [0, 1]);
    const end = await h.call("POST", "/api/vault/journal-pages", { target: nb.slug, pages, position: "end" });
    assert.strictEqual(end.status, 200);
    assert.strictEqual(end.body.added, 2);
    assert.deepStrictEqual(colorsOf(end.body.node.body), ["#aaaaaa", "#111111", "#222222"]);
    assert.strictEqual(JournalNotebook.unpack(end.body.node.body).text.trim(), "notes");
    const start = await h.call("POST", "/api/vault/journal-pages", { target: nb.slug, pages: JournalNotebook.selectPages(book("", ["#333333"]), [0]), position: "start" });
    assert.deepStrictEqual(colorsOf(start.body.node.body), ["#333333", "#aaaaaa", "#111111", "#222222"]);

    // A stale version is a conflict, and nothing is written.
    const stale = await h.call("POST", "/api/vault/journal-pages", { target: nb.slug, pages, position: "end", expectedHash: nb.node.hash });
    assert.strictEqual(stale.status, 409);
    assert.strictEqual(colorsOf(h.vault.get(nb.slug).body).length, 4);
    // Concurrent sends both land.
    const one = JournalNotebook.selectPages(book("", ["#444444"]), [0]);
    await Promise.all([1, 2, 3].map(() => h.call("POST", "/api/vault/journal-pages", { target: nb.slug, pages: one, position: "end" })));
    assert.strictEqual(colorsOf(h.vault.get(nb.slug).body).length, 7);
  } finally { await h.close(); }
});

test("page transfer refuses non-journal and missing targets", async () => {
  const h = await startVault();
  try {
    await h.vault.write("notes/private", { frontmatter: { type: "note", title: "x" }, body: "keep" });
    const pages = JournalNotebook.selectPages(book("", ["#111111"]), [0]);
    assert.strictEqual((await h.call("POST", "/api/vault/journal-pages", { target: "notes/private", pages, position: "end" })).status, 400);
    assert.strictEqual(h.vault.get("notes/private").body.trim(), "keep");
    assert.strictEqual((await h.call("POST", "/api/vault/journal-pages", { target: "journal/2026/notebooks/nope-abc123", pages, position: "end" })).status, 404);
    assert.strictEqual((await h.call("POST", "/api/vault/journal-pages", { target: "journal/2026/2026-12-01", pages, position: "middle" })).status, 400);
    assert.strictEqual((await h.call("POST", "/api/vault/journal-pages", { target: "journal/2026/2026-12-01", pages: "not a drawing\n\n<!-- dcc-journal-ink:v1\n{}\n-->", position: "end" })).status, 400);
  } finally { await h.close(); }
});

// Stores one old Ink page the way the retired iPad/Library sync did: strokes
// as an inline media blob, listed in the notebook note's `pages`.
async function seedInkNotebook(h, notebookId, title, inkPages) {
  const pages = [];
  for (const [n, ink] of inkPages.entries()) {
    const raw = Buffer.from(JSON.stringify(ink));
    const hash = crypto.createHash("sha256").update(raw).digest("hex");
    const rel = `media/blobs/2026/${hash.slice(0, 12)}.json`;
    await fsp.mkdir(path.join(h.dir, "media/blobs/2026"), { recursive: true });
    await fsp.mkdir(path.join(h.dir, "media/manifests/2026"), { recursive: true });
    await fsp.writeFile(path.join(h.dir, rel), raw);
    await fsp.writeFile(path.join(h.dir, `media/manifests/2026/${hash.slice(0, 12)}.json`), JSON.stringify({ sha256: hash, mime: "application/json", inline: rel }));
    pages.push({ page: n + 1, ink: hash.slice(0, 12) });
  }
  const slug = mountVault.inkNotebookSlug(notebookId);
  await h.vault.write(slug, { frontmatter: { type: "notebook", title, date: "2026-09-01", pages }, body: "# " + title });
  return slug;
}
const inkPage = (color) => ({ v: 1, w: 1275, h: 1650, strokes: [{ tool: "pen", color, size: 2.5, pts: [10, 10, 0.5, 600, 800, 0.5] }] });

test("vault-only Ink notebooks convert once; old notes stay", async () => {
  const h = await startVault();
  try {
    const oldSlug = await seedInkNotebook(h, "nb_abcdefghijklmnop", "Morning Pages", [inkPage("#111111"), inkPage("#222222")]);
    const dry = await h.call("POST", "/api/vault/journal-ink-convert", { dryRun: true });
    assert.deepStrictEqual(dry.body.converted, [{ from: oldSlug, title: "Morning Pages", pages: 2 }]);
    assert.strictEqual(h.vault.list({ type: "journal" }).length, 0, "a dry run writes nothing");

    const run = await h.call("POST", "/api/vault/journal-ink-convert", {});
    assert.deepStrictEqual(run.body.failed, []);
    assert.strictEqual(run.body.converted.length, 1);
    const note = h.vault.get(run.body.converted[0].to);
    assert.strictEqual(note.frontmatter.journal_kind, "notebook");
    assert.strictEqual(note.frontmatter.migrated_from_vault, oldSlug);
    assert.deepStrictEqual(colorsOf(note.body), ["#111111", "#222222"]);
    assert.strictEqual(h.vault.get(oldSlug).frontmatter.migrated_to, note.slug);
    assert.strictEqual(h.vault.get(oldSlug).body.trim(), "# Morning Pages", "the old note is kept");

    const again = await h.call("POST", "/api/vault/journal-ink-convert", {});
    assert.strictEqual(again.body.converted.length, 0);
    // The device copy of the same notebook does not make a second one.
    const device = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Morning Pages", migratedFrom: "nb_abcdefghijklmnop", body: book("", ["#999999"]) });
    assert.strictEqual(device.body.created, false);
    assert.strictEqual(device.body.slug, note.slug);
  } finally { await h.close(); }
});

test("a device-converted notebook marks its vault copy so it is skipped", async () => {
  const h = await startVault();
  try {
    const oldSlug = await seedInkNotebook(h, "nb_zyxwvutsrqponmlk", "Ideas", [inkPage("#111111")]);
    const device = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Ideas", migratedFrom: "nb_zyxwvutsrqponmlk", body: book("", ["#555555", "#666666"]) });
    assert.strictEqual(device.status, 201);
    assert.strictEqual(device.body.node.frontmatter.migrated_from, "nb_zyxwvutsrqponmlk");
    assert.strictEqual(h.vault.get(oldSlug).frontmatter.migrated_to, device.body.slug);
    const run = await h.call("POST", "/api/vault/journal-ink-convert", {});
    assert.strictEqual(run.body.converted.length, 0);
    assert.strictEqual(run.body.skipped[0].slug, oldSlug);
    // Converting the same device notebook again returns the first one.
    const again = await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "Ideas", migratedFrom: "nb_zyxwvutsrqponmlk" });
    assert.strictEqual(again.body.slug, device.body.slug);
    assert.strictEqual((await h.call("POST", "/api/vault/journal", { kind: "notebook", title: "x", migratedFrom: "../../etc" })).status, 400);
  } finally { await h.close(); }
});
