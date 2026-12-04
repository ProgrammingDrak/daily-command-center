// Mycelium vault tab (Phase B1) — read-only viewer for the markdown vault.
//
// Obsidian-style: a collapsible folder tree (explorer) on the left, a Notion-
// style reading pane on the right — big title, a Properties block, rendered
// markdown (marked + DOMPurify) with click-through [[wikilinks]], soft-tinted
// ontology tag pills, and an Obsidian "Linked mentions" panel with context
// snippets. Auto-refreshes on SSE vault-changed so Obsidian edits sync in live.
// Nodes under the four sensitive dirs render a locked placeholder (PIN in B2).

(function () {
  const STATUS_LABELS = {
    syncing: { text: "syncing", color: "var(--accent)" },
    synced: { text: "synced", color: "var(--green, #10b981)" },
    "local-only": { text: "local only", color: "var(--amber, #f59e0b)" },
    offline: { text: "offline", color: "var(--text-muted)" },
    "auth-expired": { text: "auth expired", color: "var(--red, #ef4444)" },
    conflict: { text: "conflict", color: "var(--red, #ef4444)" },
    disabled: { text: "local vault", color: "var(--text-muted)" },
    unknown: { text: "unknown", color: "var(--text-muted)" },
  };

  // Notion-style per-type icon. Sensitive nodes always show the lock.
  // The one per-type icon map. Published on window.DCC so the timeline view
  // (vault-timeline.js) reads the SAME source and the two never drift.
  const TYPE_EMOJI = {
    person: "👤", project: "🗂️", idea: "💡", note: "📝", fleeting: "💭",
    book: "📖", reading: "📚", recipe: "🍳", trip: "✈️", workout: "🏃",
    journal: "📔", goal: "🎯", campaign: "🎲", character: "🎭", moment: "📸",
    therapy: "🫂", medical: "🩺", meeting: "🗓️", habit: "🔁", media: "🎬",
    quote: "💬", event: "📅", place: "📍", money: "💰", contact: "👤",
    album: "🖼️", worknote: "🧷", doc: "📄", piece: "✍️", world: "🌍",
    session: "⚔️", budget: "💰", maintenance: "🔧", locked: "🔒", untyped: "📄",
  };
  if (window.DCC) window.DCC.vaultTypeEmoji = TYPE_EMOJI;

  // Path authoritative — mirrors CONVENTIONS.md sensitive set. Body stays hidden
  // behind a locked placeholder until B2's PIN gate.
  const SENSITIVE_PREFIXES = ["health/therapy/", "health/moments/", "health/medical/", "journal/private/"];

  let selectedSlug = null;
  let allNodes = [];         // full list from /api/vault/nodes (unfiltered)
  let activeType = "";       // from the type <select>
  const collapsed = new Set(); // folder paths the user has collapsed
  let tagColors = {};        // tag -> hex, from /api/vault/ontology
  let unmappedColor = "#9ca3af";
  let unlock = { unlocked: false, pinConfigured: false }; // sensitive PIN gate (B2), from /api/vault/status
  let viewMode = "explorer"; // "explorer" (tree + reading) | "timeline" (B4a signature)

  const esc = (s) => window.DCC.esc(s); // delegates to core.js
  const isSensitive = (slug) => SENSITIVE_PREFIXES.some((p) => (slug + "/").startsWith(p) || slug.startsWith(p));
  const typeOf = (n) => (n.frontmatter && n.frontmatter.type) || "untyped";
  const emojiFor = (n) => (isSensitive(n.slug) ? "🔒" : (TYPE_EMOJI[typeOf(n)] || "📄"));
  const titleOf = (n) => (n.frontmatter && n.frontmatter.title) || n.slug.split("/").pop();

  function setStatusPill(status) {
    const pill = document.getElementById("vault-status-pill");
    if (!pill) return;
    const label = STATUS_LABELS[status] || STATUS_LABELS.unknown;
    pill.textContent = label.text;
    pill.style.color = label.color;
    pill.style.borderColor = label.color;
  }

  // ── Explorer: folder tree ──

  function buildTree(nodes) {
    const root = { name: "", path: "", folders: new Map(), files: [] };
    for (const n of nodes) {
      const parts = n.slug.split("/");
      const file = parts.pop();
      let cur = root, acc = "";
      for (const p of parts) {
        acc = acc ? acc + "/" + p : p;
        if (!cur.folders.has(p)) cur.folders.set(p, { name: p, path: acc, folders: new Map(), files: [] });
        cur = cur.folders.get(p);
      }
      cur.files.push({ node: n, name: file });
    }
    return root;
  }

  // Obsidian's Folder Notes behaviour, which is the one plugin convention worth
  // copying outright: a folder's hub note is named after the folder
  // (people/people.md), so clicking the folder OPENS that hub, and the hub is
  // hidden from the file list beneath it. Without the hiding you get an index file
  // in every folder cluttering the tree, which is the thing the convention exists
  // to avoid.
  const hubSlugFor = (dirPath) => `${dirPath}/${dirPath.split("/").pop()}`;
  const hubNodeFor = (dirPath) => allNodes.find((n) => n.slug === hubSlugFor(dirPath));

  // Tree-row tooltip: the slug, plus the node's one-line summary when it has one.
  // Cheapest possible surfacing -- hovering the tree tells you what a note is
  // without opening it. Plain text into a title attribute, so esc() at the call
  // site is the only escaping needed (no HTML injection path here).
  function tooltipFor(n) {
    const fm = (n && n.frontmatter) || {};
    const sum = typeof fm.summary === "string" ? fm.summary.trim() : "";
    return sum ? `${n.slug}\n\n${sum}` : n.slug;
  }

  function renderTreeNode(node, depth) {
    let html = "";
    const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const f of folders) {
      const isCollapsed = collapsed.has(f.path);
      const pad = 8 + depth * 14;
      const hub = hubNodeFor(f.path);
      const hubAttr = hub ? ` data-hub="${esc(hub.slug)}"` : "";
      const hubCls = hub ? " has-hub" : "";
      const hubTip = hub ? ` title="${esc(tooltipFor(hub))}"` : "";
      html += `<div class="vtree-row vtree-folder${hubCls}" data-folder="${esc(f.path)}"${hubAttr}${hubTip} style="padding-left:${pad}px">
        <span class="vtree-chevron${isCollapsed ? " collapsed" : ""}">▶</span>
        <span class="vtree-label">${esc(f.name)}</span>
      </div>`;
      if (!isCollapsed) html += renderTreeNode(f, depth + 1);
    }
    // Hide this folder's own hub from the list: clicking the folder is how you open
    // it, so listing it again is the index-file clutter the convention avoids.
    const ownHub = node.path ? hubSlugFor(node.path) : null;
    const files = node.files.slice()
      .filter((f) => f.node.slug !== ownHub)
      .sort((a, b) => titleOf(a.node).localeCompare(titleOf(b.node)));
    for (const f of files) {
      const pad = 8 + depth * 14 + 14; // align past the chevron column
      const active = f.node.slug === selectedSlug ? " active" : "";
      html += `<div class="vtree-row vtree-file${active}" data-slug="${esc(f.node.slug)}" style="padding-left:${pad}px" title="${esc(tooltipFor(f.node))}">
        <span class="vtree-emoji">${emojiFor(f.node)}</span>
        <span class="vtree-label">${esc(titleOf(f.node))}</span>
      </div>`;
    }
    return html;
  }

  function renderTree() {
    const el = document.getElementById("vault-tree");
    if (!el) return;
    const nodes = allNodes.filter((n) => !activeType || typeOf(n) === activeType);
    if (!nodes.length) {
      el.innerHTML = '<div style="padding:14px;color:var(--text-muted);font-size:12px">No notes match.</div>';
      return;
    }
    el.innerHTML = renderTreeNode(buildTree(nodes), 0);
    el.querySelectorAll(".vtree-folder").forEach((row) => {
      row.addEventListener("click", () => {
        const p = row.dataset.folder;
        // Expand/collapse still happens -- the hub opening is additive, so the
        // chevron keeps working exactly as it did for folders without one.
        if (collapsed.has(p)) collapsed.delete(p); else collapsed.add(p);
        const hub = row.dataset.hub;
        if (hub) selectedSlug = hub;
        renderTree();
        if (hub) loadDetail(hub);
      });
    });
    el.querySelectorAll(".vtree-file").forEach((row) => {
      row.addEventListener("click", () => { selectedSlug = row.dataset.slug; renderTree(); loadDetail(selectedSlug); });
    });
  }

  function populateTypeFilter() {
    const sel = document.getElementById("vault-type-filter");
    if (!sel) return;
    const types = Array.from(new Set(allNodes.map(typeOf))).sort();
    const current = sel.value;
    sel.innerHTML = '<option value="">All types</option>' +
      types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
    // Keep activeType in lockstep with the control. If the selected type's last
    // node vanished (e.g. an SSE refresh after a delete), the option is gone;
    // reset BOTH the dropdown and activeType, or renderTree would keep filtering
    // by the stale type and show an empty tree while the control reads "All types".
    if (types.includes(current)) {
      sel.value = current;
    } else {
      sel.value = "";
      activeType = "";
    }
  }

  // ── Reading pane ──

  function tagPills(tags) {
    const list = Array.isArray(tags) ? tags : tags ? [tags] : [];
    if (!list.length) return "";
    return `<div class="vault-tags">` + list.map((t) => {
      const color = tagColors[t] || unmappedColor;
      return `<span class="vault-tag" style="background:${esc(color)}22;color:${esc(color)}">${esc(t)}</span>`;
    }).join("") + `</div>`;
  }

  function propsBlock(fm) {
    const keys = Object.keys(fm || {}).filter((k) => !["title", "tags", "_parseError"].includes(k));
    const fmt = (v) => {
      if (Array.isArray(v)) return v.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(", ");
      if (v && typeof v === "object") return Object.entries(v).map(([k, x]) => `${k}: ${x}`).join(" · ");
      return String(v);
    };
    const rows = keys.map((k) => {
      const v = fm[k];
      if (v == null || v === "") return "";
      return `<div class="vault-prop"><span class="k">${esc(k)}</span><span class="v">${esc(fmt(v))}</span></div>`;
    }).filter(Boolean).join("");
    return rows ? `<div class="vault-props">${rows}</div>` : "";
  }

  function renderBacklinks(backlinks) {
    if (!backlinks || !backlinks.length) return '<div style="color:var(--text-muted);font-size:13px">No linked mentions yet.</div>';
    return backlinks.map((b) => {
      const ctx = b.context;
      const ctxHtml = ctx && ctx.text
        ? `<div class="ctx">${ctx.field ? `<em>${esc(ctx.field)}:</em> ` : ""}${esc(ctx.text)}</div>`
        : "";
      const label = titleForSlug(b.source);
      return `<div class="vault-bl"><span class="src" data-slug="${esc(b.source)}">${esc(label)}</span>${ctxHtml}</div>`;
    }).join("");
  }

  function renderOutlinks(outlinks) {
    if (!outlinks || !outlinks.length) return '<div style="color:var(--text-muted);font-size:13px">No outgoing links.</div>';
    return outlinks.map((l) => {
      const exists = allNodes.some((n) => n.slug === l.target);
      const label = exists ? titleForSlug(l.target) : l.target;
      const inner = exists
        ? `<span class="src" data-slug="${esc(l.target)}">${esc(label)}</span>`
        : `<span class="dead">${esc(label)}</span>`;
      return `<div class="vault-outlink">${inner} <span style="color:var(--text-muted);font-size:11px">(${esc(l.type)})</span></div>`;
    }).join("");
  }

  function titleForSlug(slug) {
    const n = allNodes.find((x) => x.slug === slug);
    return n ? titleOf(n) : slug;
  }

  function wireLinkClicks(container) {
    if (!container) return;
    container.querySelectorAll("a.wikilink:not(.dangling), .src[data-slug]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const slug = a.dataset.slug;
        if (!slug) return;
        selectedSlug = slug;
        renderTree();
        loadDetail(slug);
      });
      wireHoverPreview(a);
    });
    container.querySelectorAll('a[href^="http"]').forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
  }

  // ── Hover preview on wikilinks (Obsidian's page preview) ──
  //
  // The interaction that makes a linked vault feel navigable: you find out what is
  // behind a link without losing your place. Obsidian's single best affordance and
  // the last thing the tab was missing.
  //
  // Deliberate choices:
  //   • 420ms delay. Instant previews fire while the cursor merely crosses a link
  //     on its way somewhere else, which is worse than no preview.
  //   • Bodies are cached per slug for the session. Re-hovering a link is the
  //     common case and should not re-fetch.
  //   • Sensitive nodes NEVER preview while locked. The reading pane already gates
  //     them behind a PIN; a hover card that leaked the body would walk straight
  //     around that gate.
  //   • The card is aria-hidden and pointer-events:none -- it is a glance, not a
  //     thing to interact with, and it must never sit between the cursor and the
  //     link it describes.
  const PREVIEW_DELAY_MS = 420;
  const previewCache = new Map();   // slug -> {title, summary, excerpt, type}
  let previewTimer = null;

  function previewCard() {
    let el = document.getElementById("vault-hovercard");
    if (!el) {
      el = document.createElement("div");
      el.id = "vault-hovercard";
      el.className = "vault-hovercard";
      el.setAttribute("aria-hidden", "true");
      document.body.appendChild(el);
    }
    return el;
  }

  function hidePreview() {
    clearTimeout(previewTimer);
    const el = document.getElementById("vault-hovercard");
    if (el) el.classList.remove("open");
  }

  async function previewData(slug) {
    if (previewCache.has(slug)) return previewCache.get(slug);
    const r = await fetch(`/api/vault/node/${encodeURIComponent(slug).replace(/%2F/g, "/")}`);
    if (!r.ok) throw new Error(String(r.status));   // 403 on a locked sensitive node
    const node = await r.json();
    const fm = node.frontmatter || {};
    const data = {
      type: fm.type || "untyped",
      title: fm.title || slug.split("/").pop(),
      summary: typeof fm.summary === "string" ? fm.summary.trim() : "",
      // Strip the scaffolding a template leaves behind so the excerpt is prose,
      // not a run of empty headings.
      excerpt: String(node.body || "")
        .replace(/^---[\s\S]*?---/, "")
        .replace(/^#+\s*/gm, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
        .replace(/[*_`>]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300),
    };
    previewCache.set(slug, data);
    return data;
  }

  function wireHoverPreview(a) {
    const slug = a.dataset.slug;
    if (!slug) return;
    a.addEventListener("mouseleave", hidePreview);
    a.addEventListener("mouseenter", () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(async () => {
        // Locked sensitive node: say so, never fetch the body.
        if (isSensitive(slug) && !unlock.unlocked) {
          showPreview(a, { type: "locked", title: "🔒 Sensitive note", summary: "Unlock to read this.", excerpt: "" });
          return;
        }
        try { showPreview(a, await previewData(slug)); } catch { hidePreview(); }
      }, PREVIEW_DELAY_MS);
    });
  }

  function showPreview(anchor, d) {
    const el = previewCard();
    el.innerHTML =
      `<div class="vhc-title">${d.type === "locked" ? "" : emojiFor({ slug: anchor.dataset.slug, frontmatter: { type: d.type } })} ${esc(d.title)}</div>
       <div class="vhc-path">${esc(anchor.dataset.slug)}</div>
       ${d.summary ? `<div class="vhc-sum">${esc(d.summary)}</div>` : ""}
       ${d.excerpt ? `<div class="vhc-body">${esc(d.excerpt)}</div>` : ""}`;
    el.classList.add("open");

    // Place below-right of the link, then pull back inside the viewport. Measured
    // after `open` so the card has real dimensions to clamp against.
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight, M = 10;
    let left = r.left;
    let top = r.bottom + 6;
    if (left + w + M > window.innerWidth) left = Math.max(M, window.innerWidth - w - M);
    if (top + h + M > window.innerHeight) top = Math.max(M, r.top - h - 6);   // flip above
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }

  function renderSensitivePlaceholder(node) {
    const el = document.getElementById("vault-detail");
    if (!el) return;
    const fm = (node && node.frontmatter) || {};
    const title = fm.title || (node && node.slug ? node.slug.split("/").pop() : "Locked");
    const unlockUI = unlock.pinConfigured
      ? `<form class="vault-unlock" id="vault-unlock-form">
           <input type="password" id="vault-pin" class="vault-pin-input" placeholder="PIN" inputmode="numeric" autocomplete="off">
           <button type="submit" class="vault-ed-btn primary" id="vault-unlock-go">Unlock</button>
         </form>
         <div class="vault-unlock-note">Unlocks all sensitive notes for 30 minutes, this session only.</div>`
      : `<div style="font-size:12.5px;margin-top:6px">Its contents stay locked (no PIN configured on this server).</div>`;
    el.innerHTML = `
      <div class="vault-title"><span class="emoji">🔒</span><span>${esc(title)}</span></div>
      <div class="vault-path">${esc(node.slug)}.md</div>
      <div style="padding:34px;text-align:center;border:1px dashed var(--border);border-radius:10px;color:var(--text-muted);margin-top:8px">
        <div style="font-size:30px;margin-bottom:10px">🔒</div>
        <div style="font-size:14px;color:var(--text)">This note lives in a sensitive folder.</div>
        ${unlockUI}
      </div>`;
    const form = el.querySelector("#vault-unlock-form");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const pin = el.querySelector("#vault-pin").value;
        await doUnlock(pin, node.slug);
      });
      setTimeout(() => { const p = el.querySelector("#vault-pin"); if (p) p.focus(); }, 20);
    }
    if (window.VaultJournalWorkspace && isJournalNode(node)) {
      window.VaultJournalWorkspace.open(node, { editable: false });
    } else if (window.VaultJournalWorkspace) {
      window.VaultJournalWorkspace.deactivate();
    }
  }

  async function doUnlock(pin, slugToOpen) {
    try {
      const r = await fetch("/api/vault/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin }) });
      if (r.status === 401) { window.DCC.toast("Incorrect PIN", "error"); return; }
      if (!r.ok) { window.DCC.toast("Unlock unavailable", "error"); return; }
      unlock.unlocked = true;
      window.DCC.toast("Sensitive notes unlocked for 30 minutes");
      loadList();
      refreshTimeline();
      if (slugToOpen) loadDetail(slugToOpen);
    } catch (e) { window.DCC.toast("Unlock failed", "error"); }
  }

  // The ONE body renderer: node.renderedBody (server-rewritten wikilinks + media
  // refs) -> sanitized HTML. Falls back to a <pre> when marked/DOMPurify are
  // absent or throw. Shared by the reading pane (renderDetail) and the B4b canvas
  // cards (via the VaultCanvas bridge) so the two render byte-identical bodies.
  function noteBodyHtml(node) {
    const source = node.renderedBody != null ? node.renderedBody : node.body;
    if (!source) return '<div style="color:var(--text-muted)">(empty)</div>';
    if (window.marked && window.DOMPurify) {
      try {
        return window.DOMPurify.sanitize(window.marked.parse(source), { ADD_ATTR: ["data-slug", "target", "data-media-hash", "data-media-alt"] });
      } catch (e) { /* fall through to <pre> */ }
    }
    return `<pre style="white-space:pre-wrap">${esc(node.body || "")}</pre>`;
  }

  // Mount a rendered body into `root`'s .vault-body-md, then upgrade media
  // placeholders + wire link/wikilink clicks (both scoped to `root`). The reading
  // pane and each canvas card share this exact path.
  function mountNoteBody(root, node) {
    const bodyEl = root.querySelector(".vault-body-md");
    if (bodyEl) bodyEl.innerHTML = noteBodyHtml(node);
    upgradeMedia(root, node);
    wireLinkClicks(root);
  }

  let journalNotebookReader = null;
  function renderDetail(node) {
    journalNotebookReader?.destroy();
    journalNotebookReader = null;
    const el = document.getElementById("vault-detail");
    if (!el) return;
    if (!node) {
      el.innerHTML = '<div class="vault-empty">Select a note from the explorer.</div>';
      if (window.VaultJournalWorkspace) window.VaultJournalWorkspace.deactivate();
      return;
    }
    const fm = node.frontmatter || {};
    const title = fm.title || node.slug.split("/").pop();

    el.innerHTML = `
      <div class="vault-detail-bar"><button class="vault-edit-btn" id="vault-edit-btn" type="button" title="Edit this note">✏️ Edit</button></div>
      <div class="vault-title"><span class="emoji">${emojiFor(node)}</span><span>${esc(title)}</span></div>
      <div class="vault-path">${esc(node.slug)}.md</div>
      ${tagPills(fm.tags)}
      ${propsBlock(fm)}
      <div class="vault-body-md">${noteBodyHtml(node)}</div>
      <hr class="vault-hr">
      <div class="vault-section-h">Linked mentions (${(node.backlinks || []).length})</div>
      ${renderBacklinks(node.backlinks)}
      <div class="vault-section-h">Outgoing links (${(node.outlinks || []).length})</div>
      ${renderOutlinks(node.outlinks)}
      <div class="vault-section-h">Unlinked mentions</div>
      <div id="vault-unlinked" class="vault-unlinked"><div class="vault-ul-empty">Scanning…</div></div>
    `;
    const editBtn = el.querySelector("#vault-edit-btn");
    if (editBtn && window.VaultEditor) editBtn.onclick = () => window.VaultEditor.openEdit(node);
    upgradeMedia(el, node);
    if (isJournalNode(node) && window.JournalNotebook) {
      try {
        const ink = window.JournalNotebook.unpack(node.body || "");
        if (ink.pages.some(page => page.length) || ink.objects.some(page => page.length) || ink.pages.length > 1 || ink.templates.some(id => id !== "dotted") || ink.papers?.some(Boolean)) {
          const paper = document.createElement("section");
          el.querySelector(".vault-body-md").after(paper);
          journalNotebookReader = window.JournalNotebook.mount(paper, ink.pages, { readOnly: true, templates: ink.templates, objects: ink.objects, papers: ink.papers });
        }
      } catch { window.DCC.toast("Journal drawing could not be opened", "error"); }
    }
    wireLinkClicks(el);
    loadUnlinked(node.slug);
    if (window.VaultJournalWorkspace && isJournalNode(node)) {
      window.VaultJournalWorkspace.open(node);
    } else if (window.VaultJournalWorkspace) {
      window.VaultJournalWorkspace.deactivate();
    }
  }

  function isJournalNode(node) {
    if (!node) return false;
    const fm = node.frontmatter || {};
    return fm.type === "journal" || String(node.slug || "").startsWith("journal/");
  }

  // Unlinked mentions (B5): notes that NAME this one (title/alias) in their body
  // without a link. One-click "Link" appends a wikilink to the SOURCE note via the
  // optimistic-lock PUT. Runs off the server's search index, not a re-walk.
  async function loadUnlinked(slug) {
    const el = document.getElementById("vault-unlinked");
    if (!el) return;
    try {
      const r = await fetch(`/api/vault/unlinked?slug=${encodeURIComponent(slug).replace(/%2F/g, "/")}`);
      if (!r.ok) { el.innerHTML = ""; return; }
      const data = await r.json();
      const list = data.mentions || [];
      if (!list.length) { el.innerHTML = '<div class="vault-ul-empty">No unlinked mentions.</div>'; return; }
      // snippet arrives HTML-escaped from the server; title via esc here.
      el.innerHTML = list.map((m) => `
        <div class="vault-unlinked-row">
          <div class="vault-ul-main">
            <span class="src" data-slug="${esc(m.slug)}">${esc(m.title)}</span>
            <div class="ctx">${m.snippet}</div>
          </div>
          <button class="vault-ul-link" data-src="${esc(m.slug)}" type="button" title="Insert a [[wikilink]] to this note">Link it</button>
        </div>`).join("");
      el.querySelectorAll(".src[data-slug]").forEach((a) =>
        a.addEventListener("click", () => { selectedSlug = a.dataset.slug; renderTree(); loadDetail(a.dataset.slug); }));
      el.querySelectorAll(".vault-ul-link").forEach((b) =>
        b.addEventListener("click", () => linkMention(b.dataset.src, slug)));
    } catch { el.innerHTML = ""; }
  }

  async function linkMention(sourceSlug, targetSlug) {
    try {
      const enc = (s) => encodeURIComponent(s).replace(/%2F/g, "/");
      const r = await fetch(`/api/vault/node/${enc(sourceSlug)}`);
      if (!r.ok) throw new Error("load source");
      const src = await r.json();
      const targetTitle = titleForSlug(targetSlug);
      const newBody = (src.body || "").replace(/\s*$/, "") + `\n\nSee also [[${targetSlug}|${targetTitle}]]\n`;
      const put = await fetch(`/api/vault/node/${enc(sourceSlug)}`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ frontmatter: src.frontmatter, body: newBody, expectedHash: src.hash, message: `link ${sourceSlug} -> ${targetSlug}` }),
      });
      if (put.status === 409) { window.DCC.toast("That note changed — reopen and retry", "error"); return; }
      if (!put.ok) throw new Error("put " + put.status);
      window.DCC.toast("Linked");
      await Promise.all([loadStatus(), loadList()]);
      loadDetail(selectedSlug);
      refreshTimeline();
    } catch (e) { window.DCC.toast("Could not link", "error"); }
  }

  // ── Rich media (Phase B3) ──
  // Swap the server-emitted `.vault-media` placeholders for real elements, using
  // node.media (built server-side from the manifests). img/audio/video/iframe by
  // kind; cloud-only tiers that aren't provisioned yet degrade to a placeholder.
  function upgradeMedia(container, node) {
    const media = (node && node.media) || {};
    const bodyEl = container.querySelector(".vault-body-md");
    const phs = Array.from(container.querySelectorAll(".vault-media[data-media-hash]"));
    // An album node with several members flows its media as a thumbnail grid.
    if (bodyEl && phs.length > 1 && node && node.frontmatter && node.frontmatter.type === "album") {
      bodyEl.classList.add("vault-album");
    }
    phs.forEach((ph) => {
      const hex = ph.getAttribute("data-media-hash");
      const alt = ph.getAttribute("data-media-alt") || "";
      ph.replaceWith(buildMediaEl(hex, alt, media[hex]));
    });
  }

  function mediaUrl(hex, variant) {
    return `/api/vault/media/${encodeURIComponent(hex)}${variant ? "?variant=" + variant : ""}`;
  }

  function mediaPlaceholder(icon, text) {
    const d = document.createElement("div");
    d.className = "vault-media-ph";
    d.innerHTML = `<span class="ic">${icon}</span><span></span>`;
    d.lastChild.textContent = text;
    return d;
  }

  function wrapFigure(el, caption) {
    const fig = document.createElement("figure");
    fig.className = "vault-figure";
    fig.appendChild(el);
    if (caption) { const fc = document.createElement("figcaption"); fc.textContent = caption; fig.appendChild(fc); }
    return fig;
  }

  function buildMediaEl(hex, alt, meta) {
    if (!meta || meta.missing) return mediaPlaceholder("⚠️", alt || "media not found");
    if (meta.locked) return mediaPlaceholder("🔒", "locked media");
    if (!meta.available) {
      const label = alt || meta.filename || "media";
      const cloudOnly = meta.tiers && meta.tiers.cold && !meta.tiers.warm && !meta.tiers.lowres;
      return cloudOnly
        ? mediaPlaceholder("❄️", `${label} — in deep freeze (restore via CLI)`)
        : mediaPlaceholder("☁️", `${label} — stored in cloud (not yet provisioned)`);
    }
    const caption = alt && alt !== meta.filename ? alt : "";
    if (meta.kind === "image") {
      const img = document.createElement("img");
      img.className = "vault-img"; img.loading = "lazy";
      img.alt = alt || meta.filename || ""; img.src = mediaUrl(hex, "auto");
      img.addEventListener("click", () => openLightbox(mediaUrl(hex, "auto"), img.alt));
      return wrapFigure(img, caption);
    }
    if (meta.kind === "audio") {
      const a = document.createElement("audio");
      a.className = "vault-audio"; a.controls = true; a.preload = "metadata"; a.src = mediaUrl(hex, "auto");
      return wrapFigure(a, caption);
    }
    if (meta.kind === "video") {
      const t = meta.tiers || {};
      const noteEl = (text) => { const n = document.createElement("div"); n.className = "vault-media-note"; n.textContent = text; return n; };
      // Only stream when a genuinely playable tier exists (original or the R2
      // 720p derivative). A lowres-only video is a JPEG poster, not a source.
      if (t.inline || t.lfs || t.warm) {
        const v = document.createElement("video");
        v.className = "vault-video"; v.controls = true; v.preload = "metadata"; v.src = mediaUrl(hex, "auto");
        if (t.lowres) v.poster = mediaUrl(hex, "lowres");
        const fig = wrapFigure(v, caption);
        if (t.cold) fig.appendChild(noteEl("Full-res original in deep freeze; restore via CLI."));
        return fig;
      }
      const label = caption || meta.filename || "video";
      if (t.lowres) {
        const img = document.createElement("img");
        img.className = "vault-img"; img.loading = "lazy"; img.alt = label; img.src = mediaUrl(hex, "lowres");
        const fig = wrapFigure(img, caption);
        fig.appendChild(noteEl(t.cold ? "Video in deep freeze; restore via CLI to play." : "Video stored in cloud (not yet provisioned)."));
        return fig;
      }
      return mediaPlaceholder(t.cold ? "❄️" : "☁️", `${label} — ${t.cold ? "in deep freeze (restore via CLI)" : "stored in cloud (not yet provisioned)"}`);
    }
    if (meta.kind === "pdf") {
      const frame = document.createElement("iframe");
      frame.className = "vault-pdf"; frame.src = mediaUrl(hex, "auto");
      frame.setAttribute("title", alt || meta.filename || "PDF");
      const fig = wrapFigure(frame, caption);
      const dl = document.createElement("a");
      dl.className = "vault-media-dl"; dl.href = mediaUrl(hex, "original");
      dl.target = "_blank"; dl.rel = "noopener noreferrer";
      dl.textContent = `Open ${meta.filename || "PDF"} ↗`;
      fig.appendChild(dl);
      return fig;
    }
    // Generic file -> a download link.
    const a = document.createElement("a");
    a.className = "vault-file"; a.href = mediaUrl(hex, "original");
    a.target = "_blank"; a.rel = "noopener noreferrer";
    a.textContent = `📎 ${meta.filename || alt || "file"}`;
    return a;
  }

  function openLightbox(src, alt) {
    let box = document.getElementById("vault-lightbox");
    if (!box) {
      box = document.createElement("div");
      box.id = "vault-lightbox"; box.className = "vault-lightbox";
      box.addEventListener("click", closeLightbox);
      document.body.appendChild(box);
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeLightbox(); });
    }
    box.innerHTML = "";
    const img = document.createElement("img");
    img.src = src; img.alt = alt || "";
    box.appendChild(img);
    box.style.display = "flex";
  }
  function closeLightbox() {
    const box = document.getElementById("vault-lightbox");
    if (box) { box.style.display = "none"; box.innerHTML = ""; }
  }

  // ── View mode: Explorer (tree + reading) <-> Timeline (B4a) ──
  // Timeline mode stacks the signature timeline above the SAME reading pane, so
  // clicking a dot renders that note below without leaving the timeline. CSS
  // (#vault-body.tl-mode) does the layout flip; this just toggles the class,
  // updates the segmented control, and renders the active view.
  function setView(mode) {
    // If the segmented control is used while the canvas is open, tear the canvas
    // down first. Otherwise canvas-mode CSS masks the tl-mode/explorer switch and
    // the control looks dead (viewMode would desync from what's on screen).
    if (inCanvas()) teardownCanvas();
    viewMode = mode === "timeline" || mode === "graph" ? mode : "explorer";
    const body = document.getElementById("vault-body");
    if (body) {
      body.classList.toggle("tl-mode", viewMode === "timeline");
      body.classList.toggle("gr-mode", viewMode === "graph");
    }
    document.querySelectorAll("#vault-viewtoggle .vault-vbtn").forEach((b) =>
      b.classList.toggle("active", b.dataset.view === viewMode));
    if (viewMode === "timeline") { if (window.VaultTimeline) window.VaultTimeline.render(); }
    else if (viewMode === "graph") {
      // Hand the graph the currently-open note first, so its selected ring and
      // local-hop mode start in step with the reading pane instead of drifting.
      if (window.VaultGraph) { window.VaultGraph.setSelected(selectedSlug); window.VaultGraph.render(); }
    }
    else renderTree();
  }

  // The timeline AND graph endpoints' payloads change on any write or unlock, so
  // drop both caches and re-render whichever we're actually looking at. Kept as
  // one function because every call site wants both: a write that adds an edge
  // changes the graph exactly as much as it changes the timeline, and letting the
  // graph keep a stale cache is how you get a node whose links do not match the
  // note open right beneath it.
  function refreshTimeline() {
    if (window.VaultTimeline) {
      window.VaultTimeline.invalidate();
      if (viewMode === "timeline") window.VaultTimeline.render();
    }
    if (window.VaultGraph) {
      window.VaultGraph.invalidate();
      if (viewMode === "graph") window.VaultGraph.render();
    }
  }

  // ── Search / switcher / saved-view bridge (B5, consumed by VaultSearch) ──
  // Open a note from anywhere (a search hit, a ⌘K jump, an orphan row): make the
  // Mycelium tab active, drop out of canvas + into the explorer reading surface,
  // then select + load. loadDetail fetches the node directly, so it works even
  // before the tab's node list finishes reloading.
  // Mycelium is retired from navigation. Note-opening bridges stay inert there
  // instead of switching the page; the vault, its APIs and journals remain.
  const vaultRetired = () => !!(window.DCC && DCC.nav && DCC.nav.isRetired("vault"));
  function openSlug(slug) {
    if (vaultRetired()) return;
    const btn = document.getElementById("vault-tab-btn");
    if (btn && !vaultTabActive()) btn.click();
    if (inCanvas()) teardownCanvas();
    if (viewMode !== "explorer") setView("explorer");
    selectedSlug = slug;
    renderTree();
    loadDetail(slug);
  }

  // Serialize the current view surface + filter into a saved-view query.
  function captureView() {
    return { surface: viewMode, query: { type: activeType || "" }, sort: "" };
  }

  // Apply a saved (or built-in) view: activate the tab, set the type filter, then
  // switch to the view's surface. setView renders the surface (explorer filters by
  // activeType; the timeline shows the whole axis).
  function applyView(view) {
    if (!view || vaultRetired()) return;
    const btn = document.getElementById("vault-tab-btn");
    if (btn && !vaultTabActive()) btn.click();
    if (inCanvas()) teardownCanvas();
    const type = (view.query && view.query.type) || "";
    activeType = type;
    const sel = document.getElementById("vault-type-filter");
    if (sel) sel.value = type;
    setView(view.surface === "timeline" || view.surface === "graph" ? view.surface : "explorer");
  }

  // ── Focused thread canvas (B4b) ──
  // Entered from the timeline (a thread's "Open as canvas" affordance), NOT from
  // the segmented control: it's a drill-down that returns to the timeline. In
  // canvas mode #vault-body gets .canvas-mode (CSS hides the tree + timeline and
  // fills the area with #vault-canvas); the reading pane (#vault-detail) is reused
  // as a slide-in drawer (.reading-open) when a card is clicked.
  function vaultBody() { return document.getElementById("vault-body"); }
  function openReadingDrawer() { const b = vaultBody(); if (b) b.classList.add("reading-open"); }
  function closeReadingDrawer() { const b = vaultBody(); if (b) b.classList.remove("reading-open"); }
  function inCanvas() { const b = vaultBody(); return !!(b && b.classList.contains("canvas-mode")); }

  function enterCanvas(payload) {
    if (!window.VaultCanvas || !payload || !payload.nodes || !payload.nodes.length) return;
    const b = vaultBody();
    if (b) { b.classList.add("canvas-mode"); b.classList.remove("reading-open"); }
    window.VaultCanvas.open(payload);
  }
  function teardownCanvas() {
    const b = vaultBody();
    if (b) { b.classList.remove("canvas-mode"); b.classList.remove("reading-open"); }
    if (window.VaultCanvas) window.VaultCanvas.close();
  }
  function exitCanvas() {
    teardownCanvas();
    // Canvas is always entered from the timeline; make sure it's showing again
    // (the thread stays selected — the timeline keeps its own state).
    if (viewMode === "timeline" && window.VaultTimeline) window.VaultTimeline.render();
  }

  // ── Data loading ──

  async function loadOntology() {
    try {
      const r = await fetch("/api/vault/ontology");
      if (!r.ok) return;
      const data = await r.json();
      tagColors = data.tagColors || {};
      if (data.unmapped) unmappedColor = data.unmapped;
    } catch (e) { /* colors are best-effort */ }
  }

  async function loadStatus() {
    try {
      const r = await fetch("/api/vault/status");
      if (!r.ok) throw new Error("status " + r.status);
      const data = await r.json();
      setStatusPill((data.sync && data.sync.status) || "unknown");
      unlock.unlocked = !!data.sensitiveUnlocked;
      unlock.pinConfigured = !!data.pinConfigured;
      const summary = document.getElementById("vault-summary");
      if (summary) {
        const v = data.vault || {};
        let txt = v.totalNodes != null ? `${v.totalNodes} notes · ${v.totalEdges} links` : "vault not ready";
        const sc = data.scale;
        if (sc && sc.warn) {
          txt += "  ⚠️ scale";
          summary.title = "Scale sentinel: " + sc.warnReasons.join("; ") + " — see docs/vault-scale-notes.md";
        } else if (sc) {
          summary.title = `boot ${sc.initMs}ms · ${(sc.diskBytes / 1048576).toFixed(1)} MB · ${sc.searchDocs} indexed`;
        }
        summary.textContent = txt;
      }
    } catch (e) { setStatusPill("unknown"); }
  }

  async function loadList() {
    try {
      const r = await fetch("/api/vault/nodes");
      if (!r.ok) throw new Error("list " + r.status);
      allNodes = await r.json();
      populateTypeFilter();
      renderTree();
    } catch (e) {
      const el = document.getElementById("vault-tree");
      if (el) el.innerHTML = `<div style="padding:14px;color:var(--red, #ef4444)">Error: ${esc(e.message)}</div>`;
    }
  }

  async function loadDetail(slug) {
    if (!slug) { renderDetail(null); return; }
    if (window.VaultJournalWorkspace) window.VaultJournalWorkspace.prepare(slug);
    // Keep the graph's selected ring (and its local-hop root) pointed at whatever
    // the reading pane is showing, however we got here — tree click, wikilink,
    // search hit, ⌘K jump. Cheap no-op when the graph has never been mounted.
    if (window.VaultGraph) window.VaultGraph.setSelected(slug);
    // In canvas mode the reading pane is a drawer: any navigation to a note
    // (card header, or a wikilink/backlink click inside a card) reveals it.
    if (inCanvas()) openReadingDrawer();
    // Sensitive notes: show the locked placeholder (with the Unlock affordance)
    // unless this session is PIN-unlocked — then fetch and render like any note.
    if (isSensitive(slug) && !unlock.unlocked) {
      const cached = allNodes.find((n) => n.slug === slug) || { slug, frontmatter: {} };
      renderSensitivePlaceholder(cached);
      return;
    }
    try {
      const r = await fetch(`/api/vault/node/${encodeURIComponent(slug).replace(/%2F/g, "/")}`);
      if (r.status === 403) { // unlock expired between list and fetch
        unlock.unlocked = false;
        const cached = allNodes.find((n) => n.slug === slug) || { slug, frontmatter: {} };
        renderSensitivePlaceholder(cached);
        return;
      }
      if (r.status === 404) { renderDetail(null); return; }
      if (!r.ok) throw new Error("detail " + r.status);
      renderDetail(await r.json());
    } catch (e) {
      const el = document.getElementById("vault-detail");
      if (el) el.innerHTML = `<div style="color:var(--red, #ef4444)">Error: ${esc(e.message)}</div>`;
    }
  }

  async function flushNow() {
    try {
      const r = await fetch("/api/vault/flush", { method: "POST" });
      const data = await r.json();
      setStatusPill((data && data.status) || "unknown");
    } catch (e) { setStatusPill("offline"); }
  }

  async function refreshAll() {
    await loadOntology();
    await Promise.all([loadStatus(), loadList()]);
    if (selectedSlug) loadDetail(selectedSlug);
    if (viewMode === "timeline" || viewMode === "graph") refreshTimeline();
  }

  // After a write (capture/new/edit/daily): refresh list+status, then select the
  // written node. Skips the ontology reload on purpose — it's an O(all-nodes)
  // server loop and one write rarely changes the tag palette; a brand-new tag
  // shows in the unmapped gray until the next Refresh/tab-open (both reload it).
  async function afterWrite(slug) {
    await Promise.all([loadStatus(), loadList()]);
    if (slug) { selectedSlug = slug; renderTree(); loadDetail(slug); }
    refreshTimeline();
  }

  // `sketch` opens the day's journal straight into its full-screen sketchbook.
  // With no network, the vault cannot answer. The Library keeps the same day
  // journal on this device and syncs it later, so open the day there instead.
  function openDailyInLibrary(date, sketch) {
    const now = new Date(), two = (n) => String(n).padStart(2, "0");
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? date
      : (typeof __todayDate !== "undefined" && __todayDate) || `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
    window.location.assign(`/library?day=${day}${sketch ? "&sketch=1" : ""}`);
  }

  async function openDaily(date, { sketch = false } = {}) {
    if (navigator.onLine === false) { openDailyInLibrary(date, sketch); return; }
    try {
      const options = { method: "POST" };
      if (date) {
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify({ date });
      }
      let r;
      try { r = await fetch("/api/vault/daily", options); }
      catch (_networkError) { openDailyInLibrary(date, sketch); return; }
      const d = await r.json();
      // The personal vault is for its owner only. Other accounts keep the day
      // journal in their own Library (this device plus their sync target).
      if (r.status === 403 && !d.sensitive) {
        const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? `?day=${date}` : "";
        window.location.assign("/library" + day);
        return;
      }
      if (!r.ok) throw new Error(d.error || "daily note failed");
      if (date) window.VaultEditor.openEdit(d.node, { sketch });
      else await afterWrite(d.slug);
      // No pop-up over the canvas: the sketchbook is the confirmation.
      if (sketch) return;
      const day = date || "today";
      window.DCC.toast(d.created ? `Created journal for ${day}` : `Opened journal for ${day}`);
    } catch (e) { window.DCC.toast(e.message, "error"); }
  }

  window.DCC.openDayJournal = openDaily;
  // Always a dated open (today when none is given), so the editor mounts.
  window.DCC.openDaySketchbook = (date) => {
    const now = new Date(), two = (n) => String(n).padStart(2, "0");
    const today = (typeof __todayDate !== "undefined" && __todayDate) || `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
    return openDaily(date || today, { sketch: true });
  };

  const vaultTabActive = () => { const t = document.getElementById("tab-vault"); return t && t.classList.contains("active"); };

  if (window.DCC && DCC.tabs) DCC.tabs.register("vault", refreshAll);

  // ── Wiring ──
  document.addEventListener("DOMContentLoaded", function () {
    // Hand the editor its data bridge (the tab owns the node list + tag colors).
    if (window.VaultEditor) window.VaultEditor.init({
      getNodes: () => allNodes,
      getTagColors: () => tagColors,
      getUnmapped: () => unmappedColor,
      onSaved: (slug) => afterWrite(slug),
    });

    // Journal entries reuse the same reading pane and the existing vault write
    // path. The workspace only owns layout, references, outline, and lifecycle.
    if (window.VaultJournalWorkspace) window.VaultJournalWorkspace.init({
      openSlug: (slug) => openSlug(slug),
      editNode: (node) => window.VaultEditor && window.VaultEditor.openEdit(node),
      onClose: () => {
        selectedSlug = null;
        renderTree();
        renderDetail(null);
        if (inCanvas()) closeReadingDrawer();
      },
    });

    // Timeline (B4a): clicking a dot loads that note into the reading pane below;
    // a selected thread can open the B4b focused canvas.
    if (window.VaultTimeline) window.VaultTimeline.init({
      onSelect: (slug) => { selectedSlug = slug; loadDetail(slug); },
      onOpenCanvas: (payload) => enterCanvas(payload),
    });

    // Graph (B7): same contract as the timeline — clicking a node loads that note
    // into the shared reading pane below, no second renderer.
    if (window.VaultGraph) window.VaultGraph.init({
      onSelect: (slug) => { selectedSlug = slug; loadDetail(slug); },
      esc: (s) => esc(s),
      emojiFor: (node) => emojiFor(node),
    });

    // Canvas (B4b): reuses the tab's body renderer + tag pills + reading pane. A
    // card click pops the full note into the reading drawer; Back exits to the
    // timeline.
    if (window.VaultCanvas) window.VaultCanvas.init({
      // Split render into (a) the expensive parse+sanitize (bodyHtml) the canvas
      // memoizes per card, and (b) the cheap DOM upgrade+wire (wireBody) it re-runs
      // on every mount. Both go through the same shared path as the reading pane.
      bodyHtml: (node) => noteBodyHtml(node),
      wireBody: (root, node) => { upgradeMedia(root, node); wireLinkClicks(root); },
      tagPills: (tags) => tagPills(tags),
      emojiFor: (node) => emojiFor(node),
      esc: (s) => esc(s),
      onSelect: (slug) => { selectedSlug = slug; loadDetail(slug); openReadingDrawer(); },
      onExit: () => exitCanvas(),
    });

    // Search + saved views + quick-switcher (B5). VaultSearch owns those UIs; the
    // tab hands it the bridge to open notes and capture/apply view state.
    if (window.VaultSearch) window.VaultSearch.init({
      esc: (s) => esc(s),
      openSlug: (slug) => openSlug(slug),
      captureView: () => captureView(),
      applyView: (view) => applyView(view),
    });

    // Resurfacing + weekly review (B6): the panel that closes the loop. Reuses the
    // tab's openSlug + the B5 one-click linkMention; promote defers to the editor.
    if (window.VaultReview) window.VaultReview.init({
      esc: (s) => esc(s),
      openSlug: (slug) => openSlug(slug),
      linkMention: (src, tgt) => linkMention(src, tgt),
    });

    const readingClose = document.getElementById("vault-reading-close");
    if (readingClose) readingClose.addEventListener("click", closeReadingDrawer);

    // Escape in canvas mode closes the reading drawer first, then exits to the
    // timeline. Bail when the lightbox or editor own the Escape (they close first).
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !vaultTabActive() || !inCanvas()) return;
      const lb = document.getElementById("vault-lightbox");
      if (lb && lb.style.display === "flex") return;
      const ov = document.getElementById("vault-editor-overlay");
      if (ov && ov.classList.contains("open")) return;
      e.preventDefault();
      const b = vaultBody();
      if (b && b.classList.contains("reading-open")) closeReadingDrawer();
      else exitCanvas();
    });

    // Explorer <-> Timeline segmented control.
    document.querySelectorAll("#vault-viewtoggle .vault-vbtn").forEach((b) =>
      b.addEventListener("click", () => setView(b.dataset.view)));

    const typeFilter = document.getElementById("vault-type-filter");
    if (typeFilter) typeFilter.addEventListener("change", () => { activeType = typeFilter.value; renderTree(); });

    const captureBtn = document.getElementById("vault-capture-btn");
    if (captureBtn) captureBtn.addEventListener("click", () => window.VaultEditor && window.VaultEditor.openCapture());
    const newBtn = document.getElementById("vault-new-btn");
    if (newBtn) newBtn.addEventListener("click", () => window.VaultEditor && window.VaultEditor.openNew());
    const dailyBtn = document.getElementById("vault-daily-btn");
    if (dailyBtn) dailyBtn.addEventListener("click", () => openDaily());

    const refreshBtn = document.getElementById("vault-refresh-btn");
    if (refreshBtn) refreshBtn.addEventListener("click", refreshAll);

    const flushBtn = document.getElementById("vault-flush-btn");
    if (flushBtn) flushBtn.addEventListener("click", flushNow);

    // `j` opens today's journal — only inside the vault tab, not while typing or
    // with the editor open.
    document.addEventListener("keydown", (e) => {
      if (e.key !== "j" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!vaultTabActive()) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const ov = document.getElementById("vault-editor-overlay");
      if (ov && ov.classList.contains("open")) return;
      e.preventDefault(); openDaily();
    });

    document.addEventListener("vault-changed", () => {
      if (vaultRetired()) return;
      loadStatus();
      loadList();
      if (selectedSlug) loadDetail(selectedSlug);
      refreshTimeline();
      if (window.VaultSearch) window.VaultSearch.refresh();
    });
    document.addEventListener("vault-sync-status", (e) => {
      setStatusPill((e.detail && e.detail.status) || "unknown");
    });

    // PWA share_target landed a note in inbox/ then redirected here.
    try {
      const p = new URLSearchParams(location.search);
      if (p.get("vault_share") === "ok") {
        window.DCC.toast("Shared to your vault inbox");
        const btn = document.getElementById("vault-tab-btn");
        if (btn && !vaultRetired()) btn.click();
        history.replaceState(null, "", location.pathname);
      } else if (p.get("vault_share") === "err") {
        window.DCC.toast("Share failed to save", "error");
        history.replaceState(null, "", location.pathname);
      }
    } catch {}

    // No boot read for a retired, never-shown panel.
    if (!vaultRetired()) loadOntology().then(loadStatus).then(loadList);
  });
})();
