# Building the PixKul Installer

This folder contains everything needed to build a distributable
PixKul installer — `PixKulSetup.exe` on Windows, or `PixKul Installer.app`
(with `PixKul_src` inside it) on Mac. This is for **building the
installer itself** — if you just want to run PixKul from source for
development, see `PixKul_src/README.md` instead.

---

## Windows

### What's in this folder
- `installer.iss` — the Inno Setup script that defines the whole installer
- `PixKul_src/` — the application source the installer packages and builds
- `PixKul_src/pixkul.ico` — the custom icon, already referenced by `installer.iss`

### One-time setup
Install **Inno Setup** (free): https://jrsoftware.org/isdl.php

Nothing needs editing in `installer.iss` before building — the app
name, version, and icon are already set.

### Build

From this folder (the one containing `installer.iss` and `PixKul_src/`):

```powershell
& "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" installer.iss
```

The `&` is required — PowerShell needs the call operator for a quoted
path containing spaces, otherwise you'll get an "Unexpected token"
parser error.

**Output:** `installer_output\PixKulSetup.exe`

### What the installer does when someone runs it
1. Shows the AGPL-3.0 license for acceptance (`LicenseFile` in `installer.iss`)
2. Lets them choose an install location. If that folder already holds a PixKul
   library (`data\db\repository.db`), a message confirms the existing photos,
   videos and database are never modified, moved or deleted. That is true because
   the script excludes `data\db\*.db`, `data\repository\*` and `data\input\*`
   from the files it installs
3. Lets them choose a port (default 8000)
4. Checks for Python 3.11, Node.js, ExifTool, and FFmpeg via `winget`,
   installing only whichever are missing (indeterminate progress bar)
5. Creates a virtual environment, installs `requirements.txt`, and runs
   `npm install` + `npm run build` for the frontend. A five-step progress bar
   advances as each stage finishes; it can't move smoothly inside one long step
   because the installer waits for each command to complete
6. Generates `run_server.bat` and offers to launch PixKul immediately. The script
   opens the default browser at `http://localhost:<port>` about four seconds after
   it starts the server (a fixed delay, not a readiness check)

### Uninstalling
**Settings → Apps → PixKul → Uninstall**. Removes the app code,
`venv\`, `node_modules\`, and the frontend build automatically. Asks a
**separate, explicit** question about deleting the photo/video data
folder — defaults to keeping it.

### Known limitations
- Requires `winget` (Windows 10 1809+ / Windows 11).
- **Not code-signed** — Windows SmartScreen will show an "unrecognized
  publisher" warning the first time someone runs the installer (a
  "Run anyway" link is available). A code-signing certificate
  (roughly $100–400/year) would remove this.
- The first run is slow (several minutes) — it's genuinely building
  PixKul from source on that machine, not unpacking a pre-built app.

### Before distributing `PixKulSetup.exe`
Test it on a **different machine** than the one you built it on —
confirms it doesn't accidentally depend on something already installed
on your own dev machine.

---

## macOS

### What's in this folder
- `installer.applescript` — the source for the main installer app
- `launcher.applescript` — a thin wrapper so starting PixKul shows its
  own icon (compiles into `PixKul_src/PixKul.app`)
- `uninstall.applescript` — the uninstaller (compiles into
  `PixKul_src/Uninstall PixKul.app`)
- `PixKul_src/` — the application source; also where the two compiled
  helper apps above end up living
- `pixkul.icns` — the Mac app icon, made from `PixKul_src/pixkul.ico`
  (applied in the icon step below)

### One-time setup
None — `osacompile` ships with macOS.

### Build (from this folder, in order)

```bash
# 1) Compile the uninstaller first, INSIDE PixKul_src so every install
#    automatically includes it
osacompile -o "PixKul_src/Uninstall PixKul.app" uninstall.applescript

# 2) Compile the launcher -- the icon PixKul users actually double-click
#    day to day. Hands off to run_server.command sitting alongside it,
#    which the installer generates at install time.
osacompile -o "PixKul_src/PixKul.app" launcher.applescript

# 3) Compile the installer itself (stays OUTSIDE PixKul_src)
osacompile -o "PixKul Installer.app" installer.applescript

# 4) Stamp real version metadata onto all three compiled apps --
#    osacompile alone leaves none, so without this step the version only
#    exists as text in the welcome dialog, not as real, inspectable
#    metadata (visible in Finder -> Get Info). The version is read from
#    PixKul_src/VERSION (1.03 in the full-commented kit, 1.04 in the
#    distributed kit), so it always matches the package it ships in.
VER=$(head -n 1 PixKul_src/VERSION)
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $VER" \
  "PixKul Installer.app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $VER" \
  "PixKul_src/Uninstall PixKul.app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $VER" \
  "PixKul_src/PixKul.app/Contents/Info.plist"

# 5) Apply the custom icon to all three -- osacompile's default output
#    always names its icon resource applet.icns, so overwriting that
#    file is all that's needed. pixkul.icns ships in this folder (made
#    from PixKul_src/pixkul.ico, whose largest image is 256 px, so very
#    large Finder/Quick Look views are slightly soft). The build stops
#    here if it is missing, rather than silently keeping the default
#    icon. touch makes Finder pick up the new icon.
[ -f pixkul.icns ] || { echo "pixkul.icns missing: build stopped"; exit 1; }
for app in "PixKul_src/Uninstall PixKul.app" "PixKul_src/PixKul.app" "PixKul Installer.app"; do
  cp pixkul.icns "$app/Contents/Resources/applet.icns" && touch "$app"
done

# 6) Put PixKul_src INSIDE the installer, then re-sign it. A browser-downloaded
#    app opened with "Open Anyway" runs from a read-only copy that holds only
#    the .app (App Translocation), so a sibling PixKul_src folder would not be
#    found there. Copying into the bundle changes it, so the ad-hoc signature
#    osacompile made must be renewed (no Apple Developer ID needed for this).
#    COPYFILE_DISABLE=1 keeps macOS "._" files out of the copy.
COPYFILE_DISABLE=1 cp -R PixKul_src "PixKul Installer.app/Contents/Resources/PixKul_src"
find "PixKul Installer.app" -name .DS_Store -delete
codesign --force --sign - "PixKul Installer.app"
codesign --verify --strict --verbose=2 "PixKul Installer.app"
```

### A subtle detail if you ever edit `installer.applescript`
The installer generates `run_server.command` by concatenating string
literals directly in AppleScript. Line joins in that generated file
**must** use `(ASCII character 10)` — never AppleScript's `return`
keyword, which is actually a carriage return (CR), a holdover from
classic Mac OS's old line-ending convention. Using `return` corrupts
the `#!/bin/bash` shebang line and produces a script that fails with a
"bad interpreter" error. If you're generating any file content a shell
needs to parse, use the character code, not a named line-ending
constant.

### Distribute

```bash
ditto -c -k --keepParent "PixKul Installer.app" "PixKulInstaller-Mac.zip"
```

The zip holds one item, `PixKul Installer.app`, with `PixKul_src` inside it
(step 6). `ditto` keeps the bundle's signature intact. The installer still
accepts a `PixKul_src` folder next to the `.app`, so it can also be run
straight from this build folder.

### What the installer does when someone runs it
1. Welcome dialog (shows the version), then the AGPL-3.0 license: Read License
   opens the full text in TextEdit, Agree continues, Decline exits with nothing
   installed
2. Lets them choose an install location. If that folder already holds a PixKul
   library (a non-empty `data/db/repository.db`), a message confirms the existing
   photos, videos and database are never modified, moved or deleted. The copy step
   makes that true: application files are always refreshed, but `data/` is only
   ever added to, never overwritten (`PixKul_src` ships a zero-byte placeholder
   `repository.db` that a plain copy would have used to replace a real one)
3. Lets them choose a port
4. Checks for and installs Homebrew if missing, then Python 3.11,
   Node.js, ExifTool, and FFmpeg — handles both Intel and Apple
   Silicon Homebrew install paths
5. Creates a virtual environment, installs dependencies, builds the
   frontend
6. Generates `run_server.command` (which opens the default browser at
   `http://localhost:<port>` about four seconds after starting the server); the
   finish dialog offers to open the install folder, where `PixKul.app` (the
   day-to-day launcher) and `Uninstall PixKul.app` are already waiting

### Uninstalling
Double-click `Uninstall PixKul.app` inside the install folder. Same
separate, explicit, default-to-keep-my-data question as Windows.

### Known limitations
- **Not notarized; ad-hoc signed only** — macOS shows "PixKul Installer"
  Not Opened the first time. Since macOS 15 the user opens it once via
  System Settings → Privacy & Security → Open Anyway. Removing the warning
  needs Developer ID signing and notarization (Apple Developer Program).
- The installer then runs from a translocated read-only copy; that is why
  `PixKul_src` lives inside the bundle. After copying, the installer removes
  the download mark from the installed application files, so the installed
  `PixKul.app` does not show the warning again.

### Before distributing `PixKulInstaller-Mac.zip`
Confirm the `.app` works on its own, freshly unzipped in a brand new
folder with no `PixKul_src` next to it, and with the download mark set the
way a browser sets it, so it runs translocated as a user's copy would:

```bash
xattr -w com.apple.quarantine "0081;$(printf %x $(date +%s));Safari;" PixKulInstaller-Mac.zip
open PixKulInstaller-Mac.zip        # Archive Utility unzips it, keeping the mark
```

Then open the installer (Open Anyway the first time), install into a test
folder, and check `xattr -l` on the installed `PixKul.app` shows no
`com.apple.quarantine`.

---

## Keeping the version in step

The version lives in two places per kit and they must agree: the root `VERSION` file, and the
script's own definition (`#define MyAppVersion` at the top of `installer.iss` in the Windows
kit, `property pixkulVersion` at the top of `installer.applescript` in the Mac kit). The Mac
build step above reads `VERSION` directly for the app bundles' metadata; the script definition
is edited by hand if the version ever changes.

## What NOT to send to end users

The `.iss`/`.applescript` build source, this file, or the raw project
source zip. End users should only ever receive the built installer
itself (`PixKulSetup.exe`, or `PixKul Installer.app` zipped together
with `PixKul_src`) plus `PixKul_User_Guide.md`.

## Regenerating an already-built installer with a new fix

1. Confirm scope explicitly first — has anything else changed in
   `PixKul_src` since the last build, beyond the specific fix being
   applied now? A wrong assumption here means silently shipping a
   regression alongside the intended fix.
2. Apply the fix as a targeted edit to the actual current source files
   in `PixKul_src` — never swap in a full file from a snapshot or
   backup copy, however current it looks.
3. Before re-zipping or re-running `ISCC.exe`/`osacompile`, diff the
   updated `PixKul_src` against the previous build's source. Confirm
   the list of differing files matches exactly what was intended to
   change — nothing more.
4. Only then rebuild.
