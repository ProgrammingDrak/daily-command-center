// Mycelium vault editor (Phase B2) — the write path for the tab.
//
// One modal serves three flows: zero-friction Capture (a fleeting inbox note),
// New (type picker -> template-prefilled form), and Edit (pencil on the reading
// pane, with an optimistic-lock hash). Free-string ontology tag picker, people
// autocomplete over person nodes, a body textarea with a markdown Preview
// toggle, `[[` wikilink autocomplete, and paste/drop/pick attachments that ride
// the gate-v2 /api/vault/attach route. Saves via POST /api/vault/create (new) or
// PUT /api/vault/node/* (edit, 409 on a stale hash). No build step.
//
// The tab owns the data; it hands us accessors via VaultEditor.init(). We fetch
// our own schema/templates (editor-specific) and call onSaved(slug) to refresh.

(function () {
  const esc = (s) => window.DCC.esc(s);
  const toast = (m, t) => (window.DCC && window.DCC.toast ? window.DCC.toast(m, t || "success") : void 0);

  let ctx = { getNodes: () => [], getTagColors: () => ({}), getUnmapped: () => "#9ca3af", onSaved: () => {} };
  let schemaCache = null;
  let overlay = null;
  let st = null; // current form state

  async function loadSchema() {
    if (schemaCache) return schemaCache;
    try { const r = await fetch("/api/vault/schema"); schemaCache = r.ok ? await r.json() : { types: [] }; }
    catch { schemaCache = { types: [] }; }
    return schemaCache;
  }
  function typeDef(schema, type) { return (schema.types || []).find((t) => t.type === type); }
  function todayIso() { return new Date().toISOString().slice(0, 10); }

  // ── overlay shell ──
  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.id = "vault-editor-overlay";
    overlay.className = "vault-ed-overlay";
    overlay.innerHTML = `<div class="vault-ed-card" role="dialog" aria-modal="true"><div class="vault-ed-inner"></div></div>`;
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
    // Escape belongs to the topmost layer. The Date field is auto-enhanced by
    // time-picker.js into a chip whose calendar opens on document.body, ABOVE this
    // card and outside its subtree. close() also clears `st`, and the next
    // buildForm() overwrites the form, so an Escape meant for the calendar used to
    // discard the whole note in progress. DCC.overlay owns the rule (core-ui.js).
    document.addEventListener("keydown", (e) => {
      if (!overlay || !overlay.classList.contains("open") || e.key !== "Escape") return;
      if (window.DCC && window.DCC.overlay && typeof window.DCC.overlay.layerAboveOpen === "function"
        && window.DCC.overlay.layerAboveOpen()) return;
      close();
    });
    document.body.appendChild(overlay);
    return overlay;
  }
  function inner() { return overlay.querySelector(".vault-ed-inner"); }
  function open() { ensureOverlay().classList.add("open"); }
  function close() {
    if (overlay) overlay.classList.remove("open");
    st?.clearDayStory?.();
    st = null;
  }

  // ── Capture (fleeting) ──
  function openCapture() {
    ensureOverlay();
    inner().innerHTML = `
      <div class="vault-ed-head"><span class="vault-ed-title">Quick capture</span>
        <button class="vault-ed-x" type="button" aria-label="Close">×</button></div>
      <div class="vault-ed-hint">Dump the thought. It lands in <code>inbox/</code> as a fleeting note — file it later.</div>
      <input class="vault-ed-input" id="cap-title" placeholder="Optional title" autocomplete="off">
      <textarea class="vault-ed-body" id="cap-text" placeholder="What's on your mind?" rows="6"></textarea>
      <div class="vault-ed-foot"><button class="vault-ed-btn ghost" id="cap-cancel" type="button">Cancel</button>
        <button class="vault-ed-btn primary" id="cap-save" type="button">Capture</button></div>`;
    open();
    const text = inner().querySelector("#cap-text");
    setTimeout(() => text.focus(), 30);
    inner().querySelector(".vault-ed-x").onclick = close;
    inner().querySelector("#cap-cancel").onclick = close;
    const save = async () => {
      const body = text.value.trim();
      const title = inner().querySelector("#cap-title").value.trim();
      if (!body && !title) { toast("Nothing to capture", "error"); return; }
      try {
        const r = await fetch("/api/vault/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: body, title }) });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || "capture failed");
        toast("Captured to inbox"); close(); ctx.onSaved(d.slug);
      } catch (e) { toast(e.message, "error"); }
    };
    inner().querySelector("#cap-save").onclick = save;
    // Cmd/Ctrl+Enter saves.
    text.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") save(); });
  }

  // ── New: type picker then form ──
  // `prefill` (B6 promote): {title, body, fromSlug}. When present the form opens
  // seeded with a fleeting note's content, and a successful create DELETES the
  // source inbox note — the inbox-review "promote" action.
  async function openNew(type, prefill) {
    const schema = await loadSchema();
    if (!type) return pickType(schema, prefill);
    let tpl = { frontmatter: { type }, body: "" };
    try { const r = await fetch("/api/vault/template/" + encodeURIComponent(type)); if (r.ok) tpl = await r.json(); } catch {}
    const fm = Object.assign({}, tpl.frontmatter || {}, { type });
    if (!fm.date && (fm.date === "" || "date" in fm)) fm.date = todayIso();
    if (prefill && prefill.title) fm.title = prefill.title;
    // Journals start empty and ready for typing; other types keep their template body.
    const body = prefill && prefill.body != null ? prefill.body : (type === "journal" ? "" : (tpl.body || ""));
    buildForm({ mode: "new", type, slug: null, hash: null, frontmatter: fm, body, promoteFrom: prefill && prefill.fromSlug });
  }

  // Promote a fleeting inbox note: pick a real type, then the form is prefilled.
  function openPromote(prefill) { openNew(undefined, prefill || {}); }

  function pickType(schema, prefill) {
    ensureOverlay();
    // Quick-creatable types only: hide placeholder-dir (dnd sessions, meetings)
    // and external-writer types. Common types float to the top.
    const TOP = ["fleeting", "note", "idea", "journal", "person", "worknote", "workout", "book", "project", "goal", "recipe", "trip", "budget"];
    const usable = (schema.types || []).filter((t) => !t.needsPath && !t.external);
    usable.sort((a, b) => {
      const ia = TOP.indexOf(a.type), ib = TOP.indexOf(b.type);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.type.localeCompare(b.type);
    });
    const promoting = !!(prefill && prefill.fromSlug);
    inner().innerHTML = `
      <div class="vault-ed-head"><span class="vault-ed-title">${promoting ? "Promote note" : "New note"}</span>
        <button class="vault-ed-x" type="button" aria-label="Close">×</button></div>
      <div class="vault-ed-hint">${promoting ? "Give this thought a real type — it moves out of the inbox to where it belongs." : "Pick a type — it decides where the note lives."}</div>
      <div class="vault-ed-typegrid">${usable.map((t) =>
        `<button class="vault-ed-type${t.sensitive ? " sensitive" : ""}" data-type="${esc(t.type)}">
           ${t.sensitive ? "🔒 " : ""}${esc(t.type)}</button>`).join("")}</div>`;
    open();
    inner().querySelector(".vault-ed-x").onclick = close;
    inner().querySelectorAll(".vault-ed-type").forEach((b) => { b.onclick = () => openNew(b.dataset.type, prefill); });
  }

  // ── Edit ──
  // `sketch` opens a journal straight into its full-screen sketchbook.
  async function openEdit(node, { sketch = false } = {}) {
    let fm = Object.assign({}, node.frontmatter || {}), body = node.body || "", hash = node.hash;
    const key = keyFor(node.slug), box = window.JournalOutbox;
    if (box && fm.type === "journal") {
      // A save from a moment ago (or from the last visit) may still be on its
      // way: show that copy, not the server's older one.
      await box.ready();
      const newest = box.freshest(key, { body, base: { slug: node.slug, hash } });
      if (newest.local) {
        body = newest.body;
        hash = newest.base?.hash || hash;
        if (newest.payload?.frontmatter) fm = Object.assign({}, newest.payload.frontmatter);
      }
    }
    buildForm({ mode: "edit", type: fm.type || "note", slug: node.slug, hash, frontmatter: fm, body, sketch, key });
  }

  // ── Background saving (journal-outbox.js) ──
  // A journal's save is handed to the page's one writer, so it finishes after
  // this editor closes. A note made here keeps its writer when reopened.
  const writerKeys = new Map();
  const keyFor = (slug) => writerKeys.get(slug) || "vault:" + slug;
  const nodeUrl = (slug) => "/api/vault/node/" + slug.split("/").map(encodeURIComponent).join("/");
  window.JournalOutbox?.register("vault-note", async (note, base, context) => {
    const surface = window.JournalSurface;
    if (base?.slug) {
      const hash = await surface.putNode(base.slug, { frontmatter: note.frontmatter, body: note.body, message: `update ${base.slug}` }, base.hash, context);
      return { slug: base.slug, hash };
    }
    // Left over from an earlier visit: the note may have been created as the
    // page closed. Find it before making a second one.
    if (context.ours) {
      const box = window.JournalOutbox, day = (x) => String(x || "").slice(0, 10);
      const list = await surface.request("/api/vault/nodes?type=" + encodeURIComponent(note.type));
      const alike = (Array.isArray(list) ? list : list.nodes || []).filter((n) => n.slug && n.slug !== note.promoteFrom
        && (n.frontmatter?.title || "") === (note.frontmatter.title || "") && day(n.frontmatter?.date) === day(note.frontmatter.date)).slice(0, 5);
      for (const candidate of alike) {
        const node = await surface.request(nodeUrl(candidate.slug));
        const theirs = box.digest(node.body || "");
        const same = theirs === box.digest(note.body);
        if (!same && !context.ours.includes(theirs)) continue;
        const hash = same ? node.hash
          : await surface.putNode(candidate.slug, { frontmatter: note.frontmatter, body: note.body, message: `update ${candidate.slug}` }, node.hash, context);
        if (note.promoteFrom) { try { await fetch(nodeUrl(note.promoteFrom), { method: "DELETE" }); } catch { /* best effort */ } }
        return { slug: candidate.slug, hash };
      }
    }
    const made = await surface.request("/api/vault/create", surface.json("POST", { type: note.type, title: note.title, frontmatter: note.frontmatter, body: note.body }));
    // Promote: the typed note now holds the content; the inbox source goes.
    if (note.promoteFrom) { try { await fetch(nodeUrl(note.promoteFrom), { method: "DELETE" }); } catch { /* best effort */ } }
    return { slug: made.slug, hash: made.node && made.node.hash };
  });
  // The note as the form shows it now.
  function noteFrom(state, body) {
    const q = (sel) => inner().querySelector(sel);
    const title = q("#ed-title").value.trim();
    const date = q("#ed-date").value.trim();
    const fm = Object.assign({}, state.frontmatter);
    fm.type = state.type;
    if (title) fm.title = title; else delete fm.title;
    if (date) fm.date = date; else if (state.type !== "fleeting") delete fm.date;
    if (state.tags.length) fm.tags = state.tags; else delete fm.tags;
    if (state.people.length) fm.people = state.people.map((p) => `[[${p.slug}|${p.name}]]`); else delete fm.people;
    return { type: state.type, title, frontmatter: fm, body, promoteFrom: state.promoteFrom || null };
  }

  // ── The form ──
  function buildForm(s) {
    st?.clearDayStory?.();
    st = s;
    st.key ||= st.slug ? keyFor(st.slug) : "vault:new:" + (crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2));
    st.tags = Array.isArray(st.frontmatter.tags) ? st.frontmatter.tags.slice() : (st.frontmatter.tags ? [st.frontmatter.tags] : []);
    st.people = normalizePeople(st.frontmatter.people);
    ensureOverlay();
    const title = st.frontmatter.title || "";
    const date = st.frontmatter.date || st.frontmatter.created || "";
    const sensitiveType = !!(schemaCache && typeDef(schemaCache, st.type) && typeDef(schemaCache, st.type).sensitive);
    const journal = st.type === "journal";
    const metadata = `
      ${st.mode === "edit" ? `<div class="vault-ed-slug">${esc(st.slug)}.md</div>` : ""}
      <div class="vault-ed-row"><input class="vault-ed-input" id="ed-title" placeholder="Title" value="${esc(title)}" autocomplete="off"></div>
      <div class="vault-ed-row two">
        <label class="vault-ed-field"><span>Date</span><input class="vault-ed-input" id="ed-date" type="date" value="${esc(String(date).slice(0, 10))}"></label>
      </div>
      <div class="vault-ed-row"><span class="vault-ed-lbl">Tags</span><div id="ed-tags" class="vault-ed-tags"></div></div>
      <div class="vault-ed-row"><span class="vault-ed-lbl">People</span><div id="ed-people" class="vault-ed-tags"></div></div>`;
    inner().innerHTML = `
      <div class="vault-ed-head">
        <span class="vault-ed-title">${st.mode === "edit" ? "Edit" : "New"} <span class="vault-ed-type-badge">${sensitiveType ? "🔒 " : ""}${esc(st.type)}</span></span>
        <button class="vault-ed-x" type="button" aria-label="Close">×</button>
      </div>
      ${journal ? `<div class="vault-ed-bodybar">
        <button type="button" class="vault-ed-tab-btn active" data-journal-tab="entry" aria-pressed="true">Entry</button>
        <button type="button" class="vault-ed-tab-btn" data-journal-tab="metadata" aria-pressed="false">Metadata</button>
        <button type="button" class="vault-ed-tab-btn" data-journal-tab="tasks" aria-pressed="false">Tasks from this day</button>
      </div>` : metadata}
      <div data-journal-panel="entry">
      ${journal ? '<div id="ed-day-cover" class="memory-story-cover"></div>' : ""}
      <div class="vault-ed-bodybar${journal ? " vault-ed-formatbar" : ""}" role="group" aria-label="Editing tools">
        ${journal ? "" : '<button class="vault-ed-tab-btn active" id="ed-write" type="button">Write</button><button class="vault-ed-tab-btn" id="ed-preview" type="button">Preview</button>'}
        ${journal ? '<span id="ed-format-tools" class="vault-ed-format-tools"></span>' : ""}
        <span class="vault-ed-spacer"></span>
        ${journal ? '<button class="vault-ed-tab-btn" id="ed-link-photo" type="button">Day photos</button><button class="vault-ed-tab-btn" id="ed-add-file" type="button">File</button><input type="file" id="ed-document" hidden>' : ""}
        <button class="vault-ed-tab-btn" id="ed-attach" type="button" title="Attach image (paste or drop works too)">${journal ? "Photo" : "📎 Attach"}</button>
        <input type="file" id="ed-file" accept="image/*" multiple hidden>
      </div>
      <textarea class="vault-ed-body" id="ed-body" rows="12" ${journal ? "hidden" : ""} placeholder="Write in Markdown. Type [[ to link a note.">${esc(st.body)}</textarea>
      ${journal ? '<div class="vault-ed-preview memory-inline-story vault-ed-journal-surface" id="ed-prev" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Journal entry" data-placeholder="Write your journal entry…"></div>' : '<div class="vault-ed-preview" id="ed-prev" hidden></div>'}
      </div>
      ${journal ? `<div data-journal-panel="metadata" hidden>${metadata}
        ${st.slug ? '<button type="button" class="vault-ed-btn ghost" id="ed-copy-journal">Copy journal card</button>' : ""}
      </div><div data-journal-panel="tasks" hidden></div>` : ""}
      <div class="vault-ed-foot">
        <span class="vault-ed-status" id="ed-status"></span>
        <button class="vault-ed-btn ghost" id="ed-cancel" type="button">Cancel</button>
        <button class="vault-ed-btn primary" id="ed-save" type="button">${st.mode === "edit" ? "Save" : "Create"}</button>
      </div>`;
    open();
    wireForm();
    if (!journal) setTimeout(() => inner().querySelector("#ed-title")?.focus(), 30);
  }

  function normalizePeople(v) {
    const list = Array.isArray(v) ? v : v ? [v] : [];
    return list.map((p) => {
      const m = String(p).match(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/);
      if (m) return { slug: m[1].trim(), name: (m[2] || m[1].split("/").pop()).trim() };
      return { slug: String(p), name: String(p).split("/").pop() };
    });
  }

  function wireJournalTabs() {
    const form = inner();
    const tabs = form.querySelectorAll("[data-journal-tab]");
    const panels = form.querySelectorAll("[data-journal-panel]");
    const tasks = form.querySelector('[data-journal-panel="tasks"]');
    for (const tab of tabs) tab.onclick = () => {
      const target = tab.dataset.journalTab;
      for (const control of tabs) {
        const active = control === tab;
        control.classList.toggle("active", active);
        control.setAttribute("aria-pressed", String(active));
      }
      for (const panel of panels) panel.hidden = panel.dataset.journalPanel !== target;
      if (target === "tasks") DCC.CompletionMemories.showDayTasks(tasks, form.querySelector("#ed-date").value, markdown => {
        form.querySelector('[data-journal-tab="entry"]').click();
        st.insertJournalMarkdown(markdown);
      });
    };
    const copy = form.querySelector("#ed-copy-journal");
    if (copy) copy.onclick = () => DCC.CompletionMemories.copyCard(
      form.querySelector("#ed-title").value || "Journal", "journal", st.slug
    );
  }

  function wireForm() {
    const q = (sel) => inner().querySelector(sel);
    q(".vault-ed-x").onclick = close;
    q("#ed-cancel").onclick = close;

    renderTagPicker();
    renderPeoplePicker();
    wireJournalTabs();

    // Body tabs: write / preview
    const body = q("#ed-body"), prev = q("#ed-prev");
    const write = q("#ed-write");
    if (write) write.onclick = () => { write.classList.add("active"); q("#ed-preview").classList.remove("active"); body.hidden = false; prev.hidden = true; };
    const cover = q("#ed-day-cover");
    const state = st;
    // The same journal as the Library and task journals (JournalSurface).
    const entry = cover ? window.JournalSurface.mount({
      cover, text: prev, format: q("#ed-format-tools"), body: body.value,
      label: "Journal entry", placeholder: "Write your journal entry…",
      onAttachment: uploadAttachment, upload: uploadNotebookImage,
      // Autosave while writing, and at once on minimize, close or leaving
      // (JournalSurface.AUTOSAVE). It runs in the background through the
      // page's writer: nothing waits for it and no pop-up shows.
      writer: window.JournalOutbox ? {
        key: () => state.key,
        kind: "vault-note",
        snapshot: (markdown) => noteFrom(state, markdown),
        base: () => ({ slug: state.slug, hash: state.hash }),
        onSaved(base) {
          if (!base?.slug) return;
          if (!state.slug) writerKeys.set(base.slug, state.key);
          state.mode = "edit";
          state.slug = base.slug;
          state.hash = base.hash;
          state.promoteFrom = null;
        },
      } : undefined,
      // A refused save is the one time autosave speaks up outside full screen.
      onSaveState: (kind, text) => {
        if (kind !== "error" || !String(text).startsWith("Not saved:") || state.warned) return;
        state.warned = true;
        toast(text + ". Keep writing: your copy stays on this device.", "error");
      },
      save: () => save({ quiet: true }),
      // Full screen offers Journal (back here) and Close (saves, closes this).
      onSketchClose: close,
      // Pages can be sent once the note exists. A move saves this note right
      // after, so the moved pages do not stay here too.
      pageTransfer: state.slug ? window.JournalSurface.vaultPages({
        source: () => state.slug,
        afterSend: (_result, { mode }) => { if (mode === "move") setTimeout(() => entry?.saveNow?.().catch(() => {}), 0); },
      }) : null,
    }) : null;
    if (entry) {
      state.clearDayStory = entry.destroy;
      state.readJournal = entry.read;
      if (window.JournalOutbox) state.saveJournal = entry.saveSoon;
      // Once per open: minimizing lands on this journal, not back in full screen.
      if (state.sketch) { state.sketch = false; entry.openSketchbook(); }
    }
    let dayRequest = 0;
    const loadPhotos = async () => {
      const request = ++dayRequest;
      try {
        const photos = await DCC.CompletionMemories.loadDayPhotos(q("#ed-date").value);
        if (state !== st || request !== dayRequest) return;
        entry.setPhotos(photos);
      } catch (error) {
        if (state === st && request === dayRequest) toast(error.message, "error");
      }
    };
    const preview = q("#ed-preview");
    if (preview) preview.onclick = () => {
      q("#ed-preview").classList.add("active"); q("#ed-write").classList.remove("active");
      body.hidden = true; prev.hidden = false;
      let html = "";
      try { html = window.DOMPurify.sanitize(window.marked.parse(body.value || "*(empty)*")); }
      catch { html = "<pre>" + esc(body.value) + "</pre>"; }
      prev.innerHTML = html;
    };

    if (cover) {
      state.insertJournalMarkdown = markdown => entry.insert(markdown);
      loadPhotos();
      q("#ed-date").addEventListener("change", loadPhotos);
    }

    // Attach: button, paste, drop
    const linkPhoto = q("#ed-link-photo");
    if (linkPhoto) linkPhoto.onclick = () => {
      const date = q("#ed-date").value;
      if (!date) return toast("Set a journal date first", "error");
      window.DCC.CompletionMemories.pickDayPhoto(date, id => {
        if (!body.isConnected || !overlay.classList.contains("open")) return;
        state.insertJournalMarkdown(`[Day photo](#dcc-photo-${id})`);
      });
    };
    q("#ed-attach").onclick = () => q("#ed-file").click();
    q("#ed-file").onchange = (e) => {
      const files = Array.from(e.target.files);
      e.target.value = "";
      if (files.length) uploadAttachments(files);
    };
    const filePicker = q("#ed-document");
    if (filePicker) {
      q("#ed-add-file").onclick = () => filePicker.click();
      filePicker.onchange = () => {
        if (filePicker.files[0]) uploadAttachment(filePicker.files[0]);
        filePicker.value = "";
      };
    }
    if (!cover) body.addEventListener("paste", (e) => {
      const file = e.clipboardData?.files[0];
      if (file) { e.preventDefault(); uploadAttachment(file); return; }
      const items = (e.clipboardData && e.clipboardData.items) || [];
      for (const it of items) { if (it.kind === "file") { const f = it.getAsFile(); if (f) { e.preventDefault(); uploadAttachment(f); return; } } }
    });
    const card = overlay.querySelector(".vault-ed-card");
    card.addEventListener("dragover", (e) => { e.preventDefault(); card.classList.add("drag"); });
    card.addEventListener("dragleave", () => card.classList.remove("drag"));
    card.addEventListener("drop", (e) => {
      e.preventDefault(); card.classList.remove("drag");
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) uploadAttachment(f);
    });

    if (!cover) wireWikilinkAutocomplete(body);
    q("#ed-save").onclick = save;
  }

  // ── Tag picker (free ontology strings) ──
  function renderTagPicker() {
    const host = inner().querySelector("#ed-tags");
    const colors = ctx.getTagColors() || {};
    const unmapped = ctx.getUnmapped();
    const chip = (t) => {
      const c = colors[t] || unmapped;
      return `<span class="vault-ed-chip" style="background:${esc(c)}22;color:${esc(c)}">${esc(t)}<button data-t="${esc(t)}" class="chip-x" aria-label="remove">×</button></span>`;
    };
    host.innerHTML = st.tags.map(chip).join("") + `<input class="vault-ed-chipinput" id="ed-tag-in" placeholder="+ tag" autocomplete="off">`;
    host.querySelectorAll(".chip-x").forEach((b) => b.onclick = () => { st.tags = st.tags.filter((x) => x !== b.dataset.t); renderTagPicker(); });
    const input = host.querySelector("#ed-tag-in");
    const add = (val) => { const v = String(val || "").trim().replace(/^#/, ""); if (v && !st.tags.includes(v)) st.tags.push(v); renderTagPicker(); inner().querySelector("#ed-tag-in").focus(); };
    // Build the tag universe once here, not inside the per-keystroke itemsFn
    // (the vault grows for life; flatMap+Set every keystroke would churn).
    const tagUniverse = Array.from(new Set(ctx.getNodes().flatMap((n) => {
      const t = n.frontmatter && n.frontmatter.tags; return Array.isArray(t) ? t : t ? [t] : [];
    })));
    attachSuggest(input, () => tagUniverse.filter((t) => !st.tags.includes(t)), add);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(input.value); } });
  }

  // ── People picker (person nodes -> people: [[people/slug|Name]]) ──
  function renderPeoplePicker() {
    const host = inner().querySelector("#ed-people");
    host.innerHTML = st.people.map((p) =>
      `<span class="vault-ed-chip person">${esc(p.name)}<button data-s="${esc(p.slug)}" class="chip-x" aria-label="remove">×</button></span>`).join("") +
      `<input class="vault-ed-chipinput" id="ed-people-in" placeholder="+ person" autocomplete="off">`;
    host.querySelectorAll(".chip-x").forEach((b) => b.onclick = () => { st.people = st.people.filter((x) => x.slug !== b.dataset.s); renderPeoplePicker(); });
    const input = host.querySelector("#ed-people-in");
    const people = ctx.getNodes().filter((n) => (n.frontmatter && n.frontmatter.type) === "person");
    const add = (slug, name) => { if (slug && !st.people.some((p) => p.slug === slug)) st.people.push({ slug, name: name || slug.split("/").pop() }); renderPeoplePicker(); inner().querySelector("#ed-people-in").focus(); };
    attachSuggest(input,
      () => people.map((n) => ({ slug: n.slug, name: (n.frontmatter && n.frontmatter.title) || n.slug.split("/").pop() }))
        .filter((p) => !st.people.some((x) => x.slug === p.slug)),
      (item) => add(item.slug, item.name),
      (item) => item.name + "  ·  " + item.slug);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); const v = input.value.trim(); if (v) add("people/" + slugifyLocal(v), v); } });
  }

  // MUST stay byte-identical to routes/vault.js `slugify` (no build step means we
  // can't share it). It builds people-link targets (people/<slug>); if it drifts
  // from the server, a long/empty name yields a different slug than the person
  // node the server later creates, and the wikilink silently dangles. Mirror = the
  // .slice(0,80) cap + the "untitled" empty fallback too.
  function slugifyLocal(s) { return String(s).toLowerCase().trim().replace(/['"]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "untitled"; }

  // Generic suggestion dropdown for a chip input. itemsFn returns strings or
  // {slug,name} objects; label optional; onPick(item).
  function attachSuggest(input, itemsFn, onPick, labelFn) {
    let dd = null;
    const closeDD = () => { if (dd) { dd.remove(); dd = null; } };
    const render = () => {
      closeDD();
      const q = input.value.trim().toLowerCase();
      const all = itemsFn();
      const items = all.filter((it) => (typeof it === "string" ? it : it.name + " " + it.slug).toLowerCase().includes(q)).slice(0, 8);
      if (!items.length) return;
      dd = document.createElement("div");
      dd.className = "vault-ed-suggest";
      items.forEach((it) => {
        const el = document.createElement("div");
        el.className = "vault-ed-suggest-item";
        el.textContent = typeof it === "string" ? it : (labelFn ? labelFn(it) : it.name);
        el.onmousedown = (e) => { e.preventDefault(); onPick(it); closeDD(); };
        dd.appendChild(el);
      });
      input.parentNode.appendChild(dd);
    };
    input.addEventListener("input", render);
    input.addEventListener("focus", render);
    input.addEventListener("blur", () => setTimeout(closeDD, 120));
  }

  // ── Wikilink autocomplete: `[[` in the body opens a node picker ──
  function wireWikilinkAutocomplete(body) {
    let dd = null;
    const closeDD = () => { if (dd) { dd.remove(); dd = null; } };
    // Project the node list once per editor open, not per keystroke.
    const proj = ctx.getNodes().map((n) => ({ slug: n.slug, title: (n.frontmatter && n.frontmatter.title) || n.slug.split("/").pop() }));
    body.addEventListener("input", () => {
      const caret = body.selectionStart;
      const upto = body.value.slice(0, caret);
      const m = upto.match(/\[\[([^\]\n]*)$/); // an open [[ with no closing ]] yet
      if (!m) return closeDD();
      const q = m[1].toLowerCase();
      const nodes = proj
        .filter((n) => (n.slug + " " + n.title).toLowerCase().includes(q))
        .slice(0, 8);
      closeDD();
      if (!nodes.length) return;
      dd = document.createElement("div");
      dd.className = "vault-ed-suggest wl";
      nodes.forEach((n) => {
        const el = document.createElement("div");
        el.className = "vault-ed-suggest-item";
        el.innerHTML = `<strong>${esc(n.title)}</strong> <span class="sl">${esc(n.slug)}</span>`;
        el.onmousedown = (e) => {
          e.preventDefault();
          const link = n.title && n.title !== n.slug ? `[[${n.slug}|${n.title}]]` : `[[${n.slug}]]`;
          const start = caret - m[0].length;
          body.value = body.value.slice(0, start) + link + body.value.slice(caret);
          const pos = start + link.length;
          body.focus(); body.setSelectionRange(pos, pos);
          closeDD();
        };
        dd.appendChild(el);
      });
      // position under the textarea (simple: below the body box)
      body.parentNode.appendChild(dd);
      const r = body.getBoundingClientRect(), pr = body.parentNode.getBoundingClientRect();
      dd.style.top = (r.bottom - pr.top - 4) + "px";
      dd.style.left = "0px";
    });
    body.addEventListener("blur", () => setTimeout(closeDD, 120));
  }

  // ── Attachments ──
  function uploadAttachment(file) {
    return uploadAttachments([file]);
  }

  async function uploadAttachments(files) {
    const state = st;
    if (!state || state.attaching) return;
    state.attaching = true;
    const saveButton = inner().querySelector("#ed-save");
    saveButton.disabled = true;
    const body = inner().querySelector("#ed-body");
    let start = body.selectionStart, end = body.selectionEnd, original = body.value;
    const statusEl = inner().querySelector("#ed-status");
    try {
      for (const file of files) {
        if (st !== state) return;
        if (statusEl) statusEl.textContent = "Uploading " + (file.name || "attachment") + "…";
        const fd = new FormData();
        fd.append("file", file, file.name || "attachment");
        if (state.slug) fd.append("slug", state.slug); // sensitive routing when editing a sensitive node
        try {
          const r = await fetch("/api/vault/attach", { method: "POST", body: fd });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || "attach failed");
          if (st !== state) return;
          const label = (d.filename || file.name || "Attachment").replace(/[\\[\]\r\n]/g, " ");
          const image = (d.mime || file.type).startsWith("image/");
          const markdown = image || state.type !== "journal"
            ? `![${label}](${d.ref})`
            : `[${label}](/api/vault/media/${encodeURIComponent(d.hash)}?variant=original)`;
          if (state.insertJournalMarkdown) state.insertJournalMarkdown(markdown);
          else {
            inner().querySelector("#ed-write")?.click();
            if (body.value === original) body.setSelectionRange(start, end);
            insertAtCaret(body, `\n${markdown}\n`);
            start = end = body.selectionEnd;
            original = body.value;
          }
          if (statusEl) statusEl.textContent = d.band === "lfs" ? "Attached (LFS)" : "Attached";
        } catch (e) {
          if (statusEl) statusEl.textContent = "";
          toast((file.name ? file.name + ": " : "") + e.message, "error");
        }
      }
    } finally {
      state.attaching = false;
      if (st === state) {
        saveButton.disabled = false;
        const message = statusEl?.textContent;
        if (message) setTimeout(() => {
          if (!state.attaching && statusEl.textContent === message) statusEl.textContent = "";
        }, 2500);
      }
    }
  }
  async function uploadNotebookImage(file) {
    const state = st;
    if (!state || state.attaching) throw new Error("Finish the current upload before adding another image.");
    if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
    state.attaching = true;
    const saveButton = inner().querySelector("#ed-save");
    saveButton.disabled = true;
    try {
      const form = new FormData();
      form.append("file", file, file.name || "Sketchbook image");
      if (state.slug) form.append("slug", state.slug);
      const response = await fetch("/api/vault/attach", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Image upload failed");
      if (st !== state) throw new Error("The journal was closed before the image finished uploading.");
      return result;
    } finally {
      state.attaching = false;
      if (st === state) saveButton.disabled = false;
    }
  }
  function insertAtCaret(ta, text) {
    const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    const pos = s + text.length; ta.focus(); ta.setSelectionRange(pos, pos);
  }

  // ── Save ──
  // Saves run one at a time so an autosave and a Save click never race on
  // the optimistic-lock hash.
  async function save(options) {
    const state = st;
    if (state?.saveJournal && !(options && options.quiet)) {
      // A journal: the Save button hands the copy to the writer and closes at
      // once. The list refreshes when the server has it.
      const promoted = state.promoteFrom, job = state.saveJournal({ force: true });
      // Read before close(): closing hands the refused copy over and clears it.
      const refused = window.JournalOutbox.conflict(state.key);
      close();
      if (!refused) toast("Saved");
      (job ? job.sent : Promise.resolve()).then(() => {
        const slug = window.JournalOutbox.base(state.key)?.slug || state.slug;
        if (promoted) toast("Promoted to " + slug);
        try { ctx.onSaved(slug); } catch { /* the list refreshes on the next open */ }
      }, () => { /* close() handed over the copy and said why */ });
      return;
    }
    while (state && state.saving) await state.saving.catch(() => {});
    if (!state || st !== state) return;
    state.saving = persist(state, options || {});
    try { await state.saving; } finally { state.saving = null; }
  }

  // `quiet` is autosave: no toasts, and a failure throws so the journal's
  // autosave keeps the changes and shows "Not saved" in the sketchbook.
  async function persist(state, { stay = false, quiet = false } = {}) {
    if (quiet) stay = true;
    const say = quiet ? () => {} : toast;
    const st = state;
    const q = (sel) => inner().querySelector(sel);
    const title = q("#ed-title").value.trim();
    const date = q("#ed-date").value.trim();
    const bodyText = st.readJournal ? st.readJournal() : q("#ed-body").value;
    const saveBtn = q("#ed-save"); saveBtn.disabled = true;

    const fm = Object.assign({}, st.frontmatter);
    fm.type = st.type;
    if (title) fm.title = title; else delete fm.title;
    if (date) fm.date = date; else if (st.type !== "fleeting") delete fm.date;
    if (st.tags.length) fm.tags = st.tags; else delete fm.tags;
    if (st.people.length) fm.people = st.people.map((p) => `[[${p.slug}|${p.name}]]`); else delete fm.people;

    try {
      let res, data;
      if (st.mode === "edit") {
        res = await fetch("/api/vault/node/" + st.slug.split("/").map(encodeURIComponent).join("/"), {
          method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ frontmatter: fm, body: bodyText, expectedHash: st.hash, message: `update ${st.slug}` }),
        });
        data = await res.json();
        if (res.status === 409) {
          saveBtn.disabled = false;
          if (quiet) throw Object.assign(new Error("This note changed elsewhere"), { status: 409 });
          say("This note changed elsewhere — reload before saving", "error");
          return;
        }
        if (!res.ok) throw new Error(data.error || "save failed");
        if (stay) {
          // Autosave keeps the editor open; the next write uses the new hash.
          st.hash = data.hash;
          saveBtn.disabled = false;
          say("Sketch saved");
          return;
        }
        const savedSlug = st.slug;
        say("Saved"); close(); ctx.onSaved(savedSlug);
      } else {
        res = await fetch("/api/vault/create", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: st.type, title, frontmatter: fm, body: bodyText }),
        });
        data = await res.json();
        if (!res.ok) throw new Error(data.error || "create failed");
        // Promote: the new typed note now holds the content, so remove the
        // fleeting source from the inbox. Best-effort — the create already
        // succeeded, so a failed cleanup just leaves the inbox note behind.
        const promoted = st.promoteFrom;
        if (promoted) {
          try { await fetch("/api/vault/node/" + promoted.split("/").map(encodeURIComponent).join("/"), { method: "DELETE" }); } catch {}
        }
        if (stay) {
          // The note now exists: later saves update it instead of creating a copy.
          st.mode = "edit";
          st.slug = data.slug;
          st.hash = data.node && data.node.hash;
          st.promoteFrom = null;
          saveBtn.disabled = false;
          say("Sketch saved to " + data.slug);
          return;
        }
        if (promoted) {
          say("Promoted to " + data.slug);
        } else {
          say("Created " + data.slug);
        }
        close(); ctx.onSaved(data.slug);
      }
    } catch (e) {
      saveBtn.disabled = false;
      if (quiet) throw e;
      say(e.message, "error");
    }
  }

  window.VaultEditor = {
    init(c) { ctx = Object.assign(ctx, c || {}); },
    openCapture, openNew, openEdit, openPromote,
  };
})();
