# Daily Command Center

## Library and journals

There is one journal in DCC. A day, a Library notebook, a task journal and the
vault editor's day entry all mount through `JournalSurface`
(`public/js/journal-surface.js`), so they share one editor, one Markdown block
system, one sketchbook and one note format. Change a rule there and every
journal changes.

`/library` (admin only) shows every journal on one shelf: **Journals** (days),
**Task journals**, and each **notebook**. They open in the same workspace.

- Every journal is a `type: journal` vault note: `journal/YYYY/YYYY-MM-DD`,
  `journal/YYYY/notebooks/<slug>`, or `journal/YYYY/tasks/<block id>`.
- Library edits save on the device first (`JournalDrafts`), then sync to the
  vault with an optimistic lock. Conflicts keep the local draft.
- **Send pages**: in any sketchbook, pick pages, choose Move or Copy, pick a
  journal (or make a new notebook), and put them at its start or end.
- Task journals save to the vault for the vault owner and to the DCC database
  for other accounts.
- The retired Mycelium Ink app is gone. `/ink` and `/library/notebook` redirect
  to the Library. Old Ink notebooks convert into Library notebooks: device
  copies on first Library open, vault-only copies with one button.

See [Library behavior and validation](docs/library-journal.md) and the
[journal storage design](docs/journal-storage-design.md) for where this goes next.

The pen engine (`public/js/ink/strokes.js`, `canvas.js`, `shapes.js`) is a
reusable [drawable-layer building block](docs/ink-drawable-layer.md).

Every interaction follows the [instant-feel interactions building block](docs/instant-interactions.md):
a tap changes the screen within about 100 ms and never waits on the server.

## Duration stepping

Task durations support any positive whole-minute value.

- Presets set exact values.
- Custom fields preserve off-grid values.
- Plus snaps upward to the next 15-minute increment.
- Minus snaps downward without reaching zero.
- Repeated presses continue across the 15-minute grid.
- Every duration stepper uses `stepDuration()` from `public/js/state.js`.

## Ship It

| Setting | Value |
|---|---|
| Reviewers | `none` |
| Feature reports | `none` |
| Feature report channel | `none` |
| Closing post | `none` |
