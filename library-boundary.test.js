"use strict";
// The Library after Mycelium Ink was retired: one journal workspace, the
// account boundary, the shell cache, and the shared pen engine.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = __dirname;
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const SERVER = read("server.js");
const LIBRARY = read("library.html");
const WORKSPACE = read("public/js/library-workspace.js");
const WORKER = read("library-sw.js");
const OLD_WORKER = read("ink-sw.js");

test("the retired Ink addresses stay behind the admin boundary; the Library is for each signed-in account", () => {
  assert.match(SERVER, /app\.get\(\["\/ink", "\/ink\.html", "\/library\/notebook"\], requireAdmin, \(_req, res\) => \{ res\.redirect\(302, "\/library"\); \}\);/);
  // The page has no journal data. Each account reaches only its own sync target.
  assert.match(SERVER, /app\.get\(\["\/library", "\/library\.html"\], \(_req, res\) =>/);
  assert.match(read("routes/vault.js"), /Personal vault access required/);
  assert.doesNotMatch(SERVER, /ink\.html"\)\)/, "no route serves the old Ink shell");
});

test("Mycelium Ink code is gone and nothing loads it", () => {
  for (const file of ["ink.html", "public/js/ink/app.js", "public/js/ink/store.js", "public/js/ink/sync.js", "public/js/ink/archive.js", "public/js/ink/render-worker.js"])
    assert.ok(!fs.existsSync(path.join(ROOT, file)), `${file} should be removed`);
  for (const source of [LIBRARY, WORKSPACE, WORKER, read("index.html")]) {
    assert.doesNotMatch(source, /ink\/(app|store|sync|archive|render-worker)\.js/);
    assert.doesNotMatch(source, /InkStore|InkSync|InkArchive|InkApp/);
  }
  assert.doesNotMatch(read("routes/vault.js"), /notebook-page-ingest|\/api\/vault\/notebook\//);
});

test("every Library book opens in the one journal workspace", () => {
  assert.doesNotMatch(WORKSPACE, /<iframe/);
  assert.match(WORKSPACE, /JournalSurface\.mount\(/);
  assert.match(WORKSPACE, /if \(id === "journals"\) return openEntry\(/);
  assert.match(WORKSPACE, /return openEntry\(id, "notebook"\);/);
  // A new notebook is a journal note in the account's sync target, online or offline.
  assert.match(WORKSPACE, /const made = await target\.createNotebook\(\{ title \}\);/);
  assert.match(read("public/js/journal-targets.js"), /createNotebook: \(payload\) => send\(`\$\{def\.base\}\/journal`, "POST", \{ kind: "notebook", \.\.\.payload \}\)/);
  assert.match(WORKSPACE, /journal\/\$\{today\(\)\.slice\(0, 4\)\}\/notebooks\//);
  for (const script of ["journal-surface.js", "journal-drafts.js", "journal-targets.js", "journal-sketchbook.js", "ink-migration.js"]) assert.match(LIBRARY, new RegExp(script.replace(".", "\\.")));
});

test("every journal surface mounts through JournalSurface", () => {
  const memories = read("public/js/completion-memories.js");
  const editor = read("public/js/vault-editor.js");
  // The only direct call is inside JournalSurface itself.
  for (const source of [WORKSPACE, memories, editor])
    assert.doesNotMatch(source.replace(/function mountJournalEntry\(/, ""), /mountJournalEntry\(cover|mountJournalEntry\(\s*root/);
  assert.match(memories, /window\.JournalSurface\.mount\(/);
  assert.match(editor, /window\.JournalSurface\.mount\(/);
  // The old plain-text reflection box is gone.
  assert.doesNotMatch(memories, /node\("textarea"\)/);
  const surface = read("public/js/journal-surface.js");
  assert.match(surface, /const RULES = Object\.freeze\(\{ notebook: true \}\);/);
});

test("the Library service worker never caches API responses", () => {
  assert.match(WORKER, /if \(url\.pathname\.startsWith\("\/api\/"\)\) return/);
  assert.match(WORKER, /response\.ok && !response\.redirected/);
  assert.match(WORKER, /key\.startsWith\("mycelium-ink-shell-"\)/, "old Ink caches are cleared");
  assert.match(WORKSPACE, /serviceWorker\.register\("\/library-sw\.js"\)/);
  // The retired worker removes itself from devices that still have it.
  assert.match(OLD_WORKER, /self\.registration\.unregister\(\)/);
  const shell = [...WORKER.matchAll(/"(\/public\/[^"]+)"/g)].map((m) => m[1]);
  for (const file of shell) assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} is in the shell but missing`);
});

test("the shared canvas module boots in a browser without CommonJS globals", () => {
  const browserScope = { InkStrokes: {} };
  vm.runInNewContext(read("public/js/ink/canvas.js"), { self: browserScope });
  assert.strictEqual(typeof browserScope.InkCanvas.create, "function");
});
