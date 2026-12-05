// Static files must be compressed, revalidated with an ETag and served without a session lookup.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const express = require("express");
const compression = require("compression");

const server = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

test("the public mount comes before the session step and allows revalidation", () => {
  const mount = server.indexOf('app.use("/public", publicStatic);');
  assert.ok(mount > 0 && mount < server.indexOf("app.use(session(sessionOptions));"));
  assert.match(server, /publicStatic = express\.static\([^\n]*etag: true[^\n]*"Cache-Control", "no-cache"/);
  assert.strictEqual(server.split('app.use("/public"').length, 2, "one public mount only");
});

test("compression skips event streams and a second request gets a 304", async () => {
  const filterSource = server.match(/app\.use\(compression\((\{ filter: .*\})\)\);/)[1];
  const app = express();
  app.use(compression(new Function("compression", "return " + filterSource)(compression)));
  app.use("/public", express.static(path.join(__dirname, "public"), { etag: true, setHeaders: (res) => res.setHeader("Cache-Control", "no-cache") }));
  app.get("/events", (_req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end("data: connected\n\n"); });
  const listener = await new Promise((resolve) => { const l = http.createServer(app).listen(0, () => resolve(l)); });
  const base = "http://127.0.0.1:" + listener.address().port;
  try {
    const first = await fetch(base + "/public/js/core.js", { headers: { "Accept-Encoding": "gzip" } });
    assert.strictEqual(first.headers.get("content-encoding"), "gzip");
    assert.strictEqual(first.headers.get("cache-control"), "no-cache");
    await first.arrayBuffer();
    // fetch adds Cache-Control: no-cache to a conditional request, which forces a 200.
    // A browser revalidation does not, so this request uses http.get.
    const status = await new Promise((resolve, reject) => http.get(base + "/public/js/core.js",
      { headers: { "If-None-Match": first.headers.get("etag") } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject));
    assert.strictEqual(status, 304);
    const events = await fetch(base + "/events", { headers: { "Accept-Encoding": "gzip" } });
    assert.strictEqual(events.headers.get("content-encoding"), null);
    await events.text();
  } finally { listener.close(); }
});
