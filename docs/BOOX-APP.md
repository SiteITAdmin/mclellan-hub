# BOOX calendar, CRM & Native Notes wrapper app

The Android app (`boox-app/`, package `scot.mclellan.boox`) shows both Work
and Personal calendars, open tasks, promises, saved task guidance, CRM job
briefs, and contact summaries, and launches **Native BOOX Notes** directly for
instant hardware ink. The tablet saves the last successful snapshot for offline
use and refreshes when the app opens, every ten minutes while open, and on
**Sync**.

The Hub serves the snapshot at `GET /api/crm/boox/sync` on
`douglas.mclellan.scot`. The app uses the paired tablet's existing
`HUB_BOOX_TOKEN` through HTTPS and keeps the token and offline cache in private
app storage. **Version 3.1.0 (code 11)** removes the deprecated in-app canvas,
drops all external dependencies, and upgrades 3.0.x in place.

## Native BOOX Notes wrapper

- **Today Dashboard:** Dublin date hero, 7-day strip, Diary, Priorities, and a
  **Work Daily Note** card showing `"YYYY-MM-DD Work"` local + Hub sync status
  with an **Open in BOOX Notes** button.
- **Meeting Mode:** Tapping any Work appointment opens its full CRM Job Brief
  (title, goal, recommendation, next step, open/done/suggested tasks, background
  sources, prep, people, history, and promises) with a **Native BOOX Notes**
  card for `"YYYY-MM-DD Work"`, including **Open alongside** when running in
  BOOX split-screen (`isInMultiWindowMode`).
- **Notes tab:** Date switcher (Previous / Today / Next / date picker), Hub
  sync/review status for `"YYYY-MM-DD Work"`, and a list of recent Work daily
  notes on the tablet queried via BOOX Notes' ContentProvider.
- **Launch & receipt flow:** `NativeNotes.kt` queries
  `content://com.onyx.android.sdk.note.ContentProvider/NoteModel` for
  `"YYYY-MM-DD Work"` (failing safely without creating duplicates if lookup is
  unavailable), launches `com.onyx.android.note.note.ui.ScribbleActivity` with
  `OPEN_NOTE_BEAN` (always including `"title"`), and on `onResume()` confirms
  existence before queuing an idempotent receipt to `POST /api/crm/boox/opened`.
- **Direct Share target:** Supports `ACTION_SEND` for `.pdf` and `.note` files
  (`application/pdf`, `application/note`, `application/octet-stream`), uploading
  up to 20 MB to `POST /api/crm/boox/upload` with inferred `YYYY-MM-DD` date.

## Hub backend, Drive poller & handwriting reader

- **Endpoints (`routes/boox-app.js`):**
  - `GET /api/crm/boox/sync` — returns full diary, CRM, jobs, taskDetails,
    people, `days[].notes.work`, and `readerRetryAt`.
  - `POST /api/crm/boox/opened` — records idempotent tablet note-opening
    receipts in `effects` (`module = 'boox_app'`); Work Today warns if an opened
    note does not reach Drive or the Hub within 3 hours.
  - `POST /api/crm/boox/upload` — accepts direct Share/web multipart uploads of
    PDF (up to 20 MB, 500 pages) or `.note` (ZIP container), storing in the
    existing `notebooks` and `notebook_pages` tables in `crm.db`.
  - `POST /api/crm/boox/pages` — kept backward-compatible for legacy 3.0 pages.
- **Drive poller (`crm_boox_capture`, every 15 min):** Walks
  `CRM_BOOX_FOLDER_ID` (default `1XBaM3QZv4g06USC_lu6g7uZNbR4fYoLJ`), splits PDFs
  with `pdf-lib`, hashes each page with SHA-256, deduplicates, and replaces
  superseded unread day pages.
- **Vision reader (`crm_boox_read`):** Runs through `crm_atomise_tick` and
  `lib/model-routes.js` (`boox_read` on `SOL_VISION`, zero Claude defaults).
  Sends each PDF page visually along with optional embedded BOOX OCR text
  (`unpdf`), Work colleagues/projects/meetings context, Work domain terms, and
  Douglas's **Personal Handwriting Vocabulary** (seeded from `Notebook-5`
  baseline plus custom corrections in `crm.db` setting `boox_vocab_corrections`).
  Explicitly handles Douglas's unaligned post-it-note layout (`---` separators,
  `→` arrows, `[crossed out]`, `[unclear]`).
- **Review & Your turn (`/crm/work/boox`):** Uncertain pages enter `review`,
  surface in **Your turn** (`/crm/turn`), and can be viewed inline as PDF,
  corrected (optionally saving a new vocabulary rule), and admitted into Work
  `sources`.

## Build and install

Build on the Linux development server with JDK 17 and Android SDK 34:

```sh
cd boox-app
bash gradlew assembleRelease assembleDebug lintDebug
```

Verify the unsigned release APK:

```sh
aapt dump badging app/build/outputs/apk/release/app-release-unsigned.apk | grep -E 'package:|targetSdkVersion:|uses-permission:'
```

Android requires in-place updates to use the same signing key as the installed
app (the Mac's Android debug keystore). On Douglas's Mac mini with the BOOX
connected over USB:

```sh
(
  set -e
  cd ~/Projects/mclellan-hub
  sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
  signing_dir="$(mktemp -d)"
  trap 'rm -rf "$signing_dir"' EXIT
  "$sdk/build-tools/34.0.0/apksigner" sign --ks "$HOME/.android/debug.keystore" \
    --ks-key-alias androiddebugkey --ks-pass pass:android \
    --out "$signing_dir/boox.apk" boox-app/app/build/outputs/apk/release/app-release-unsigned.apk
  "$sdk/platform-tools/adb" install -r "$signing_dir/boox.apk"
)
```

An in-place update preserves the paired `HUB_BOOX_TOKEN` and offline cache.
