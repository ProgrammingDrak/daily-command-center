const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "public/css/dashboard.css"), "utf8");

test("Loose Ends is a door in the queue capsule, not a row of its own", () => {
  const mobileShell = css.slice(css.indexOf("@media (max-width:760px)"));
  // The date row moved from the header into the Tasks head; it is no longer header-scoped.
  assert.match(mobileShell, /\n {2}\.date-nav\{[^}]*flex-wrap:wrap/);
  assert.doesNotMatch(css, /\.loose-ends-pill\{/, "Loose Ends styles as a .queue-seg now");
  const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const start = html.indexOf('id="queue-pill"'), end = html.indexOf('id="day-progress-title"', start);
  assert.ok(start >= 0 && end > start, "queue and progress markers exist");
  const capsule = html.slice(start, end);
  assert.match(capsule, /id="loose-ends-pill"/);
});

test("the queue capsule takes one touch-sized row on mobile, every door label over its count", () => {
  const mobileShell = css.slice(css.indexOf("@media (max-width:760px)"));
  // One row for all five doors, so the phone header is no taller than before.
  assert.match(mobileShell, /\.date-nav \.queue-pill\{[^}]*flex:1 0 100%;[^}]*order:2/);
  // Grow from the label's width: equal fifths of 375px would cut "Unscheduled" short.
  assert.match(mobileShell, /\.date-nav \.queue-seg\{[^}]*flex:1 1 auto;[^}]*flex-direction:column;[^}]*min-height:48px/);
  assert.doesNotMatch(mobileShell, /\.waiting-pill-nav\{/, "Waiting is a door in the capsule now, not its own pill");
});

test("phone header has no page row; the More sheet lists every page and All Photos", () => {
  const css = fs.readFileSync(path.join(__dirname, "public/css/task-workspace.css"), "utf8");
  const block = css.slice(css.lastIndexOf("@media (max-width: 760px)"));
  assert.match(block, /\.header\.dcc-topbar > \.dcc-pages \{ display: none; \}/);
  assert.match(block, /#completion-photo-gallery \{ display: none; \}/);
  const shell = fs.readFileSync(path.join(__dirname, "public/js/mobile-shell.js"), "utf8");
  for (const page of ['tab:"budget"', 'tab:"activity"', 'href:"/research"', 'href:"/places"', 'href:"/library"', 'label:"All Photos"']) assert.ok(shell.includes(page), page);
});
