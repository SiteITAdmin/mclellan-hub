# BOOX calendar and CRM app

The Android app (`boox-app/`, package `scot.mclellan.boox`) shows both Work
and Personal calendars, open tasks, promises, saved task guidance and contact
summaries. The tablet saves the last successful snapshot for offline use and
refreshes when the app opens, every ten minutes while open, and on **Sync**.

The Hub serves the snapshot at `GET /api/crm/boox/sync` on
`douglas.mclellan.scot`. The app uses the paired tablet's existing
`HUB_BOOX_TOKEN` through HTTPS and keeps the token and offline cache in private
app storage. Version 3.0.0 (code 7) upgrades 2.3.0 in place.

## Planner and Work writing desk

Today uses the Dublin date and shows both diaries, planned tasks followed by
other open tasks in due-date order, and a preview of the selected Work page.
Calendar and Tasks can show Both, Work or Personal. CRM and contacts are
single-space. The contact directory covers people in the saved diary and
promises. Tap a Work appointment to write. Tap its agenda line for preparation,
people, history, tasks and promises. Job briefs require a linked task from CRM
meeting links or meeting outcomes. The desk chooses the first open linked task
with a job, then shows the first open step in the saved job order. No link is
inferred from a similar title. Suggested steps stay separate from tasks.

Full page and Close note keep the meeting and page. Open Notes outside a
meeting and tap the date to browse earlier notebooks, even outside the diary
window. Each date has up to 999 fixed A4 pages. Use a stylus to write or erase,
Undo to remove the last stroke, and the paper button for 5 mm dots, 7 mm
ruling or blank paper. PDF exports every page for the date to the system
document picker. The chosen destination receives a copy outside app storage.

## Storage, sync and review

The tablet stores completed strokes and edits transactionally in private
SQLite. A stroke has a tool, an optional Work event ID and ordered samples
[x, y, pressure, Unix milliseconds, device uptime milliseconds]. Coordinates
use tenths of a millimetre in a 2100 × 2970 page. Wall time is derived from
the device clock and event uptime. MotionEvent history is included. Rendering
uses fixed widths and white eraser strokes. Pressure is retained for analysis.
Long strokes split at 5,000 points. A page stops accepting ink at 80,000
points, 5,000 strokes or the local size guard. Add another page to continue.

After five idle seconds, on foreground refresh or on Sync, changed pages go
to POST /api/crm/boox/pages with the paired bearer token. The app requires
a successful JSON acknowledgement matching the page UUID and revision.
The Hub validates Work, dates, bounds, timing and payload size (9 MiB), then
commits to boox_work_pages in crm.db. Repeat deliveries are safe. A conflicting
page identity or stale revision returns 409 and stays pending on the tablet.
Tap the receipt for details. Keep the tablet data intact if a conflict needs
manual reconciliation. The app retries on its next sync while running. This
is a single-tablet upload flow with no automatic restore or multi-device merge.

After deployment, sign in as Douglas at /crm/work/boox to view the latest
pages or download their original JSON. Label on the tablet pairs one typed
sample with the page. Saving a correction in Work review preserves a separate
copy of that revision and correction for download even after later tablet
edits. Only one reviewed sample is kept per page. No tasks, transcript links,
training jobs or model calls are created from handwriting.

The build uses standard Android stylus input. ONYX pen 1.5.10 still pulls
base 1.8.11 with easypermissions 0.2.1, unavailable from Maven Central and
Google Maven. No vendor SDK, hidden API bypass or additional service is used.
Hardware latency, palm behaviour, physical layout, PDF picker, offline restart
and real paired upload require an on-device check after signing and deployment.

## Build and update

Build on the Linux development server with JDK 17 and Android SDK 34.

```sh
cd boox-app
bash gradlew assembleRelease assembleDebug lintDebug
```

Android requires the update to use the same signing key as the app already
installed. The development install on the BOOX used the Mac's Android debug
keystore. On that Mac, with the BOOX connected over USB, sign and install the
APK from the shared checkout. The signing key stays on the Mac.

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

An in-place update preserves the paired token and offline cache. The existing
app can refresh through the restored API before the tablet receives the update.
