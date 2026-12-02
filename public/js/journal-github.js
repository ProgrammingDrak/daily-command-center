// Sync target: the person's own GitHub repository.
//
// The browser talks to GitHub directly with the person's token. A journal never
// goes through the DCC server on this path, and DCC never gets the token. The
// token stays on this device (see library-workspace.js).
//
// One journal is one Markdown file: `journal/2026/2026-12-03.md`. The details
// are a frontmatter block, one `key: <JSON value>` on each line. That is also
// valid YAML, so other tools can read the file.
//
// The target has the same functions as the targets in journal-targets.js.
/* global TextEncoder, TextDecoder, btoa, atob */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && root.document) root.JournalGitHub = api;
})(typeof window === "undefined" ? globalThis : window, function (root) {
  "use strict";
  const API = "https://api.github.com";
  const NOTE_MAX_BYTES = 4 * 1024 * 1024;
  const DAY_RE = /^journal\/\d{4}\/\d{4}-\d{2}-\d{2}$/;
  const NOTEBOOK_RE = /^journal\/\d{4}\/notebooks\/[a-z0-9][a-z0-9-]{2,95}$/;
  const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
  const isSlug = (slug) => typeof slug === "string" && (DAY_RE.test(slug) || NOTEBOOK_RE.test(slug));
  const fail = (message, status, extra = {}) => Object.assign(new Error(message), { status, ...extra });

  // "owner/name", or the address of the repository page.
  function parseRepo(text) {
    const value = String(text || "").trim()
      .replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    return REPO_RE.test(value) && !/\/\.{1,2}$/.test(value) ? value : null;
  }
  const cleanToken = (text) => {
    const value = String(text || "").trim();
    return /^[\x21-\x7e]{8,255}$/.test(value) ? value : null;
  };

  // The same hash as DCC Cloud, so a journal keeps its hash in each target.
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    return value;
  }
  const bytesOf = (text) => new TextEncoder().encode(text);
  async function hashOf(frontmatter, body) {
    const digest = await root.crypto.subtle.digest("SHA-256", bytesOf(JSON.stringify(canonical(frontmatter)) + "\n" + body));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  }
  function toBase64(text) {
    const bytes = bytesOf(text);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  function fromBase64(base64) {
    const binary = atob(String(base64 || "").replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  const plainKey = (key) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key);
  function encodeNote(frontmatter, body) {
    const fm = canonical(frontmatter);
    const lines = Object.keys(fm).map((key) => `${plainKey(key) ? key : JSON.stringify(key)}: ${JSON.stringify(fm[key])}`);
    return `---\n${lines.join("\n")}\n---\n${body}`;
  }
  // A file that a person changed by hand can have plain YAML words. A value
  // that is not JSON is read as text.
  function decodeNote(text) {
    const source = String(text ?? "");
    const open = /^---\r?\n/.exec(source);
    if (!open) return { frontmatter: {}, body: source };
    const close = /\r?\n---(\r?\n|$)/.exec(source.slice(open[0].length - 1));
    if (!close) return { frontmatter: {}, body: source };
    const headEnd = open[0].length - 1 + close.index;
    const frontmatter = {};
    // `partial`: the block has a line that is not `key: value` (for example, a
    // YAML list on more than one line). A write would lose it.
    let partial = false;
    for (const line of source.slice(open[0].length, headEnd).split(/\r?\n/)) {
      const match = /^("(?:[^"\\]|\\.)*"|[^:\s][^:]*):\s?(.*)$/.exec(line);
      if (!match) { if (line.trim()) partial = true; continue; }
      let key = match[1];
      if (key[0] === '"') { try { key = JSON.parse(key); } catch { /* keep the text */ } }
      if (key === "__proto__") { partial = true; continue; }
      let value = match[2];
      try { value = JSON.parse(match[2]); } catch { value = match[2].trim(); }
      frontmatter[key] = value;
    }
    return { frontmatter, body: source.slice(headEnd + close[0].length), ...(partial ? { partial } : {}) };
  }
  async function normalize(slug, frontmatter, body) {
    if (!isSlug(slug)) throw fail("This address is not a day journal or a notebook", 400);
    if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) throw fail("frontmatter must be an object", 400);
    if (typeof body !== "string") throw fail("body must be text", 400);
    const fm = { ...frontmatter, type: "journal" };
    const text = encodeNote(fm, body);
    if (bytesOf(text).length > NOTE_MAX_BYTES)
      throw fail("This journal is too large to sync. Remove a drawing page and try again", 413, { code: "note_too_large" });
    return { node: { slug, frontmatter: fm, body, hash: await hashOf(fm, body) }, text };
  }
  const slugWord = (title) =>
    String(title).toLowerCase().replace(/['"]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "untitled";
  // eslint-disable-next-line no-control-regex
  const cleanTitle = (title) => String(title ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  const validDate = (date) =>
    typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(date + "T12:00:00Z").toISOString().slice(0, 10) === date;

  // One request to GitHub. A bad response throws an Error with `.status`.
  function caller({ token, fetch = root.fetch, api = API }) {
    return async function call(method, path, body) {
      let res;
      try {
        res = await fetch(api + path, {
          method,
          // The browser must not answer from its cache: an old file version
          // makes a false conflict.
          cache: "no-store",
          headers: {
            Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28",
            ...(body === undefined ? {} : { "Content-Type": "application/json" })
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
      } catch {
        throw fail("Could not connect to GitHub. Changes stay on this device");
      }
      if (res.ok) return res.status === 204 ? null : res.json();
      const data = await res.json().catch(() => ({}));
      const limited = res.status === 429 || (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(data.message || "")));
      const message = limited ? "GitHub got too many requests. Sync starts again later"
        : res.status === 401 ? "GitHub did not accept the token. Connect GitHub again in Storage"
        : res.status === 403 ? "The token cannot change this repository. Give it Contents: Read and write"
        : res.status === 404 ? "not found"
        : res.status === 409 || res.status === 422 ? "conflict"
        : `GitHub is not available now (${res.status}). Changes stay on this device`;
      throw fail(message, limited ? 429 : res.status, { github: String(data.message || "").slice(0, 200) });
    };
  }

  // Check the token and the repository before the Library uses them.
  async function check({ token, repo, fetch, api }) {
    const name = parseRepo(repo), key = cleanToken(token);
    if (!name) throw fail("Type the repository as owner/name", 400);
    if (!key) throw fail("Paste the token from GitHub", 400);
    let found;
    try {
      found = await caller({ token: key, fetch, api })("GET", `/repos/${name}`);
    } catch (error) {
      if (error.status === 404) throw fail("GitHub cannot find this repository with this token. Give the token access to it", 404);
      if (error.status === 401) throw fail("GitHub did not accept the token. Make a new token and paste it again", 401);
      throw error;
    }
    if (found.private !== true) throw fail("This repository is public. Use a private repository for your journals", 400);
    if (found.archived) throw fail("This repository is archived. GitHub does not accept changes to it", 400);
    if (found.permissions && found.permissions.push === false) throw fail("Your GitHub account cannot write to this repository", 403);
    return { token: key, repo: String(found.full_name || name), branch: String(found.default_branch || "main") };
  }

  // `index` is a plain object that the caller keeps between visits:
  // { <blob sha>: { slug, frontmatter, hash } }. With it, the list reads only
  // the files that changed.
  function create({ token, repo, branch = "main", fetch, api, index = {}, onIndex, notebook = root.JournalNotebook, today, randomTail } = {}) {
    if (!cleanToken(token) || !parseRepo(repo)) throw new Error("GitHub is not connected on this device");
    const call = caller({ token, fetch, api });
    const pathOf = (slug) => `/repos/${repo}/contents/${slug.split("/").map(encodeURIComponent).join("/")}.md`;
    const ref = `?ref=${encodeURIComponent(branch)}`;
    const day = () => (typeof today === "function" ? today() : new Date().toISOString().slice(0, 10));
    const tail = () => (typeof randomTail === "function" ? randomTail()
      : Array.from(root.crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, "0")).join(""));
    let known = { ...index };
    const remember = (sha, node) => { known[sha] = { slug: node.slug, frontmatter: node.frontmatter, hash: node.hash }; };

    // The file as GitHub has it now: { sha, node }, or null.
    async function file(slug) {
      if (!isSlug(slug)) throw fail("not found", 404);
      let found;
      try { found = await call("GET", pathOf(slug) + ref); }
      catch (error) { if (error.status === 404) return null; throw error; }
      if (Array.isArray(found) || found.type !== "file") return null;
      // GitHub leaves out the content of a file larger than 1 MB.
      let content = found.content;
      if (!content && found.size > 0) content = (await call("GET", `/repos/${repo}/git/blobs/${found.sha}`)).content;
      const { frontmatter, body, partial } = decodeNote(fromBase64(content));
      const fm = { ...frontmatter, type: "journal" };
      const node = { slug, frontmatter: fm, body, hash: await hashOf(fm, body) };
      remember(found.sha, node);
      return { sha: found.sha, node, partial: partial === true };
    }
    async function put(slug, frontmatter, body, sha) {
      const { node, text } = await normalize(slug, frontmatter, body);
      const out = await call("PUT", pathOf(slug), { message: `journal ${slug}`, content: toBase64(text), branch, ...(sha ? { sha } : {}) });
      if (out?.content?.sha) remember(out.content.sha, node);
      return node;
    }
    // Find or make. A file that is there is not changed.
    async function make(slug, frontmatter, body) {
      let current = await file(slug);
      if (!current) {
        try { return { slug, node: await put(slug, frontmatter, body), created: true }; }
        catch (error) {
          // A second device made the file between the read and the write.
          if (error.status !== 409 && error.status !== 422) throw error;
          current = await file(slug);
          if (!current) throw error;
        }
      }
      return { slug, node: current.node, created: false };
    }
    const unreadable = () =>
      fail("The details of this journal were changed on GitHub in a form that DCC cannot keep. Write them as one key: value on each line", 400);
    async function write(record) {
      if (typeof record.hash !== "string" || !record.hash) throw fail("expectedHash required", 400);
      // GitHub can refuse a write when a different file changed at the same
      // moment. If this journal is the same after that, the write is tried again.
      for (let attempt = 0; ; attempt++) {
        const current = await file(record.slug);
        if (!current) throw fail("not found", 404);
        if (current.node.hash !== record.hash) throw fail("conflict", 409, { currentHash: current.node.hash });
        if (current.partial) throw unreadable();
        // GitHub refuses the write if the file changed after the read.
        try {
          const node = await put(record.slug, record.frontmatter, record.body, current.sha);
          return { slug: node.slug, hash: node.hash };
        } catch (error) {
          if (error.status !== 409 && error.status !== 422) throw error;
          if (attempt >= 2) throw fail("conflict", 409);
        }
      }
    }

    return {
      repo, branch,
      async list() {
        let tree;
        try { tree = await call("GET", `/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`); }
        catch (error) {
          // A repository with no commit has no tree. Each other error is an error:
          // an empty list would make the Library remove its clean local copies.
          if (error.status === 409 && /empty/i.test(error.github || "")) return [];
          if (error.status === 404) throw fail("GitHub cannot find the repository or its branch. Connect GitHub again in Storage", 404);
          throw error;
        }
        if (!tree || !Array.isArray(tree.tree) || tree.truncated) throw fail("GitHub did not give the full list of journals", 502);
        const files = tree.tree.filter((item) => item.type === "blob" && /\.md$/.test(item.path) && isSlug(item.path.slice(0, -3)));
        const next = {}, nodes = [];
        for (let i = 0; i < files.length; i += 6)
          await Promise.all(files.slice(i, i + 6).map(async (item) => {
            const slug = item.path.slice(0, -3);
            let entry = known[item.sha];
            if (!entry || entry.slug !== slug) {
              const current = await file(slug);
              if (!current) return;
              entry = { slug, frontmatter: current.node.frontmatter, hash: current.node.hash };
              next[current.sha] = entry;
            } else next[item.sha] = entry;
            nodes.push({ slug, frontmatter: entry.frontmatter, hash: entry.hash });
          }));
        known = next;
        if (typeof onIndex === "function") await onIndex({ ...known });
        return nodes.sort((a, b) => a.slug.localeCompare(b.slug));
      },
      async read(slug) {
        const current = await file(slug);
        if (!current) throw fail("not found", 404);
        return current.node;
      },
      write,
      // Give the repository a journal that it does not have, in one write.
      // A file that is there is not changed: `created` is false.
      adopt: (record) => make(record.slug, record.frontmatter, record.body),
      // A file that is already gone counts as deleted. Git keeps the old versions.
      async remove(slug, expectedHash) {
        const current = await file(slug);
        if (!current) return;
        if (expectedHash && current.node.hash !== expectedHash) throw fail("conflict", 409);
        try { await call("DELETE", pathOf(slug), { message: `delete journal ${slug}`, sha: current.sha, branch }); }
        catch (error) { if (error.status !== 404) throw error; }
        delete known[current.sha];
      },
      createDay(date) {
        const value = date === undefined ? day() : date;
        if (!validDate(value)) throw fail("date must be YYYY-MM-DD", 400);
        return make(`journal/${value.slice(0, 4)}/${value}`, { type: "journal", title: value, date: value }, "");
      },
      createNotebook({ title, slug, body } = {}) {
        const name = cleanTitle(title);
        if (!name) throw fail("title required", 400);
        const created = day();
        if (slug !== undefined && !NOTEBOOK_RE.test(String(slug))) throw fail("slug is not a notebook address", 400);
        const address = slug === undefined ? `journal/${created.slice(0, 4)}/notebooks/${slugWord(name)}-${tail()}` : slug;
        return make(address, { type: "journal", journal_kind: "notebook", title: name, created }, typeof body === "string" ? body : "");
      },
      // Add drawing pages from one journal to another journal.
      async sendPages({ target, pages, position, expectedHash } = {}) {
        if (!isSlug(target)) throw fail("target must be a journal", 400);
        if (typeof pages !== "string" || !pages) throw fail("pages required", 400);
        if (position !== "start" && position !== "end") throw fail("position must be start or end", 400);
        if (!notebook) throw fail("Drawing pages are not available here", 400);
        let added;
        try { added = notebook.unpack(pages).pages.length; }
        catch (error) { throw fail(error.message, 400); }
        // A second device can save between the read and the write. Try again once.
        for (let attempt = 0; attempt < 2; attempt++) {
          const current = await file(target);
          if (!current) throw fail("target journal not found", 404);
          if (expectedHash && current.node.hash !== expectedHash) throw fail("conflict", 409, { currentHash: current.node.hash });
          if (current.partial) throw unreadable();
          let body;
          try { body = notebook.insertPages(current.node.body || "", pages, position); }
          catch (error) { throw fail(error.message, 400); }
          try {
            const node = await put(target, current.node.frontmatter, body, current.sha);
            return { slug: target, node, added };
          } catch (error) {
            if (error.status !== 409 && error.status !== 422) throw error;
          }
        }
        throw fail("conflict", 409);
      }
    };
  }

  return { API, NOTE_MAX_BYTES, create, check, parseRepo, cleanToken, hashOf, encodeNote, decodeNote, toBase64, fromBase64, isSlug };
});
