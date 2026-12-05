// A tap on the complete control must show on the row before the list rebuild.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadAfterPaint(withFrames) {
  const frames = [], timers = [];
  const window = {};
  const context = { window, setTimeout: (fn, ms) => timers.push({ fn, ms }) };
  if (withFrames) context.requestAnimationFrame = (fn) => frames.push(fn);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "public/js/core.js"), "utf8").split("// ── icons")[0] + "})();", context);
  return { afterPaint: window.DCC.afterPaint, frames, timers };
}

test("afterPaint runs the work in a task after the animation frame", () => {
  const { afterPaint, frames, timers } = loadAfterPaint(true);
  let ran = 0;
  afterPaint(() => ran++);
  assert.strictEqual(ran, 0, "nothing runs in the tap handler");
  frames.shift()();
  assert.strictEqual(ran, 0, "nothing runs in the frame, so the frame can paint");
  timers.find((t) => t.ms === 0).fn();
  assert.strictEqual(ran, 1);
  timers.forEach((t) => t.fn());
  assert.strictEqual(ran, 1, "the hidden-tab timer does not run the work again");
});

test("afterPaint still runs without animation frames", () => {
  const { afterPaint, timers } = loadAfterPaint(false);
  let ran = 0;
  afterPaint(() => ran++);
  timers.forEach((t) => t.fn());
  assert.strictEqual(ran, 1);
});

test("the task card marks the row before it starts the completion", () => {
  const source = fs.readFileSync(path.join(__dirname, "public/js/itinerary-card.js"), "utf8");
  const quick = source.slice(source.indexOf("var quickComplete=function"), source.indexOf('W("bindQuickCompleteControl")(completionButton,quickComplete'));
  assert.ok(quick, "quick completion wrapper exists");
  assert.ok(quick.indexOf('classList.add("is-completing")') < quick.indexOf("afterPaint(function(){"), "row class comes first");
  assert.ok(quick.indexOf("afterPaint(function(){") < quick.indexOf("opts.onComplete(null,ev);}\n            finally"), "completion runs after the paint");
  const css = fs.readFileSync(path.join(__dirname, "public/css/dashboard.css"), "utf8");
  assert.match(css, /\.it-list-item\.is-completing\{/);
});

test("a tap in the Working Queue completes without the dialog; hold keeps it", () => {
  const source = fs.readFileSync(path.join(__dirname, "public/js/working-queue.js"), "utf8");
  assert.match(source, /bindHoldAction\(done,\(\)=>quickDone\(item,node\),\(\)=>transition\('done',item\)\.catch\(warn\)\)/);
  const quick = source.slice(source.indexOf("async function quickDone"), source.indexOf("function enqueueCompletion"));
  assert.ok(quick.indexOf("classList.add('is-completing')") < quick.indexOf("await previewFor(id)"), "card changes before the network read");
  assert.match(quick, /conflict\|\|review\|\|item\.task\.properties\.guidedDefinitionId\)return await transition\('done',item\)/, "decisions keep the dialog");
  assert.match(quick, /enqueueCompletion\(envelope\('done',\{taskId:id,expectedRevision:preview\.revision\}\),preview,null\)/);
});
