# BOOX calendar and CRM app

The Android app (`boox-app/`, package `scot.mclellan.boox`) shows both Work
and Personal calendars, open tasks, promises, saved task guidance and contact
summaries. The tablet saves the last successful snapshot for offline use and
refreshes when the app opens, every ten minutes while open, and on **Sync**.

The Hub serves the snapshot at `GET /api/crm/boox/sync` on
`douglas.mclellan.scot`. The app uses the paired tablet's existing
`HUB_BOOX_TOKEN` through HTTPS and keeps the token and offline cache in private
app storage. Version 2.2 removes the notebook controls and receipt queue.

## Build and update

Build on the Linux development server with JDK 17 and Android SDK 34.

```sh
cd boox-app
./gradlew assembleDebug lintDebug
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
    --out "$signing_dir/boox.apk" boox-app/app/build/outputs/apk/debug/app-debug.apk
  "$sdk/platform-tools/adb" install -r "$signing_dir/boox.apk"
)
```

An in-place update preserves the paired token and offline cache. The existing
app can refresh through the restored API before the tablet receives the update.
