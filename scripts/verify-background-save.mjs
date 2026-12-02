// Browser check: leaving a journal saves it in the background.
// - Closing never waits for the server, and the last words still arrive.
// - Leaving the page saves without a "Leave site?" question.
// - A save that could not be sent is on the device, shows on the next visit,
//   and is sent then.
// Run: CHROME_PATH=<chrome or edge> node scripts/verify-background-save.mjs
/* global window, document, performance, Event, indexedDB */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const blockId = "0f8fad5b-d9cb-469f-a165-70867728950e";
const slug = "journal/2026/tasks/" + blockId;
const SCRIPTS = ["public/js/vendor/marked.min.js", "public/js/vendor/purify.min.js", "public/js/core-ui.js", "public/js/ink/strokes.js", "public/js/ink/canvas.js", "public/js/ink/shapes.js", "public/js/journal-notebook.js", "public/js/journal-sketchbook.js", "public/js/journal-outbox.js", "public/js/journal-surface.js", "public/js/journal-blocks.js", "public/js/completion-memories.js"];
let passed = 0;
const ok = (value, message) => { assert.ok(value, message); passed++; console.log("  ✓ " + message); };

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, headless: true } : { channel: "msedge", headless: true });
const context = await browser.newContext();
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

// The server: one task journal, a switch to slow it down or take it offline.
const server = { note: null, writes: [], delay: 0, offline: false, version: 0, made: [], hangCreate: false, updates: [] };
const json = (route, data, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
await page.route("https://task.test/**", async (route) => {
  const request = route.request(), url = new URL(request.url()), method = request.method();
  if (!url.pathname.startsWith("/api/")) return route.fulfill({ contentType: "text/html", body: "<!doctype html><main id=host></main>" });
  const body = request.postData() ? JSON.parse(request.postData()) : null;
  if (url.pathname === "/api/me") return json(route, { personalVault: true, workspaceId: "ws-test" });
  const write = method !== "GET" && !body?.peek;
  if (write && server.offline) return route.abort("internetdisconnected");
  if (write && server.delay) await new Promise((resolve) => setTimeout(resolve, server.delay));
  // A plain vault note, for the vault editor's writer.
  if (url.pathname === "/api/vault/create") {
    const node = { slug: "journal/2026/made-" + (server.made.length + 1), frontmatter: body.frontmatter, body: body.body, hash: "m" + ++server.version };
    server.made.push(node);
    if (server.hangCreate) return; // the page closes before the answer arrives
    return json(route, { slug: node.slug, node }, 201);
  }
  if (url.pathname === "/api/vault/nodes") return json(route, server.made.map((n) => ({ slug: n.slug, frontmatter: n.frontmatter })));
  const made = server.made.find((n) => url.pathname === "/api/vault/node/" + n.slug);
  if (made) {
    if (method !== "PUT") return json(route, made);
    if (body.expectedHash !== made.hash) return json(route, { error: "changed" }, 409);
    Object.assign(made, { body: body.body, frontmatter: body.frontmatter, hash: "m" + ++server.version });
    server.updates.push(body.body);
    return json(route, made);
  }
  if (url.pathname === "/api/vault/journal") {
    if (body.peek) return json(route, server.note ? { slug, node: server.note } : { slug: null, node: null });
    if (server.note) return json(route, { slug, node: server.note, created: false });
    server.note = { slug, frontmatter: { type: "journal", journal_kind: "task" }, body: body.body, hash: "h" + ++server.version };
    server.writes.push(body.body);
    return json(route, { slug, node: server.note, created: true }, 201);
  }
  if (url.pathname.startsWith("/api/vault/node/")) {
    if (method !== "PUT") return json(route, server.note);
    if (body.expectedHash !== server.note.hash) return json(route, { error: "changed" }, 409);
    server.note = { ...server.note, body: body.body, hash: "h" + ++server.version };
    server.writes.push(body.body);
    return json(route, server.note);
  }
  return json(route, []);
});

async function openTask() {
  await page.goto("https://task.test/");
  for (const f of ["public/css/tokens.css", "public/css/core-ui.css", "public/css/completion-memories.css", "public/css/journal-sketchbook.css"]) await page.addStyleTag({ path: path.join(root, f) });
  await page.evaluate((id) => {
    window.DCC = {
      esc: (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;"),
      toast() {},
      api: async (url) => (url.startsWith("/api/completion-memories") ? [{ block_id: id, revision: "r1", reflection: "", photos: [] }] : []),
      TaskModel: { isTaskRow: () => true }
    };
  }, blockId);
  for (const f of SCRIPTS) await page.addScriptTag({ path: path.join(root, f) });
  await page.evaluate((id) => { window.taskView = window.DCC.CompletionMemories.mountTaskPhotos(document.getElementById("host"), id, "Call Ben", false); }, blockId);
  const text = page.getByRole("textbox", { name: "Task journal", exact: true });
  await text.waitFor();
  return text;
}
const type = async (text, words) => { await text.click(); await page.keyboard.press("Control+End"); await page.keyboard.type(words); };
const until = async (test, message, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.fail(message);
};

console.log("Closing");
let text = await openTask();
await type(text, "First words.");
await until(() => server.writes.length === 1, "the journal is created by autosave");
server.delay = 1500;
await type(text, " Last words before closing.");
// Close right away: sooner than the autosave pause, with a slow server.
const closed = await page.evaluate(() => { const t = performance.now(); window.taskView.destroy(); return performance.now() - t; });
ok(closed < 100, `closing does not wait for the server (${closed.toFixed(1)} ms, server takes 1500 ms)`);
ok(server.writes.length === 1, "the save is still on its way after the journal closed");
await until(() => /Last words before closing\./.test(server.writes.at(-1) || ""), "the save lands after closing");
ok(true, "the last words reach the server after the journal is gone");
server.delay = 0;

console.log("Reopening while a save is on its way");
server.delay = 1200;
text = await openTask();
await type(text, " Typed then closed.");
await page.evaluate(() => window.taskView.destroy());
await page.evaluate((id) => { document.getElementById("host").replaceChildren(); window.taskView = window.DCC.CompletionMemories.mountTaskPhotos(document.getElementById("host"), id, "Call Ben", false); }, blockId);
text = page.getByRole("textbox", { name: "Task journal", exact: true });
await text.waitFor();
ok(!/Typed then closed\./.test(server.note.body), "the server still has the older copy");
ok(/Typed then closed\./.test(await text.innerText()), "the reopened journal shows the newest copy, not the server's older one");
await until(() => /Typed then closed\./.test(server.note.body), "the pending save lands");
await type(text, " And more.");
await until(() => /And more\./.test(server.note.body), "the next save follows without a conflict");
ok(true, "the next save follows it without a conflict");
server.delay = 0;

console.log("Leaving the page");
text = await openTask();
await type(text, " Words before leaving.");
const asked = await page.evaluate(() => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  window.dispatchEvent(new Event("pagehide"));
  return event.defaultPrevented;
});
await until(() => /Words before leaving\./.test(server.note.body), "leaving saves");
ok(true, "leaving the page saves at once");
ok(!asked, 'no "Leave site?" question on the first leave');
// The first leave of a visit may ask (nothing is known to be on the device
// yet); once a copy has been kept here, it never does.
await type(text, " Again.");
const askedAgain = await page.evaluate(() => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; });
ok(!askedAgain, `no "Leave site?" question once this device keeps the copy (first leave asked: ${asked})`);
await until(() => /Again\./.test(server.note.body), "the second leave saves");

console.log("Offline, then the next visit");
text = await openTask();
server.offline = true;
const before = server.writes.length;
await type(text, " Written offline.");
await page.evaluate(() => window.taskView.destroy());
await until(() => page.evaluate(() => (new Promise((resolve) => {
  const request = indexedDB.open("dcc-journal-outbox");
  request.onsuccess = () => { const all = request.result.transaction("writes").objectStore("writes").getAll(); all.onsuccess = () => resolve(all.result.length === 1); };
  request.onerror = () => resolve(false);
}))), "the unsent copy is kept on this device");
ok(server.writes.length === before, "nothing reached the server while offline");
ok(true, "the unsent copy is kept on this device");
// A new visit, still offline for writes: the journal shows the unsent words.
text = await openTask();
ok(/Written offline\./.test(await text.innerText()), "the next visit shows the unsent words");
server.offline = false;
await page.evaluate(() => window.JournalOutbox.wake());
await until(() => /Written offline\./.test(server.note.body), "the next visit sends the copy");
ok(true, "the copy is sent once the server is reachable");
await until(() => page.evaluate(() => new Promise((resolve) => {
  const request = indexedDB.open("dcc-journal-outbox");
  request.onsuccess = () => { const all = request.result.transaction("writes").objectStore("writes").getAll(); all.onsuccess = () => resolve(all.result.length === 0); };
})), "the device copy is removed after the server accepted it");
ok(true, "the device copy is removed only after the server accepted it");

console.log("A conflict while writing");
text = await openTask();
const downloads = [];
page.on("download", (d) => downloads.push(d));
server.note = { ...server.note, body: server.note.body + " Changed on another device.", hash: "elsewhere" };
await type(text, " Before I noticed.");
await until(() => page.evaluate((key) => !!window.JournalOutbox.conflict(key), "task:" + blockId), "the conflict is found");
await type(text, " Written after the conflict.");
await page.waitForTimeout(1600);
await page.evaluate(() => window.taskView.destroy());
const keptCopy = () => page.evaluate(() => new Promise((resolve) => {
  const request = indexedDB.open("dcc-journal-outbox");
  request.onsuccess = () => { const all = request.result.transaction("writes").objectStore("writes").getAll(); all.onsuccess = () => resolve(all.result.map((row) => [row.kind, row.payload.body])); };
}));
await until(async () => (await keptCopy()).some(([kind, body]) => kind === "kept-copy" && /Written after the conflict./.test(body)), "the kept copy holds the later words");
ok(true, "words written after a conflict are in the kept copy on this device");
ok(!/Before I noticed/.test(server.note.body) && /Changed on another device/.test(server.note.body), "the other device's change is not overwritten");
await until(() => downloads.length === 1, "the copy is handed over as a file");
ok(true, "closing hands the unsaved copy over as a download");

console.log("A new note whose first save lands as the page closes");
await openTask();
await page.addScriptTag({ path: path.join(root, "public/js/vault-editor.js") });
server.hangCreate = true;
const note = { type: "journal", title: "Trip notes", frontmatter: { type: "journal", title: "Trip notes", date: "2026-12-02" }, body: "First words of a new note.", promoteFrom: null };
await page.evaluate((n) => window.JournalOutbox.put("vault:new:test", "vault-note", n, { base: { slug: null, hash: null } }).local, note);
await until(() => server.made.length === 1, "the create reaches the server");
server.hangCreate = false;
await openTask(); // a new visit: the answer never arrived, the copy is still on the device
await page.addScriptTag({ path: path.join(root, "public/js/vault-editor.js") });
await page.evaluate(() => window.JournalOutbox.resume());
await until(async () => !(await keptCopy()).some(([kind]) => kind === "vault-note"), "the next visit finds the note it made");
ok(server.made.length === 1, "the note is not created a second time");
ok(server.updates.length === 0, "an identical note is adopted without another write");

ok(errors.length === 0, `no page errors (${errors.join("; ") || "none"})`);
await browser.close();
console.log(`Background save checks passed: ${passed}.`);
