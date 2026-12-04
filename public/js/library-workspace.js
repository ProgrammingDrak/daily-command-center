/* global JournalDrafts, JournalSurface, JournalTargets, JournalExport, InkMigration, InkStrokes */
// Library: every journal on one shelf, all opened in the same journal workspace.
//
// Books on the shelf:
//   Journals        every day journal (journal/YYYY/YYYY-MM-DD)
//   Task journals   every task journal (journal/YYYY/tasks/<block id>)
//   each notebook   one Library notebook (journal/YYYY/notebooks/<slug>)
// All of them are `type: journal` notes, edited by JournalSurface and saved
// locally first (JournalDrafts). This device's copy is the local vault. The
// sync target (JournalTargets) keeps the second copy: the personal vault for
// the owner, DCC Cloud for other accounts, or no second copy ("device").
(function () {
  "use strict";
  const DEFAULT_LAYOUT = "shelf";
  const COLORS = {
    journals: "#36564f",
    tasks: "#6a4f47",
    slate: "#344b68",
    moss: "#36564f",
    clay: "#6a4f47",
    plum: "#544868",
    ink: "#30394c",
    sand: "#756446"
  };
  const NOTEBOOK_COLORS = ["slate", "plum", "ink", "sand", "moss", "clay"];
  const KIND_TEXT = {
    day: { book: "Journals", eyebrow: "Daily entry", cover: "Daily journal", note: "Your days, together", list: "Daily entries" },
    task: { book: "Task journals", eyebrow: "Task journal", cover: "Task journals", note: "What the work was like", list: "Tasks" },
    notebook: { book: "Notebooks", eyebrow: "Notebook", cover: "Notebook", note: "A place to think", list: "Notebooks" }
  };
  const root = document.getElementById("library-root"),
    live = document.getElementById("library-status");
  const esc = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
  let owner = null,
    drafts = null,
    entries = [],
    active = null,
    entry = null;
  let pendingTimer,
    syncTimer,
    syncing = null,
    saving = null,
    version = 0,
    savedVersion = 0,
    loadRequest = 0;
  let retry = 0,
    blocked = false,
    localFailure = false,
    attaching = false,
    filter = "all",
    search = "",
    vaultOnlyInk = 0;
  const Targets = JournalTargets,
    copy = Targets.copy;
  // The sync target. `targetVerified` is false while the choice comes from this
  // device's memory only (offline start), and true after the server confirms it.
  let target = Targets.create("device", {}),
    targetVerified = false,
    cloudSettings = null,
    deviceOnlySince = null,
    tombstones = [],
    // Photos of accounts that do not use the vault. See journal-media.js.
    media = null,
    // The GitHub connection of this device: { token, repo, branch }, or null.
    // It is kept on this device only. The DCC server never gets it.
    githubLink = null;
  let localLabel = "Opening local storage",
    remoteLabel = "Checking sync";
  const DCC = (window.DCC = window.DCC || {});
  DCC.esc = esc;
  async function api(url, options = {}) {
    try {
      return await JournalSurface.request(url, options);
    } catch (error) {
      if ([401, 403].includes(error.status)) {
        blocked = true;
        remoteLabel = "Sign in required";
        status();
      }
      throw error;
    }
  }
  DCC.api = api;
  DCC.toast = (message) => {
    live.textContent = message;
  };
  const json = JournalSurface.json;
  const capital = (text) => text[0].toUpperCase() + text.slice(1);
  const place = () => (target.id === "vault" ? "The vault" : target.name);
  const idleLabel = (dirty) => (!target.remote ? copy.deviceOnly : dirty ? "Waiting to sync" : copy.synced(target.noun));
  const kindOf = (record) => JournalSurface.kindOf(record);
  const titleOf = (record) => JournalSurface.titleOf(record);
  const ofKind = (kind) => entries.filter((e) => kindOf(e) === kind);
  const today = () => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${values.year}-${values.month}-${values.day}`;
  };
  const dateLabel = (date) =>
    new Date(date + "T12:00:00").toLocaleDateString(undefined, {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric"
    });
  const headingOf = (record) =>
    kindOf(record) === "day" && record.frontmatter?.date ? dateLabel(record.frontmatter.date) : titleOf(record);
  const slugWord = (title) =>
    String(title || "")
      .toLowerCase()
      .replace(/['"]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "untitled";
  const randomTail = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, "0")).join("");
  const isBusy = () => !!entry?.isBusy() || attaching;
  // The Library saves on the device first (JournalDrafts), so the sketchbook's
  // full-screen indicator shows the local save state.
  function saveState() {
    if (!entry?.saveState) return;
    if (/failed/i.test(localLabel)) entry.saveState("error", localLabel);
    else if (/^Saving/.test(localLabel)) entry.saveState("saving", "Saving…");
    else if (/^(Saved locally|Local copy ready)/.test(localLabel)) entry.saveState("saved", "Saved on this device");
  }
  function status() {
    saveState();
    const text = [localLabel, remoteLabel].filter(Boolean).join(" · ");
    root.querySelector("[data-status]")?.replaceChildren(document.createTextNode(text));
    live.textContent = text;
  }
  function scheduleSync(delay = 8000) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncJournals().catch((error) => notify(error)), delay);
  }
  function notify(error) {
    remoteLabel = error.status === 409 ? "Conflict: local draft kept" : error.message;
    status();
  }
  async function flush() {
    clearTimeout(pendingTimer);
    if (attaching) {
      live.textContent = "Wait for the attachment upload before leaving this entry";
      return false;
    }
    if (entry?.isBusy()) {
      pendingTimer = setTimeout(flush, 700);
      return false;
    }
    while (saving) await saving;
    if (!active || !entry || version === savedVersion) return !localFailure;
    const target = version;
    const snapshot = { ...active, body: entry.readCommitted() };
    saving = drafts.edit(snapshot);
    try {
      const stored = await saving;
      if (active?.slug === stored.slug) active = { ...stored };
      savedVersion = target;
      localFailure = false;
      localLabel = version === savedVersion ? "Saved locally" : "Saving locally";
      if (stored.conflict) {
        remoteLabel = "Conflict: local draft kept";
        renderConflict();
      }
      status();
      scheduleSync();
      return true;
    } catch {
      localFailure = true;
      localLabel = "Local save failed. Keep this page open";
      status();
      return false;
    } finally {
      saving = null;
      if (version !== savedVersion && !localFailure) pendingTimer = setTimeout(flush, 700);
    }
  }
  function changed() {
    version++;
    localLabel = "Saving locally";
    remoteLabel = active?.conflict ? "Conflict: local draft kept" : idleLabel(true);
    status();
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(flush, 700);
    scheduleSync();
  }
  // The sync target for this account. The owner has the personal vault. Other
  // accounts choose DCC Cloud or "this device only". The server decides; this
  // device remembers the last answer for an offline start.
  const githubOptions = (link) => ({
    ...link,
    notebook: window.JournalNotebook,
    today,
    randomTail,
    index: githubIndex,
    onIndex: async (next) => { githubIndex = next; await drafts.setMeta("githubIndex", next); }
  });
  let githubIndex = {};
  const cloudTarget = () => Targets.create("cloud", { request: api });
  const isCloudSlug = (slug) => JournalGitHub.isSlug(slug);
  // Give a new target each journal of this device that it does not have.
  // `base` has the version that the target had when this device last used it.
  // If the target still has that version, nobody changed it, and it gets the
  // newer journal of this device. In each other case no copy is replaced: the
  // journal gets the conflict notice and the person chooses.
  async function carryTo(to, progress = () => {}, base = {}) {
    const records = (await drafts.list()).filter((r) => isCloudSlug(r.slug));
    let done = 0, different = 0;
    for (const record of records) {
      progress(++done, records.length);
      // The usual sync sends a journal that has local changes.
      if (record.dirty || record.pendingCreate) continue;
      try {
        if (await carryOne(to, record, base)) different++;
      } catch (error) {
        // The target cannot take this journal (too large, or refused). It stays
        // on this device with a notice. The other journals still go.
        if (![400, 413].includes(error.status)) throw error;
        await drafts.markConflict(record.slug, `${to.noun} did not accept this journal. ${error.message}`);
        different++;
      }
    }
    return { count: records.length, different };
  }
  // Returns true when the two sides have different versions.
  async function carryOne(to, record, base) {
    let remote = null;
    if (to.adopt) {
      const made = await to.adopt(record);
      if (made.created) {
        await drafts.setBase(record.slug, made.node.hash);
        return false;
      }
      remote = made.node;
    } else {
      try { remote = await to.read(record.slug); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    if (!remote) {
      const made = kindOf(record) === "notebook"
        ? await to.createNotebook({ title: titleOf(record), slug: record.slug })
        : await to.createDay(record.frontmatter?.date || record.slug.slice(-10));
      remote = made.node;
      if (made.created || !(remote.body || "").trim()) {
        const out = await to.write({ ...record, hash: remote.hash });
        await drafts.setBase(record.slug, out.hash);
        return false;
      }
    }
    if (remote.hash === record.hash) return false;
    if (base[record.slug] && remote.hash === base[record.slug]) {
      // The target refuses this write if a second device changed the journal.
      const out = await to.write({ ...record, hash: remote.hash });
      await drafts.setBase(record.slug, out.hash);
      return false;
    }
    // This device did not change the journal. The target has a newer version,
    // and the usual sync brings it here.
    if (base[record.slug] && record.hash === base[record.slug]) return false;
    await drafts.markConflict(record.slug, `${to.noun} has a different version of this journal`);
    return true;
  }
  const cloudVersions = async () =>
    Object.fromEntries((await drafts.list()).filter((r) => isCloudSlug(r.slug) && r.hash && !r.pendingCreate).map((r) => [r.slug, r.hash]));
  const sameAccount = (me) => String(me.workspaceId || (me.userId ? `user-${me.userId}` : "")) === owner;
  // DCC Cloud did not get the changes that went to GitHub. Before DCC Cloud is
  // used again, it gets the journals and the deletes of this device.
  async function catchUpCloud(progress, done = true) {
    if (!(await drafts.getMeta("cloudBehind"))) return;
    await checkAccount();
    const cloud = cloudTarget();
    await carryTo(cloud, progress, (await drafts.getMeta("cloudBase")) || {});
    for (const { slug, hash } of (await drafts.getMeta("cloudDeletes")) || []) {
      if (await drafts.read(slug)) continue;
      // DCC Cloud keeps a journal that a different device changed after that.
      try { await cloud.remove(slug, hash); }
      catch (error) { if (error.status !== 409) throw error; }
    }
    await drafts.setMeta("cloudDeletes", []);
    await drafts.setMeta("cloudBase", await cloudVersions());
    if (done) await drafts.setMeta("cloudBehind", false);
  }
  // A journal deleted while GitHub is the target must also go from DCC Cloud
  // later. `hash` is the version that DCC Cloud had.
  async function rememberCloudDelete(slug, hash) {
    if (!(await drafts.getMeta("cloudBehind"))) return;
    const version = hash || ((await drafts.getMeta("cloudBase")) || {})[slug];
    if (!version) return;
    const list = ((await drafts.getMeta("cloudDeletes")) || []).filter((t) => t.slug !== slug);
    await drafts.setMeta("cloudDeletes", [...list, { slug, hash: version }]);
  }
  async function setTarget(id) {
    if (id === "github" && !githubLink) id = "device";
    target = Targets.create(id, { request: api, github: id === "github" ? githubOptions(githubLink) : undefined });
    await useMedia();
    if (id === "device") {
      deviceOnlySince = (await drafts.getMeta("deviceOnlySince")) || (await drafts.setMeta("deviceOnlySince", Date.now()));
    } else if (deviceOnlySince !== null || (await drafts.getMeta("deviceOnlySince"))) {
      deviceOnlySince = null;
      await drafts.setMeta("deviceOnlySince", null);
    }
  }
  async function resolveTarget(me) {
    const remembered = await drafts.getMeta("syncTarget");
    let id;
    try {
      me = me || (await api("/api/me"));
      // This device's journals belong to one account. A different account in
      // this session gets nothing from them.
      if (!sameAccount(me)) {
        blocked = true;
        throw new Error("Account changed. Reopen Library before syncing");
      }
      if (me.personalVault === true) id = "vault";
      else {
        cloudSettings = await Targets.readSettings(api);
        id = cloudSettings.syncTarget;
        if (id === "github") throw new Error("Unknown sync target");
      }
      if (!Targets.DEFS[id]) throw new Error("Unknown sync target");
      // DCC Cloud did not get the changes that went to GitHub. Before DCC Cloud
      // is used again, it gets the journals of this device. If that fails, the
      // target stays unconfirmed and this runs again later.
      if (id === "cloud") await catchUpCloud();
      const here = id === "device" && githubLink ? "github" : id;
      // The account went to "device only" on a different device. Bring the cloud
      // copies here first, so no journal is out of reach on this device. If the
      // copy fails, the target stays unconfirmed and this runs again later.
      if (id === "device" && remembered !== "device" && remembered !== "github")
        await pullAll(cloudTarget());
      // The account uses DCC Cloud again. This device forgets the GitHub token.
      if (id === "cloud" && githubLink) {
        githubLink = null;
        await drafts.setMeta("github", null);
        await drafts.setMeta("githubIndex", (githubIndex = {}));
      }
      id = here;
      targetVerified = true;
      await drafts.setMeta("syncTarget", id);
    } catch {
      // The server did not confirm the target. Use a remembered one, but never
      // the personal vault for an account that the server said is not the owner.
      // Before sync targets, only the owner had a Library on a device.
      const notOwner = !!me && me.personalVault !== true;
      if (Targets.DEFS[remembered] && !(notOwner && remembered === "vault") && !(remembered === "github" && !githubLink)) id = remembered;
      else id = !notOwner && (await drafts.list()).length ? "vault" : "cloud";
      targetVerified = false;
    }
    await setTarget(id);
  }
  // Accounts without the vault show a photo from this device first. If this
  // device does not have it, the reduced copy comes from DCC Cloud. The vault
  // account keeps its own photo addresses.
  // This follows the target each time it is set, because an offline start can
  // guess a target that the server corrects later.
  async function useMedia() {
    if (!media || target.id === "vault") {
      delete window.DCCJournalMedia;
      return;
    }
    await media.ready().catch(() => {});
    window.DCCJournalMedia = { src: media.src };
  }
  // The sync must not send one account's data in a different account's session.
  async function checkAccount() {
    const me = await api("/api/me");
    if (String(me.workspaceId || (me.userId ? `user-${me.userId}` : "")) !== owner) {
      blocked = true;
      throw new Error("Account changed. Reopen Library before syncing");
    }
  }
  // The relay moves full photo files between this account's devices. This runs
  // when the Library opens and then one time each minute while it is in view.
  let relaying = null;
  async function relayTick() {
    if (!media || target.id !== "cloud" || !targetVerified || blocked || !navigator.onLine || relaying) return relaying;
    relaying = (async () => {
      try {
        await checkAccount();
        const out = await media.relay();
        if (out.received) {
          // This adds the device to the holders list of each new file.
          await syncMedia();
          DCC.toast(`${out.received} full ${out.received === 1 ? "photo file is" : "photo files are"} now on this device`);
        }
        return out;
      } catch {
        return null;
      }
    })();
    try {
      return await relaying;
    } finally {
      relaying = null;
    }
  }
  let mediaFullUntil = 0;
  async function syncMedia() {
    if (!media || target.id !== "cloud" || Date.now() < mediaFullUntil) return;
    try {
      const out = await media.sync();
      if (out.full) {
        // A full cloud is not tried again on each save.
        mediaFullUntil = Date.now() + 30 * 60 * 1000;
        DCC.toast("Your DCC Cloud photo storage is full. New photos stay on this device only");
      }
    } catch (error) {
      // A photo that did not go is sent again in the next sync. Journals still sync.
      if ([401, 403].includes(error.status)) throw error;
    }
  }
  // Copy every journal that the target has onto this device.
  async function pullAll(from = target) {
    const hidden = new Set(tombstoneSlugs());
    for (const note of await from.list()) {
      if (!JournalSurface.isJournalSlug(note.slug) || note.sensitive || hidden.has(note.slug)) continue;
      const cached = await drafts.read(note.slug);
      if (!cached || (!cached.dirty && cached.hash !== note.hash)) await drafts.cache(await from.read(note.slug));
    }
  }
  // A journal deleted in "device only" mode can have an old copy in the target.
  // The delete is kept here and sent when a target is connected again.
  // The delete carries the hash that this device last saw. If the target has a
  // newer version (written on a different device), that version is kept.
  const tombstoneSlugs = () => tombstones.map((t) => t.slug);
  async function rememberDelete(slug, hash) {
    tombstones = [...tombstones.filter((t) => t.slug !== slug), { slug, hash }];
    await drafts.setMeta("tombstones", tombstones);
  }
  async function sendDeletes() {
    let kept = 0;
    for (const { slug, hash } of [...tombstones]) {
      if (!(await drafts.read(slug))) {
        try {
          await target.remove(slug, hash);
        } catch (error) {
          if (error.status !== 409) throw error;
          kept++;
        }
        // This delete was made for the DCC Cloud copy. GitHub is the target
        // now, so DCC Cloud gets the delete when it is used again.
        if (target.id === "github") await rememberCloudDelete(slug, hash);
      }
      tombstones = tombstones.filter((t) => t.slug !== slug);
      await drafts.setMeta("tombstones", tombstones);
    }
    // A journal that the target kept comes back onto the shelf.
    if (kept) {
      await refresh();
      if (!active) paintShelf();
    }
  }
  // A journal made on this device while offline is created in the target first.
  async function createRemote(record) {
    const notebook = kindOf(record) === "notebook";
    const made = notebook
      ? await target.createNotebook({ title: record.frontmatter.title, slug: record.slug })
      : await target.createDay(record.frontmatter.date);
    if (!made.created && (made.node.body || "").trim())
      throw Object.assign(
        new Error(`A ${notebook ? "notebook with this address" : "journal for this date"} exists in ${target.noun}. Your local draft is kept.`),
        { status: 409 }
      );
    return made.node.hash;
  }
  async function syncJournals() {
    if (blocked || !drafts || syncing) return syncing;
    if (isBusy()) {
      scheduleSync(4000);
      return;
    }
    // "Device only" has no second copy. Changes stay marked, so they sync if
    // the account chooses a target later.
    if (!target.remote && targetVerified) {
      remoteLabel = copy.deviceOnly;
      status();
      return;
    }
    if (!navigator.onLine) {
      remoteLabel = "Offline. Changes stay on this device";
      status();
      scheduleSync(30000);
      return;
    }
    syncing = (async () => {
      try {
        if (!targetVerified) await resolveTarget();
        // Never send journals or deletes to a target that the server did not confirm.
        if (!targetVerified) {
          remoteLabel = "Could not confirm where your journals sync. Changes stay on this device";
          status();
          scheduleSync(30000);
          return;
        }
        if (!target.remote) {
          remoteLabel = copy.deviceOnly;
          status();
          return;
        }
        await checkAccount();
        await sendDeletes();
        await syncMedia();
      } catch (error) {
        notify(error);
        scheduleSync(30000);
        return;
      }
      for (let record of (await drafts.list()).filter((r) => r.dirty && !r.conflict)) {
        if (isBusy()) {
          scheduleSync(4000);
          break;
        }
        try {
          remoteLabel = copy.syncing(target.noun);
          status();
          // Verify the account again before a write, including after offline resume.
          const me = await api("/api/me");
          const currentOwner = String(me.workspaceId || (me.userId ? `user-${me.userId}` : ""));
          if (currentOwner !== owner) {
            blocked = true;
            throw new Error("Account changed. Reopen Library before syncing");
          }
          if (record.pendingCreate) record = await drafts.setBase(record.slug, await createRemote(record));
          if (!record.hash) throw new Error(`Journal has no verified ${target.noun} version. Local copy kept`);
          const result = await target.write(record);
          const saved = await drafts.acknowledge(record.slug, record.revision, result.hash);
          if (active?.slug === saved?.slug) active = { ...saved };
          remoteLabel = saved?.dirty ? "Newer changes waiting to sync" : copy.synced(target.noun);
          retry = 0;
          status();
        } catch (error) {
          if (error.status === 409) {
            const kept = await drafts.markConflict(record.slug, error.message);
            if (active?.slug === record.slug) active = kept;
            notify(error);
            renderConflict();
            continue;
          }
          notify(error);
          // This journal cannot sync as it is (too large, refused, or gone from
          // the target). It stays on the device. The other journals still sync.
          if ([400, 404, 413].includes(error.status)) continue;
          scheduleSync([30000, 120000, 600000, 1800000][Math.min(retry++, 3)]);
          break;
        }
      }
      const remaining = (await drafts.list()).filter((r) => r.dirty);
      if (!remaining.length && !blocked) {
        remoteLabel = copy.synced(target.noun);
        status();
      }
    })();
    try {
      return await syncing;
    } finally {
      syncing = null;
    }
  }
  async function refresh() {
    const records = (await drafts.list()).filter((r) => JournalSurface.isJournalSlug(r.slug));
    entries = records.map((r) => ({ slug: r.slug, frontmatter: r.frontmatter, dirty: r.dirty, conflict: r.conflict }));
    if (navigator.onLine && !blocked && target.remote) {
      try {
        const listed = await target.list();
        if (!Array.isArray(listed)) throw new Error("Journal list unavailable");
        const hidden = new Set(tombstoneSlugs());
        const nodes = listed.filter((node) => !hidden.has(node.slug));
        // An entry deleted on another device: drop this device's clean cached copy.
        // Records with unsynced edits or conflicts stay, so no local writing is lost.
        const remote = new Set(nodes.map((node) => node.slug));
        // An empty GitHub list can be a new or a wrong repository. It never
        // removes the copies on this device.
        const trusted = target.id !== "github" || nodes.length > 0;
        const gone = !trusted ? [] : records.filter((r) => !remote.has(r.slug) && !r.dirty && !r.conflict && !r.pendingCreate);
        if (gone.length) {
          await Promise.all(gone.map((r) => drafts.remove(r.slug)));
          const goneSlugs = new Set(gone.map((r) => r.slug));
          entries = entries.filter((n) => !goneSlugs.has(n.slug));
        }
        const merged = new Map(entries.map((n) => [n.slug, n]));
        for (const node of nodes)
          if (JournalSurface.isJournalSlug(node.slug) && !node.sensitive)
            merged.set(node.slug, { ...node, ...(merged.get(node.slug) || {}) });
        entries = [...merged.values()];
      } catch (error) {
        notify(error);
      }
    }
    entries.sort((a, b) => {
      const ka = kindOf(a), kb = kindOf(b);
      if (ka === "day" && kb === "day")
        return String(b.frontmatter?.date || b.slug).localeCompare(String(a.frontmatter?.date || a.slug));
      return titleOf(a).localeCompare(titleOf(b));
    });
  }
  function download(content, name, type) {
    const url = URL.createObjectURL(new Blob([content], { type })),
      a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function closeEntry() {
    loadRequest++;
    entry?.destroy();
    entry = null;
    active = null;
    version = 0;
    savedVersion = 0;
  }
  async function shelf() {
    if (!(await flush())) return;
    closeEntry();
    await refresh();
    const u = new URL(location.href);
    u.search = "";
    history.replaceState({}, "", u);
    root.innerHTML = `<div class="lr-head"><div><div class="lr-eyebrow">Daily Command Center</div><h1>Library</h1><p class="lr-sub">Your days, your ideas, a place for both.</p></div><button class="lr-button primary" data-create>+ Notebook</button></div>
      <div class="lr-toolbar"><div class="lr-tabs" role="tablist" aria-label="Library filter"><button role="tab" data-filter="all" aria-selected="true">All</button><button role="tab" data-filter="journal" aria-selected="false">Journals</button><button role="tab" data-filter="notebook" aria-selected="false">Notebooks</button></div><input class="lr-search" type="search" aria-label="Search notebooks" placeholder="Find a notebook…"></div>
      <div data-shelf></div><div data-convert></div><div data-device-note></div><div class="lr-actions lr-export-actions"><button class="lr-button" data-sync${target.remote ? "" : " hidden"}>Sync now</button><button class="lr-button" data-storage>Storage</button><span class="lr-sub" data-status></span></div>`;
    root.querySelector("[data-create]").onclick = () => document.getElementById("library-dialog").showModal();
    root.querySelector("[data-sync]").onclick = () => {
      blocked = false;
      syncJournals().catch(notify);
    };
    root.querySelector("[data-storage]").onclick = () => openStorage().catch(notify);
    root.querySelectorAll("[data-filter]").forEach(
      (button) =>
        (button.onclick = () => {
          filter = button.dataset.filter;
          root
            .querySelectorAll("[data-filter]")
            .forEach((b) => b.setAttribute("aria-selected", String(b.dataset.filter === filter)));
          paintShelf();
        })
    );
    root.querySelector(".lr-search").value = search;
    root.querySelector(".lr-search").oninput = (event) => {
      search = event.target.value;
      paintShelf();
    };
    root
      .querySelectorAll("[data-filter]")
      .forEach((b) => b.setAttribute("aria-selected", String(b.dataset.filter === filter)));
    paintShelf();
    paintConvert();
    paintDeviceNote();
    status();
  }
  function paintShelf() {
    const days = ofKind("day"), tasks = ofKind("task");
    const books = [
      { id: "journals", title: "Journals", kind: "journal", cover: "journals", top: "Daily journal", note: KIND_TEXT.day.note, description: `${days.length} daily entries` },
      ...(tasks.length
        ? [{ id: "tasks", title: "Task journals", kind: "journal", cover: "tasks", top: "Task journals", note: KIND_TEXT.task.note, description: `${tasks.length} task ${tasks.length === 1 ? "journal" : "journals"}` }]
        : []),
      ...ofKind("notebook").map((n, i) => ({
        id: n.slug,
        title: titleOf(n),
        kind: "notebook",
        cover: n.frontmatter?.cover || NOTEBOOK_COLORS[i % NOTEBOOK_COLORS.length],
        top: "Notebook",
        note: KIND_TEXT.notebook.note,
        description: n.dirty && target.remote ? "Local changes waiting" : "Notebook"
      }))
    ];
    const visible = books.filter(
      (b) => (filter === "all" || b.kind === filter) && b.title.toLowerCase().includes(search.toLowerCase())
    );
    const host = root.querySelector("[data-shelf]");
    if (!host) return;
    host.innerHTML = visible.length
      ? `<div class="lr-shelf" data-layout="${DEFAULT_LAYOUT}">${visible.map((b) => `<div class="lr-book-slot"><button class="lr-book-menu" type="button" data-book-menu="${esc(b.id)}" aria-haspopup="menu" aria-expanded="false" aria-label="Actions for ${esc(b.title)}" title="Actions">☰</button><button class="lr-book" data-open="${esc(b.id)}" aria-label="Open ${esc(b.title)}"><div class="lr-cover" style="--book-color:${COLORS[b.cover] || COLORS.slate}"><div class="lr-cover-top">${esc(b.top)}</div><div><div class="lr-cover-name">${esc(b.title)}</div><div class="lr-cover-note">${esc(b.note)}</div></div><span aria-hidden="true">▤</span></div><div class="lr-book-meta"><strong class="lr-book-title">${esc(b.title)}</strong><small>${esc(b.description)}</small></div></button></div>`).join("")}</div>`
      : '<div class="lr-empty"><h2>No matching notebooks</h2><p>Try another title, or create a notebook.</p></div>';
    host.querySelectorAll("[data-open]").forEach(
      (button) => (button.onclick = () => openBook(button.dataset.open).catch(notify))
    );
    host.querySelectorAll("[data-book-menu]").forEach((button) => (button.onclick = (event) => {
      event.stopPropagation();
      toggleBookMenu(button);
    }));
  }
  function openBook(id) {
    if (id === "journals") return openEntry(ofKind("day")[0]?.slug, "day");
    if (id === "tasks") return openEntry(ofKind("task")[0]?.slug, "task");
    return openEntry(id, "notebook");
  }
  // Old Mycelium Ink notebooks whose only copy is in the vault (their device
  // copy is gone) are converted on request. Device copies convert on their own.
  function paintConvert() {
    const host = root.querySelector("[data-convert]");
    if (!host) return;
    host.replaceChildren();
    if (!vaultOnlyInk) return;
    const notice = document.createElement("div");
    notice.className = "lr-notice";
    const text = document.createElement("span");
    text.textContent = `${vaultOnlyInk} old Ink ${vaultOnlyInk === 1 ? "notebook is" : "notebooks are"} only in the vault. Open the Library once on each device that had Ink notebooks first, then convert these.`;
    const button = document.createElement("button");
    button.className = "lr-button";
    button.textContent = "Convert to notebooks";
    button.onclick = async () => {
      button.disabled = true;
      try {
        const out = await api("/api/vault/journal-ink-convert", json("POST", {}));
        vaultOnlyInk = 0;
        DCC.toast(`Converted ${out.converted.length} ${out.converted.length === 1 ? "notebook" : "notebooks"}${out.failed.length ? `. ${out.failed.length} could not be read` : ""}`);
        await shelf();
      } catch (error) {
        button.disabled = false;
        notify(error);
      }
    };
    notice.append(text, button);
    host.append(notice);
  }

  // ── Book actions (☰). Notebooks: Open, Rename, Delete. Journals and Task
  // journals hold many entries, so they offer no one-tap delete-all. ──────────
  let bookMenu = null;
  function closeBookMenu({ restoreFocus = false } = {}) {
    if (!bookMenu) return;
    const { menu, button } = bookMenu;
    bookMenu = null;
    menu.remove();
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus();
  }
  function toggleBookMenu(button) {
    const id = button.dataset.bookMenu;
    const wasOpen = bookMenu?.button === button;
    closeBookMenu();
    if (wasOpen) return;
    const items =
      id === "journals"
        ? [["Open", () => openBook(id).catch(notify)], ["Open today", () => createDay(today()).catch(notify)]]
        : id === "tasks"
          ? [["Open", () => openBook(id).catch(notify)]]
          : [["Open", () => openBook(id).catch(notify)], ["Rename", () => renameNotebook(id)], ["Delete", () => deleteEntry(id).catch(notify), "danger"]];
    const menu = document.createElement("div");
    menu.className = "lr-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", button.getAttribute("aria-label"));
    for (const [label, run, tone] of items) {
      const item = document.createElement("button");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.textContent = label;
      if (tone) item.classList.add(tone);
      item.onclick = (event) => {
        event.stopPropagation();
        closeBookMenu();
        run();
      };
      menu.append(item);
    }
    button.after(menu);
    button.setAttribute("aria-expanded", "true");
    bookMenu = { menu, button };
    menu.querySelector("button").focus();
  }
  document.addEventListener("click", (event) => {
    if (bookMenu && !bookMenu.menu.contains(event.target)) closeBookMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (!bookMenu) return;
    if (event.key === "Escape") closeBookMenu({ restoreFocus: true });
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = [...bookMenu.menu.querySelectorAll("button")];
      const at = items.indexOf(document.activeElement);
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
      event.preventDefault();
    }
  });

  // A rename is a local edit like any other: saved on the device, then synced.
  function renameNotebook(slug) {
    const book = entries.find((n) => n.slug === slug);
    if (!book) return;
    const dialog = document.getElementById("library-rename-dialog");
    const input = dialog.querySelector("input");
    input.value = titleOf(book);
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    dialog.querySelector("form").onsubmit = async (event) => {
      event.preventDefault();
      const title = input.value.replace(/\s+/g, " ").trim().slice(0, 120);
      if (!title) return;
      try {
        if (active?.slug === slug && !(await flush())) throw new Error("Could not save this notebook first. Try again");
        const record = active?.slug === slug ? active : (await drafts.read(slug)) || (target.remote ? await drafts.cache(await target.read(slug)) : null);
        if (!record) throw new Error("This notebook is not on this device");
        const stored = await drafts.edit({ ...record, frontmatter: { ...record.frontmatter, title } });
        if (active?.slug === slug) {
          active = { ...stored };
          root.querySelector("[data-entry-title]")?.replaceChildren(document.createTextNode(title));
        }
        dialog.close();
        scheduleSync(500);
        await refresh();
        if (!active) paintShelf();
        DCC.toast(`Renamed to “${title}”`);
      } catch (error) {
        notify(error);
      }
    };
    dialog.showModal();
    input.select();
  }

  async function getJournal(slug) {
    const local = await drafts.read(slug);
    if (local?.dirty || !navigator.onLine || !target.remote) {
      if (!local) throw new Error(target.remote ? "Open this journal online once to keep an offline copy" : "This journal is not on this device");
      return local;
    }
    try {
      return await drafts.cache(await target.read(slug));
    } catch (error) {
      if ([401, 403].includes(error.status) || !local) throw error;
      notify(error);
      return local;
    }
  }
  // Pages sent from this journal to another one. The target's local copy is
  // synced first, so the remote write never collides with unsynced edits here.
  // "Device only" has no remote journal list, so it has no page transfer yet.
  const pageTransfer = () =>
    !target.remote ? null : JournalSurface.vaultPages({
      remote: target,
      source: () => active?.slug,
      async beforeSend(target) {
        if (!(await flush())) throw new Error("Could not save this journal first. Try again");
        await syncJournals();
        const record = await drafts.read(target);
        if (record?.dirty || record?.conflict || record?.pendingCreate)
          throw new Error("That journal has changes on this device that are not synced yet. Open it, let it sync, then try again.");
      },
      async afterSend(result) {
        if (await drafts.read(result.slug)) await drafts.cache(result.node);
      },
      async afterCreate(result) {
        await drafts.cache(result.node);
        await refresh();
      }
    });
  async function openEntry(slug, kind) {
    if (!(await flush())) return;
    const request = ++loadRequest;
    if (!slug) {
      if (kind === "day") await createDay(today());
      else await shelf();
      return;
    }
    const record = await getJournal(slug);
    if (request !== loadRequest) return;
    kind = kindOf(record);
    const text = KIND_TEXT[kind];
    const siblings = ofKind(kind);
    if (!siblings.some((n) => n.slug === slug)) siblings.unshift(record);
    entry?.destroy();
    entry = null;
    active = record;
    version = 0;
    savedVersion = 0;
    const label = (n) => (kind === "day" ? n.frontmatter?.date || n.slug.split("/").pop() : titleOf(n));
    // A day journal has no title block: its date picker names the day and
    // switches between days. Notebooks and task journals keep their title.
    const isDay = kind === "day";
    const entryPicker = isDay ? "" : `<select class="lr-mobile-date" aria-label="${esc(text.book)}">${siblings.map((n) => `<option value="${esc(n.slug)}" ${n.slug === slug ? "selected" : ""}>${esc(label(n))}</option>`).join("")}</select>`;
    const titleBlock = isDay ? "" : `<div><div class="lr-eyebrow">${esc(text.eyebrow)}</div><h2 data-entry-title>${esc(headingOf(record))}</h2><div class="lr-caption" data-status></div></div>`;
    root.innerHTML = `<nav class="lr-breadcrumb"><button data-library>Library</button><span>/ ${esc(kind === "notebook" ? titleOf(record) : text.book)}</span></nav><div data-conflict></div><div class="lr-workspace"><aside class="lr-outline"><h2>${esc(text.book)}</h2><p class="lr-sub">${esc(text.note)}</p>${kind === "day" ? '<button class="lr-button" data-today>Open today</button>' : kind === "notebook" ? '<button class="lr-button" data-new-notebook>+ Notebook</button>' : ""}<div class="lr-month">${esc(text.list)}</div>${siblings.map((n) => `<button class="lr-entry" data-entry="${esc(n.slug)}" aria-current="${n.slug === slug}">${esc(label(n))}${n.dirty && target.remote ? "<span>Local changes waiting</span>" : ""}</button>`).join("")}</aside><section class="lr-editor">${entryPicker}<div class="lr-editor-head">${titleBlock}${kind === "day" ? '<div class="lr-daynav" data-daynav role="group" aria-label="Go to a day"><button class="lr-button lr-today-mobile" data-new-day>Today</button></div>' : ""}</div><div data-cover class="memory-story-cover"></div><div class="lr-tools" role="toolbar" aria-label="Writing tools"><span data-format class="lr-format"></span>${target.attach ? `<span class="lr-tool-sep" aria-hidden="true"></span><button type="button" data-attach>${target.attach === "device" ? "Add photo" : "Attach"}</button>` : ""}</div><div data-text class="memory-inline-story"></div><div class="lr-editor-foot"><button class="lr-button primary" data-save>Save</button>${kind === "notebook" ? '<button class="lr-button" data-rename>Rename</button>' : ""}<button class="lr-button" data-export-entry>Export</button>${isDay ? '<span class="lr-caption lr-foot-status" data-status></span>' : ""}<button class="lr-button danger" data-delete-entry>Delete</button></div><input data-file type="file" hidden></section></div>`;
    const upload = async (file) => {
      if (attaching) throw new Error("Wait for the current attachment");
      attaching = true;
      try {
        if (target.attach === "device") {
          // The full file stays on this device. Sync sends a reduced copy.
          const saved = await media.add(file);
          scheduleSync(300);
          return { ref: "media:sha256:" + saved.hash };
        }
        const form = new FormData();
        form.append("file", file, file.name);
        form.append("slug", slug);
        return await api("/api/vault/attach", { method: "POST", body: form });
      } finally {
        attaching = false;
      }
    };
    entry = JournalSurface.mount({
      cover: root.querySelector("[data-cover]"),
      text: root.querySelector("[data-text]"),
      format: root.querySelector("[data-format]"),
      body: record.body,
      label: kind === "notebook" ? "Notebook text" : kind === "task" ? "Task journal text" : "Journal text",
      placeholder: kind === "notebook" ? "Write in this notebook…" : "Write your journal entry…",
      onChange: changed,
      upload: target.attach ? upload : undefined,
      onUploadError: notify,
      // Minimizing the full-screen sketchbook saves locally now, not after the debounce.
      onSketchMinimize: () => { flush(); },
      pageTransfer: pageTransfer()
    });
    if (kind === "day") {
      const dateControl = document.createElement("input");
      dateControl.type = "date";
      dateControl.className = "lr-date-input";
      dateControl.setAttribute("aria-label", "Journal day");
      dateControl.title = "Pick a day to open its journal";
      dateControl.value = record.frontmatter?.date || today();
      dateControl.onchange = () => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateControl.value)) createDay(dateControl.value).catch(notify);
      };
      root.querySelector("[data-daynav]").prepend(dateControl);
      // The day's sketchbook button sits in the same row as its date picker.
      const sketchbook = root.querySelector(".lr-editor > .journal-notebook");
      if (sketchbook) root.querySelector("[data-daynav]").append(sketchbook);
    }
    root.querySelector("[data-library]").onclick = () => shelf().catch(notify);
    root
      .querySelectorAll("[data-entry]")
      .forEach((b) => (b.onclick = () => openEntry(b.dataset.entry, kind).catch(notify)));
    const picker = root.querySelector(".lr-mobile-date");
    if (picker) picker.onchange = (e) => openEntry(e.target.value, kind).catch(notify);
    for (const selector of ["[data-today]", "[data-new-day]"])
      if (root.querySelector(selector)) root.querySelector(selector).onclick = () => createDay(today()).catch(notify);
    if (root.querySelector("[data-new-notebook]"))
      root.querySelector("[data-new-notebook]").onclick = () => document.getElementById("library-dialog").showModal();
    if (root.querySelector("[data-rename]")) root.querySelector("[data-rename]").onclick = () => renameNotebook(slug);
    root.querySelector("[data-save]").onclick = async () => {
      if (await flush()) await syncJournals();
    };
    root.querySelector("[data-export-entry]").onclick = async () => {
      if (await flush())
        download(entry.readCommitted(), (kind === "day" ? record.frontmatter?.date : slugWord(titleOf(record))) + ".md", "text/markdown");
    };
    root.querySelector("[data-delete-entry]").onclick = () => deleteEntry(slug).catch(notify);
    if (root.querySelector("[data-attach]"))
      root.querySelector("[data-attach]").onclick = () => root.querySelector("[data-file]").click();
    if (target.attach === "device") root.querySelector("[data-file]").accept = "image/*";
    root.querySelector("[data-file]").onchange = (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (file) entry.attach?.(file);
    };
    localLabel = record.dirty ? "Saved locally" : "Local copy ready";
    remoteLabel = record.conflict ? "Conflict: local draft kept" : idleLabel(record.dirty);
    status();
    renderConflict();
    if (kind === "day")
      DCC.CompletionMemories.loadDayPhotos(record.frontmatter?.date)
        .then((photos) => {
          if (request === loadRequest) entry?.setPhotos(photos);
        })
        .catch(() => {});
    const u = new URL(location.href);
    u.search = "";
    u.searchParams.set("journal", slug);
    history.replaceState({}, "", u);
    scheduleSync();
  }
  // One journal: confirm, then delete the target's note and this device's copy.
  async function deleteEntry(slug) {
    const record = entries.find((n) => n.slug === slug) || active;
    if (!record) return;
    const kind = kindOf(record);
    const name = kind === "day" ? `the journal entry for ${headingOf(record)}` : `“${titleOf(record)}”`;
    const dialog = document.getElementById("library-delete-dialog");
    const confirm = dialog.querySelector("[data-confirm]");
    dialog.querySelector("h2").textContent = kind === "notebook" ? "Delete notebook?" : "Delete journal entry?";
    dialog.querySelector("[data-message]").textContent =
      `Delete ${name}? Its writing and drawings are removed from this device` +
      (target.id === "vault"
        ? " and from your vault. Photos and attachments stay in the vault."
        : target.remote ? ` and from ${target.noun}.` : ". If you turn sync on again, an older synced copy is removed too.") +
      " This cannot be undone.";
    dialog.querySelector("[data-error]").textContent = "";
    confirm.disabled = false;
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    confirm.onclick = async () => {
      confirm.disabled = true;
      try {
        if (isBusy()) throw new Error("Finish the current drawing or upload first");
        if (target.remote && !navigator.onLine) throw new Error("You're offline. Connect to delete this everywhere.");
        // Settle pending local saves and any in-flight sync first, so neither can
        // write the entry back after it is deleted.
        if (!(await flush())) throw new Error("Could not settle local changes. Try again");
        clearTimeout(syncTimer);
        while (syncing) await syncing.catch(() => {});
        if (target.remote) {
          await target.remove(slug);
          if (target.id === "github") await rememberCloudDelete(slug);
        } else {
          const stored = await drafts.read(slug);
          if (stored?.hash) await rememberDelete(slug, stored.hash);
        }
        await drafts.remove(slug);
        const wasOpen = active?.slug === slug;
        if (wasOpen) closeEntry();
        dialog.close();
        DCC.toast(`Deleted ${name}`);
        await refresh();
        const next = kind === "notebook" ? null : ofKind(kind)[0]?.slug;
        if (wasOpen && next) await openEntry(next, kind);
        else await shelf();
        scheduleSync();
      } catch (error) {
        dialog.querySelector("[data-error]").textContent = error.message || "Could not delete this";
        confirm.disabled = false;
      }
    };
    dialog.showModal();
  }
  async function createDay(date) {
    if (!(await flush())) return;
    const slug = `journal/${date.slice(0, 4)}/${date}`;
    let record = await drafts.read(slug);
    if (!record) {
      if (navigator.onLine && target.remote) {
        const daily = await target.createDay(date);
        record = await drafts.cache(daily.node);
      } else
        record = await drafts.put({
          slug,
          frontmatter: { type: "journal", title: date, date },
          body: "",
          hash: null,
          pendingCreate: true,
          dirty: true,
          revision: 1,
          updated: Date.now()
        });
    }
    await refresh();
    await openEntry(record.slug, "day");
  }
  // A notebook made offline picks its own address and is created on next sync.
  async function createNotebook(title) {
    if (!(await flush())) return;
    let record;
    if (navigator.onLine && target.remote) {
      const made = await target.createNotebook({ title });
      record = await drafts.cache(made.node);
    } else {
      const slug = `journal/${today().slice(0, 4)}/notebooks/${slugWord(title)}-${randomTail()}`;
      record = await drafts.put({
        slug,
        frontmatter: { type: "journal", journal_kind: "notebook", title, created: today() },
        body: "",
        hash: null,
        pendingCreate: true,
        dirty: true,
        revision: 1,
        updated: Date.now()
      });
      scheduleSync(500);
    }
    await refresh();
    await openEntry(record.slug, "notebook");
  }
  function renderConflict() {
    const host = root.querySelector("[data-conflict]");
    if (!host) return;
    host.replaceChildren();
    if (!active?.conflict) {
      if (active?.localConflicts?.length) {
        const notice = document.createElement("div");
        notice.className = "lr-notice";
        notice.textContent = "Earlier copies are kept on this device.";
        active.localConflicts.forEach((copy, index) => {
          const button = document.createElement("button");
          button.className = "lr-button";
          button.textContent = `Download earlier copy ${index + 1}`;
          button.onclick = () => download(copy.body, `journal-copy-${index + 1}.md`, "text/markdown");
          notice.append(button);
        });
        host.append(notice);
      }
      return;
    }
    host.innerHTML =
      `<div class="lr-notice" data-kind="conflict"><span>Your local draft is safe. ${esc(place())} has a different version.</span><button class="lr-button" data-export-conflict>Download local draft</button><button class="lr-button" data-vault-copy>Read ${esc(target.remote ? target.noun : "other")} version</button></div>`;
    host.querySelector("[data-export-conflict]").onclick = async () => {
      await flush();
      download(entry.readCommitted(), "journal-local-draft.md", "text/markdown");
    };
    for (const [index, copy] of (active.localConflicts || []).entries()) {
      const button = document.createElement("button");
      button.className = "lr-button";
      button.textContent = `Download other local copy ${index + 1}`;
      button.onclick = () => download(copy.body, `journal-local-copy-${index + 1}.md`, "text/markdown");
      host.querySelector(".lr-notice").append(button);
    }
    host.querySelector("[data-vault-copy]").onclick = async () => {
      try {
        if (!(await flush())) return;
        const slug = active.slug,
          revision = active.revision;
        if (!target.remote) throw new Error("Set up sync in Storage to read the other version");
        const remote = await target.read(active.slug);
        const dialog = document.createElement("dialog");
        dialog.className = "lr-dialog";
        const title = document.createElement("h2");
        title.textContent = `${capital(target.noun)} version`;
        const pre = document.createElement("pre");
        pre.className = "lr-remote-copy";
        pre.textContent = remote.body;
        const close = document.createElement("button");
        close.className = "lr-button";
        close.textContent = "Close";
        close.onclick = () => {
          dialog.close();
          dialog.remove();
        };
        const useLocal = document.createElement("button");
        useLocal.className = "lr-button primary";
        useLocal.textContent = "Use local draft; keep a copy of this version";
        useLocal.onclick = async () => {
          try {
            if (active?.slug !== slug || !(await flush()) || active.revision !== revision)
              throw new Error("The draft changed. Close this dialog and review again");
            const resolved = await drafts.resolve(slug, revision, remote);
            if (!resolved) throw new Error("A newer local edit needs review");
            active = resolved;
            dialog.close();
            dialog.remove();
            renderConflict();
            await syncJournals();
          } catch (error) {
            notify(error);
          }
        };
        dialog.append(title, pre, useLocal, close);
        document.body.append(dialog);
        dialog.showModal();
      } catch (error) {
        notify(error);
      }
    };
  }
  // ── Storage: where journals are kept, the sync target, and the export. ──────
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  // "Device only" has no second copy, so the shelf says so. After 7 days the
  // message is stronger.
  function paintDeviceNote() {
    const host = root.querySelector("[data-device-note]");
    if (!host) return;
    host.replaceChildren();
    if (target.id !== "device") return;
    const late = deviceOnlySince && Date.now() - deviceOnlySince > Targets.NUDGE_AFTER_MS;
    const notice = make("div", "lr-notice");
    if (late) notice.dataset.kind = "conflict";
    const setUp = make("button", "lr-button", "Set up sync");
    setUp.onclick = () => openStorage().catch(notify);
    const exportCopy = make("button", "lr-button", "Export a copy");
    exportCopy.onclick = () => exportAll().catch(notify);
    notice.append(make("span", "", late ? copy.nudge : copy.banner), setUp, exportCopy);
    host.append(notice);
  }
  // Every journal on this device, as one .zip of Markdown files.
  async function exportAll() {
    if (!(await flush())) throw new Error("Could not save the open journal first. Try again");
    let complete = true;
    if (target.remote && navigator.onLine && !blocked) await pullAll().catch(() => (complete = false));
    else if (target.remote) complete = false;
    const records = (await drafts.list()).filter((r) => JournalSurface.isJournalSlug(r.slug));
    if (!records.length) throw new Error("There are no journals on this device to export");
    const photos = media && target.id !== "vault" ? await media.exportFiles() : [];
    download(await JournalExport.zipBlob([...JournalExport.libraryFiles(records), ...photos]), `dcc-journals-${today()}.zip`, "application/zip");
    const count = `${records.length} ${records.length === 1 ? "journal" : "journals"}` +
      (photos.length ? ` and ${photos.length} ${photos.length === 1 ? "photo" : "photos"}` : "");
    return complete ? `Exported ${count}` : `Exported the ${count} on this device. Connect to export the others`;
  }
  // `link` is the checked GitHub connection, for next === "github" only.
  async function chooseTarget(next, link, progress) {
    if (target.id === "vault" || (next === target.id && !link)) return;
    if (!Targets.DEFS[next] || next === "vault") throw new Error("Choose a sync target from the list");
    if (next === "github" && !link) throw new Error("Connect GitHub first");
    if (!navigator.onLine) throw new Error("Connect to the internet to change where your journals sync");
    if (!(await flush())) throw new Error("Could not save the open journal first. Try again");
    if (target.remote) {
      // The old target stops after this. First send local changes, then bring
      // each of its journals onto this device. Its copies are not deleted.
      await syncJournals();
      try {
        await pullAll();
      } catch (error) {
        // GitHub does not accept the token or cannot find the repository (an
        // expired token, a new name). The journals on this device are kept, and
        // the person can connect again or choose a different target.
        if (!(target.id === "github" && [401, 403, 404].includes(error.status))) throw error;
      }
    }
    await checkAccount();
    if (next === "github") {
      // The repository gets each journal before this device starts to use it.
      // If this fails, nothing changes.
      githubIndex = {};
      await carryTo(Targets.create("github", { github: { ...githubOptions(link), index: {}, onIndex: undefined } }), progress);
    } else if (next === "cloud") {
      await catchUpCloud(progress, false);
    }
    cloudSettings = await Targets.saveSettings(api, next);
    if (next === "cloud") await drafts.setMeta("cloudBehind", false);
    else if (next === "github" && !(await drafts.getMeta("cloudBehind"))) {
      // Remember the versions that DCC Cloud has now. DCC Cloud does not get
      // the changes that go to GitHub after this.
      await drafts.setMeta("cloudBase", await cloudVersions());
      await drafts.setMeta("cloudBehind", true);
    }
    // The token is removed from this device when GitHub is not the target.
    githubLink = next === "github" ? { token: link.token, repo: link.repo, branch: link.branch } : null;
    await drafts.setMeta("github", githubLink);
    if (!githubLink) await drafts.setMeta("githubIndex", (githubIndex = {}));
    mediaFullUntil = 0;
    targetVerified = true;
    await drafts.setMeta("syncTarget", next);
    await setTarget(next);
    blocked = false;
    retry = 0;
    remoteLabel = idleLabel((await drafts.list()).some((r) => r.dirty));
    await refresh();
    if (!active) await shelf();
    else status();
    scheduleSync(300);
  }
  async function openStorage() {
    document.getElementById("library-storage-dialog")?.remove();
    const dialog = make("dialog", "lr-dialog lr-storage");
    dialog.id = "library-storage-dialog";
    dialog.setAttribute("aria-labelledby", "library-storage-title");
    const title = make("h2", "", copy.panelTitle);
    title.id = "library-storage-title";
    const message = make("p", "lr-storage-message");
    message.setAttribute("role", "status");
    const say = (text) => { message.textContent = text; };
    const facts = make("dl", "lr-storage-facts");
    const fact = (label, value) => {
      const row = make("div");
      row.append(make("dt", "", label), make("dd", "", value));
      facts.append(row);
      return row.lastChild;
    };
    const records = (await drafts.list()).filter((r) => JournalSurface.isJournalSlug(r.slug));
    const waiting = records.filter((r) => r.dirty).length;
    fact("On this device", `${records.length} ${records.length === 1 ? "journal" : "journals"}`);
    fact("Second copy", target.remote
      ? `${target.name}${waiting ? `. ${waiting} waiting to sync` : ". All synced"}`
      : "None. Journals are on this device only");
    if (media && target.id !== "vault") {
      const mine = media.stats();
      const photoFact = fact("Photos", !mine.count ? "None on this device"
        : `${mine.count} full ${mine.count === 1 ? "file" : "files"} on this device (${Targets.megabytes(mine.bytes)})` +
          (target.id === "cloud" && mine.waiting ? `. ${mine.waiting} waiting to sync` : "") +
          (target.id === "cloud" && mine.refused ? `. DCC Cloud did not accept ${mine.refused}. They stay on this device` : ""));
      // DCC Cloud knows which devices hold each full file.
      if (target.id === "cloud" && navigator.onLine)
        api("/api/journal-vault/media").then((cloud) => {
          const one = cloud.media.filter((m) => m.holders.length === 1);
          const away = cloud.media.filter((m) => !media.has(m.hash)).length;
          const lines = [];
          if (one.length) lines.push(JournalMedia.safetyLine(one.length, one.every((m) => media.has(m.hash))));
          if (away) lines.push(`${away} ${away === 1 ? "photo shows" : "photos show"} as a reduced copy here. The full file is on a different device`);
          if (lines.length) photoFact.append(make("small", "lr-storage-usage", lines.join(". ")));
          const awayFiles = cloud.media.filter((m) => !media.has(m.hash) && m.holders.length);
          // The relay takes 100 files in one request, of 25 MB or less each.
          const missing = awayFiles.filter((m) => m.bytes <= JournalMedia.RELAY_FILE_MAX_BYTES).slice(0, 100).map((m) => m.hash);
          const large = awayFiles.filter((m) => m.bytes > JournalMedia.RELAY_FILE_MAX_BYTES).length;
          if (large)
            photoFact.append(make("small", "lr-storage-usage",
              `${large} ${large === 1 ? "photo is" : "photos are"} larger than 25 MB. Use Export all on the device that has ${large === 1 ? "it" : "them"}`));
          if (missing.length) {
            // The offer to add a holder: this device asks for the full files.
            const get = make("button", "lr-button", missing.length === 1 ? "Get the full file on this device" : `Get the ${missing.length} full files on this device`);
            get.type = "button";
            get.onclick = async () => {
              get.disabled = true;
              try {
                const out = await media.want(missing);
                say(out.requested
                  ? `Asked for ${out.requested} full ${out.requested === 1 ? "file" : "files"}. Open the Library on the device that has them. They come here after that`
                  : "These files are asked for. Open the Library on the device that has them");
                relayTick();
              } catch (error) {
                get.disabled = false;
                say(error.message || "Could not ask for the files");
              }
            };
            photoFact.append(get);
          }
        }).catch(() => {});
      else if (target.id !== "cloud" && mine.count)
        photoFact.append(make("small", "lr-storage-usage", "These photos are on this device only. Export all to make a backup"));
    }
    // The browser can clear site data when the device is low on space, unless
    // the user turns on persistent storage.
    const protect = fact("Browser protection", "Checking");
    const paintProtection = async () => {
      const on = await navigator.storage?.persisted?.().catch(() => null);
      protect.replaceChildren(document.createTextNode(
        on === true ? "On. The browser keeps these journals" : on === false ? "Off. The browser can clear these journals if the device is low on space" : "Not available in this browser"));
      if (on === false) {
        const turnOn = make("button", "lr-button", "Turn on");
        turnOn.type = "button";
        turnOn.onclick = async () => {
          const granted = await navigator.storage.persist().catch(() => false);
          if (!granted) say("The browser did not turn on protection. Install DCC to the home screen, then try again.");
          paintProtection();
        };
        protect.append(" ", turnOn);
      }
    };
    paintProtection();
    const chooser = make("fieldset", "lr-storage-targets");
    chooser.append(make("legend", "", "Sync target"));
    const option = (id, { disabled = false, name, about } = {}) => {
      const def = Targets.DEFS[id] || { name, about };
      const label = make("label", "lr-storage-option");
      const input = make("input");
      input.type = "radio";
      input.name = "sync-target";
      input.value = id;
      input.checked = target.id === id;
      input.disabled = disabled;
      const words = make("span");
      words.append(make("strong", "", def.name), make("small", "", def.about));
      label.append(input, words);
      chooser.append(label);
      return { input, words };
    };
    let githubForm = null;
    if (target.id === "vault") option("vault", { disabled: true });
    else {
      const cloudOption = option("cloud");
      option("device");
      const githubOption = option("github");
      let showGitHubForm = () => {};
      if (githubLink) {
        githubOption.words.append(make("small", "lr-storage-usage", `Connected to ${githubLink.repo}`));
        // A token ends after some time, and a repository can get a new name.
        const again = make("button", "lr-button", "Change the repository or the token");
        again.type = "button";
        again.onclick = (event) => { event.preventDefault(); showGitHubForm(); };
        githubOption.words.append(again);
      }
      const finish = (text) => { dialog.close(); dialog.remove(); DCC.toast(text); };
      // The form to connect a repository. The token goes to GitHub only.
      githubForm = make("form", "lr-github-form");
      githubForm.hidden = true;
      const field = (labelText, input) => {
        const label = make("label", "lr-github-field");
        label.append(make("span", "", labelText), input);
        return label;
      };
      const repoInput = make("input");
      Object.assign(repoInput, { type: "text", name: "repo", placeholder: "owner/name", required: true, autocomplete: "off", spellcheck: false, value: githubLink?.repo || "" });
      repoInput.autocapitalize = "off";
      const tokenInput = make("input");
      Object.assign(tokenInput, { type: "password", name: "token", placeholder: "github_pat_...", required: true, autocomplete: "off" });
      const help = make("p", "lr-sub");
      const tokenLink = make("a", "", "Make a token on GitHub");
      Object.assign(tokenLink, { href: "https://github.com/settings/personal-access-tokens/new", target: "_blank", rel: "noopener noreferrer" });
      help.append("1. Make a private repository. 2. ", tokenLink,
        ": a fine-grained token, for that repository only, with Contents: Read and write. 3. Paste it here. The token stays on this device. DCC does not get it. Connect each device one time.");
      const connect = make("button", "lr-button primary", "Connect GitHub");
      connect.type = "submit";
      const cancel = make("button", "lr-button", "Cancel");
      cancel.type = "button";
      const buttons = make("div", "lr-actions");
      buttons.append(connect, cancel);
      githubForm.append(help, field("Repository", repoInput), field("Token", tokenInput), buttons);
      const closeForm = () => {
        githubForm.hidden = true;
        tokenInput.value = "";
        chooser.disabled = false;
        chooser.querySelectorAll("input").forEach((input) => (input.checked = input.value === target.id));
      };
      cancel.onclick = closeForm;
      showGitHubForm = () => {
        // The target changes only after the form checks the repository.
        chooser.disabled = true;
        githubForm.hidden = false;
        say("");
        repoInput.focus();
      };
      githubForm.onsubmit = async (event) => {
        event.preventDefault();
        connect.disabled = cancel.disabled = true;
        say("Checking the repository");
        try {
          const link = await JournalGitHub.check({ token: tokenInput.value, repo: repoInput.value });
          tokenInput.value = "";
          await chooseTarget("github", link, (done, total) => say(`Copying journals to GitHub: ${done} of ${total}`));
          finish(`Journals now sync to ${link.repo} on GitHub`);
        } catch (error) {
          connect.disabled = cancel.disabled = false;
          say(error.status === 409 ? "The repository changed during the copy. Try again" : error.message || "Could not connect GitHub");
        }
      };
      const usage = make("small", "lr-storage-usage");
      cloudOption.words.append(usage);
      const paintUsage = () => {
        if (!cloudSettings?.usage) return;
        usage.textContent = `${Targets.megabytes(cloudSettings.usage.bytes)} of ${Math.round(cloudSettings.usage.quota / 1048576)} MB used` +
          (cloudSettings.mediaUsage ? `. Photos: ${Targets.megabytes(cloudSettings.mediaUsage.bytes)} of ${Math.round(cloudSettings.mediaUsage.quota / 1048576)} MB` : "");
      };
      paintUsage();
      if (navigator.onLine) Targets.readSettings(api).then((fresh) => { cloudSettings = fresh; paintUsage(); }).catch(() => {});
      chooser.onchange = async (event) => {
        const next = event.target.value;
        if (next === "github") return showGitHubForm();
        chooser.disabled = true;
        say(next === "device" ? "Copying every journal to this device" : `Connecting ${Targets.DEFS[next].name}`);
        try {
          const from = target;
          await chooseTarget(next, undefined, (done, total) => say(`Copying journals to ${Targets.DEFS[next].name}: ${done} of ${total}`));
          finish(next === "device" ? `Journals now stay on this device only. The ${from.noun} copies are kept but do not update` : `Journals now sync to ${target.name}`);
        } catch (error) {
          chooser.disabled = false;
          chooser.querySelectorAll("input").forEach((input) => (input.checked = input.value === target.id));
          say(error.message || "Could not change the sync target");
        }
      };
    }
    const actions = make("div", "lr-actions");
    const exportButton = make("button", "lr-button", "Export all (.zip)");
    exportButton.type = "button";
    exportButton.onclick = async () => {
      exportButton.disabled = true;
      try { say(await exportAll()); }
      catch (error) { say(error.message); }
      exportButton.disabled = false;
    };
    const close = make("button", "lr-button primary", "Close");
    close.type = "button";
    close.onclick = () => { dialog.close(); dialog.remove(); };
    actions.append(exportButton, close);
    dialog.append(title, facts, chooser, ...(githubForm ? [githubForm] : []), message, actions);
    document.body.append(dialog);
    dialog.showModal();
  }
  let warmTimer;
  async function warmJournals() {
    clearTimeout(warmTimer);
    if (blocked || !navigator.onLine || !drafts || !target.remote) return;
    for (const note of entries) {
      if (isBusy()) {
        warmTimer = setTimeout(warmJournals, 4000);
        return;
      }
      try {
        const cached = await drafts.read(note.slug);
        if (!cached || (!cached.dirty && note.hash && cached.hash !== note.hash))
          await drafts.cache(await target.read(note.slug));
      } catch {
        return;
      }
    }
  }
  // Retired Mycelium Ink: move this device's notebooks into the Library, and
  // count the ones that are only in the vault. Both are one-time steps.
  async function convertOldInk() {
    if (!navigator.onLine || blocked || !window.InkMigration || !target.oldInk) return;
    try {
      const results = await InkMigration.run({
        owner,
        normalizePaper: InkStrokes.normalizePaper,
        create: (payload) => api("/api/vault/journal", json("POST", { kind: "notebook", ...payload }))
      });
      const made = results.filter((r) => r.created).length, failed = results.filter((r) => r.error).length;
      if (made || failed) {
        DCC.toast(`Moved ${made} Ink ${made === 1 ? "notebook" : "notebooks"} into the Library${failed ? `. ${failed} could not move; they are still on this device` : ""}`);
        await refresh();
        if (!active) paintShelf();
      }
      const dry = await api("/api/vault/journal-ink-convert", json("POST", { dryRun: true }));
      vaultOnlyInk = dry.converted.length;
      if (!active) paintConvert();
    } catch (error) {
      notify(error);
    }
  }
  async function boot() {
    try {
      const key = "dcc-library-owner";
      let me = null;
      try {
        me = await api("/api/me");
        owner = String(me.workspaceId || (me.userId ? `user-${me.userId}` : ""));
        if (!owner) throw Object.assign(new Error("Account identity unavailable"), { status: 502 });
        localStorage.setItem(key, owner);
      } catch (error) {
        if (error.status) throw error;
        owner = localStorage.getItem(key) || localStorage.getItem("mycelium-ink-owner");
        if (!owner) throw error;
      }
      drafts = JournalDrafts.create(owner);
      await drafts.list();
      await drafts.deviceId();
      tombstones = ((await drafts.getMeta("tombstones")) || []).filter((t) => t && t.slug);
      const savedLink = await drafts.getMeta("github");
      githubLink = savedLink && JournalGitHub.cleanToken(savedLink.token) && JournalGitHub.parseRepo(savedLink.repo)
        ? { token: savedLink.token, repo: savedLink.repo, branch: String(savedLink.branch || "main") } : null;
      githubIndex = (githubLink && (await drafts.getMeta("githubIndex"))) || {};
      media = JournalMedia.create(owner, {
        request: api,
        device: async () => ({ id: await drafts.deviceId(), label: (await drafts.getMeta("deviceLabel")) || JournalMedia.deviceLabel(navigator.userAgent) })
      });
      await resolveTarget(me);
      await refresh();
      relayTick();
      localLabel = "Local Library ready";
      remoteLabel = !target.remote ? copy.deviceOnly : navigator.onLine ? copy.connected(target.noun) : "Offline";
      const params = new URL(location.href).searchParams;
      const requested = params.get("journal"), day = params.get("day");
      if (requested && JournalSurface.isJournalSlug(requested)) await openEntry(requested);
      // The Tasks page opens a day journal here for accounts without the vault.
      else if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(day + "T12:00:00Z").toISOString().slice(0, 10) === day) {
        await createDay(day);
        // The Tasks page Sketchbook button lands here when offline.
        if (params.get("sketch") === "1") entry?.openSketchbook?.();
      }
      else await shelf();
      const dialog = document.getElementById("library-dialog");
      dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
      dialog.querySelector("form").onsubmit = async (event) => {
        event.preventDefault();
        try {
          const title = dialog.querySelector("input").value.replace(/\s+/g, " ").trim().slice(0, 120);
          if (!title) return;
          dialog.close();
          dialog.querySelector("input").value = "";
          await createNotebook(title);
        } catch (error) {
          notify(error);
        }
      };
      scheduleSync(1000);
      // Warm only this account's journal sources, while no pen owns input.
      warmTimer = setTimeout(warmJournals, 8000);
      setTimeout(convertOldInk, 2000);
      if ("serviceWorker" in navigator) {
        // The retired Ink worker shared this scope. Remove it on every device.
        for (const old of await navigator.serviceWorker.getRegistrations().catch(() => []))
          if (old.active?.scriptURL?.endsWith("/ink-sw.js") || old.waiting?.scriptURL?.endsWith("/ink-sw.js")) await old.unregister();
        // The Library works without the offline shell. Some browsers refuse a
        // service worker (for example, in a private window).
        const registration = await navigator.serviceWorker.register("/library-sw.js").catch(() => null);
        const offer = () => {
          if (!registration?.waiting) return;
          const update = document.createElement("button");
          update.className = "lr-button lr-update";
          update.textContent = "App update ready. Reload when saved";
          update.onclick = async () => {
            if (isBusy() || !(await flush())) return;
            registration.waiting?.postMessage({ type: "ACTIVATE_LIBRARY_UPDATE" });
            navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
          };
          document.body.append(update);
        };
        offer();
        registration?.addEventListener("updatefound", () =>
          registration.installing?.addEventListener("statechange", offer)
        );
      }
      navigator.storage?.persist?.().catch(() => {});
    } catch (error) {
      root.innerHTML = `<div class="lr-empty"><h1>Library could not open</h1><p>${esc(error.message)}</p><a class="lr-button" href="/">Return to DCC</a></div>`;
    }
  }
  window.addEventListener("online", () => {
    blocked = false;
    retry = 0;
    scheduleSync(500);
    warmTimer = setTimeout(warmJournals, 5000);
  });
  setInterval(() => {
    if (document.visibilityState === "visible") relayTick();
  }, 60000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
    else scheduleSync(1000);
  });
  window.addEventListener("pagehide", () => flush());
  window.addEventListener("beforeunload", (event) => {
    if ((active && version !== savedVersion) || localFailure || attaching) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  document.addEventListener("DOMContentLoaded", boot);
})();
