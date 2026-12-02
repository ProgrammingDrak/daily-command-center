// Sync targets: where the Library keeps the second copy of a journal.
//
//   vault   the owner's personal vault (fixed for the owner account)
//   cloud   DCC Cloud, the per-account store on the DCC server
//   device  no second copy. Journals stay on this device only.
//   github  the person's own GitHub repository (see journal-github.js). The
//           DCC server does not know about it. For the server, the account
//           is "device". The connection is a fact of each device.
//
// Each remote target has the same request and response shapes, so the Library
// has one sync loop.
(function (root, factory) {
  const api = factory(root ? root.JournalGitHub : require("./journal-github.js"));
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.JournalTargets = api;
})(typeof window === "undefined" ? null : window, function (GitHub) {
  "use strict";
  // The wording set for sync status. Change this one word to change the tone:
  // "plain", "short", or "warm".
  const SYNC_COPY = "plain";
  const COPY_SETS = {
    plain: {
      synced: (noun) => `Synced to ${noun}`,
      syncing: (noun) => `Syncing to ${noun}`,
      connected: (noun) => `${noun[0].toUpperCase()}${noun.slice(1)} connected`,
      checking: (noun) => `Checking ${noun}`,
      deviceOnly: "Only on this device",
      banner: "Your journals are only on this device. Set up sync to keep a second copy.",
      nudge: "Your journals had no second copy for 7 days. If you lose this device, you lose them. Set up sync or export a copy.",
      panelTitle: "Where your journals are kept"
    },
    short: {
      synced: (noun) => `In ${noun}`,
      syncing: (noun) => `Sending to ${noun}`,
      connected: (noun) => `${noun[0].toUpperCase()}${noun.slice(1)} ready`,
      checking: (noun) => `Checking ${noun}`,
      deviceOnly: "Device only",
      banner: "Device only. No second copy.",
      nudge: "7 days with no second copy. Set up sync or export.",
      panelTitle: "Journal storage"
    },
    warm: {
      synced: (noun) => `Safe in ${noun}`,
      syncing: (noun) => `Saving to ${noun}`,
      connected: (noun) => `${noun[0].toUpperCase()}${noun.slice(1)} is ready`,
      checking: (noun) => `Looking for ${noun}`,
      deviceOnly: "Kept on this device",
      banner: "Your journals live on this device only. Add sync to keep them safe.",
      nudge: "It is 7 days with no second copy of your journals. Add sync, or export a copy, to keep them safe.",
      panelTitle: "Your journal storage"
    }
  };
  const copy = COPY_SETS[SYNC_COPY];
  const SETTINGS_URL = "/api/journal-vault/settings";
  const NUDGE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
  const DEFS = {
    vault: {
      id: "vault", remote: true, noun: "vault", name: "Personal vault", base: "/api/vault",
      listUrl: "/api/vault/nodes?type=journal", headers: {}, attach: true, oldInk: true,
      about: "Your private vault. This is fixed for your account."
    },
    cloud: {
      id: "cloud", remote: true, noun: "DCC Cloud", name: "DCC Cloud", base: "/api/journal-vault",
      listUrl: "/api/journal-vault/nodes", headers: { "X-DCC-Journal": "1" }, attach: "device", oldInk: false,
      about: "A second copy in your DCC account. Text and drawings sync between your devices."
    },
    device: {
      id: "device", remote: false, noun: "this device", name: "This device only", attach: "device", oldInk: false,
      about: "No second copy. If you lose this device or clear the browser data, the journals are lost."
    },
    github: {
      id: "github", remote: true, noun: "GitHub", name: "Your own GitHub repository", attach: "device", oldInk: false,
      about: "A second copy in a private repository that you own. Your journals go from this device to GitHub directly. Photos stay on this device."
    }
  };
  // The values that the DCC server knows. "github" is "device" for the server.
  const serverId = (id) => (id === "github" ? "device" : id);
  const nodePath = (base, slug) => `${base}/node/` + String(slug).split("/").map(encodeURIComponent).join("/");

  // request(url, options) must throw an Error with `.status` for a bad response.
  function create(id, { request, github } = {}) {
    const def = DEFS[id];
    if (!def) throw new Error("Unknown sync target");
    if (!def.remote) return { ...def };
    if (id === "github") return { ...def, ...GitHub.create(github || {}) };
    const send = (url, method, body) =>
      request(url, {
        method,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...def.headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    const target = {
      ...def,
      list: () => request(def.listUrl),
      read: (slug) => request(nodePath(def.base, slug)),
      write: (record) =>
        send(nodePath(def.base, record.slug), "PUT", {
          frontmatter: record.frontmatter, body: record.body, expectedHash: record.hash, message: `journal ${record.slug}`
        }),
      // A note that is already gone counts as deleted. With `expectedHash`, the
      // target refuses (409) if it has a different version of the note.
      async remove(slug, expectedHash) {
        const guard = expectedHash ? `?expectedHash=${encodeURIComponent(expectedHash)}` : "";
        try { await send(nodePath(def.base, slug) + guard, "DELETE"); }
        catch (error) { if (error.status !== 404) throw error; }
      },
      createDay: (date) => send(`${def.base}/daily`, "POST", { date }),
      createNotebook: (payload) => send(`${def.base}/journal`, "POST", { kind: "notebook", ...payload }),
      sendPages: (payload) => send(`${def.base}/journal-pages`, "POST", payload)
    };
    return target;
  }
  const readSettings = (request) => request(SETTINGS_URL);
  const saveSettings = (request, syncTarget) =>
    request(SETTINGS_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-DCC-Journal": "1" },
      body: JSON.stringify({ syncTarget: serverId(syncTarget) })
    });
  const megabytes = (bytes) => {
    const mb = Number(bytes || 0) / (1024 * 1024);
    return mb > 0 && mb < 0.1 ? "less than 0.1 MB" : `${mb.toFixed(1)} MB`;
  };
  return { SYNC_COPY, COPY_SETS, copy, DEFS, NUDGE_AFTER_MS, create, readSettings, saveSettings, megabytes, serverId };
});
