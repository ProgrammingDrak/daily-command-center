# Inline subtask focus

The Foreground card exposes Parent task / Subtasks beside the current work.
Choose a saved step with Focus. Add + focus saves a new sibling step beneath
the displayed parent, then starts it. Back to parent resumes that parent.
Each task retains its own recorded focus time; switching uses the existing
atomic conversation coordinator and never invents a second timer or reminder.

Pause and Finish are the primary actions. Background, Schedule, Photo,
Details, and Delete remain available beneath the switch.

The task model resolves canonical parent IDs and date-scoped legacy aliases.
Missing or ambiguous parent context blocks switching and creation. No schema,
authentication, scheduling, or production API changes are required.

Creation uses BlockStore's durable write-ahead buffer. Focus waits for a server
read of the saved step. Failed focus retains the new ID and exposes Retry focus,
so retrying does not create another record. Queue revision and foreground guards
prevent a stale control from displacing unrelated work.

## Verification

- `node --test task-focus-family.test.js task-subtask-focus.test.js`
- `node --test task-model-selectors.test.js render-surface-registry.test.js`
- With `DCC_PGLITE_MODULE` set: `node --test conversation.test.js`
- Browser: real app assets and handlers through the existing isolated
  `scripts/ui-review-server.mjs` with `DCC_WORKING_QUEUE_REVIEW=1`.

Browser coverage: select saved child, Add + focus while working on a child,
reload, Back to parent, 320px/390px layouts, and 44px switch touch targets.
Handler tests cover stale foreground races, detached/completed children,
unconfirmed creates, focus failure retry without duplicates, and blank titles.

The review database is disposable. Production deployment requires a separate release.
