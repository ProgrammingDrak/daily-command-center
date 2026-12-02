// Explicitly enabled synthetic boundary for the production Library UI.
module.exports = function mountLibraryReview(app, root) {
  const path = require("node:path");
  let counter = 1;
  const notes = new Map(
    ["2026-11-25", "2026-11-24", "2026-11-23"].map((date) => {
      const slug = `journal/2026/${date}`;
      return [
        slug,
        {
          slug,
          frontmatter: { type: "journal", title: date, date },
          body: "A place for today’s thoughts.\n\nKeep text and sketches together.",
          hash: "review-" + counter++
        }
      ];
    })
  );
  const options = { delayMs: 0, nextStatus: 0, writes: 0, owner: "library-review-owner", personalVault: true };
  // An account without the personal vault uses the real DCC Cloud routes with
  // an in-memory store. The vault routes refuse it, as in production.
  const cloud = require(path.join(root, "journal-vault-store.js"));
  let cloudStore = cloud.createMemoryStore();
  const cloudProxy = new Proxy({}, {
    get: (_target, name) => (typeof cloudStore[name] === "function" ? (...args) => cloudStore[name](...args) : cloudStore[name])
  });
  app.use("/api/journal-vault", (req, _res, next) => {
    req.session = { userId: 1, username: "review" };
    req.workspaceId = options.owner;
    next();
  });
  require(path.join(root, "routes/journal-vault.js"))(app, { journalVaultStore: cloudProxy, isAdminSession: () => options.personalVault });
  app.use("/api/vault", (_req, res, next) =>
    options.personalVault ? next() : res.status(403).json({ error: "Personal vault access required" })
  );
  const initialNotes = JSON.stringify([...notes]);
  app.post("/api/review/library/reset", (_req, res) => {
    notes.clear();
    for (const [slug, note] of JSON.parse(initialNotes)) notes.set(slug, note);
    counter = 4;
    cloudStore = cloud.createMemoryStore();
    Object.assign(options, { delayMs: 0, nextStatus: 0, writes: 0, owner: "library-review-owner", personalVault: true });
    res.json({ ok: true });
  });
  app.get("/api/me", (_req, res) =>
    res.json({ userId: 1, workspaceId: options.owner, username: "review", role: "admin", personalVault: options.personalVault })
  );
  app.get("/api/completion-memories", (_req, res) => res.json([]));
  app.get("/api/itinerary-journal-photos", (_req, res) => res.json([]));
  app.get("/api/vault/nodes", (_req, res) => res.json([...notes.values()].map(({ body: _body, ...node }) => node)));
  app.get("/api/vault/node/*", (req, res) => {
    const note = notes.get(req.params[0]);
    if (!note) return res.status(404).json({ error: "not found" });
    res.json(note);
  });
  app.delete("/api/vault/node/*", (req, res) => {
    if (!notes.delete(req.params[0])) return res.status(404).json({ error: "not found" });
    res.json({ ok: true });
  });
  app.post("/api/vault/daily", (req, res) => {
    const date = req.body.date || "2026-11-25",
      slug = `journal/${date.slice(0, 4)}/${date}`;
    const created = !notes.has(slug);
    if (created)
      notes.set(slug, {
        slug,
        frontmatter: { type: "journal", title: date, date },
        body: "",
        hash: "review-" + counter++
      });
    res.json({ slug, node: notes.get(slug), created });
  });
  app.put("/api/vault/node/*", async (req, res) => {
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    if (options.nextStatus) {
      const status = options.nextStatus;
      options.nextStatus = 0;
      return res.status(status).json({ error: "Synthetic save rejected" });
    }
    const current = notes.get(req.params[0]);
    if (!current || current.hash !== req.body.expectedHash) return res.status(409).json({ error: "conflict" });
    const next = {
      slug: current.slug,
      frontmatter: req.body.frontmatter,
      body: req.body.body,
      hash: "review-" + counter++
    };
    notes.set(next.slug, next);
    options.writes++;
    res.json(next);
  });
  const JournalNotebook = require(path.join(root, "public/js/journal-notebook.js"));
  app.post("/api/vault/journal", (req, res) => {
    if (req.body.kind !== "notebook") return res.status(400).json({ error: "review supports notebooks" });
    const slug = req.body.slug || `journal/2026/notebooks/${String(req.body.title).toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${String(counter).padStart(6, "0")}`;
    if (notes.has(slug)) return res.json({ slug, node: notes.get(slug), created: false });
    const converted = req.body.migratedFrom && [...notes.values()].find((n) => n.frontmatter.migrated_from === req.body.migratedFrom);
    if (converted) return res.json({ slug: converted.slug, node: converted, created: false });
    notes.set(slug, {
      slug,
      frontmatter: { type: "journal", journal_kind: "notebook", title: req.body.title, created: "2026-11-25", ...(req.body.migratedFrom ? { migrated_from: req.body.migratedFrom } : {}) },
      body: req.body.body || "",
      hash: "review-" + counter++
    });
    res.status(201).json({ slug, node: notes.get(slug), created: true });
  });
  app.post("/api/vault/journal-pages", (req, res) => {
    const current = notes.get(req.body.target);
    if (!current) return res.status(404).json({ error: "target journal not found" });
    try {
      const next = { ...current, body: JournalNotebook.insertPages(current.body, req.body.pages, req.body.position), hash: "review-" + counter++ };
      notes.set(next.slug, next);
      options.writes++;
      res.json({ slug: next.slug, node: next, added: JournalNotebook.unpack(req.body.pages).pages.length });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });
  app.post("/api/vault/journal-ink-convert", (_req, res) => res.json({ dryRun: true, converted: [], skipped: [], failed: [] }));
  app.post("/api/review/library/options", (req, res) => {
    options.delayMs = Math.min(5000, Math.max(0, Number(req.body.delayMs) || 0));
    options.nextStatus = [0, 409, 503].includes(req.body.nextStatus) ? req.body.nextStatus : 0;
    if (req.body.owner) options.owner = req.body.owner;
    if (typeof req.body.personalVault === "boolean") options.personalVault = req.body.personalVault;
    res.json(options);
  });
  app.get("/api/review/library/state", async (_req, res) =>
    res.json({ notes: [...notes.values()], cloudNotes: await cloudStore.list(1), cloudTarget: await cloudStore.getSyncTarget(1), ...options })
  );
  app.get(["/ink", "/ink.html", "/library/notebook"], (_req, res) => res.redirect(302, "/library"));
  app.get(["/library", "/library.html"], (_req, res) => res.sendFile(path.join(root, "library.html")));
};
