# PixKul Mobile — Android Build Instructions

## Read this first

PixKul Mobile is a Capacitor app: the screens are plain JavaScript in
`src/`, and a small native plugin (`android-plugin/`) gives them access
to the phone's photos and videos. The released 1.04 app (versionCode
110) is built from this source with Android Studio, as described below.

`setup.sh` (see Quick Start) automates the fiddliest manual steps:
registering the plugin and editing the generated manifest and colors
files. If what your Capacitor version generates does not match what it
expects, it stops and names the matching manual section below. If a
build fails, the Gradle error message names the file and line to look at.

## Quick Start (automated)

For everything that can safely be scripted:

```bash
cd PixKul_Mobile
./setup.sh
```

(If macOS says "permission denied," the executable bit didn't survive
unzipping — run `chmod +x setup.sh` once, or just `bash setup.sh`
instead, which works either way.)

This runs `npm install`, generates the Android project, installs the
plugin/icon/network config, wires everything into the right generated
files, syncs, and opens the result directly in Android Studio — one
command instead of the many manual copy-and-edit steps below.

It's safe to re-run if it stops partway (already-completed steps are
detected and skipped). If any single step doesn't match what it
expects, it stops with a specific error naming exactly which numbered
step below to do by hand instead — it will not silently guess and
possibly get a file wrong.

The rest of this document is both what `setup.sh` is doing on your
behalf, and the manual fallback for any one step it flags.

## What this app does

A native app with five tabs: **Gallery, People, Upload, Places, More**
(Family Tree, Duplicates, Configuration inside More). The iframe-based
"Library" tab from an earlier version is gone entirely — every screen
is now a real, purpose-built mobile interface talking directly to
PixKul's own API, not a browser view of the desktop site.

**Current state, honestly**: only **Gallery** and **Upload** are
actually built and working. People, Places, and More show a plain
"being built next" placeholder when tapped — not broken, just not
there yet. This is deliberate pacing given the size of this build, not
an oversight.

- **🖼️ Gallery** — month-grouped grid, search, removable filter chips,
  thumbnail tags, and a lightbox with swipe navigation, delete, and
  change-date (the same GPS-safe date override built earlier).
- **📤 Upload** — unchanged from before: uploads photos/videos from
  your phone's own media library with GPS intact, which a browser
  upload can't do. See the section below for why this needs to be a
  native app at all.

No changes to the PixKul server are needed for either tab — Upload
talks to the exact same `/api/upload` endpoint the browser's own
Upload button already uses, and Library simply loads the server's
existing web app as-is.

## Prerequisites

- **Android Studio Quail 4** (internal version 2026.1.4) or newer —
  the current stable release as of when this was written (checked
  directly rather than assumed, since Android Studio updates often
  enough that a stale recommendation is genuinely easy to give by
  accident). This project uses Capacitor 8, which needs at minimum
  Android Studio 2025.2.1 — Quail 4 comfortably clears that. Download
  from developer.android.com/studio; if you already have an older
  Android Studio installed, **Help → Check for Updates** (macOS:
  **Android Studio → Check for Updates**) gets you there without a
  full reinstall.
- **Node.js v22 or newer** — Capacitor 8's own stated minimum. If
  you've been building PixKul itself on an older Node version, this
  app may need a newer one specifically.
- You do **not** need to separately install a JDK — Android Studio
  installs the correct one automatically once you install an Android
  SDK Platform through it (Tools → SDK Manager, any API 24 or newer
  is enough to start).
- A phone or emulator running **Android 8.0 (API 26) or newer**.

### Installing Android Studio on Mac, step by step

1. **Check which Mac chip you have first** — this determines which
   file you download. Apple menu (top-left) → **About This Mac**. If
   it says **Chip: Apple M1/M2/M3/M4** (or similar), you have Apple
   Silicon. If it says **Processor: Intel**, you have an Intel Mac.
   Nearly every Mac sold since late 2020 is Apple Silicon.

2. Go to **developer.android.com/studio** in your browser.

3. Click **Download Android Studio**. A terms and conditions panel
   appears — scroll down, check the agreement box.

4. You'll then be offered the choice between **Mac with Apple chip**
   and **Mac with Intel chip** — pick the one matching step 1. The
   download is roughly 1.4 GB, so it may take a few minutes.

5. Once downloaded, open the `.dmg` file from your Downloads folder.

6. A window appears with the Android Studio icon and a shortcut to
   your Applications folder — **drag the icon onto the Applications
   shortcut** to install it. Once the copy finishes, you can close
   this window and eject the mounted installer image (it'll appear on
   your desktop or in Finder's sidebar).

7. Open **Android Studio** from your Applications folder or Launchpad.
   macOS will very likely warn that this is "an app downloaded from
   the internet" — this is normal, expected Gatekeeper behavior for
   anything not installed via the App Store, not a sign anything is
   wrong. Click **Open** to proceed.

8. You may be asked whether to share usage statistics with Google —
   either choice is fine, it doesn't affect anything covered here.

9. The **Android Studio Setup Wizard** starts automatically. Click
   **Next**, and when asked for an install type, **Standard** is the
   right choice (Custom is only worth it if you need to control
   exactly where the SDK lives, not needed here).

10. The wizard downloads the Android SDK, platform tools, and build
    tools in the background — **this genuinely takes 10 to 20
    minutes** depending on your connection, and is the longest part of
    the whole process. Let it finish completely; interrupting it here
    is a common source of confusing errors later. Click **Finish**
    once it completes.

11. You should now land on Android Studio's Welcome screen. At this
    point Android Studio itself is fully installed — the remaining
    steps in this document (from **Step 1 — Install dependencies**
    below) pick up from here.

**A note on testing this specific app**: you won't need to set up an
Android emulator for this project. `PixKul Uploader` exists
specifically to read real GPS data out of real photos — an emulator's
simulated media library doesn't meaningfully test that. A real phone
connected by USB is both simpler and the only genuinely meaningful way
to test this app: on the phone, go to **Settings → About Phone**, tap
**Build Number 7 times** (this unlocks Developer Options), then in the
new **Settings → Developer Options** menu, enable **USB Debugging**.
Once connected by cable, Android Studio's Run button will list your
phone as a target automatically.

## Step 1 — Install dependencies

```bash
cd PixKul_Mobile
npm install
```

This downloads Capacitor's core packages. Requires a real internet
connection — this is the first step that genuinely could not be done
in the environment this was written in.

## Step 2 — Generate the Android project

```bash
npx cap add android
```

This creates a complete, correctly-structured `android/` folder using
Capacitor's own current, official template — deliberately not
hand-written here, since fabricating Gradle boilerplate without being
able to verify it against the real, current Capacitor version would
be far more likely to be subtly wrong than letting the actual tool
generate it.

## Step 3 — Add the custom native plugin

Capacitor's own generated project has no knowledge yet of the custom
`PhotoAccess` plugin — that part genuinely is hand-written (it's the
entire reason this app exists), and needs to be wired in manually.

1. Create this folder if it doesn't already exist:
   `android/app/src/main/java/com/pixkul/uploader/`

2. Copy `android-plugin/PhotoAccessPlugin.java` into that folder.

   This file is deliberately Java, not Kotlin — Capacitor's default
   generated Android project has no Kotlin Gradle plugin configured
   out of the box, and dropping a `.kt` file in without that
   configured produces exactly `error: cannot find symbol class
   PhotoAccessPlugin` when `MainActivity` tries to reference it, since
   the Kotlin file never actually gets compiled into anything. Java
   avoids that whole category of problem, at no real cost — nothing
   in this plugin needs a Kotlin-specific language feature.

3. Open `android/app/src/main/java/com/pixkul/uploader/MainActivity.java`
   (Capacitor's generated default activity) and register the plugin.
   It should look like this:

   ```java
   package com.pixkul.uploader;

   import android.os.Bundle;
   import com.getcapacitor.BridgeActivity;

   public class MainActivity extends BridgeActivity {
     @Override
     public void onCreate(Bundle savedInstanceState) {
       registerPlugin(PhotoAccessPlugin.class);
       super.onCreate(savedInstanceState);
     }
   }
   ```

   If `MainActivity.java` already has other content, add the
   `registerPlugin(PhotoAccessPlugin.class);` line inside `onCreate`,
   before the `super.onCreate(...)` call. If your generated project
   has `MainActivity.kt` instead, the equivalent line is
   `registerPlugin(PhotoAccessPlugin::class.java)` — Kotlin can
   reference a plain Java class this same way with no extra
   configuration, so `MainActivity` itself being Kotlin is fine even
   though the plugin is Java; it's only a `.kt` *plugin* file
   specifically that needs Kotlin support configured.

## Step 4 — Install the app icon

Capacitor's generated project starts with its own placeholder icon.
This replaces it with PixKul's own icon — the same family-tree glyph
used across the desktop installers and the PWA's home-screen icon —
generated directly from PixKul's existing `icon-512.png` (all
solid colors, no re-drawing or guessing involved), at every density
Android expects, for both the legacy square/round launcher icon and
the modern adaptive icon format (Android 8+ picks whichever applies).

1. Copy the contents of `android-plugin/app-icons/` into
   `android/app/src/main/res/`, merging with (not replacing) what's
   already there. Concretely: for each `mipmap-*` folder in
   `app-icons/`, copy its files into the matching `mipmap-*` folder
   under `res/` — the destination folders already exist with
   Capacitor's own placeholder files in them, which these overwrite.

2. Open `android/app/src/main/res/values/colors.xml` and add the one
   line from `android-plugin/app-icons/colors_to_add.xml` inside the
   existing `<resources>` tag — don't replace the file, just add this
   line alongside whatever's already there.

3. `playstore-icon-512.png` isn't used by the app itself — it's the
   512×512 icon Google Play would want if this is ever published
   there. Fine to ignore for local builds and side-loading.

No AndroidManifest changes needed for this part — Capacitor's default
template already points `android:icon` and `android:roundIcon` at
`@mipmap/ic_launcher` and `@mipmap/ic_launcher_round`, which is
exactly what these files are named.

## Step 5 — Allow local-network HTTP traffic

This is easy to miss and **will silently break every upload** if
skipped — Android blocks plain HTTP app-wide by default from Android 9
onward, and the PixKul server is deliberately plain HTTP (no HTTPS
anywhere in this project).

1. Copy `android-plugin/network_security_config.xml` into
   `android/app/src/main/res/xml/` (create the `xml` folder if it
   doesn't exist).

2. Open `android/app/src/main/AndroidManifest.xml` and add
   `android:networkSecurityConfig="@xml/network_security_config"` to
   the `<application>` tag, alongside its existing attributes:

   ```xml
   <application
       android:networkSecurityConfig="@xml/network_security_config"
       ... (existing attributes stay as they are)
   >
   ```

3. In the same file, add these permission declarations above the
   `<application>` tag (Capacitor's template already has an `INTERNET`
   permission; add these alongside it):

   ```xml
   <uses-permission android:name="android.permission.INTERNET" />
   <uses-permission android:name="android.permission.READ_MEDIA_IMAGES" />
   <uses-permission android:name="android.permission.READ_MEDIA_VIDEO" />
   <uses-permission android:name="android.permission.ACCESS_MEDIA_LOCATION" />
   <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />
   ```

   (`READ_EXTERNAL_STORAGE` with `maxSdkVersion="32"` is the older
   permission, only actually requested on Android 12 and below — see
   the plugin's own `currentPermissionAlias()` for why both exist.)

4. **A second, separate piece of this same problem, easy to miss — and
   where the real fix turned out to be different from the first
   attempt**: the settings above allow cleartext HTTP at the Android
   platform level, but the WebView itself has its own, additional
   restriction on "mixed content" — an HTTPS-loaded page requesting
   HTTP resources like thumbnail images. Capacitor was serving this
   app's own UI over `https://localhost` while the PixKul server is
   plain HTTP, and every thumbnail/photo/video request was "mixed
   content," which Chromium hard-blocks by default — confirmed via
   `adb logcat` on a real device, which showed the exact line
   `Mixed Content: ... This request has been blocked; the content must
   be served over HTTPS` on every single request.

   **The fix that actually works, already applied in this project's
   `capacitor.config.json`**: `server.androidScheme` is set to `"http"`
   instead of `"https"`. The app's own UI now loads as
   `http://localhost`, so an HTTP page requesting HTTP images is no
   longer mixed content at all — there's nothing left to block. Run
   `npx cap sync android` after any change to this file.

   **One side effect worth knowing**: `https://localhost` and
   `http://localhost` are different origins as far as the WebView's
   `localStorage` is concerned. If you're rebuilding an existing
   install that already had a server address saved under the old
   `https` origin, that saved address won't carry over — open Settings
   in the app once and re-enter the server address after upgrading.

   **A first attempt that looked reasonable but genuinely didn't work,
   kept anyway as a harmless extra measure**: setting
   `"allowMixedContent": true` in `capacitor.config.json` plus calling
   `setMixedContentMode(MIXED_CONTENT_ALWAYS_ALLOW)` directly in
   `MainActivity.onCreate()`. This was verified compiled correctly into
   the built APK (by decompiling `classes.dex` directly) and still had
   no effect on real image/video loads on the device this was tested
   on. Both settings remain in this project since they're harmless, but
   **don't rely on them alone** — the `androidScheme` change above is
   what actually matters. If `setup.sh` already added the code below to
   `MainActivity`, it's fine to leave it; just don't expect it to be
   sufficient on its own if the scheme is ever changed back to `https`.

   ```java
   if (getBridge() != null && getBridge().getWebView() != null) {
     getBridge().getWebView().getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
   }
   ```

   Kotlin equivalent:
   ```kotlin
   bridge.webView.settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
   ```

## Step 6 — Sync and open in Android Studio

```bash
npx cap sync android
npx cap open android
```

The second command opens the project directly in Android Studio. From
there: let Gradle finish syncing (first time can take a few minutes,
downloading dependencies), then Run ▶ on a connected phone or emulator.

## Step 7 — First real test

1. On first launch, open **Settings** (⚙ top right) and enter your
   PixKul server's address — either the `http://<ip>:8000` or
   `http://<computer-name>.local:8000` address, both shown in PixKul's
   own Gallery banner. Tap **Test Connection** before saving.
2. Grant the media permission when prompted.
3. Select a photo you know has GPS data, upload it.
4. In PixKul itself, open that photo in Lightbox and confirm it now
   has a location, or check the Locations tab.

If GPS still doesn't come through, the permission likely wasn't
actually granted (check Settings → Apps → PixKul → Permissions on the
phone directly) — report back what you find and we'll dig into it
from there.

## Step 8 — Building a signed release APK for distribution

Everything above builds a **debug** APK — fine for testing on your own
device, but a debug build is signed with a throwaway debug key that's
different on every machine, so it can never be handed to someone else
as an app they'll keep getting real updates to. For that you need a
**release** build signed with your own permanent key.

This app is shared as a plain APK file directly (not published to
Play Store), so there's no Play App Signing managing this for you —
your own keystore is the *only* thing that can ever sign a future
update to match whatever you hand someone today. Read the whole
section below once before generating anything.

### 8.1 — Generate the keystore (once, ever, per distinct app you'll maintain)

Do this **outside** this project's folder entirely, so it never ends
up inside a zip or copy of this project:

```bash
mkdir -p ~/pixkul-uploader-release-keystore
keytool -genkeypair -v \
  -keystore ~/pixkul-uploader-release-keystore/pixkul-uploader-release.keystore \
  -alias pixkulUploaderRelease \
  -keyalg RSA -keysize 2048 -validity 10957 \
  -dname "CN=PixKul Uploader, OU=PixKul, O=PixKul, L=NA, ST=NA, C=US"
```

`keytool` will prompt for a keystore password and a key password (you
can make these the same value). **Write these down somewhere safe
immediately** — there is no recovery option if you lose them.

### 8.2 — Register the keystore with Gradle (once per machine)

Add these four lines to `~/.gradle/gradle.properties` (create the file
if it doesn't exist yet) — this is a per-machine file outside every
project, never checked into any repo or included in any zip:

```properties
PIXKUL_UPLOADER_RELEASE_STORE_FILE=/absolute/path/to/pixkul-uploader-release.keystore
PIXKUL_UPLOADER_RELEASE_STORE_PASSWORD=<your keystore password>
PIXKUL_UPLOADER_RELEASE_KEY_ALIAS=pixkulUploaderRelease
PIXKUL_UPLOADER_RELEASE_KEY_PASSWORD=<your key password>
```

`android/app/build.gradle` already reads these four properties to sign
release builds — nothing else to configure. Without them set, `assembleRelease`
still runs but produces an APK that won't install as an update over
one signed with the real keystore.

### 8.3 — Build it

```bash
cd android
./gradlew assembleRelease
```

Output: `android/app/build/outputs/apk/release/app-release.apk`.

Verify it's actually signed with your key (not accidentally debug-signed):

```bash
$ANDROID_HOME/build-tools/<version>/apksigner verify --print-certs \
  app/build/outputs/apk/release/app-release.apk
```

The printed certificate should show the `CN=`/`OU=`/`O=` values you
gave `keytool` in step 8.1, not a generic Android Debug cert.

### 8.4 — Installing it

```bash
adb uninstall com.pixkul.uploader   # if a debug build is already on the device
adb install app/build/outputs/apk/release/app-release.apk
```

The uninstall step is **required**, not optional, the first time you
put a release build on a device that already has a debug build
installed — Android refuses to install an "update" signed with a
different key over an existing install. This is also true for anyone
you hand the APK to if they ever previously had a debug build from
you: they'll need to uninstall that first too. After this first clean
install, though, later release builds (signed with the *same*
keystore) install as normal in-place updates.

### If you ever lose the keystore

No future release build can be signed to match whatever's already
installed on someone's phone from an earlier one. They would need to
fully uninstall the app (losing only its saved server address, which
this app doesn't otherwise store any real data alongside) before they
could install any newer version. **Back up
`~/pixkul-uploader-release-keystore/` somewhere off the machine that
built it** — a cloud drive, a password manager, a USB drive — before
you distribute the first release build made with it.

## Family Tree — Friends & Relatives badge interaction spec

The Relatives and Friends count badges docked to the centered circle
are already built and tappable, but the exact interaction they should
perform on tap is specified here explicitly, since "tappable" alone
leaves the actual behavior to guesswork:

1. **Tapping either badge opens a small list** of just that category
   (Relatives, or Friends) for the currently-centered person — a
   simple overlay or bottom sheet, not a full screen navigation. This
   matches the same badge-popover pattern the desktop web app already
   uses for this — don't invent a different interaction shape.
2. **Each person in that list is itself tappable.** If that person has
   their own tagged family tree (i.e., `GET
   /api/persons/{person_id}/family-tree` returns real data for them,
   not empty), tapping their name **recenters the Family Tree screen
   on them directly** — the exact same recenter behavior as tapping
   one of the color-coded parent/sibling/spouse/child circles.
3. If a person in the list does **not** have their own tree data,
   tapping them should not error or silently fail — either disable
   that row's tap affordance, or show a brief explanation ("no tree
   data for this person yet") rather than attempting a recenter that
   has nothing to show.
4. Closing the list (tap outside it, a close button, or a swipe-down
   if it's a bottom sheet) returns to the normal Family Tree view,
   unchanged, still centered on whoever it was centered on before the
   badge was tapped.

This is the same drill-down pattern the desktop app already has for
its own relatives/friends badges — the goal here is parity with that
existing behavior, not a new design.

## Known limitations

- Thumbnails only show on Android 10+ (API 29) — older devices show a
  plain placeholder instead of a real preview, a deliberate choice to
  use only the one modern, well-documented thumbnail API rather than
  also risk a second, less-certain legacy one.
- Uploads run one at a time, not in parallel.
- Automatic upload runs inside the app (Send new, Send again, Pause,
  Resume, Cancel); Android may pause or stop it while the app is in the
  background (the app saves its progress first).
- The Library tab is a plain embedded view of PixKul's own web app —
  it doesn't get any native capability the browser version doesn't
  already have (no extra offline support, no push notifications).
  What it adds is convenience: one app, one icon, no address bar,
  instead of switching to a browser tab.
