# Journal storage design: local vaults, a relay, and a small cloud

Status: **design** (Phase 1 shipped; Phases 2 and 3 are not built yet).
Decided with Drake on 2026-12-01.

## Goal

Every account gets its own journal vault, and the hosted part stays tiny.

- The **device is the main copy**. Full-resolution files live on devices.
- The **cloud keeps only what is small**: Markdown, drawings, low-res
  previews, media manifests, and short-lived relay slots.
- **Devices back each other up.** A device that wants a full-res file asks for
  it, and a device that has it hands it over through the relay.
- Each person chooses where their vault syncs, so DCC does not pay for
  everyone's photos.

## Phase 1 (shipped): one journal

- One journal module (`JournalSurface`) for days, notebooks and task journals.
- One note format (Markdown plus the hidden drawing block).
- Library journals save on the device first (`JournalDrafts`), then sync.
- **Send pages** between journals.
- Storage stays as before: the vault owner's journals are in the Mycelium vault.
  Other accounts' task journals stay in `completion_memories.reflection`,
  capped at 1,000,000 characters.
- The sync target is hidden behind the host's save function, so Phase 2 can
  change where data goes without changing the editor.

## Phase 2: a local vault per account, with a sync target

Each account has a local vault in the browser (IndexedDB, plus OPFS for large
files). `JournalDrafts` grows into it. The person picks one sync target:

| Target | Who pays | Many devices | Risk |
|---|---|---|---|
| Device only | nobody | no | lost if the device or its storage is lost |
| DCC Cloud | DCC (quota per account) | yes | hosting cost, capped by quota |
| Own GitHub repo | the person (free for most) | yes | needs a one-time GitHub connection |

Drake's account uses "own GitHub repo" (Mycelium). That makes his vault one
case of the general model, not an exception.

Rules:

- Text and drawings sync to the target.
- **Big files are content-addressed** (`media:sha256:<hash>`), the same as the
  Mycelium media gate v2. Notes hold only the reference.
- Device-only mode asks the browser for persistent storage
  (`navigator.storage.persist()`) and shows "Only on this device. Set up sync."
  Safari can clear site data after about 7 days without a visit unless the app
  is on the Home Screen.
- DCC Cloud keeps large files in object storage, not in database rows (on
  Supabase Pro, database disk costs about 6× more per GB than file storage).

### Build status: local vault and sync target

Built:

- Each signed-in account has a Library. The local vault is IndexedDB version 2
  (`JournalDrafts`). Version 2 adds a `meta` store only; version 1 records are
  not changed.
- Sync targets are in `public/js/journal-targets.js`: `vault` (owner, fixed),
  `cloud` (DCC Cloud), `device` (no second copy).
- DCC Cloud is `journal-vault-store.js` plus `routes/journal-vault.js`
  (`/api/journal-vault/*`). Text and drawings only. Quota: 250 MB per account,
  4 MB per journal. It never reads or writes the personal vault.
- The Storage dialog in the Library shows the target, the cloud usage, the
  browser storage protection, and "Export all (.zip)".
- A delete in device-only mode is remembered on the device. It is sent to the
  target when sync is turned on again.

Not built yet:

- Task journals of accounts without the vault stay in
  `completion_memories.reflection`. Their move into the local vault needs a
  dry-run migration, and is a separate change.
- Media and attachments for DCC Cloud and device-only accounts (next section).
- OPFS for large files, the relay, and "own GitHub repo" as a target.
- Sending pages between journals in device-only mode.

## Phase 2: full resolution stays local; the cloud keeps a reduced copy

This extends the Mycelium media manifest (`docs/media-manifest-spec.md` in the
vault; resolution order: local full-res, then the original in git, then R2, then
low-res).

What changes:

1. **The cloud never holds the original** for journal media. It holds:
   - a low-res derivative (JPEG ≤ 500 KB; 720p for video),
   - the manifest (hash, size, MIME type, derivative path),
   - the list of holders (below).
2. **`local_hint` becomes `holders`**, a list:

   ```json
   "holders": [
     { "device": "dev_7f3a…", "label": "Drake's iPad", "verified_at": "2026-12-01" },
     { "device": "dev_91c2…", "label": "Home PC", "verified_at": "2026-11-28" }
   ]
   ```

   A device adds itself after it stores the file and checks the SHA-256. Every
   copy has the same hash, so copies cannot drift. Any number of devices can hold
   full res.
3. **Resolution order on a device:** (1) its own full-res copy, (2) ask a holder
   through the relay, (3) low-res from the target.
4. **Safety signal:** when a file has only one holder, the UI shows "Full res
   on 1 device" and offers to add a holder. If that one device is lost, only the
   low-res copy remains.

### Build status: media holders and reduced copies

Built for accounts that do not use the personal vault (DCC Cloud and "This
device only"). The owner's photos stay in the personal vault and are not changed.

| Part | Where | State |
|---|---|---|
| Full file on the device | `public/js/journal-media.js`, IndexedDB `dcc-library-media-<owner>` | Built |
| Reduced JPEG copy, 500 KB or less | Made in the browser. Sent to `PUT /api/journal-vault/media/:hash` | Built |
| Manifest and `holders` | Tables `journal_media`, `journal_media_holders` | Built |
| Where the reduced copy is kept | Private object storage if it is configured. If not, table `journal_media_lowres` | Built |
| Resolution order | (1) this device, (3) reduced copy from DCC Cloud | Built |
| Resolution order (2), a holder through the relay | Phase 3 | Built. See "Build status: the relay" |
| Safety signal | Storage dialog: "Full file on 1 device only" | Built, with the offer to add a holder |
| Video | 720p copy | Not built. Photos only. A browser cannot make a 720p copy reliably |

Rules that the code keeps:

- The server never receives the original. The upload route accepts one file of
  500 KB or less, and it must be a JPEG.
- The server cannot check the hash, because it does not have the file. The hash
  is the account's own claim and each query is scoped by the account.
- A device adds itself to `holders` only after it stored the file and made the
  SHA-256 hash from the stored bytes.
- "This device only" sends nothing. Its photos go into "Export all (.zip)".
- Quota for reduced copies: 250 MB with object storage, 50 MB in the database.
- One account can have 5000 photos in DCC Cloud. A new photo needs a reduced
  copy or a device.
- The sync checks the account before it sends a delete or a photo.

Not built yet: a way to delete a photo from DCC Cloud and free its quota. A
deleted journal leaves its photos in the cloud and on the device.

## Phase 3: the relay

The relay moves a full-res file from one device to another. The server holds
the bytes only between the upload and the pickup.

```
Device B (wants hash H)            Server (relay)                 Device A (holder of H)
  POST /relay/requests {H} ──────▶ request R, status "waiting" ─▶ notified (SSE/poll)
                                                                    uploads H to slot R
                                   slot R holds bytes (TTL 7d) ◀──
  notified, GET /relay/R ◀──────── streams bytes
  checks SHA-256 = H, stores it, adds itself to holders
  DELETE /relay/R ──────────────▶ bytes deleted at once
```

Rules:

- **The bytes must match the hash.** The receiver checks SHA-256 before it uses
  the file, so a bad or wrong upload is rejected.
- **Short life:** a slot is deleted on pickup, or after 7 days if nobody picks it
  up. A per-account quota limits the total bytes held.
- **Same owner only:** a relay request is scoped to one account. Devices are the
  account's registered devices (DCC already has device pairing).
- **Private by default:** later, slots can be encrypted end-to-end with a key
  that only the account's devices share. The server then stores ciphertext it
  cannot read.
- **Fallbacks:** export and import a file by hand, or use an optional full-res
  pool (the person's own bucket, or DCC Cloud within its quota).

Why this fits: the cloud cost is only notes, low-res copies and files in
transit. Full-resolution storage is spread over the person's own devices, and
those devices back each other up.

### Build status: the relay

Built for DCC Cloud accounts. The owner's vault and "This device only" accounts do not use it.

| Part | Where | State |
|---|---|---|
| Ask for a full file | Storage dialog, "Get the full files on this device". `POST /api/journal-vault/relay/requests` | Built |
| Notify the holder | The Library polls `GET /relay` when it opens and one time each minute | Built. No push message |
| Send | A device that holds the file sends it to `PUT /relay/:hash` | Built |
| Pick up | `GET /relay/:hash`, SHA-256 check on the device, store, then `DELETE` | Built |
| Add to holders | The next sync adds the device to `holders` | Built |
| Where the bytes wait | Table `journal_relay_slots` (database) | Built |
| End-to-end encryption of slots | Later | Not built |

Rules that the code keeps:

- The server also checks the bytes: the size and the SHA-256 must be those of the
  photo. A file that nobody asked for is refused.
- The bytes are removed at pickup, or 7 days after the upload. A request with
  no upload ends after 30 days.
- One file: 25 MB or less. One account: 100 MB waiting, 200 open requests.
  A larger file moves with "Export all".
- Each query is scoped by the account. The device id only decides which list a
  request shows in. It is not a security boundary inside one account.
- The holder's Library must be open for the file to move.
- One account moves one relay file at a time. A second request gets 429 with
  the code `relay_busy`, and the device tries again in the next pass.
- The server reads the slot before it reads an upload. No request, a filled
  slot, or a body larger than the photo: the body is not read.
- A device does not send a full file on a cellular or data-saver connection.
- Expired bytes do not count in the quota. The server removes them when it
  starts and one time each hour.

## Phase 3: connect GitHub

- "Connect GitHub" picks or creates a repo. The browser talks to GitHub
  directly with the person's token, so their notes never pass through DCC.
- Token: a fine-grained personal access token at first; a GitHub OAuth app
  later (it needs a small server step for the code exchange and stores nothing).
- Keep the repo under about 1 GB: only text, drawings, manifests and low-res
  copies go there.

### Build status: connect GitHub

Built for accounts that do not have the personal vault. The owner's vault is not changed.

| Part | Where | State |
|---|---|---|
| Sync target "Your own GitHub repository" | `public/js/journal-github.js`, `journal-targets.js` | Built |
| Connect form | Storage dialog: repository and token | Built |
| File format | `journal/2026/2026-12-03.md`, frontmatter as `key: <JSON value>` lines | Built |
| First copy | Each journal of the device goes to the repository before the target changes | Built |
| Create a repository from DCC | Later | Not built. The person makes a private repository |
| GitHub OAuth app | Later | Not built. A fine-grained token is used |
| Photos in the repository | Later | Not built. Photos stay on the device and in "Export all" |

Rules that the code keeps:

- The browser sends journals to `api.github.com` only. No journal and no token
  goes to the DCC server on this path.
- The DCC server has no GitHub value and no new table. For the server, the
  account is "This device only". The connection is a fact of each device, so
  each device connects one time.
- The token is in the device's own Library store. It is removed when the
  person chooses a different target.
- A public or archived repository is refused.
- The hash of a journal is the same in DCC Cloud and in GitHub.
- A write sends the file version that the device read. GitHub refuses the
  write if a second device changed the file. The Library shows the conflict.
- No copy is replaced when a target changes. If the two sides have different
  versions, the journal gets the conflict notice and the person chooses.
- The old target's copies are never deleted. Git also keeps each old version.
- DCC Cloud does not get the changes that go to GitHub. Before DCC Cloud is
  used again, it gets the journals of the device (`cloudBehind`).
- An empty or incomplete list from GitHub never removes a copy on the device.
- A journal that is deleted while GitHub is the target also goes from DCC
  Cloud when DCC Cloud is used again (`cloudDeletes`).
- A token that ended does not lock the person in. The Storage dialog has
  "Change the repository or the token", and a change to a different target
  does not need an answer from GitHub.
- A journal that the new target refuses (too large) stays on the device with
  a notice. The other journals still go.
- If a person changed the details of a file on GitHub into a form that DCC
  cannot read in full (a YAML list on more than one line), DCC does not write
  over that file.
- The account is checked before the journals of a device go to DCC Cloud.

## Open questions

- Which devices count as holders when an account has shared devices (for
  example, a family iPad)?
- Should a "Device only" account be nudged after N days without a sync target?
- Quota numbers for DCC Cloud and for relay slots.
