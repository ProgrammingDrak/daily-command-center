/* global __dirname, process, console, window, document, JournalNotebook */
// Full-screen sketchbook, Option C: the page pill, the New page card, and the page grid.
"use strict";
const path=require("path");const assert=require("assert/strict");const {chromium}=require("playwright-core");
const root=path.resolve(__dirname,"..");
(async()=>{const b=await chromium.launch({executablePath:process.env.CHROME_PATH||"/usr/bin/chromium",headless:true});const p=await (await b.newContext({viewport:{width:1180,height:820},hasTouch:true,deviceScaleFactor:2})).newPage();
const errors=[];p.on("pageerror",e=>errors.push(e.message));
await p.route("https://s.test/**",r=>r.fulfill({contentType:"text/html",body:"<!doctype html><body><main id=host></main></body>"}));await p.goto("https://s.test/");
for(const f of ["public/css/tokens.css","public/css/dashboard.css","public/css/core-ui.css","public/css/completion-memories.css","public/css/journal-sketchbook.css"]) await p.addStyleTag({path:path.join(root,f)});
await p.evaluate(()=>{window.DCC={esc:v=>String(v),toast(){}};window.sent=[];});
for(const f of ["public/js/vendor/marked.min.js","public/js/vendor/purify.min.js","public/js/core-ui.js","public/js/ink/strokes.js","public/js/ink/canvas.js","public/js/ink/shapes.js","public/js/journal-notebook.js","public/js/journal-sketchbook.js","public/js/journal-blocks.js","public/js/completion-memories.js"]) await p.addScriptTag({path:path.join(root,f)});
const st=c=>({color:c,size:6,tool:"marker",points:[[100,100,.5],[800,900,.5]]});
await p.evaluate((body)=>{const c=document.createElement("div"),t=document.createElement("div");document.getElementById("host").append(c,t);
 window.e=window.DCC.CompletionMemories.mountJournalEntry(c,t,body,{notebook:true,pageTransfer:{targets:async()=>[{slug:"journal/2026/notebooks/clever-abc123",title:"Clever",group:"Notebooks"}],send:async(x)=>{window.sent.push(x);}}});},
 await p.evaluate(([a,b,c])=>JournalNotebook.pack("text",[[a],[b],[c]],["dotted","graph","blank"],[[],[],[]],[null,null,null]),[st("#111111"),st("#315fa8"),st("#ba5268")]));
await p.click("[data-expand]");await p.waitForSelector(".jsk-overlay.open .journal-sketchbook.is-fullscreen");await p.waitForTimeout(400);
const pill=p.locator(".jsk-overlay.open .jsk-fs-pill");
const colors=()=>p.evaluate(()=>JournalNotebook.unpack(window.e.read()).pages.map(pg=>pg[0]?.color||"blank"));
assert.match((await pill.innerText()).replace(/\s+/g," "),/1 \/ 3.*\+ Page/);assert.ok((await pill.boundingBox()).y>650,"pill floats at the bottom");
await p.locator(".jsk-overlay.open [data-fs-next]").click();await p.locator(".jsk-overlay.open [data-fs-next]").click();
assert.ok(await p.locator(".jsk-overlay.open [data-new-sheet]").isVisible(),"New page card on the last page");

// open grid
await p.locator(".jsk-overlay.open [data-fs-grid]").click();await p.waitForSelector("dialog.jsk-page-grid");
assert.equal(await p.locator(".jsk-grid-page").count(),3);assert.match(await p.locator('.jsk-grid-page[aria-current="page"]').innerText(),/3 · open/);

// tap page 1 → goes there
await p.locator('[data-grid-page="0"]').click();await p.waitForTimeout(200);
assert.equal(await p.locator(".jsk-overlay.open [data-fs-page]").innerText(),"1 / 3");
// select page 1 and 2, duplicate
await p.locator(".jsk-overlay.open [data-fs-grid]").click();await p.locator("[data-grid-select]").click();
await p.locator('[data-grid-page="1"]').click();
assert.equal(await p.locator(".jsk-grid-count").innerText(),"2 selected");

await p.locator("[data-grid-duplicate]").click();await p.waitForTimeout(200);
assert.deepEqual(await colors(),["#111111","#315fa8","#111111","#315fa8","#ba5268"]);
// delete the duplicates (selected after duplicate)
await p.locator("[data-grid-delete]").click();
assert.match(await p.locator(".jsk-grid-warn").innerText(),/Delete 2 pages\?/);
await p.locator("[data-grid-delete-yes]").click();await p.waitForTimeout(200);
assert.deepEqual(await colors(),["#111111","#315fa8","#ba5268"]);
// copy page 3 to Clever via grid
await p.locator("[data-grid-select]").click();await p.locator('[data-grid-page="0"]').click();await p.locator('[data-grid-page="2"]').click();
await p.locator("[data-grid-copy]").click();
const d=p.locator("dialog.jsk-send");await d.waitFor();
assert.deepEqual(await d.locator(".jsk-send-page input").evaluateAll(xs=>xs.map(x=>x.checked)),[true,false,false]);assert.equal(await d.locator("input[name=mode]:checked").inputValue(),"copy");
await d.locator("select[name=target] option",{hasText:"Clever"}).waitFor({state:"attached"});await d.locator("select[name=target]").selectOption("journal/2026/notebooks/clever-abc123");
await d.getByRole("button",{name:"Send",exact:true}).click();await d.waitFor({state:"detached"});
assert.deepEqual(await p.evaluate(()=>JournalNotebook.unpack(window.sent[0].pages).pages.map(pg=>pg[0]?.color)),["#111111"]);
// delete all → one blank page remains
await p.locator(".jsk-overlay.open [data-fs-grid]").click();await p.locator("[data-grid-select]").click();
for (const n of [1,2]) await p.locator(`[data-grid-page="${n}"]`).click();
await p.locator("[data-grid-delete]").click();await p.locator("[data-grid-delete-yes]").click();await p.waitForTimeout(200);
assert.deepEqual(await colors(),["#111111","#ba5268"]);assert.equal(await p.locator(".jsk-overlay.open [data-fs-page]").innerText(),"2 / 2");
await p.locator("[data-grid-done]").click();
// + Page from pill
await p.locator(".jsk-overlay.open [data-fs-add]").click();
assert.equal(await p.locator(".jsk-overlay.open [data-fs-page]").innerText(),"3 / 3");
// phone
await p.setViewportSize({width:390,height:844});await p.waitForTimeout(300);
await p.locator(".jsk-overlay.open [data-fs-grid]").click();await p.waitForTimeout(200);

assert.deepEqual(errors,[]);console.log("Page pill and grid checks passed: pill, New page card, grid jump, select, duplicate, delete with confirm, Copy to, + Page, phone.");await b.close();})().catch(e=>{console.error(e);process.exit(1);});
