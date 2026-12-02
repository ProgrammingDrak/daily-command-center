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
  // A service token opens its two routes only, never the other vault routes.
  const service = request({ dccServiceAuth: { userId: 1 } });
  assert.strictEqual(allowed({ isAdminSession: () => false }, service, "POST /api/vault/digest"), true);
  assert.strictEqual(allowed({ isAdminSession: () => false }, service, "POST /api/vault/journal-image-ingest"), true);
  assert.strictEqual(allowed({ isAdminSession: () => false }, service, "GET /api/vault/digest"), false);
  assert.strictEqual(allowed({ isAdminSession: () => false }, service, "GET /api/vault/nodes"), false);
  assert.strictEqual(allowed({ isAdminSession: () => false }, service), false);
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

test("a verified service call reaches its own routes and no others", async () => {
  await withVault(async (vault) => {
    const routes = mountRecorded(ctxFor(vault, () => false));
    const service = () => request({ session: {}, dccServiceAuth: { userId: 1, workspaceId: "ws-1", source: "sweep-suite" } });
    const find = (method, routePath) => routes.find((r) => r.method === method && r.routePath === routePath).handler;
    const digest = reply();
    await find("POST", "/api/vault/digest")(service(), digest);
    assert.notStrictEqual(digest.statusCode, 403, "the digest service route is open to the service token");
    for (const [method, routePath] of [["GET", "/api/vault/nodes"], ["GET", "/api/vault/node/*"], ["PUT", "/api/vault/node/*"], ["DELETE", "/api/vault/node/*"]]) {
      const res = reply();
      find(method, routePath)(service(), res);
      assert.strictEqual(res.statusCode, 403, `${method} ${routePath} stays closed to a service token`);
    }
  });
});

test("a route with a handler that is not a function cannot be mounted", () => {
  const source = fs.readFileSync(path.join(__dirname, "routes", "vault.js"), "utf8");
  assert.match(source, /every handler must be a function/);
  // No route in the module goes around the wrapped app.
  assert.strictEqual((source.match(/rawApp/g) || []).length, 2);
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

test("private folders are never served as static files", () => {
  const { privateRoots, isPrivatePath, privatePathGuard } = require("./lib/private-paths");
  const projectDir = path.resolve("/srv/app");
  const roots = privateRoots({ projectDir, vaultDir: path.join(projectDir, "storage", "mind"), dataDir: path.join(projectDir, "data") });
  assert.deepStrictEqual(roots.sort(), ["data", "storage/mind", "vault"]);
  // A vault outside the project folder adds nothing, and the defaults stay.
  assert.deepStrictEqual(privateRoots({ projectDir, vaultDir: path.resolve("/mnt/vault") }).sort(), ["data", "vault"]);
  for (const blocked of [
    "/vault/notes/secret.md", "/vault", "/VAULT/private/x.md", "/vault/.git/config", "/vault/.git/git-crypt/keys/default",
    "/data/blocks.db", "/data/gcal-tokens.json", "/data/.session-secret", "/storage/mind/journal/2026/2026-12-01.md",
    "/.env", "/.git/config", "/public/.hidden/x", "/%76ault/notes/secret.md", "/vault%2Fnotes%2Fsecret.md", "/vault\\notes\\secret.md", "//vault//notes", "/%E0%A4%A",
  ]) assert.strictEqual(isPrivatePath(blocked, roots), true, `${blocked} is blocked`);
  for (const open of ["/", "/index.html", "/library", "/library-sw.js", "/public/js/vault-tab.js", "/vaults.html", "/database.js", "/design/x.png", "/api/vault/nodes"])
    assert.strictEqual(isPrivatePath(open, roots), false, `${open} is served`);

  const guard = privatePathGuard({ projectDir, vaultDir: path.join(projectDir, "vault"), dataDir: path.join(projectDir, "data") });
  const res = reply();
  res.type = () => res;
  let passed = false;
  guard({ path: "/vault/notes/secret.md" }, res, () => { passed = true; });
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(passed, false);
  guard({ path: "/index.html" }, reply(), () => { passed = true; });
  assert.strictEqual(passed, true);
});

test("server.js wiring: the guard runs before static files, and vault events go to the owner only", () => {
  const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const guard = source.indexOf('privatePathGuard({ projectDir: PROJECT_DIR, vaultDir: VAULT_DIR, dataDir: DATA_DIR })');
  assert.ok(guard > 0 && guard < source.indexOf("app.use(express.static(PROJECT_DIR"), "the guard is mounted before the project static mount");
  assert.doesNotMatch(source, /broadcast\("vault-/, "no vault event goes to every account");
  assert.match(source, /broadcastVaultOwner\("vault-changed"/);
  assert.match(source, /broadcastVaultOwner\("vault-sync-status"/);
  assert.match(source, /if \(isAdminSession\(req\)\) vaultOwnerSse\.add\(res\);/);
});
