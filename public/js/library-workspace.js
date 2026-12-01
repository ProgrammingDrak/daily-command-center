/* global JournalDrafts, JournalSurface, InkMigration, InkStrokes */
// Library: every journal on one shelf, all opened in the same journal workspace.
//
// Books on the shelf:
//   Journals        every day journal (journal/YYYY/YYYY-MM-DD)
//   Task journals   every task journal (journal/YYYY/tasks/<block id>)
//   each notebook   one Library notebook (journal/YYYY/notebooks/<slug>)
// All of them are `type: journal` vault notes, edited by JournalSurface, saved
// locally first (JournalDrafts) and then synced to the vault.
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
  let localLabel = "Opening local storage",
    remoteLabel = "Checking vault";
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
  const path = (slug) => "/api/vault/node/" + slug.split("/").map(encodeURIComponent).join("/");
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
    remoteLabel = active?.conflict ? "Conflict: local draft kept" : "Waiting to sync";
    status();
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(flush, 700);
    scheduleSync();
  }
  // A journal made on this device while offline is created in the vault first.
  async function createRemote(record) {
    if (kindOf(record) === "notebook") {
      const made = await api(
        "/api/vault/journal",
        json("POST", { kind: "notebook", title: record.frontmatter.title, slug: record.slug })
      );
      if (!made.created && (made.node.body || "").trim())
        throw Object.assign(new Error("A notebook with this address exists in the vault. Your local draft is kept."), {
          status: 409
        });
      return made.node.hash;
    }
    const daily = await api("/api/vault/daily", json("POST", { date: record.frontmatter.date }));
    if (!daily.created && (daily.node.body || "").trim())
      throw Object.assign(new Error("A journal for this date exists in the vault. Your local draft is kept."), {
        status: 409
      });
    return daily.node.hash;
  }
  async function syncJournals() {
    if (blocked || !drafts || syncing) return syncing;
    if (isBusy()) {
      scheduleSync(4000);
      return;
    }
    if (!navigator.onLine) {
      remoteLabel = "Offline. Changes stay on this device";
      status();
      scheduleSync(30000);
      return;
    }
    syncing = (async () => {
      for (let record of (await drafts.list()).filter((r) => r.dirty && !r.conflict)) {
        if (isBusy()) {
          scheduleSync(4000);
          break;
        }
        try {
          remoteLabel = "Syncing to vault";
          status();
          // Verify the account again before a write, including after offline resume.
          const me = await api("/api/me");
          const currentOwner = String(me.workspaceId || (me.userId ? `user-${me.userId}` : ""));
          if (currentOwner !== owner) {
            blocked = true;
            throw new Error("Account changed. Reopen Library before syncing");
          }
          if (record.pendingCreate) record = await drafts.setBase(record.slug, await createRemote(record));
          if (!record.hash) throw new Error("Journal has no verified vault version. Local copy kept");
          const result = await api(
            path(record.slug),
            json("PUT", {
              frontmatter: record.frontmatter,
              body: record.body,
              expectedHash: record.hash,
              message: `journal ${record.slug}`
            })
          );
          const saved = await drafts.acknowledge(record.slug, record.revision, result.hash);
          if (active?.slug === saved?.slug) active = { ...saved };
          remoteLabel = saved?.dirty ? "Newer changes waiting to sync" : "Synced to vault";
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
          scheduleSync([30000, 120000, 600000, 1800000][Math.min(retry++, 3)]);
          break;
        }
      }
      const remaining = (await drafts.list()).filter((r) => r.dirty);
      if (!remaining.length && !blocked) {
        remoteLabel = "Synced to vault";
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
    if (navigator.onLine && !blocked) {
      try {
        const nodes = await api("/api/vault/nodes?type=journal");
        if (!Array.isArray(nodes)) throw new Error("Journal list unavailable");
        // An entry deleted on another device: drop this device's clean cached copy.
        // Records with unsynced edits or conflicts stay, so no local writing is lost.
        const remote = new Set(nodes.map((node) => node.slug));
        const gone = records.filter((r) => !remote.has(r.slug) && !r.dirty && !r.conflict && !r.pendingCreate);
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
      <div data-shelf></div><div data-convert></div><div class="lr-actions lr-export-actions"><button class="lr-button" data-sync>Sync now</button><span class="lr-sub" data-status></span></div>`;
    root.querySelector("[data-create]").onclick = () => document.getElementById("library-dialog").showModal();
    root.querySelector("[data-sync]").onclick = () => {
      blocked = false;
      syncJournals().catch(notify);
    };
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
        description: n.dirty ? "Local changes waiting" : "Notebook"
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
        const record = active?.slug === slug ? active : (await drafts.read(slug)) || (await drafts.cache(await api(path(slug))));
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
    if (local?.dirty || !navigator.onLine) {
      if (!local) throw new Error("Open this journal online once to keep an offline copy");
      return local;
    }
    try {
      return await drafts.cache(await api(path(slug)));
    } catch (error) {
      if ([401, 403].includes(error.status) || !local) throw error;
      notify(error);
      return local;
    }
  }
  // Pages sent from this journal to another one. The target's local copy is
  // synced first, so the vault write never collides with unsynced edits here.
  const pageTransfer = () =>
    JournalSurface.vaultPages({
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
    root.innerHTML = `<nav class="lr-breadcrumb"><button data-library>Library</button><span>/ ${esc(kind === "notebook" ? titleOf(record) : text.book)}</span></nav><div data-conflict></div><div class="lr-workspace"><aside class="lr-outline"><h2>${esc(text.book)}</h2><p class="lr-sub">${esc(text.note)}</p>${kind === "day" ? '<button class="lr-button" data-today>Open today</button>' : kind === "notebook" ? '<button class="lr-button" data-new-notebook>+ Notebook</button>' : ""}<div class="lr-month">${esc(text.list)}</div>${siblings.map((n) => `<button class="lr-entry" data-entry="${esc(n.slug)}" aria-current="${n.slug === slug}">${esc(label(n))}${n.dirty ? "<span>Local changes waiting</span>" : ""}</button>`).join("")}</aside><section class="lr-editor"><select class="lr-mobile-date" aria-label="${esc(text.book)}">${siblings.map((n) => `<option value="${esc(n.slug)}" ${n.slug === slug ? "selected" : ""}>${esc(label(n))}</option>`).join("")}</select><div class="lr-editor-head"><div><div class="lr-eyebrow">${esc(text.eyebrow)}</div><h2 data-entry-title>${esc(headingOf(record))}</h2><div class="lr-caption" data-status></div></div><div class="lr-actions"><button class="lr-button" data-save>Save</button><button class="lr-button" data-attach>Attach</button>${kind === "notebook" ? '<button class="lr-button" data-rename>Rename</button>' : ""}<button class="lr-button" data-export-entry>Export</button><button class="lr-button danger" data-delete-entry>Delete</button>${kind === "day" ? '<button class="lr-button lr-today-mobile" data-new-day>Today</button>' : ""}</div></div><div data-format class="lr-actions"></div><div data-cover class="memory-story-cover"></div><div data-text class="memory-inline-story"></div><input data-file type="file" hidden></section></div>`;
    const upload = async (file) => {
      if (attaching) throw new Error("Wait for the current attachment");
      attaching = true;
      try {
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
      onChange: changed,
      upload,
      onUploadError: notify,
      // Minimizing the full-screen sketchbook saves locally now, not after the debounce.
      onSketchMinimize: () => { flush(); },
      pageTransfer: pageTransfer()
    });
    if (kind === "day") {
      const dateControl = document.createElement("input");
      dateControl.type = "date";
      dateControl.className = "lr-date-input";
      dateControl.setAttribute("aria-label", "Open journal date");
      dateControl.value = record.frontmatter?.date || today();
      dateControl.onchange = () => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateControl.value)) createDay(dateControl.value).catch(notify);
      };
      root.querySelector("[data-format]").prepend(dateControl);
    }
    root.querySelector("[data-collapse]")?.click();
    root.querySelector("[data-library]").onclick = () => shelf().catch(notify);
    root
      .querySelectorAll("[data-entry]")
      .forEach((b) => (b.onclick = () => openEntry(b.dataset.entry, kind).catch(notify)));
    root.querySelector(".lr-mobile-date").onchange = (e) => openEntry(e.target.value, kind).catch(notify);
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
    root.querySelector("[data-attach]").onclick = () => root.querySelector("[data-file]").click();
    root.querySelector("[data-file]").onchange = (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (file) entry.attach?.(file);
    };
    localLabel = record.dirty ? "Saved locally" : "Local copy ready";
    remoteLabel = record.conflict ? "Conflict: local draft kept" : record.dirty ? "Waiting to sync" : "Synced to vault";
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
  // One journal: confirm, then delete the vault note and this device's copy.
  async function deleteEntry(slug) {
    const record = entries.find((n) => n.slug === slug) || active;
    if (!record) return;
    const kind = kindOf(record);
    const name = kind === "day" ? `the journal entry for ${headingOf(record)}` : `“${titleOf(record)}”`;
    const dialog = document.getElementById("library-delete-dialog");
    const confirm = dialog.querySelector("[data-confirm]");
    dialog.querySelector("h2").textContent = kind === "notebook" ? "Delete notebook?" : "Delete journal entry?";
    dialog.querySelector("[data-message]").textContent =
      `Delete ${name}? Its writing and drawings are removed from this device and from your vault. ` +
      "Photos and attachments stay in the vault. This cannot be undone.";
    dialog.querySelector("[data-error]").textContent = "";
    confirm.disabled = false;
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    confirm.onclick = async () => {
      confirm.disabled = true;
      try {
        if (isBusy()) throw new Error("Finish the current drawing or upload first");
        if (!navigator.onLine) throw new Error("You're offline. Connect to delete this everywhere.");
        // Settle pending local saves and any in-flight sync first, so neither can
        // write the entry back after it is deleted.
        if (!(await flush())) throw new Error("Could not settle local changes. Try again");
        clearTimeout(syncTimer);
        while (syncing) await syncing.catch(() => {});
        const res = await fetch(path(slug), { method: "DELETE", credentials: "same-origin" });
        if (!res.ok && res.status !== 404) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `Could not delete the vault copy (${res.status})`);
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
      if (navigator.onLine) {
        const daily = await api("/api/vault/daily", json("POST", { date }));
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
    if (navigator.onLine) {
      const made = await api("/api/vault/journal", json("POST", { kind: "notebook", title }));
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
      '<div class="lr-notice" data-kind="conflict"><span>Your local draft is safe. The vault has a different version.</span><button class="lr-button" data-export-conflict>Download local draft</button><button class="lr-button" data-vault-copy>Read vault version</button></div>';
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
        const remote = await api(path(active.slug));
        const dialog = document.createElement("dialog");
        dialog.className = "lr-dialog";
        const title = document.createElement("h2");
        title.textContent = "Vault version";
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
  let warmTimer;
  async function warmJournals() {
    clearTimeout(warmTimer);
    if (blocked || !navigator.onLine || !drafts) return;
    for (const note of entries) {
      if (isBusy()) {
        warmTimer = setTimeout(warmJournals, 4000);
        return;
      }
      try {
        const cached = await drafts.read(note.slug);
        if (!cached || (!cached.dirty && note.hash && cached.hash !== note.hash))
          await drafts.cache(await api(path(note.slug)));
      } catch {
        return;
      }
    }
  }
  // Retired Mycelium Ink: move this device's notebooks into the Library, and
  // count the ones that are only in the vault. Both are one-time steps.
  async function convertOldInk() {
    if (!navigator.onLine || blocked || !window.InkMigration) return;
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
      try {
        const me = await api("/api/me");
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
      await refresh();
      localLabel = "Local Library ready";
      remoteLabel = navigator.onLine ? "Vault connected" : "Offline";
      const requested = new URL(location.href).searchParams.get("journal");
      if (requested && JournalSurface.isJournalSlug(requested)) await openEntry(requested);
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
        const registration = await navigator.serviceWorker.register("/library-sw.js");
        const offer = () => {
          if (!registration.waiting) return;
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
        registration.addEventListener("updatefound", () =>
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
