# Compact day activity and Off the Clock

Date: 2026-12-05. Base: `61c8c34` (`origin/main` and production at implementation start).
Branch: `feature/compact-day-focus`.

The itinerary replaces its inline Off the Clock section with a button that opens
the existing scoped task modal. The date navigation no longer contains that button.
Queue counts and contents refresh after date changes and before opening the modal.
The same row renderer, sorting, drop placement, task actions, focus trap, and Escape
handling remain in use.

The compact Focus view reads the existing `ProgressActual` projection and
`TimeBlocks` definitions. Its axis runs from the earliest planned or tracked
interval to the latest, leaving gaps empty. Tracked evidence is solid. Plans stay
hatched even when the task is completed; actual overlaps reduce plan opacity to
the named `PLAN_OVERLAP_OPACITY` constant (0.42). Every interval keeps its original
coordinates. Details preserve concurrent and DST-split sessions, plus unknown and
unpositioned time. Unpositioned tracked minutes count in the header but never
acquire an invented clock position.

The clock marker uses the application time zone and appears only within today's
activity span. Time-block rulers follow saved block boundaries. Full block names
and ranges remain readable in Details when narrow labels are truncated.

## Verification

- `node --test focus-progress.test.js day-progress.test.js progress-actual.test.js whenever.test.js whenever-tree.test.js time-blocks.test.js task-workspace-nav.test.js`: 97 tests.
- `npm run lint`: no errors; existing warnings remain.
- `npm test`: Windows baseline failures in two login-return assertions expect POSIX
  paths. Both reproduce on unchanged base code in the prototype worktree.
- Mutation check: accepting a missing start causes the invalid-start assertion to
  fail, proving that guard protects against invented midnight activity.
- Chrome: production entry point at `http://localhost:8110/?tab=tasks&view=list`,
  served by the isolated review server with synthetic fixtures only.
- Phone widths 320 and 390: no page overflow; populated card approximately 138px
  with time-block ruler. Days without blocks omit the empty ruler.
- Verified task-detail opening from tracked evidence, disclosure expansion,
  Off the Clock sorting controls, keyboard trap, Escape and focus restoration.
- Verified the same Off the Clock modal in Calendar, empty days, historical days,
  weekday block rulers, and per-day untimed counts (Saturday 1, Friday 0).
- Browser console: no errors during the checked flows.
- Screenshot: `test-results/compact-day-focus/focus-mobile.jpg` (local, ignored).

## QA handoff

1. Open Itinerary: see a compact activity bar above the list.
2. Click Off the Clock: see the existing task modal, with the selected day's tasks.
3. Click Details: see planned and tracked intervals, plus full time-block ranges.
4. Select another date: see its own activity and count; historical days omit Now.

Test destination: `http://localhost:8110/?tab=tasks&view=list`.

## Cross-agent review - 2026-12-05

| Target | Self-audit | Reciprocal finding | Evidence | Disposition / owner |
|---|---|---|---|---|
| Codex implementation | Approved compact design implemented using canonical rows, modal, tracking and block definitions | Date switching originally left queue rows stale; fixed by refreshing on date-ready events and before opening | `whenever.js`, updated queue-opening test, Chrome Friday/Saturday checks | Fixed |
| Codex verification | Focused tests, full-suite baseline comparison, lint and mobile interaction checks | Two existing Windows path assertions prevent a fully green local suite | `login-return.test.js`; baseline and current test logs | Accepted existing platform limitation; Linux CI remains required before merge |
| Independent peer review | No independent reviewer was run in this local-only pass | Author review is not an independent review | This handoff and focused diff | Evidence gap; owner: Codex, request configured PR reviews after publishing approval |

Learning candidate: none. No production writes, schema changes, dependency changes,
pushes, PRs, or deployment occurred during this local implementation.
