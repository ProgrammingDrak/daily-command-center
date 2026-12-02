// One journal, everywhere.
//
// Every journal in DCC mounts through JournalSurface.mount: a day in the Library,
// a Library notebook, a task journal, and a day journal in the vault editor. The
// editor, the Markdown blocks and the sketchbook are the same code
// (CompletionMemories.mountJournalEntry), and RULES below are the options every
// journal shares. Change a rule here and every journal changes with it.
//
// Hosts supply only what differs: where the text comes from, where it saves,
// where attachments upload, and which journals pages can be sent to.
//
// All journals use one note format: Markdown text, then the hidden drawing block
// JournalNotebook packs. In the vault they are `type: journal` notes:
//   journal/YYYY/YYYY-MM-DD          a day
//   journal/YYYY/notebooks/<slug>    a Library notebook
//   journal/YYYY/tasks/<block id>    a task (Drake's account; other accounts keep
//                                    task journals in the DCC database)
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.JournalSurface = api;
})(typeof window === "undefined" ? null : window, function () {
  "use strict";

  // Every journal has typed text plus drawing pages. No journal turns this off.
  const RULES = Object.freeze({ notebook: true });

  // Autosave, the same for every journal that passes `writer` (or `save`):
  // - after a short pause with the pen up (never during a stroke),
  // - at least every MAX_WAIT while you keep writing (between strokes),
  // - at once when the full-screen sketchbook is minimized or closed,
  // - at once when the journal is closed or another one is opened,
  // - at once when the app is hidden or the page is left.
  // Every save is two steps (journal-outbox.js): the copy is written to this
  // device, then sent in the background by the page's one writer. Nothing here
  // waits for the network, so closing is instant and a save that is still on
  // its way finishes after the journal is gone, or on the next visit.
  // A failed send retries by itself; a conflict stops and says so.
  const AUTOSAVE = Object.freeze({ delay: 1200, maxWait: 10000, sendWait: 15000 });
  const outbox = () => (typeof window === "undefined" ? null : window.JournalOutbox);
  // Journals open on this page, by writer key. A conflict found while a
  // journal is closed has no status line to show it, so the copy is handed
  // to the person as a file.
  const openJournals = new Map();
  let localWorks = false;
  function rescue(key, payload) {
    const box = outbox();
    try {
      const url = URL.createObjectURL(new Blob([String(payload?.body ?? "")], { type: "text/markdown" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "journal-unsaved-copy-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-") + ".md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      window.DCC?.toast?.("A journal could not be saved: it changed on another device or was refused. Your copy was downloaded.", "error");
    } finally {
      box?.clearConflict(key);
    }
  }
  if (outbox()) {
    outbox().onState((key, state, detail) => {
      if (state === "local") localWorks = true;
      if (state === "conflict" && !openJournals.get(key)) rescue(key, detail.payload);
    });
    // Send what an earlier visit left behind, once the page has settled.
    window.addEventListener("load", () => setTimeout(() => outbox().ready(), 1500));
  }

  // `target`: { key(), kind, snapshot(markdown) -> payload, base()?, send?, onSaved?(base) }
  function autosave(entry, target, report) {
    const box = outbox();
    box.durable().then((keeps) => { if (keeps) localWorks = true; });
    let timer = null, dirty = false, firstChange = 0, stopped = false, ended = false, token = 0, last = null, localFailed = false;
    const refusedText = (error) => (error?.status === 409 || !error?.message ? "Not saved: changed on another device" : "Not saved: " + error.message);
    const key = () => target.key();
    const say = (state, text) => { if (ended) return; try { entry.saveState?.(state, text); report?.(state, text); } catch { /* display only */ } };
    const mounted = key();
    openJournals.set(mounted, (openJournals.get(mounted) || 0) + 1);
    const unwatch = box.onState((changed, state, detail) => {
      if (changed !== key()) return;
      // An earlier save of this journal was refused while it was closed.
      if (state === "conflict") { stopped = true; say("error", refusedText(detail?.error)); }
      // The copy is safe on this device; only a device that cannot keep one
      // reports a failed send.
      if (state === "waiting" && localFailed && !stopped) say("error", "Not saved yet. Retrying");
    });
    // Take the copy now and hand it to the writer. Synchronous: safe to call
    // as the journal closes. `cut` false leaves a stroke in progress alone.
    // After a conflict (`stopped`) copies are still taken: the writer adds
    // them to the kept copy on this device, so later words are never lost.
    function snap({ cut = true, force = false } = {}) {
      clearTimeout(timer);
      if (force) dirty = true;
      if (!dirty) return null;
      const busy = entry.isBusy();
      if (busy && !cut && !entry.readCommitted) return null;
      const mine = ++token;
      let job;
      try {
        const payload = target.snapshot(busy && !cut ? entry.readCommitted() : entry.read());
        job = box.put(key(), target.kind, payload, { base: target.base?.(), send: target.send });
      } catch (error) {
        say("error", error.message || "Not saved");
        return null;
      }
      // A stroke left out of this copy is saved by the next one.
      dirty = busy && !cut;
      firstChange = 0;
      last = job;
      say("saving", "Saving…");
      const current = () => mine === token && !dirty && !stopped;
      job.local.then(() => { localFailed = false; if (current()) say("saved", "Saved on this device"); },
        () => { localFailed = true; });
      if (stopped) { say("error", refusedText(box.conflict(key())?.error)); return job; }
      job.sent.then(() => {
        try { target.onSaved?.(box.base(key())); } catch { /* host bookkeeping */ }
        if (current()) say("saved", "Saved");
        else if (dirty && !stopped) say("pending", "Unsaved changes");
      }, (error) => {
        stopped = true;
        say("error", refusedText(error));
      });
      return job;
    }
    function run() {
      clearTimeout(timer);
      if (!dirty) return;
      // A stroke in progress is never cut off; try again right after it.
      if (entry.isBusy()) { timer = setTimeout(run, 300); return; }
      snap();
    }
    const hidden = () => { if (document.visibilityState === "hidden") snap({ cut: false }); };
    const leavingPage = () => { snap({ cut: false }); };
    const leaving = (event) => {
      snap({ cut: false });
      // No "Leave site?" question when this device keeps the copy: the next
      // visit sends it. Ask only when it cannot.
      if (!dirty && !stopped && !box.unsaved(key())) return;
      if (!target.send && localWorks && !localFailed) return;
      event.preventDefault();
      event.returnValue = "";
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leavingPage);
    window.addEventListener("beforeunload", leaving);
    return {
      changed() {
        dirty = true;
        firstChange ||= Date.now();
        if (!stopped) say("pending", "Unsaved changes");
        clearTimeout(timer);
        const waited = Date.now() - firstChange;
        timer = setTimeout(run, waited >= AUTOSAVE.maxWait ? 0 : AUTOSAVE.delay);
      },
      // Save at once, in the background. Returns nothing to wait for.
      snap,
      // Save and wait for the server (page moves and uploads need that).
      // `force` saves even when nothing changed here (a new, empty journal).
      // Never waits forever: offline, the copy is on this device and is sent
      // later, and the caller is told so.
      async now({ force = false } = {}) {
        const job = snap({ force }) || last;
        if (stopped) throw box.conflict(key())?.error || Object.assign(new Error("This journal changed on another device"), { status: 409 });
        if (!job) return;
        let timer;
        const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("Saved on this device. Not sent yet: check your connection."), { waiting: true })), AUTOSAVE.sendWait); });
        try { await Promise.race([job.sent, late]); } finally { clearTimeout(timer); }
      },
      unsaved: () => dirty || stopped || box.unsaved(key()),
      stop() {
        ended = true;
        clearTimeout(timer);
        unwatch();
        document.removeEventListener("visibilitychange", hidden);
        window.removeEventListener("pagehide", leavingPage);
        window.removeEventListener("beforeunload", leaving);
        const count = (openJournals.get(mounted) || 1) - 1;
        if (count) openJournals.set(mounted, count); else openJournals.delete(mounted);
        // A conflict nobody is looking at any more: hand over the copy.
        for (const k of new Set([mounted, key()])) { const lost = box.conflict(k); if (lost && !openJournals.get(k)) rescue(k, lost.payload); }
      }
    };
  }

  // One vault note write, shared by every journal kind stored in the vault.
  // After a reload (`context.ours`), a "changed elsewhere" answer may be our
  // own earlier save that landed as the page closed: check before giving up.
  async function putNode(slug, note, hash, context = {}) {
    const path = "/api/vault/node/" + slug.split("/").map(encodeURIComponent).join("/");
    const send = (expectedHash) => request(path, { ...json("PUT", { frontmatter: note.frontmatter, body: note.body, expectedHash, message: note.message }), keepalive: !!context.keepalive });
    try {
      return (await send(hash)).hash;
    } catch (error) {
      if (error.status !== 409 || !context.ours) throw error;
      const box = outbox(), node = await request(path);
      const theirs = box.digest(node.body || "");
      const same = theirs === box.digest(note.body);
      // Our own write, in full: nothing left to send.
      if (same && JSON.stringify(node.frontmatter || {}) === JSON.stringify(note.frontmatter || {})) return node.hash;
      if (!same && !context.ours.includes(theirs)) throw error;
      return (await send(node.hash)).hash;
    }
  }

  // The Sketchbook half of the day's Journal / Sketchbook button (working queue
  // and itinerary). Swap the look by changing SKETCH_ICON to another key.
  const SKETCH_ICONS = Object.freeze({
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    nib: '<path d="m12 19 7-7 3 3-7 7-3-3z"/><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="m2 2 7.6 7.6"/><circle cx="11" cy="11" r="2"/>',
    brush: '<path d="m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08"/><path d="M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z"/>',
    scribble: '<path d="M3 17c3-7 5-10 7-10s0 8 2.5 8S15 9 17 9s2 4 4 6"/>'
  });
  const SKETCH_ICON = "pencil";
  const sketchIcon = (size = 14) => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SKETCH_ICONS[SKETCH_ICON]}</svg>`;

  const DAY_RE = /^journal\/\d{4}\/\d{4}-\d{2}-\d{2}$/;
  const NOTEBOOK_RE = /^journal\/\d{4}\/notebooks\/[a-z0-9][a-z0-9-]{2,95}$/;
  const TASK_RE = /^journal\/\d{4}\/tasks\/[a-z0-9-]{8,96}$/;
  const GROUPS = { notebook: "Notebooks", task: "Task journals", day: "Daily journals" };
  // Daily journals offered as a page destination: the most recent ones.
  const RECENT_DAYS = 90;

  const isJournalSlug = (slug) => DAY_RE.test(slug) || NOTEBOOK_RE.test(slug) || TASK_RE.test(slug);
  function kindOf(node) {
    const kind = node?.frontmatter?.journal_kind;
    if (kind === "notebook" || kind === "task" || kind === "day") return kind;
    if (NOTEBOOK_RE.test(node?.slug || "")) return "notebook";
    if (TASK_RE.test(node?.slug || "")) return "task";
    return "day";
  }
  function dayLabel(date) {
    const when = new Date(date + "T12:00:00");
    if (Number.isNaN(when.getTime())) return date;
    return when.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  }
  function titleOf(node) {
    const fm = node?.frontmatter || {};
    if (kindOf(node) === "day") return dayLabel(String(fm.date || String(node.slug).split("/").pop()).slice(0, 10));
    return String(fm.title || String(node.slug).split("/").pop());
  }

  async function request(url, options = {}) {
    const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...options });
    const data = await res.json().catch(() => ({ error: `Invalid server response (${res.status})` }));
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
    return data;
  }
  const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  // Mount one journal.
  //   cover, text      elements for the photo cover and the editable text
  //   format           element for the formatting buttons (optional)
  //   body             the stored journal body
  //   upload(file)     uploads an attachment, resolves { markdown?, ref } (optional)
  //   pageTransfer     from vaultPages() (optional)
  //   onAttachment     a host's own attach flow, used instead of upload+insert (optional)
  //   onSketchClose    closes the journal's host; gives the full-screen
  //                    sketchbook Journal and Close buttons in place of
  //                    Minimize (optional). Close saves first.
  //   writer           turns on AUTOSAVE through the page's save writer
  //                    (journal-outbox.js): { key(), kind, snapshot(markdown),
  //                    base()?, onSaved?(base) }. `kind` names a registered
  //                    sender, so a save survives closing and reloading.
  //   save(markdown)   a plain save function instead of `writer`: same
  //                    autosave, but it cannot outlive a reload. Hosts with
  //                    their own local-first saving (the Library) pass neither
  //                    and report state with entry.saveState(state, text).
  //   onSaveState      (state, text) for the host's own status line (optional)
  // With `save`, the entry also has saveNow() and unsaved().
  function mount({ cover, text, format, body = "", readOnly = false, label = "Journal text", placeholder,
    onChange = () => {}, upload, onAttachment, onUploadError = () => {}, onSketchMinimize, onSketchClose, pageTransfer = null,
    save, writer, onSaveState }) {
    let saver = null;
    const editor = window.DCC?.CompletionMemories?.mountJournalEntry;
    if (!editor) throw new Error("The journal editor is unavailable. Reload DCC and retry.");
    let entry;
    const attach = readOnly ? undefined : onAttachment || (upload
      ? async (file) => {
          const source = entry;
          try {
            const result = await upload(file);
            if (entry !== source) return;
            source.insert(result.markdown || `![${file.name.replace(/[[\]]/g, "")}](${result.ref})`);
          } catch (error) {
            onUploadError(error);
          }
        }
      : undefined);
    entry = editor(cover, text, body || "", {
      ...RULES,
      readOnly,
      onChange: () => { saver?.changed(); onChange(); },
      onAttachment: attach,
      onNotebookImage: readOnly ? undefined : upload,
      // Minimizing saves at once, in the background, before the host's own step.
      onSketchMinimize: () => { saver?.snap(); onSketchMinimize?.(); },
      // Close takes the copy and closes at once; the save finishes behind it.
      onSketchClose: onSketchClose ? { save: () => { saver?.snap(); }, done: onSketchClose } : null,
      pageTransfer: readOnly ? null : pageTransfer
    });
    if ((writer || save) && !readOnly && outbox()) {
      const plainKey = "journal:" + (crypto.randomUUID?.() || Math.random().toString(36).slice(2));
      saver = autosave(entry, writer || { key: () => plainKey, kind: null, snapshot: (markdown) => ({ body: markdown }), send: (payload) => save(payload.body) }, onSaveState);
      entry.saveNow = saver.now;
      // Save in the background: { local, sent } or null when nothing changed.
      entry.saveSoon = saver.snap;
      entry.unsaved = saver.unsaved;
      const destroy = entry.destroy;
      entry.destroy = () => {
        // The copy is taken before the editor goes; the send outlives it.
        saver.snap();
        saver.stop();
        destroy();
      };
    }
    if (format && !readOnly) entry.mountFormatting(format);
    if (!readOnly) {
      text.setAttribute("role", "textbox");
      text.setAttribute("aria-multiline", "true");
    }
    text.setAttribute("aria-label", label);
    if (placeholder) text.dataset.placeholder = placeholder;
    entry.attach = attach;
    return entry;
  }

  // Page transfer between vault journals.
  //   source()          the slug of the open journal (left out of the list)
  //   beforeSend(slug)  settle local copies of the target first (optional)
  //   afterSend(result) refresh local copies after the write (optional)
  //   afterCreate(res)  a new notebook was made from the dialog (optional)
  //   remote            a sync target from JournalTargets (optional; the
  //                     personal vault is used when this is left out)
  function vaultPages({ source = () => null, beforeSend, afterSend, afterCreate, remote } = {}) {
    const io = remote || {
      list: () => request("/api/vault/nodes?type=journal"),
      createNotebook: (payload) => request("/api/vault/journal", json("POST", { kind: "notebook", ...payload })),
      sendPages: (payload) => request("/api/vault/journal-pages", json("POST", payload))
    };
    return {
      async targets() {
        const nodes = await io.list();
        if (!Array.isArray(nodes)) throw new Error("Journal list unavailable");
        const from = source();
        const list = nodes
          .filter((n) => isJournalSlug(n.slug) && !n.sensitive && n.slug !== from)
          .map((n) => ({ slug: n.slug, kind: kindOf(n), title: titleOf(n), group: GROUPS[kindOf(n)], key: String(n.frontmatter?.date || n.slug) }));
        const order = { notebook: 0, task: 1, day: 2 };
        list.sort((a, b) => order[a.kind] - order[b.kind] ||
          (a.kind === "day" ? b.key.localeCompare(a.key) : a.title.localeCompare(b.title)));
        let days = 0;
        return list.filter((t) => t.kind !== "day" || ++days <= RECENT_DAYS);
      },
      async createNotebook(title) {
        if (!title) throw new Error("Name the new notebook.");
        const result = await io.createNotebook({ title });
        await afterCreate?.(result);
        return { slug: result.slug, title: result.node.frontmatter.title };
      },
      async send({ target, pages, position, mode, count }) {
        await beforeSend?.(target);
        const result = await io.sendPages({ target, pages, position });
        await afterSend?.(result, { mode, count });
        return result;
      }
    };
  }

  return { RULES, AUTOSAVE, GROUPS, SKETCH_ICONS, SKETCH_ICON, sketchIcon, mount, vaultPages, kindOf, titleOf, isJournalSlug, request, json, putNode };
});
