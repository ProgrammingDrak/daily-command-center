/* global __dirname, process, console, window, document, Event */
// Task journals mount the shared journal (JournalSurface): the vault owner saves
// to a vault note and can send pages; other accounts save to the database.
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright-core");
const root = path.resolve(__dirname, "..");
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/usr/bin/chromium", headless: true });
  for (const vault of [true, false]) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("https://task.test/**", (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html><main id=host></main>" }));
    await page.goto("https://task.test/");
    for (const f of ["public/css/tokens.css", "public/css/core-ui.css", "public/css/completion-memories.css", "public/css/journal-sketchbook.css"]) await page.addStyleTag({ path: path.join(root, f) });
    await page.evaluate((vault) => {
      window.calls = [];
      const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
      const blockId = "0f8fad5b-d9cb-469f-a165-70867728950e";
      let note = null;
      window.fetch = async (url, options = {}) => {
        const body = options.body && typeof options.body === "string" ? JSON.parse(options.body) : null;
        window.calls.push({ url, method: options.method || "GET", body });
        if (url === "/api/me") return reply({ personalVault: vault });
        if (url === "/api/vault/journal") {
          if (body.peek) return reply(note ? { slug: note.slug, node: note } : { slug: null, node: null });
          note = { slug: "journal/2026/tasks/" + blockId, frontmatter: { type: "journal", journal_kind: "task" }, body: body.body, hash: "h1" };
          return reply({ slug: note.slug, node: note, created: true }, 201);
        }
        if (url === "/api/vault/nodes?type=journal") return reply([{ slug: "journal/2026/notebooks/clever-abc123", frontmatter: { type: "journal", journal_kind: "notebook", title: "Clever" } }]);
        if (url.startsWith("/api/vault/node/")) {
          if (options.method === "PUT") { note = { ...note, body: body.body, hash: "h2" }; return reply(note); }
          return reply(note);
        }
        if (url === "/api/vault/journal-pages") return reply({ slug: body.target, node: { slug: body.target, body: "", hash: "x" }, added: 1 });
        return reply([]);
      };
      window.DCC = {
        esc: (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;"),
        toast() {},
        api: async (url, options = {}) => {
          if (options.method === "POST") { window.calls.push({ url, method: "POST", body: options.body }); return { block_id: blockId, revision: "r1", reflection: options.body.reflection, photos: [] }; }
          if (url.startsWith("/api/completion-memories")) return [{ block_id: blockId, revision: "r1", reflection: "Old reflection text", photos: [] }];
          return [];
        },
        TaskModel: { isTaskRow: () => true }
      };
      window.blockId = blockId;
    }, vault);
    for (const f of ["public/js/vendor/marked.min.js", "public/js/vendor/purify.min.js", "public/js/core-ui.js", "public/js/ink/strokes.js", "public/js/ink/canvas.js", "public/js/ink/shapes.js", "public/js/journal-notebook.js", "public/js/journal-ai-handoff.js", "public/js/journal-sketchbook.js", "public/js/journal-outbox.js", "public/js/journal-surface.js", "public/js/journal-blocks.js", "public/js/completion-memories.js"])
      await page.addScriptTag({ path: path.join(root, f) });
    await page.evaluate(() => { window.taskView = window.DCC.CompletionMemories.mountTaskPhotos(document.getElementById("host"), window.blockId, "Call Ben", false); });
    const text = page.getByRole("textbox", { name: "Task journal", exact: true });
    await text.waitFor();
    assert.match(await text.innerText(), /Old reflection text/, "old reflection shows");
    assert.equal(await page.locator("[data-paper]").count(), 1, "task journals have the sketchbook");
    // Copy/Move need the vault; Ask AI (journal-ai-handoff.js) does not, so Send pages always shows.
    assert.equal(await page.locator("[data-send-pages]").evaluate((b) => b.hidden), false, "send pages shows with or without the vault");
    await text.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" New words.");
    await page.waitForTimeout(2500);
    const saves = await page.evaluate(() => window.calls.filter((c) => c.method !== "GET" && !c.body?.peek));
    if (vault) {
      const create = saves.find((c) => c.url === "/api/vault/journal");
      assert.ok(create, "first save creates the vault task journal");
      assert.match(create.body.body, /Old reflection text New words\./);
      assert.equal(create.body.kind, "task");
      await page.keyboard.type(" More.");
      await page.waitForTimeout(2500);
      const put = (await page.evaluate(() => window.calls)).find((c) => c.method === "PUT");
      assert.ok(put && put.body.expectedHash === "h1" && /More\./.test(put.body.body), "later saves use the optimistic lock");
      // Send a page to a notebook.
      await page.locator("[data-send-pages]").evaluate((b) => b.click());
      const d = page.locator("dialog.jsk-send");
      await d.locator("select[name=target] option", { hasText: "Clever" }).waitFor({ state: "attached" });
      await d.locator("select[name=target]").selectOption("journal/2026/notebooks/clever-abc123");
      await d.getByRole("button", { name: "Send", exact: true }).click();
      await d.waitFor({ state: "detached" });
      const sent = (await page.evaluate(() => window.calls)).find((c) => c.url === "/api/vault/journal-pages");
      assert.equal(sent.body.target, "journal/2026/notebooks/clever-abc123");

      // Full-screen sketchbook autosaves: after a pause, at once on Minimize,
      // and at once when the app is hidden. Never while the pen is down.
      await page.evaluate(() => {
        window.penDown = false;
        window.midStroke = 0;
        document.addEventListener("pointerdown", () => (window.penDown = true), true);
        document.addEventListener("pointerup", () => (window.penDown = false), true);
        const real = window.fetch;
        window.fetch = (url, o = {}) => { if (o.method === "PUT" && window.penDown) window.midStroke++; return real(url, o); };
      });
      const puts = async () => (await page.evaluate(() => window.calls)).filter((c) => c.method === "PUT");
      const strokesIn = (call) => (call.body.body.match(/"points"/g) || []).length;
      const draw = async (n) => {
        const box = await page.locator(".jsk-overlay.open [data-canvas]").first().boundingBox();
        await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * (0.12 + n * 0.04));
        await page.mouse.down();
        for (let k = 1; k <= 8; k++) await page.mouse.move(box.x + box.width * (0.2 + k * 0.05), box.y + box.height * (0.12 + n * 0.04));
        await page.mouse.up();
      };
      await page.locator("[data-expand]").first().click();
      await page.waitForSelector(".jsk-overlay.open .journal-sketchbook.is-fullscreen");
      let before = (await puts()).length;
      await draw(0);
      assert.equal(await page.locator(".jsk-overlay.open [data-save-state]").first().innerText(), "Unsaved");
      await page.waitForTimeout(2200);
      assert.equal((await puts()).length, before + 1, "one save after a pause");
      assert.equal(await page.locator(".jsk-overlay.open [data-save-state]").first().innerText(), "✓ Saved");
      before = (await puts()).length;
      await draw(1);
      await page.locator(".jsk-overlay.open [data-fs-minimize]").first().click();
      await page.waitForTimeout(400);
      assert.equal((await puts()).length, before + 1, "Minimize saves at once");
      const afterMinimize = (await puts()).at(-1);
      await page.locator("[data-expand]").first().click();
      await page.waitForSelector(".jsk-overlay.open .journal-sketchbook.is-fullscreen");
      before = (await puts()).length;
      await draw(2);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(400);
      assert.equal((await puts()).length, before + 1, "hiding the app saves at once");
      assert.ok(strokesIn((await puts()).at(-1)) > strokesIn(afterMinimize), "the newest stroke is saved");
      assert.equal(await page.evaluate(() => window.midStroke), 0, "no save starts during a stroke");
    } else {
      const save = saves.find((c) => c.url.startsWith("/api/completion-memories"));
      assert.ok(save, "other accounts save to the database");
      assert.match(save.body.reflection, /Old reflection text New words\./);
      assert.ok(!saves.some((c) => c.url.startsWith("/api/vault/")), "never touches the vault");
    }
    assert.deepEqual(errors, []);
    console.log(vault ? "vault task journal ok" : "database task journal ok");
    await page.close();
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
