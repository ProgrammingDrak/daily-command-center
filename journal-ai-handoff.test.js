"use strict";
// Sketchbook pages → ChatGPT or Claude: prompts, file names, image bytes and
// the wiring in the sketchbook's Send pages dialog.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const AI = require("./public/js/journal-ai-handoff.js");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");

test("both apps are offered and an unknown app falls back to ChatGPT", () => {
  assert.deepEqual(Object.keys(AI.APPS), ["chatgpt", "claude"]);
  assert.equal(AI.app("claude").url, "https://claude.ai/new");
  assert.equal(AI.app("nope").id, "chatgpt");
});

test("prompts: extract is the default, one page reads as one page, custom is empty", () => {
  assert.equal(AI.preset("missing").id, "extract");
  const many = AI.promptFor("extract", 3);
  assert.match(many, /These are photos of pages/);
  assert.match(many, /--- Page N ---/);
  const one = AI.promptFor("extract", 1);
  assert.match(one, /This is a photo of a page/);
  assert.doesNotMatch(one, /Page N/);
  assert.match(AI.promptFor("notes", 1), /on the page\.$/);
  assert.equal(AI.promptFor("custom", 2), "");
  for (const p of AI.PRESETS.filter((p) => p.id !== "custom")) assert.match(p.prompt, /\[\?\]/);
});

test("file names carry the local date and the page number", () => {
  assert.equal(AI.fileName(3, new Date(2026, 11, 2)), "journal-2026-12-02-page-3.png");
});

test("data URLs become bytes; anything else is refused", () => {
  const { type, bytes } = AI.dataUrlToBytes("data:image/png;base64," + Buffer.from([137, 80, 78, 71]).toString("base64"));
  assert.equal(type, "image/png");
  assert.deepEqual([...bytes], [137, 80, 78, 71]);
  assert.throws(() => AI.dataUrlToBytes("not a url"), /could not be turned into an image/);
});

test("the share sheet is used only when it takes files", () => {
  assert.equal(AI.canShareFiles(undefined, []), false);
  assert.equal(AI.canShareFiles({ share() {} }, []), false);
  assert.equal(AI.canShareFiles({ share() {}, canShare: () => true }, []), true);
  assert.equal(AI.canShareFiles({ share() {}, canShare: () => { throw new Error("no"); } }, []), false);
  assert.match(AI.doneMessage("open", "Claude", 1), /^1 page downloaded/);
  assert.match(AI.doneMessage("share", "ChatGPT", 2), /^Shared 2 pages/);
  assert.match(AI.doneMessage("open", "Claude", 2, false), /could not be copied/);
});

test("the sketchbook offers Ask AI in Send pages, the page grid and the full-screen menu", () => {
  const sketch = read("public/js/journal-sketchbook.js");
  assert.match(sketch, /name="mode" value="ai"/);
  assert.match(sketch, /data-grid-ai/);
  assert.match(sketch, /\["Ask AI about pages"/);
  // Ask AI does not need a host journal list, so Send pages shows without one.
  assert.match(sketch, /data-send-pages \$\{readOnly \|\| \(!pageTransfer && !window\.JournalAiHandoff\) \? "hidden" : ""\}>Send pages</);
  // The share call keeps the tap: no await between the submit and navigator.share.
  const body = sketch.slice(sketch.indexOf("function sendToAi("), sketch.indexOf("navigator.share("));
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /\bawait\b/);
});

test("both pages load the helper before the sketchbook, and the offline shell has it", () => {
  for (const file of ["index.html", "library.html"]) {
    const html = read(file);
    const helper = html.indexOf("journal-ai-handoff.js");
    assert.ok(helper > 0 && helper < html.indexOf("journal-sketchbook.js"), file);
  }
  assert.match(read("library-sw.js"), /"\/public\/js\/journal-ai-handoff\.js"/);
});

test("the page grid reorders by hold-and-drag and by Alt + arrow keys", () => {
  const sketch = read("public/js/journal-sketchbook.js");
  assert.match(sketch, /const HOLD_MS = 350, SLOP = 10;/);
  assert.match(sketch, /function reorder\(from, to\)/);
  // A drag owns the finger: the sheet does not scroll under it.
  assert.match(sketch, /addEventListener\("touchmove", \(event\) => \{ if \(drag\) event\.preventDefault\(\); \}, \{ passive: false \}\)/);
  // The tap that ends a drag does not also open the page.
  assert.match(sketch, /if \(eatClick\) \{ eatClick = false; return; \}/);
  assert.match(sketch, /event\.altKey \|\| !\["ArrowLeft", "ArrowRight"\]/);
  assert.match(read("public/css/journal-sketchbook.css"), /\.jsk-grid-ghost \{/);
});
