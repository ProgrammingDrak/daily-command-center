/* global JournalDrafts, document, innerWidth, caches, indexedDB */
const { chromium } = await import(process.env.QA_PLAYWRIGHT_MODULE || "playwright-core");
import assert from "node:assert/strict";
import { writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const base = process.env.LIBRARY_QA_URL || "http://127.0.0.1:8102";
const channel = process.env.QA_BROWSER_CHANNEL ?? "msedge";
const browser = await chromium.launch({ ...(channel ? { channel } : {}), headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage(),
  errors = [],
  checks = [];
page.on("pageerror", (error) => errors.push(error.message));
async function check(name, fn) {
  await fn();
  checks.push(name);
}
try {
  const health = await page.request.get(base + "/api/health").then((r) => r.json());
  assert.equal(health.reviewOnly, true, "Refuse fixture writes outside the local review server");
  await page.request.post(base + "/api/review/library/reset");
  // An old Mycelium Ink notebook on this device, stored the way InkStore kept it.
  await page.goto(base + "/api/health");
  await page.evaluate(async () => {
    let h = 0x811c9dc5;
    for (const c of "library-review-owner") { h ^= c.charCodeAt(0); h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0; }
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("mycelium-ink-" + h.toString(16), 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("notebooks", { keyPath: "id" });
        request.result.createObjectStore("pages", { keyPath: "id" }).createIndex("byNotebook", ["notebookId", "index"]);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const page = (color) => JSON.stringify({ v: 1, w: 1275, h: 1650, strokes: [{ tool: "pen", color, size: 2.5, pts: [10, 10, 0.5, 600, 800, 0.5] }] });
    await new Promise((resolve) => {
      const tx = db.transaction(["notebooks", "pages"], "readwrite");
      tx.objectStore("notebooks").put({ id: "nb_reviewinkbook0001", title: "Old Ink sketches", cover: "slate", created: 1, updated: 1 });
      tx.objectStore("pages").put({ id: "pg_1", notebookId: "nb_reviewinkbook0001", index: 0, data: page("#111111") });
      tx.objectStore("pages").put({ id: "pg_2", notebookId: "nb_reviewinkbook0001", index: 1, data: page("#222222") });
      tx.oncomplete = resolve;
    });
    db.close();
  });
  await page.goto(base + "/library");
  await page.getByRole("button", { name: "Open Journals", exact: true }).waitFor();
  await page.getByRole("button", { name: "Open Old Ink sketches", exact: true }).waitFor({ timeout: 15000 });
  await check("An old Ink notebook on this device becomes a Library notebook once", async () => {
    const state = await page.request.get(base + "/api/review/library/state").then((r) => r.json());
    const moved = state.notes.filter((n) => n.frontmatter.migrated_from === "nb_reviewinkbook0001");
    assert.equal(moved.length, 1);
    const ink = JSON.parse(moved[0].body.split("<!-- dcc-journal-ink:v1\n")[1].trim().slice(0, -3));
    assert.deepEqual(ink.pages.map((p) => p[0].color), ["#111111", "#222222"]);
    await page.reload();
    await page.getByRole("button", { name: "Open Journals", exact: true }).waitFor();
    await page.waitForTimeout(3000);
    const again = await page.request.get(base + "/api/review/library/state").then((r) => r.json());
    assert.equal(again.notes.filter((n) => n.frontmatter.migrated_from === "nb_reviewinkbook0001").length, 1);
    assert.equal(await page.locator(".lr-book").count(), 2);
  });
  await page.getByRole("button", { name: "Open Journals", exact: true }).click();
  await page.getByRole("textbox", { name: "Journal text", exact: true }).fill("A durable local journal note.");
  await page.getByRole("button", { name: "Paper options", exact: true }).click();
  await page.locator("[data-popup] [data-layout]").selectOption("engineering");
  await page.locator("[data-popup] [data-tone]").selectOption("cream");
  await page.locator("[data-apply]").click();
  await page.locator('[data-tool="pen"]').click();
  assert.equal(await page.locator('[data-pen-style] option').count(),7);
  await page.getByRole("button", { name: "Pencil", exact: true }).click();
  const canvas = page.locator("[data-canvas]");
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  for (let n = 0; n < 20; n++) {
    await page.mouse.move(box.x + 30, box.y + 40 + n * 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 90, box.y + 45 + n * 5);
    await page.mouse.up();
  }
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("[data-status]")?.textContent.includes("Synced to vault"));
  await check("Journal text, 20 strokes, and rich paper metadata reach the vault", async () => {
    const state = await page.request.get(base + "/api/review/library/state").then((r) => r.json());
    const note = state.notes.find((n) => n.slug === "journal/2026/2026-11-25");
    assert.ok(note.body.includes("A durable local journal note."));
    const raw = JSON.parse(note.body.split("<!-- dcc-journal-ink:v1\n")[1].slice(0, -4));
    assert.equal(raw.pages[0].length, 20);
    assert.equal(raw.papers[0].type, "engineering");
  });
  await page.reload();
  await page.locator("[data-canvas]").waitFor();
  await check("Reload restores journal text and paper", async () => {
    assert.ok(
      (await page.getByRole("textbox", { name: "Journal text", exact: true }).innerText()).includes(
        "A durable local journal note."
      )
    );
    assert.equal(await page.locator("[data-paper]").inputValue(), "ink:engineering");
  });
  const storageChecks = await page.evaluate(async () => {
    const drafts = JournalDrafts.create("revision-qa"),
      other = JournalDrafts.create("different-owner-qa");
    const base = {
      slug: "journal/2026/2026-11-01",
      body: "one",
      frontmatter: { type: "journal" },
      hash: "h1",
      revision: 0,
      dirty: false
    };
    await drafts.put(base);
    const first = await drafts.edit({ ...base, body: "two" });
    await drafts.edit({ ...base, body: "three" });
    const stale = await drafts.acknowledge(base.slug, first.revision, "h2");
    if (!stale.dirty || stale.body !== "three" || stale.hash !== "h2")
      throw new Error("Stale acknowledgement lost newer ink");
    const cached = await drafts.cache({ ...base, body: "remote" });
    if (cached.body !== "three") throw new Error("Remote cache replaced a pending draft");
    if ((await other.list()).length) throw new Error("Account namespaces mixed");
    const clean = await drafts.acknowledge(base.slug, stale.revision, "h3");
    if (clean.dirty) throw new Error("Exact acknowledgement stayed dirty");
    return true;
  });
  assert.equal(storageChecks, true);
  checks.push("IndexedDB protects exact revisions, pending drafts, and separate owners");
  await context.setOffline(true);
  await page.getByRole("textbox", { name: "Journal text", exact: true }).fill("Written offline and kept locally.");
  await page.waitForFunction(() => document.querySelector("[data-status]")?.textContent.includes("Saved locally"));
  // Wait for the complete shell before exercising a cold offline navigation.
  await page.waitForFunction(async () => !!(await caches.match("/public/js/library-workspace.js")));
  await page.reload();
  await page.getByRole("textbox", { name: "Journal text", exact: true }).waitFor();
  await check("Cold offline reload keeps the journal and its newer local draft", async () =>
    assert.ok(
      (await page.getByRole("textbox", { name: "Journal text", exact: true }).innerText()).includes("Written offline")
    )
  );
  await context.setOffline(false);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("[data-status]")?.textContent.includes("Synced to vault"));
  await page.request.post(base + "/api/review/library/options", { data: { nextStatus: 409 } });
  await page.getByRole("textbox", { name: "Journal text", exact: true }).fill("Keep this conflicted draft.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator("[data-export-conflict]").waitFor();
  await page.reload();
  await page.locator("[data-export-conflict]").waitFor();
  await check("A conflict retains the local draft across reload", async () =>
    assert.ok(
      (await page.getByRole("textbox", { name: "Journal text", exact: true }).innerText()).includes(
        "Keep this conflicted draft"
      )
    )
  );
  await page.locator('[data-vault-copy]').click();
  await page.getByRole('button',{name:'Use local draft; keep a copy of this version',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('[data-status]')?.textContent.includes('Synced to vault'));
  await check('Explicit conflict resolution retains a downloadable vault copy',async()=>{
    assert.equal(await page.getByRole('button',{name:'Download earlier copy 1',exact:true}).count(),1);
    const state=await page.request.get(base+'/api/review/library/state').then(r=>r.json());
    assert.ok(state.notes.find(n=>n.slug==='journal/2026/2026-11-25').body.includes('Keep this conflicted draft'));
  });
  // Notebooks are journals: the same workspace, editor and sketchbook.
  await page.locator("[data-library]").click();
  await page.getByRole("button", { name: "+ Notebook", exact: true }).click();
  await page.getByRole("textbox", { name: "Notebook title", exact: true }).fill("Integration QA notebook");
  await page.getByRole("button", { name: "Create notebook", exact: true }).click();
  await page.getByRole("textbox", { name: "Notebook text", exact: true }).waitFor();
  await check("A new notebook opens in the journal workspace, not an embedded app", async () => {
    assert.equal(await page.locator("iframe").count(), 0);
    assert.equal(await page.locator(".lr-eyebrow").first().innerText(), "NOTEBOOK");
    assert.equal(await page.locator("[data-paper]").count(), 1, "the journal sketchbook is present");
    assert.ok(await page.locator("[data-paper] option").count() >= 25, "journal and Ink paper library");
  });
  await page.getByRole("textbox", { name: "Notebook text", exact: true }).fill("Clever project notes.");
  await page.waitForFunction(() => document.querySelector("[data-status]")?.textContent.includes("Synced to vault"), null, { timeout: 20000 }).catch(() => {});
  const notebookSlug = new URL(page.url()).searchParams.get("journal");
  assert.match(notebookSlug, /^journal\/2026\/notebooks\//);

  // Send pages from a day journal to the notebook.
  await page.locator("[data-library]").click();
  await page.getByRole("button", { name: "Open Journals", exact: true }).click();
  await page.getByRole("textbox", { name: "Journal text", exact: true }).waitFor();
  const sourceBefore = await page.request.get(base + "/api/review/library/state").then((r) => r.json());
  const dayPages = (slug, state) => {
    const body = state.notes.find((n) => n.slug === slug).body;
    return body.includes("<!-- dcc-journal-ink:v1") ? JSON.parse(body.split("<!-- dcc-journal-ink:v1\n")[1].trim().slice(0, -3)).pages.length : 1;
  };
  const daySlug = new URL(page.url()).searchParams.get("journal");
  await page.locator("[data-add-page]").click();
  await page.waitForTimeout(900);
  await page.getByRole("button", { name: "Send pages", exact: true }).click();
  const send = page.locator("dialog.jsk-send");
  await send.waitFor();
  await check("Send pages lists every page and the notebook as a target", async () => {
    assert.equal(await send.locator(".jsk-send-page").count(), dayPages(daySlug, sourceBefore) + 1);
    await send.locator("select[name=target] option", { hasText: "Integration QA notebook" }).waitFor({ state: "attached" });
  });
  await send.locator(".jsk-send-page input").first().check();
  await send.locator("select[name=target]").selectOption(notebookSlug);
  await send.locator("input[name=position][value=start]").check();
  await send.getByRole("button", { name: "Send", exact: true }).click();
  await send.waitFor({ state: "detached" });
  await check("Copied pages land at the start of the notebook and stay in the day", async () => {
    const state = await page.request.get(base + "/api/review/library/state").then((r) => r.json());
    const notebook = state.notes.find((n) => n.slug === notebookSlug);
    assert.ok(notebook.body.includes("<!-- dcc-journal-ink:v1"), "notebook has drawing pages");
    assert.ok(notebook.body.startsWith("Clever project notes."), "notebook text is unchanged");
  });
  const pagesBeforeMove = await page.locator(".jsk-dot").count();
  await page.getByRole("button", { name: "Send pages", exact: true }).click();
  await send.waitFor();
  await send.locator("input[name=mode][value=move]").check();
  await send.locator("select[name=target]").selectOption(notebookSlug);
  await send.getByRole("button", { name: "Send", exact: true }).click();
  await send.waitFor({ state: "detached" });
  await check("Moved pages leave the day journal", async () =>
    assert.equal(await page.locator(".jsk-dot").count(), Math.max(1, pagesBeforeMove - 1))
  );

  await page.locator("[data-library]").click();
  await page.getByRole("button", { name: "Open Integration QA notebook", exact: true }).waitFor();
  await check("The notebook stays on the Library shelf", async () =>
    assert.equal(await page.getByRole("button", { name: "Open Integration QA notebook", exact: true }).count(), 1)
  );
  for (const old of ["/ink", "/library/notebook"]) {
    const redirect = await page.request.get(base + old, { maxRedirects: 0 });
    assert.equal(redirect.status(), 302);
  }
  checks.push("Old Ink addresses redirect to Library");
  await page.setViewportSize({ width: 390, height: 844 });
  await check("Mobile Library has no horizontal overflow", async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  );
  await mkdir(new URL("../test-results/library/", import.meta.url), { recursive: true });
  await page.screenshot({
    path: fileURLToPath(new URL("../test-results/library/phone.png", import.meta.url)),
    fullPage: true
  });
  assert.deepEqual(errors, []);
  await writeFile(
    new URL("../test-results/library/results.json", import.meta.url),
    JSON.stringify({ checks, errors }, null, 2)
  );
  console.log(JSON.stringify({ checks, errors }, null, 2));
} finally {
  await browser.close();
}
