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

  // Autosave, the same for every journal that passes `save`:
  // - after a short pause with the pen up (never during a stroke),
  // - at least every MAX_WAIT while you keep writing (between strokes),
  // - at once when the full-screen sketchbook is minimized,
  // - at once when the app is hidden or the page is left.
  // A failed save keeps the changes and retries; a conflict stops and says so.
  const AUTOSAVE = Object.freeze({ delay: 1200, maxWait: 10000, retry: [5000, 15000, 60000] });

  function autosave(entry, save, report) {
    let timer = null, running = null, dirty = false, firstChange = 0, failures = 0, stopped = false;
    const say = (state, text) => { try { entry.saveState?.(state, text); report?.(state, text); } catch { /* display only */ } };
    async function run() {
      clearTimeout(timer);
      if (running) { await running.catch(() => {}); return run(); }
      if (stopped || !dirty) return;
      // A stroke in progress is never cut off; try again right after it.
      if (entry.isBusy()) { timer = setTimeout(() => run().catch(() => {}), 300); return; }
      dirty = false;
      firstChange = 0;
      say("saving", "Saving…");
      running = Promise.resolve().then(save);
      try {
        await running;
        failures = 0;
        if (dirty) say("pending", "Unsaved changes");
        else say("saved", "Saved");
      } catch (error) {
        dirty = true;
        if (error?.status === 409) {
          stopped = true;
          say("error", "Not saved: changed on another device");
        } else {
          say("error", "Not saved yet. Retrying");
          timer = setTimeout(() => run().catch(() => {}), AUTOSAVE.retry[Math.min(failures++, AUTOSAVE.retry.length - 1)]);
        }
        throw error;
      } finally {
        running = null;
      }
    }
    const now = () => run().catch(() => {});
    const hidden = () => { if (document.visibilityState === "hidden") now(); };
    const leaving = (event) => {
      if (!dirty && !running) return;
      now();
      event.preventDefault();
      event.returnValue = "";
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", now);
    window.addEventListener("beforeunload", leaving);
    return {
      changed() {
        if (stopped) return;
        dirty = true;
        firstChange ||= Date.now();
        say("pending", "Unsaved changes");
        clearTimeout(timer);
        const waited = Date.now() - firstChange;
        timer = setTimeout(now, waited >= AUTOSAVE.maxWait ? 0 : AUTOSAVE.delay);
      },
      now: run,
      unsaved: () => dirty || !!running,
      stop() {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", hidden);
        window.removeEventListener("pagehide", now);
        window.removeEventListener("beforeunload", leaving);
      }
    };
  }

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
  //   save()           persists entry.read(); turns on AUTOSAVE (optional). Hosts
  //                    with their own local-first saving (the Library) leave it
  //                    out and report state with entry.saveState(state, text).
  //   onSaveState      (state, text) for the host's own status line (optional)
  // With `save`, the entry also has saveNow() and unsaved().
  function mount({ cover, text, format, body = "", readOnly = false, label = "Journal text", placeholder,
    onChange = () => {}, upload, onAttachment, onUploadError = () => {}, onSketchMinimize, pageTransfer = null,
    save, onSaveState }) {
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
      // Minimizing saves at once, before the host's own minimize step.
      onSketchMinimize: () => { saver?.now().catch(() => {}); onSketchMinimize?.(); },
      pageTransfer: readOnly ? null : pageTransfer
    });
    if (save && !readOnly) {
      saver = autosave(entry, () => save(entry.read()), onSaveState);
      entry.saveNow = saver.now;
      entry.unsaved = saver.unsaved;
      const destroy = entry.destroy;
      entry.destroy = () => {
        if (saver.unsaved()) saver.now().catch(() => {});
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

  return { RULES, AUTOSAVE, GROUPS, mount, vaultPages, kindOf, titleOf, isJournalSlug, request, json };
});
