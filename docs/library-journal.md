# Library and the one journal

`/library` (admin only) is one shelf of journals. **Journals** collects every
day, **Task journals** collects every task journal, and each **notebook** is
its own book. They all open in the same workspace and the same editor.

## One journal, everywhere

`JournalSurface.mount` (`public/js/journal-surface.js`) is the only way a
journal is mounted:

| Surface | Host | Saves to |
|---|---|---|
| Library day, notebook, task journal | `library-workspace.js` | device draft, then vault |
| Task journal in a task / "Photos & reflection" | `completion-memories.js` | vault note (vault owner) or `completion_memories.reflection` (other accounts) |
| Day journal in the vault editor | `vault-editor.js` | vault, on Save |

`JournalSurface.RULES` holds the options every journal shares (text plus
drawing pages). Hosts supply only where text loads and saves, where uploads go,
and which journals pages may be sent to.

Every journal has one body format: Markdown text, then the hidden drawing block
`JournalNotebook.pack` writes. In the vault they are `type: journal` notes:

- `journal/YYYY/YYYY-MM-DD`: a day
- `journal/YYYY/notebooks/<slug>`: a Library notebook (`journal_kind: notebook`)
- `journal/YYYY/tasks/<block id>`: a task journal (`journal_kind: task`, `task_block`)

The vault schema keeps journals under `journal/YYYY/`, so notebooks and task
journals live under the year they were made.

## Autosave (every journal)

`JournalSurface.AUTOSAVE` is one rule for every journal that saves itself:

- about 1.2 s after the pen lifts, if nothing else is drawn or typed;
- at least every 10 s during nonstop writing, between strokes;
- at once on **Minimize** or **Close** of the full-screen sketchbook;
- at once when the journal is closed or another one is opened;
- at once when the app is hidden or the page is left.

A save never starts while the pen is down. The full-screen bar shows a small
fixed-width state (Unsaved / Saving… / ✓ Saved / Not saved) with no pop-ups,
so the toolbar never moves while you write.

### Saving in the background

Every save goes through one writer per page, `JournalOutbox`
(`public/js/journal-outbox.js`). It sits above the editors, so a save outlives
the journal that made it. A save is two steps:

1. **Device.** The newest copy is written to IndexedDB (`dcc-journal-outbox`),
   with what is needed to send it. This takes a few milliseconds.
2. **Server.** The copy is sent in the background.

Nothing in the app waits for step 2. Close, Minimize, opening another journal
and leaving the page take the copy and return at once.

- One ordered writer per journal: writes never overlap, only the newest copy
  is sent, and each write carries the hash the one before it returned.
- The device copy is removed only after the server accepted that exact copy.
- A failed send keeps the copy and retries by itself (5 s, 15 s, 60 s, 5 min,
  and again when the device is back online or the app is shown).
- A reload or a closed tab loses nothing: the next visit sends what was left,
  and the journal shows that copy when reopened (`JournalOutbox.freshest`).
- The page asks "Leave site?" only when the device cannot keep a copy.
- A conflict (409) or a save the server will always refuse (404, 413) stops
  and says so. Other failures (signed out, locked, busy) keep retrying. Words
  written after it join the kept copy. When the journal closes, the copy is
  downloaded as a Markdown file and also stays in IndexedDB for a month
  (kind `kept-copy`). It is never dropped silently.
- A new note whose first save landed as the page closed is found on the next
  visit and updated, not created twice.
- Journals that cannot keep a device copy (the database task journal) still
  ask "Leave site?" while a save is unsent.
- `saveNow()` waits at most 15 s for the server, then reports that the copy
  is on the device.
- Copies belong to one account; another account's copies are left alone.

Task journals and the vault-editor day journal pass `writer` and use this rule.
The Library already saves each change on the device within 0.7 s
(`JournalDrafts`), then syncs; it shows its local state in the same indicator.

## Pages in full screen

- A small floating pill at the bottom: **‹ 2 / 5 › | + Page**.
- On the last page, a dashed **New page** card sits under the paper. Tap it,
  or pull up past the bottom.
- Full screen shows pages in one column. The page before sits above the open
  page and the page after sits below. Scroll into one, or put the pen on it,
  and it becomes the open page. Nothing jumps. A new page arrives under the
  last page and both stay on screen.
- The toolbar measures itself. When one row cannot hold every tool, the tools
  take a second row (and the ink choices a third on phones). No tool is cut off.
- Tap **2 / 5** for the page grid. Tap a page to go there, or **Select**
  pages (the open page starts selected) to **Copy to…** / **Move to…**
  another journal (Send pages), **Duplicate**, or **Delete** (asks first). A
  change to the page order clears undo history, which is kept per page.

## Send pages

Every sketchbook that can reach the vault has **Send pages** (menu and the
full-screen ⋯ menu). Pick one or more pages, choose **Copy** or **Move**, pick a
journal or **+ New notebook…**, and put the pages at the **Start** or **End**.

- A page moves as one unit: strokes, paper, paper settings, objects. Typed text
  stays with its journal.
- `POST /api/vault/journal-pages` adds the pages in one locked read-modify-write
  on the server, so concurrent sends both land. It accepts only journal notes.
- A move removes the pages from the source only after the target has them. The
  source then saves through its normal path.
- In the Library, the target's local draft is synced first. If it still has
  unsynced changes, the send stops and says so, so nothing is overwritten.
- A journal holds up to 100 drawing pages.

## Retired Mycelium Ink

The standalone Ink app (`ink.html`, `ink/app.js`, `store.js`, `sync.js`,
`archive.js`, `render-worker.js`), its iPad ingest endpoint and its notebook
delete endpoint are removed. `/ink`, `/ink.html` and `/library/notebook`
redirect to the Library. `ink-sw.js` is now a worker that clears the old caches
and unregisters itself; the Library uses `library-sw.js`.

Old notebooks convert once, without changing their source:

1. **Device copies.** On Library open, `ink-migration.js` reads the old
   IndexedDB read-only and creates one notebook per old notebook
   (`migrated_from: nb_…`). Notebooks over 100 pages become parts.
2. **Vault-only copies.** The shelf offers **Convert to notebooks** for
   `notebooks/ink-*` notes no device converted (`POST /api/vault/journal-ink-convert`,
   `dryRun: true` to preview). The old note is kept and marked `migrated_to`.

Each path skips what the other already did. Open the Library on every device
that had Ink notebooks before using step 2. Remove `ink-migration.js` once that
is done.

## Full-screen sketchbook

In a journal the sketchbook is one **Open sketchbook** button (with a count of
drawn pages). The tools and the page exist only in full screen; nothing is
drawn in place. The button opens the same stage inside DCC's shared blocking
overlay (`core-ui.js`), so the canvas is never remounted. Minimize with the top-right
button, Escape, or browser Back; a backdrop click does not close it. Page
scroll locks while open and focus returns to the card. Layers fit the page
aspect and carry device-pixel backing stores, re-rendering from stroke data on
resize. Minimizing after an edit calls `onSketchMinimize`: Library flushes its
local draft, and the DCC journal editor writes the note while staying open.

The working queue and the itinerary carry a split **Journal | Sketchbook**
button for the day on screen. Journal opens the day journal
(`DCC.openDayJournal`). Sketchbook opens the same journal straight into full
screen (`DCC.openDaySketchbook`). The Sketchbook icon is
`JournalSurface.SKETCH_ICON`.

A host that passes `onSketchClose` (the vault editor) gets two buttons in place
of Minimize: **Journal** returns to the journal, and **Close** saves, then
closes the journal too. If that save fails, Close lands on the journal, which
shows what was not saved. Leaving full screen always saves.

## Journal text blocks

New journals open empty; the vault template supplies frontmatter only. The
text surface edits like a block editor and stores plain markdown.
`journal-blocks.js` adds markdown shortcuts (`#`, `-`, `1.`, `[]`, `>`,
```` ``` ````, `---`, `**bold**`, `` `code` ``), a "/" block menu, per-block
add and drag handles, clickable to-dos, and markdown paste. The serializer in
`completion-memories.js` writes headings, lists (nested and to-do), quotes,
code, dividers, and inline marks back to markdown.

## Durability and conflicts

`JournalDrafts` uses a separate account-scoped IndexedDB database. Each journal
row holds both the editable record and its coalesced pending mutation. A local
save is reported only after the transaction commits. Writes serialize, and a
vault acknowledgement clears only the exact revision sent. Acknowledging an
older revision advances its optimistic-lock base while retaining newer edits.

Journal changes debounce local snapshots by 700 ms. Remote sync waits eight
seconds, checks active input, verifies the current account, and uses the existing
vault `expectedHash` write contract. Retry intervals are 30 seconds, two minutes,
ten minutes, and thirty minutes. Reconnection and visibility resume work.
Journal cache warming pauses during pen input. New offline dates first resolve
the canonical daily-note endpoint; an existing nonempty entry becomes a conflict
instead of being overwritten. Conflicts keep the local draft across reload and
offer local export plus a separate read-only vault copy. Resolving their content
remains a deliberate action; the client never guesses which copy should win.

The Library shell (`library-sw.js`) caches static application files only. API
responses and media never enter Cache Storage. A complete shell must install
before activation. Updates wait for an explicit reload after local saves.
Previously opened journals and notebooks work offline; cache warming makes
additional entries available. A notebook made offline picks its own address and
is created in the vault on the next sync. Uncached attachments need a network.

## Validation

```text
DCC_REVIEW_LIBRARY=1 PORT=8102 npm run ui-review:serve
node scripts/verify-library.mjs
node scripts/verify-task-journal.cjs
node scripts/verify-background-save.mjs
node scripts/verify-journal-notebook.cjs
node scripts/verify-journal-pencil.mjs
node scripts/verify-journal-fullscreen.mjs
node scripts/verify-journal-blocks.mjs
node --test journal-notes.test.js library-boundary.test.js journal-library.test.js journal-notebook.test.js ink*.test.js
```

The Library browser script refuses fixture writes unless `/api/health` identifies
the synthetic review server. It checks old Ink conversion, IndexedDB, journal and
vault writes, offline reload, exact acknowledgements, separate owners, conflicts,
notebooks in the journal workspace, Send pages (copy to start, move), redirects,
and phone layout. Desktop simulation does not replace physical iPad/Pencil
acceptance.
