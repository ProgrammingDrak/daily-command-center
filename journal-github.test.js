// Sync target: the person's own GitHub repository. These tests use a small
// model of the GitHub API in memory. No request leaves the test.
/* global Response */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const GitHub = require("./public/js/journal-github.js");
const Targets = require("./public/js/journal-targets.js");
const cloud = require("./journal-vault-store");
const JournalNotebook = require("./public/js/journal-notebook.js");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const TOKEN = "test-token-" + "a".repeat(20);
const REPO = "someone/journals";

// A model of the parts of the GitHub API that the target uses.
function fakeGitHub({ repo = REPO, isPrivate = true, branch = "main" } = {}) {
  const files = new Map(); // path -> { sha, content (base64) }
  const calls = [];
  let next = 1, failNext = null;
  const sha = () => crypto.createHash("sha1").update(String(next++)).digest("hex");
  const json = (status, body, headers = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
  async function fetch(url, options = {}) {
    const { pathname, searchParams } = new URL(url);
    const method = options.method || "GET";
    calls.push({ method, path: pathname, headers: options.headers, cache: options.cache });
    if (failNext && (!failNext.method || failNext.method === method)) { const out = failNext; failNext = null; return json(out.status, out.body || {}, out.headers); }
    if (options.headers.Authorization !== `Bearer ${TOKEN}`) return json(401, { message: "Bad credentials" });
    if (!pathname.startsWith(`/repos/${repo}`)) return json(404, { message: "Not Found" });
    const rest = pathname.slice(`/repos/${repo}`.length);
    const body = options.body ? JSON.parse(options.body) : {};
    if (rest === "") return json(200, { full_name: repo, private: isPrivate, default_branch: branch, permissions: { push: true } });
    if (rest.startsWith("/git/trees/")) {
      if (!files.size) return json(409, { message: "Git Repository is empty." });
      return json(200, { truncated: false, tree: [...files].map(([p, f]) => ({ path: p, type: "blob", sha: f.sha })) });
    }
    if (rest.startsWith("/git/blobs/")) {
      const found = [...files.values()].find((f) => f.sha === rest.slice("/git/blobs/".length));
      return found ? json(200, { content: found.content, encoding: "base64" }) : json(404, {});
    }
    if (rest.startsWith("/contents/")) {
      const file = decodeURIComponent(rest.slice("/contents/".length));
      const current = files.get(file);
      if (method === "GET") {
        assert.equal(searchParams.get("ref"), branch);
        if (!current) return json(404, { message: "Not Found" });
        const size = Buffer.from(current.content, "base64").length;
        // GitHub leaves out the content of a large file.
        return json(200, { type: "file", sha: current.sha, size, content: size > 1024 * 1024 ? "" : current.content });
      }
      if (method === "PUT") {
        if (current && !body.sha) return json(422, { message: "Invalid request. \"sha\" wasn't supplied." });
        if (current && body.sha !== current.sha) return json(409, { message: "does not match" });
        if (!current && body.sha) return json(404, {});
        const made = { sha: sha(), content: body.content };
        files.set(file, made);
        return json(current ? 200 : 201, { content: { sha: made.sha } });
      }
      if (method === "DELETE") {
        if (!current) return json(404, {});
        if (body.sha !== current.sha) return json(409, {});
        files.delete(file);
        return json(200, {});
      }
    }
    return json(404, {});
  }
  return {
    fetch, files, calls,
    failOnce: (status, body, headers, method) => { failNext = { status, body, headers, method }; },
    text: (file) => Buffer.from(files.get(file).content, "base64").toString("utf8"),
    set: (file, text) => files.set(file, { sha: sha(), content: Buffer.from(text).toString("base64") })
  };
}
const target = (hub, extra = {}) =>
  GitHub.create({ token: TOKEN, repo: REPO, branch: "main", fetch: hub.fetch, notebook: JournalNotebook, today: () => "2026-12-02", randomTail: () => "abc123", ...extra });
const rejects = (promise, status) => assert.rejects(promise, (error) => error.status === status);

test("the file format keeps each journal exactly, and the hash is the DCC Cloud hash", async () => {
  const frontmatter = { type: "journal", title: 'A "quoted": title', date: "2026-12-02", tags: ["a", "b"], "odd key": 1, nested: { b: 2, a: 1 } };
  const body = "Line one\n---\nnot frontmatter\n\nÅ ü 日本 🙂\n";
  const text = GitHub.encodeNote(frontmatter, body);
  assert.match(text, /^---\ndate: "2026-12-02"\n/);
  assert.deepEqual(GitHub.decodeNote(text), { frontmatter, body });
  assert.equal(GitHub.fromBase64(GitHub.toBase64(text)), text);
  assert.deepEqual(GitHub.decodeNote(GitHub.encodeNote({}, "")), { frontmatter: {}, body: "" });
  // The same content has the same hash in DCC Cloud and in GitHub.
  assert.equal(await GitHub.hashOf(frontmatter, body), cloud.hashOf(frontmatter, body));
  // A file that a person wrote by hand: plain YAML words and Windows line ends.
  assert.deepEqual(GitHub.decodeNote("---\r\ntitle: My day\r\ndate: 2026-12-02\r\n---\r\nHello"),
    { frontmatter: { title: "My day", date: "2026-12-02" }, body: "Hello" });
  assert.deepEqual(GitHub.decodeNote("No frontmatter"), { frontmatter: {}, body: "No frontmatter" });
});

test("the repository name and the token are checked before a request", async () => {
  assert.equal(GitHub.parseRepo(" https://github.com/Someone/my.journals.git "), "Someone/my.journals");
  assert.equal(GitHub.parseRepo("someone/journals/"), "someone/journals");
  for (const bad of ["", "journals", "a/b/c", "some one/x", "../x", "someone/..", "someone/x?y"]) assert.equal(GitHub.parseRepo(bad), null, bad);
  assert.equal(GitHub.cleanToken(" " + TOKEN + "\n"), TOKEN);
  for (const bad of ["", "short", "has space in the token", "line\nbreak-in-token"]) assert.equal(GitHub.cleanToken(bad), null);
  assert.throws(() => GitHub.create({ token: "", repo: REPO }), /not connected/);

  const hub = fakeGitHub();
  assert.deepEqual(await GitHub.check({ token: TOKEN, repo: `https://github.com/${REPO}`, fetch: hub.fetch }), { token: TOKEN, repo: REPO, branch: "main" });
  await rejects(GitHub.check({ token: TOKEN, repo: "nope", fetch: hub.fetch }), 400);
  await rejects(GitHub.check({ token: TOKEN, repo: "someone/other", fetch: hub.fetch }), 404);
  await assert.rejects(GitHub.check({ token: "wrong-token-000000", repo: REPO, fetch: hub.fetch }), (e) => e.status === 401 && /paste it again/.test(e.message));
  // A public repository is refused: everyone could read the journals.
  await assert.rejects(GitHub.check({ token: TOKEN, repo: REPO, fetch: fakeGitHub({ isPrivate: false }).fetch }), /public/);
});

test("journal life cycle in the repository", async (t) => {
  const hub = fakeGitHub();
  let saved = null;
  const gh = target(hub, { onIndex: (index) => { saved = index; } });
  const DAY = "journal/2026/2026-12-02";

  await t.test("an empty repository has an empty list", async () => {
    assert.deepEqual(await gh.list(), []);
  });

  let hash;
  await t.test("a day journal is made once, then found", async () => {
    const made = await gh.createDay("2026-12-02");
    assert.equal(made.created, true);
    assert.deepEqual(made.node.frontmatter, { type: "journal", title: "2026-12-02", date: "2026-12-02" });
    assert.equal(hub.text(`${DAY}.md`), '---\ndate: "2026-12-02"\ntitle: "2026-12-02"\ntype: "journal"\n---\n');
    const again = await gh.createDay("2026-12-02");
    assert.equal(again.created, false);
    assert.equal(again.node.hash, made.node.hash);
    await rejects((async () => gh.createDay("2026-02-31"))(), 400);
    hash = made.node.hash;
  });

  await t.test("a save needs the current hash; a stale hash is a conflict", async () => {
    await rejects(gh.write({ slug: DAY, frontmatter: {}, body: "x" }), 400);
    const out = await gh.write({ slug: DAY, frontmatter: { title: "2026-12-02", date: "2026-12-02" }, body: "First text", hash });
    assert.equal(out.hash, cloud.hashOf({ title: "2026-12-02", date: "2026-12-02", type: "journal" }, "First text"));
    await rejects(gh.write({ slug: DAY, frontmatter: {}, body: "Old device", hash }), 409);
    assert.match(hub.text(`${DAY}.md`), /First text$/);
    assert.deepEqual(await gh.read(DAY), { slug: DAY, frontmatter: { title: "2026-12-02", date: "2026-12-02", type: "journal" }, body: "First text", hash: out.hash });
    await rejects(gh.write({ slug: "journal/2026/2026-12-09", frontmatter: {}, body: "", hash }), 404);
    await rejects(gh.read("journal/2026/2026-12-09"), 404);
    await rejects(gh.read("../secrets"), 404);
    hash = out.hash;
  });

  await t.test("GitHub refuses a write when the file changed after the read", async () => {
    const realFetch = hub.fetch;
    const racing = target({ ...hub, fetch: async (url, options = {}) => {
      // A second device saves between this device's read and its write.
      if (options.method === "PUT") hub.set(`${DAY}.md`, GitHub.encodeNote({ type: "journal" }, "Second device"));
      return realFetch(url, options);
    } });
    await rejects(racing.write({ slug: DAY, frontmatter: {}, body: "Mine", hash }), 409);
    assert.match(hub.text(`${DAY}.md`), /Second device$/);
    hash = (await gh.read(DAY)).hash;
  });

  await t.test("a refusal that is not about this journal is tried again", async () => {
    // GitHub can answer 409 when a different file changed at the same moment.
    hub.failOnce(409, { message: "is at abc but expected def" }, {}, "PUT");
    const out = await gh.write({ slug: DAY, frontmatter: { type: "journal" }, body: "After the retry", hash });
    assert.match(hub.text(`${DAY}.md`), /After the retry$/);
    hash = out.hash;
  });

  await t.test("details that DCC cannot read in full are never written over", async () => {
    const slug = "journal/2026/2026-11-01";
    const byHand = "---\ntitle: Hand made\ntags:\n  - one\n  - two\n---\nText";
    hub.set(`${slug}.md`, byHand);
    assert.equal(GitHub.decodeNote(byHand).partial, true);
    const node = await gh.read(slug);
    assert.equal(node.body, "Text");
    await rejects(gh.write({ slug, frontmatter: node.frontmatter, body: "New text", hash: node.hash }), 400);
    assert.equal(hub.text(`${slug}.md`), byHand);
    assert.equal(Object.getPrototypeOf(GitHub.decodeNote("---\n__proto__: {\"x\":1}\n---\n").frontmatter), Object.prototype);
    assert.equal(GitHub.decodeNote("---\n__proto__: {\"x\":1}\n---\n").frontmatter.x, undefined);
    await gh.remove(slug);
  });

  await t.test("a notebook keeps an address that a device made offline", async () => {
    const made = await gh.createNotebook({ title: "  Ideas  " });
    assert.equal(made.slug, "journal/2026/notebooks/ideas-abc123");
    assert.deepEqual(made.node.frontmatter, { type: "journal", journal_kind: "notebook", title: "Ideas", created: "2026-12-02" });
    const own = await gh.createNotebook({ title: "Trip", slug: "journal/2026/notebooks/trip-000001" });
    assert.equal(own.slug, "journal/2026/notebooks/trip-000001");
    await rejects((async () => gh.createNotebook({ title: "x", slug: "journal/2026/2026-12-02" }))(), 400);
    await rejects((async () => gh.createNotebook({ title: " " }))(), 400);
  });

  await t.test("the list reads a file again only when it changed", async () => {
    hub.set("README.md", "not a journal");
    hub.set("journal/notes.md", "not a journal address");
    const first = await gh.list();
    assert.deepEqual(first.map((n) => n.slug), [DAY, "journal/2026/notebooks/ideas-abc123", "journal/2026/notebooks/trip-000001"]);
    assert.equal(first[0].hash, hash);
    assert.equal(Object.keys(saved).length, 3, "the index is given to the caller to keep");
    const before = hub.calls.length;
    await gh.list();
    assert.equal(hub.calls.length - before, 1, "one request: the tree");
    // A new device starts with the kept index.
    const second = target(hub, { index: saved });
    const from = hub.calls.length;
    assert.deepEqual(await second.list(), first);
    assert.equal(hub.calls.length - from, 1);
    hub.set(`${DAY}.md`, GitHub.encodeNote({ type: "journal", title: "2026-12-02" }, "Changed on GitHub"));
    const start = hub.calls.length;
    const changed = await gh.list();
    assert.notEqual(changed[0].hash, hash);
    assert.equal(hub.calls.length - start, 2, "the tree and the one changed file");
    hash = changed[0].hash;
  });

  await t.test("a list that is not complete is an error, not an empty list", async () => {
    hub.failOnce(200, { truncated: true, tree: [] });
    await rejects(gh.list(), 502);
    hub.failOnce(404, { message: "Not Found" });
    await rejects(gh.list(), 404);
    hub.failOnce(500, {});
    await rejects(gh.list(), 500);
  });

  await t.test("delete needs the same version; a file that is gone counts as deleted", async () => {
    await rejects(gh.remove(DAY, "0".repeat(32)), 409);
    assert.ok(hub.files.has(`${DAY}.md`));
    await gh.remove(DAY, hash);
    assert.equal(hub.files.has(`${DAY}.md`), false);
    await gh.remove(DAY, hash);
    await gh.remove("journal/2026/notebooks/trip-000001");
    assert.deepEqual((await gh.list()).map((n) => n.slug), ["journal/2026/notebooks/ideas-abc123"]);
  });

  await t.test("adopt gives the repository a journal in one write and never replaces a file", async () => {
    const record = { slug: "journal/2026/2026-11-30", frontmatter: { title: "2026-11-30", date: "2026-11-30" }, body: "From this device" };
    const made = await gh.adopt(record);
    assert.equal(made.created, true);
    assert.equal(made.node.hash, cloud.hashOf({ ...record.frontmatter, type: "journal" }, record.body));
    const again = await gh.adopt({ ...record, body: "A different version" });
    assert.equal(again.created, false);
    assert.equal(again.node.body, "From this device");
  });

  await t.test("a journal larger than 1 MB is read through the blob", async () => {
    const big = "x".repeat(1024 * 1024 + 10);
    const made = await gh.adopt({ slug: "journal/2026/2026-11-29", frontmatter: {}, body: big });
    assert.equal((await gh.read("journal/2026/2026-11-29")).hash, made.node.hash);
    await rejects(gh.adopt({ slug: "journal/2026/2026-11-28", frontmatter: {}, body: "x".repeat(GitHub.NOTE_MAX_BYTES) }), 413);
  });

  await t.test("drawing pages go from one journal to another", async () => {
    const pages = JournalNotebook.pack("", [[{ color: "#292722", size: 3, points: [[2, 4], [8, 10]] }]]);
    const to = "journal/2026/notebooks/ideas-abc123";
    const out = await gh.sendPages({ target: to, pages, position: "end" });
    assert.equal(out.added, 1);
    assert.equal(JournalNotebook.unpack(out.node.body).pages.length, 1);
    await rejects(gh.sendPages({ target: to, pages, position: "end", expectedHash: "0".repeat(32) }), 409);
    await rejects(gh.sendPages({ target: to, pages, position: "middle" }), 400);
    await rejects(gh.sendPages({ target: "journal/2026/2026-01-01", pages, position: "end" }), 404);
  });
});

test("errors from GitHub have words that a person can act on", async () => {
  const hub = fakeGitHub();
  const gh = target(hub);
  hub.failOnce(401, { message: "Bad credentials" });
  await assert.rejects(gh.read("journal/2026/2026-12-02"), (e) => e.status === 401 && /Connect GitHub again/.test(e.message));
  hub.failOnce(403, { message: "Resource not accessible by personal access token" });
  await assert.rejects(gh.createDay("2026-12-02"), (e) => e.status === 403 && /Contents: Read and write/.test(e.message));
  hub.failOnce(403, { message: "You have exceeded a secondary rate limit" });
  await assert.rejects(gh.createDay("2026-12-02"), (e) => e.status === 429);
  hub.failOnce(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" });
  await assert.rejects(gh.list(), (e) => e.status === 429);
  const offline = target({ fetch: async () => { throw new TypeError("Failed to fetch"); } });
  await assert.rejects(offline.list(), (e) => e.status === undefined && /Could not connect to GitHub/.test(e.message));
});

test("each request goes to GitHub only, with the token, and not from the browser cache", async () => {
  const hub = fakeGitHub();
  const seen = [];
  const gh = target({ fetch: (url, options) => { seen.push(url); return hub.fetch(url, options); } });
  await gh.createDay("2026-12-02");
  await gh.list();
  assert.ok(seen.length >= 3);
  for (const url of seen) assert.ok(url.startsWith("https://api.github.com/repos/someone/journals/"), url);
  for (const call of hub.calls) {
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(call.cache, "no-store");
  }
});

test("the target list has GitHub, and the DCC server sees it as device only", async () => {
  const hub = fakeGitHub();
  const made = Targets.create("github", { github: { token: TOKEN, repo: REPO, fetch: hub.fetch } });
  assert.equal(made.id, "github");
  assert.equal(made.remote, true);
  assert.equal(made.attach, "device");
  for (const fn of ["list", "read", "write", "remove", "createDay", "createNotebook", "sendPages", "adopt"]) assert.equal(typeof made[fn], "function", fn);
  assert.throws(() => Targets.create("github", {}), /not connected/);
  assert.equal(Targets.serverId("github"), "device");
  assert.equal(Targets.serverId("cloud"), "cloud");
  const sent = [];
  await Targets.saveSettings(async (url, options) => { sent.push(JSON.parse(options.body)); return {}; }, "github");
  assert.deepEqual(sent, [{ syncTarget: "device" }]);
  // The server has no GitHub value and no change to its tables.
  assert.deepEqual([...cloud.SYNC_TARGETS], ["device", "cloud"]);
  assert.doesNotMatch(read("routes/journal-vault.js") + read("journal-vault-store.js"), /github/i);
});

test("the Library keeps the token on the device and never sends it to DCC", () => {
  const workspace = read("public/js/library-workspace.js");
  // The connection is in the device's own store. No DCC request has it.
  assert.match(workspace, /await drafts\.setMeta\("github", githubLink\)/);
  for (const line of workspace.split("\n").filter((l) => /\bapi\(/.test(l))) assert.doesNotMatch(line, /githubLink|token/i, line);
  assert.doesNotMatch(workspace, /localStorage\.setItem\([^)]*(token|github)/i);
  // The repository gets the journals before the device changes its target.
  const choose = workspace.slice(workspace.indexOf("async function chooseTarget("), workspace.indexOf("async function openStorage()"));
  assert.ok(choose.indexOf("await carryTo(Targets.create(\"github\"") < choose.indexOf("Targets.saveSettings(api, next)"));
  assert.ok(choose.indexOf("await checkAccount();") < choose.indexOf("await carryTo("));
  // No copy is replaced when the two sides are different.
  const carry = workspace.slice(workspace.indexOf("async function carryTo("), workspace.indexOf("async function setTarget("));
  assert.match(carry, /drafts\.markConflict\(record\.slug/);
  assert.match(carry, /if \(record\.dirty \|\| record\.pendingCreate\) continue;/);
  // A copy is replaced only when the target still has the version that this
  // device last saw, and the write is a compare-and-swap on that version.
  assert.match(carry, /if \(base\[record\.slug\] && remote\.hash === base\[record\.slug\]\) \{[^}]*to\.write\(\{ \.\.\.record, hash: remote\.hash \}\)/);
  assert.ok(choose.indexOf('drafts.setMeta("cloudBehind", true)') > choose.indexOf("Targets.saveSettings(api, next)"));
  // The Library opens when the browser refuses the offline shell.
  assert.match(workspace, /serviceWorker\.register\("\/library-sw\.js"\)\.catch\(\(\) => null\)/);
  assert.match(workspace, /if \(base\[record\.slug\] && record\.hash === base\[record\.slug\]\) return false;/);
  // A journal that the target refuses stays on the device with a notice.
  assert.match(carry, /if \(!\[400, 413\]\.includes\(error\.status\)\) throw error;\s*await drafts\.markConflict/);
  // The account is checked before this device's journals go to DCC Cloud.
  const catchUp = workspace.slice(workspace.indexOf("async function catchUpCloud("), workspace.indexOf("async function rememberCloudDelete("));
  assert.ok(catchUp.indexOf("await checkAccount();") > 0 && catchUp.indexOf("await checkAccount();") < catchUp.indexOf("await carryTo("));
  const resolve = workspace.slice(workspace.indexOf("async function resolveTarget("), workspace.indexOf("async function useMedia("));
  assert.ok(resolve.indexOf("if (!sameAccount(me))") > 0 && resolve.indexOf("if (!sameAccount(me))") < resolve.indexOf("catchUpCloud()"));
  // A delete made with GitHub as the target also goes to DCC Cloud later.
  assert.match(workspace, /if \(target\.id === "github"\) await rememberCloudDelete\(slug\);/);
  // A dead token does not lock the person in: the form opens again, and a
  // change of target does not need an answer from GitHub.
  assert.match(workspace, /"Change the repository or the token"/);
  assert.match(choose, /if \(!\(target\.id === "github" && \[401, 403, 404\]\.includes\(error\.status\)\)\) throw error;/);
  // An empty GitHub list never removes the copies on this device.
  assert.match(workspace, /const trusted = target\.id !== "github" \|\| nodes\.length > 0;/);
  // The page and the offline shell load the GitHub target before the target list.
  const html = read("library.html");
  assert.ok(html.indexOf("journal-github.js") > 0 && html.indexOf("journal-github.js") < html.indexOf("journal-targets.js"));
  assert.match(read("library-sw.js"), /"\/public\/js\/journal-github\.js"/);
  assert.match(workspace, /type: "password", name: "token"/);
});
