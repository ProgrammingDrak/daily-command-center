// The vault is the owner's personal Mycelium vault. DCC has many accounts, so
// every /api/vault/* route must refuse an account that is not the owner.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");

const VaultStore = require("./vault-store");
const mountVault = require("./routes/vault");

// Records every route the module mounts, so a route added later is tested too.
function mountRecorded(ctx) {
  const routes = [];
  const add = (method) => (routePath, ...handlers) => routes.push({ method, routePath, handler: handlers[handlers.length - 1] });
  mountVault({ get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE"), patch: add("PATCH") }, ctx);
  return routes;
}

function reply() {
  const res = { statusCode: 200, body: undefined, redirectedTo: null, done: false };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.done = true; return res; };
  res.send = res.json;
  res.set = res.setHeader = () => res;
  res.redirect = (code, url) => { res.statusCode = code; res.redirectedTo = url; res.done = true; return res; };
  return res;
}

const request = (extra = {}) => ({ params: { 0: "notes/secret", hash: "aabbccddeeff", type: "journal" }, query: {}, body: {}, headers: {}, session: { userId: 2, username: "guest" }, ...extra });

async function withVault(run) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "dcc-vault-gate-"));
  const vault = new VaultStore({ vaultDir: dir });
  await vault.init();
  try {
    await vault.write("notes/secret", { frontmatter: { type: "note", title: "Owner only" }, body: "owner text" });
    await run(vault);
  } finally {
    await vault.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

const ctxFor = (vault, isAdminSession) => ({ vault, syncMgr: null, VAULT_REPO_URL: "", VAULT_SENSITIVE_PIN: "", getTodayStr: () => "2026-12-02", isAdminSession });

test("vaultAccessAllowed: owner session or verified service call only", () => {
  const allowed = mountVault.vaultAccessAllowed;
  assert.strictEqual(allowed({ isAdminSession: () => true }, request()), true);
  assert.strictEqual(allowed({ isAdminSession: () => false }, request()), false);
  assert.strictEqual(allowed({ isAdminSession: () => false }, request({ dccServiceAuth: { userId: 1 } })), true);
  // Fails closed: no admin check in ctx, or a check that returns a truthy non-boolean.
  assert.strictEqual(allowed({}, request()), false);
  assert.strictEqual(allowed({ isAdminSession: () => "yes" }, request()), false);
});

test("every vault route refuses an account that is not the owner", async () => {
  await withVault(async (vault) => {
    const routes = mountRecorded(ctxFor(vault, () => false));
    assert.ok(routes.length >= 30, "the module mounts its routes through the gate");
    for (const { method, routePath, handler } of routes) {
      assert.ok(routePath.startsWith("/api/vault/"), `${routePath} is a vault route`);
      const res = reply();
      handler(request(), res);
      assert.ok(res.done, `${method} ${routePath} answers at once`);
      if (routePath === "/api/vault/share") {
        assert.strictEqual(res.statusCode, 303, "share answers like a failed share");
        assert.strictEqual(res.redirectedTo, "/?vault_share=err");
      } else {
        assert.strictEqual(res.statusCode, 403, `${method} ${routePath} is refused`);
        assert.deepStrictEqual(res.body, { error: "Personal vault access required" });
      }
    }
    assert.strictEqual(vault.get("notes/secret").body.trim(), "owner text", "the note is not changed or deleted");
  });
});

test("a ctx with no admin check refuses every route", async () => {
  await withVault(async (vault) => {
    const ctx = ctxFor(vault, undefined);
    for (const { handler } of mountRecorded(ctx)) {
      const res = reply();
      handler(request(), res);
      assert.ok(res.statusCode === 403 || res.statusCode === 303);
    }
  });
});

test("the owner still reads and lists notes", async () => {
  await withVault(async (vault) => {
    const routes = mountRecorded(ctxFor(vault, () => true));
    const find = (method, routePath) => routes.find((r) => r.method === method && r.routePath === routePath).handler;
    const list = reply();
    find("GET", "/api/vault/nodes")(request(), list);
    assert.strictEqual(list.statusCode, 200);
    assert.ok(list.body.some((node) => node.slug === "notes/secret"));
    const one = reply();
    await find("GET", "/api/vault/node/*")(request(), one);
    assert.strictEqual(one.statusCode, 200);
    assert.strictEqual(one.body.slug, "notes/secret");
  });
});

test("a verified service call passes the gate without an admin session", async () => {
  await withVault(async (vault) => {
    const routes = mountRecorded(ctxFor(vault, () => false));
    const list = reply();
    routes.find((r) => r.method === "GET" && r.routePath === "/api/vault/nodes").handler(
      request({ session: {}, dccServiceAuth: { userId: 1, workspaceId: "ws-1", source: "sweep-suite" } }), list);
    assert.strictEqual(list.statusCode, 200);
  });
});

test("server.js wiring: admin check reaches the routes, service auth stays on two vault paths", () => {
  const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const ctxBlock = source.slice(source.indexOf("const ctx = {"), source.indexOf('require("./routes/vault")(app, ctx)'));
  assert.match(ctxBlock, /\bisAdminSession\b/, "ctx carries isAdminSession");
  // Places takes its own shares first, then falls through to the gated vault route.
  assert.ok(source.indexOf('require("./routes/places")(app, ctx)') < source.indexOf('require("./routes/vault")(app, ctx)'));
  const servicePaths = [...source.matchAll(/req\.path === "(\/api\/vault\/[^"]+)"[^\n]*attachSweepServiceAuth/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(servicePaths, ["/api/vault/digest", "/api/vault/journal-image-ingest"]);
});
