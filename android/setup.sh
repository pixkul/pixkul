#!/bin/bash
#
# PixKul Uploader -- automated setup script (macOS)
#
# Runs everything that CAN be automated: installing dependencies,
# generating the Android project, wiring in the custom plugin, icon,
# and network config, and syncing -- ending with the project open in
# Android Studio, ready to press Run.
#
# It does not build the APK itself. Each step that edits Capacitor's
# own generated files checks its result and stops with a pointer to the
# matching section of BUILD_INSTRUCTIONS.md if something doesn't match
# what was expected, rather than continuing on a guess.
#
# Safe to re-run: every step checks whether it's already done before
# doing it again.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

step() { echo -e "\n${GREEN}==>${NC} $1"; }
warn() { echo -e "${YELLOW}!${NC} $1"; }
fail() {
  echo -e "${RED}✕ $1${NC}"
  echo -e "${RED}  This step needs a manual look -- see BUILD_INSTRUCTIONS.md for the matching step, do it by hand, then re-run this script (already-completed steps are skipped automatically).${NC}"
  exit 1
}

# ---------------------------------------------------------------
step "Step 1/9 -- Checking prerequisites"
# ---------------------------------------------------------------
command -v node >/dev/null 2>&1 || fail "Node.js not found. Install it first (see BUILD_INSTRUCTIONS.md Prerequisites)."
command -v npm >/dev/null 2>&1 || fail "npm not found -- usually installed alongside Node.js."
NODE_MAJOR=$(node -e "console.log(process.versions.node.split('.')[0])")
if [ "$NODE_MAJOR" -lt 22 ]; then
  warn "Node.js v$NODE_MAJOR detected -- Capacitor 8 wants v22 or newer. Continuing anyway, but this is a likely source of errors below."
fi
echo "Node $(node --version), npm $(npm --version) -- OK"

# ---------------------------------------------------------------
step "Step 2/9 -- Installing npm dependencies"
# ---------------------------------------------------------------
if [ -d "node_modules/@capacitor/core" ]; then
  echo "Already installed, skipping."
else
  npm install || fail "npm install failed -- check your internet connection and the error above."
fi

# ---------------------------------------------------------------
step "Step 3/9 -- Generating the Android project"
# ---------------------------------------------------------------
if [ -d "android" ]; then
  echo "android/ already exists, skipping generation."
else
  npx cap add android || fail "npx cap add android failed -- see the error above."
fi

PKG_DIR="android/app/src/main/java/com/pixkul/uploader"
mkdir -p "$PKG_DIR"

# ---------------------------------------------------------------
step "Step 4/9 -- Installing the custom PhotoAccess plugin"
# ---------------------------------------------------------------
cp "android-plugin/PhotoAccessPlugin.java" "$PKG_DIR/PhotoAccessPlugin.java"
echo "Copied PhotoAccessPlugin.java into $PKG_DIR/"

cp "android-plugin/TvModePlugin.java" "$PKG_DIR/TvModePlugin.java"
echo "Copied TvModePlugin.java into $PKG_DIR/"

# Defensive cleanup: an earlier version of this script (or a manual
# copy following an earlier version of BUILD_INSTRUCTIONS.md) may have
# left PhotoAccessPlugin.kt sitting here. Two source files defining
# the same class name in the same package is a real compile risk, not
# just clutter -- remove it if found.
if [ -f "$PKG_DIR/PhotoAccessPlugin.kt" ]; then
  rm "$PKG_DIR/PhotoAccessPlugin.kt"
  echo "Removed a stale PhotoAccessPlugin.kt left over from an earlier run."
fi

# ---------------------------------------------------------------
step "Step 5/9 -- Registering the plugin in MainActivity"
# ---------------------------------------------------------------
MAIN_ACTIVITY=""
if [ -f "$PKG_DIR/MainActivity.java" ]; then
  MAIN_ACTIVITY="$PKG_DIR/MainActivity.java"
elif [ -f "$PKG_DIR/MainActivity.kt" ]; then
  MAIN_ACTIVITY="$PKG_DIR/MainActivity.kt"
fi

if [ -z "$MAIN_ACTIVITY" ]; then
  fail "Could not find MainActivity.java or MainActivity.kt in $PKG_DIR/ -- Capacitor's generated project structure may have changed."
fi

if grep -q "registerPlugin(PhotoAccessPlugin" "$MAIN_ACTIVITY" && grep -q "registerPlugin(TvModePlugin" "$MAIN_ACTIVITY"; then
  echo "Already registered in $(basename "$MAIN_ACTIVITY"), skipping."
elif grep -q "registerPlugin(PhotoAccessPlugin" "$MAIN_ACTIVITY"; then
  # onCreate() already exists from an earlier run of this script (before
  # TvModePlugin existed) -- insert just the one missing registerPlugin
  # line right after PhotoAccess's own, rather than re-matching "extends
  # BridgeActivity {" and generating a SECOND onCreate method, which
  # would be a duplicate-method compile error.
  node -e "
    const fs = require('fs');
    const path = '$MAIN_ACTIVITY';
    let content = fs.readFileSync(path, 'utf8');
    const isKotlin = path.endsWith('.kt');
    const line = isKotlin
      ? /(registerPlugin\(PhotoAccessPlugin::class\.java\)\n)/
      : /(registerPlugin\(PhotoAccessPlugin\.class\);\n)/;
    if (!line.test(content)) {
      console.error('PHOTOACCESS_REGISTER_LINE_NOT_FOUND');
      process.exit(1);
    }
    const tvLine = isKotlin
      ? '    registerPlugin(TvModePlugin::class.java)\n'
      : '    registerPlugin(TvModePlugin.class);\n';
    content = content.replace(line, \`\$1\${tvLine}\`);
    fs.writeFileSync(path, content);
  " || fail "Found an existing PhotoAccess registration in $(basename "$MAIN_ACTIVITY") but couldn't add the TvMode one next to it automatically -- add 'registerPlugin(TvModePlugin.class);' by hand right after the existing PhotoAccess registration line."
  grep -q "registerPlugin(TvModePlugin" "$MAIN_ACTIVITY" || fail "Edited $(basename "$MAIN_ACTIVITY") but the TvMode registration doesn't look right -- please check it by hand."
  echo "Added TvMode plugin registration alongside the existing PhotoAccess one in $(basename "$MAIN_ACTIVITY")."
else
  node -e "
    const fs = require('fs');
    const path = '$MAIN_ACTIVITY';
    let content = fs.readFileSync(path, 'utf8');
    const isKotlin = path.endsWith('.kt');

    if (isKotlin) {
      if (!content.includes('import android.os.Bundle')) {
        content = content.replace(
          /import com\.getcapacitor\.BridgeActivity/,
          'import android.os.Bundle\nimport com.getcapacitor.BridgeActivity'
        );
      }
      const classOpen = /(class\s+MainActivity\s*:\s*BridgeActivity\s*\(\)\s*\{)/;
      if (!classOpen.test(content)) {
        console.error('PATTERN_NOT_FOUND');
        process.exit(1);
      }
      content = content.replace(classOpen, \`\$1
  override fun onCreate(savedInstanceState: Bundle?) {
    registerPlugin(PhotoAccessPlugin::class.java)
    registerPlugin(TvModePlugin::class.java)
    super.onCreate(savedInstanceState)
  }
\`);
    } else {
      if (!content.includes('import android.os.Bundle;')) {
        content = content.replace(
          /import com\.getcapacitor\.BridgeActivity;/,
          'import android.os.Bundle;\nimport com.getcapacitor.BridgeActivity;'
        );
      }
      const classOpen = /(extends\s+BridgeActivity\s*\{)/;
      if (!classOpen.test(content)) {
        console.error('PATTERN_NOT_FOUND');
        process.exit(1);
      }
      content = content.replace(classOpen, \`\$1
  @Override
  public void onCreate(Bundle savedInstanceState) {
    registerPlugin(PhotoAccessPlugin.class);
    registerPlugin(TvModePlugin.class);
    super.onCreate(savedInstanceState);
  }
\`);
    }
    fs.writeFileSync(path, content);
  " || fail "Automated edit of $(basename "$MAIN_ACTIVITY") did not match the expected pattern (Step 3 in BUILD_INSTRUCTIONS.md covers this by hand)."

  grep -q "registerPlugin(PhotoAccessPlugin" "$MAIN_ACTIVITY" || fail "Edited $(basename "$MAIN_ACTIVITY") but the result doesn't look right -- please check it by hand against Step 3 in BUILD_INSTRUCTIONS.md."
  echo "Registered PhotoAccess and TvMode plugins in $(basename "$MAIN_ACTIVITY")."
fi

# Explicitly setting WebView mixed content mode in code, alongside
# capacitor.config.json's own allowMixedContent setting -- this is a
# deliberately separate, independently-idempotent step, not nested in
# the block above, specifically so it still runs for anyone who
# already registered the plugin in an earlier run of this script.
# There's a documented history of the config-only approach not always
# reliably taking effect across Capacitor versions; this is belt and
# suspenders for the same setting. Must be inserted AFTER
# super.onCreate(), not before -- the WebView doesn't exist until
# Capacitor's own onCreate has run.
#
# The reload() call right after setMixedContentMode is load-bearing,
# not cosmetic: super.onCreate() already starts loading https://localhost/
# before this code can run, and Chromium locks a document's mixed
# content policy in at that initial navigation commit -- setting the
# mode afterward does not apply retroactively to the page already in
# flight. Confirmed on-device via logcat: without the reload, the
# WebView silently fell back to its default COMPATIBILITY_MODE for the
# entire lifetime of that page, hard-blocking every image/video load
# from a plain-HTTP server (fetch()/XHR calls got through with only a
# console warning, which is what made this confusing -- diagnostic
# fetches "worked" while the actual <img>/<video> loads stayed dark).
# Reloading forces a fresh navigation that starts after the corrected
# setting is already in place.
if grep -q "setMixedContentMode\|mixedContentMode" "$MAIN_ACTIVITY" && grep -q "reload()" "$MAIN_ACTIVITY"; then
  echo "Mixed content mode already set (with the required reload()) in $(basename "$MAIN_ACTIVITY"), skipping."
elif grep -q "setMixedContentMode\|mixedContentMode" "$MAIN_ACTIVITY"; then
  # Setting was added by an older version of this script, before the
  # reload() fix -- that older form compiles fine but silently doesn't
  # work (see comment above), so patch in just the missing reload()
  # call right after the existing setMixedContentMode/mixedContentMode line.
  node -e "
    const fs = require('fs');
    const path = '$MAIN_ACTIVITY';
    let content = fs.readFileSync(path, 'utf8');
    const isKotlin = path.endsWith('.kt');
    const line = isKotlin
      ? /(bridge\.webView\.settings\.mixedContentMode\s*=\s*[^\n]*\n)/
      : /(getBridge\(\)\.getWebView\(\)\.getSettings\(\)\.setMixedContentMode\([^\n]*;\n)/;
    if (!line.test(content)) {
      console.error('MIXED_CONTENT_LINE_NOT_FOUND');
      process.exit(1);
    }
    const reloadLine = isKotlin ? '    bridge.webView.reload()\n' : '      getBridge().getWebView().reload();\n';
    content = content.replace(line, \`\$1\${reloadLine}\`);
    fs.writeFileSync(path, content);
  " || fail "Found an existing setMixedContentMode setting in $(basename "$MAIN_ACTIVITY") without the required reload() call, but couldn't patch it in automatically -- add 'getBridge().getWebView().reload();' by hand on the line right after setMixedContentMode(...)."
  echo "Patched missing reload() onto the existing mixed content mode setting in $(basename "$MAIN_ACTIVITY")."
else
  node -e "
    const fs = require('fs');
    const path = '$MAIN_ACTIVITY';
    let content = fs.readFileSync(path, 'utf8');
    const isKotlin = path.endsWith('.kt');

    const superCall = isKotlin
      ? /(super\.onCreate\(savedInstanceState\))/
      : /(super\.onCreate\(savedInstanceState\);)/;
    if (!superCall.test(content)) {
      console.error('SUPER_ONCREATE_NOT_FOUND');
      process.exit(1);
    }

    const injected = isKotlin
      ? \`\$1
    bridge.webView.settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
    bridge.webView.reload()\`
      : \`\$1
    if (getBridge() != null && getBridge().getWebView() != null) {
      getBridge().getWebView().getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
      getBridge().getWebView().reload();
    }\`;
    content = content.replace(superCall, injected);
    fs.writeFileSync(path, content);
  " || fail "Automated edit of $(basename "$MAIN_ACTIVITY") for mixed content mode did not match the expected pattern -- add 'getBridge().getWebView().getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);' followed by 'getBridge().getWebView().reload();' by hand, right after the super.onCreate(...) line."

  grep -q "setMixedContentMode" "$MAIN_ACTIVITY" || fail "Edited $(basename "$MAIN_ACTIVITY") but the mixed content mode setting doesn't look right -- please check it by hand."
  echo "Set WebView mixed content mode in $(basename "$MAIN_ACTIVITY")."
fi

# Real bug found live on the Android TV emulator while building the TV
# variant (see CLAUDE.md's TV section): pressing the remote's Back
# button while an overlay (Gallery's lightbox, Smart Query, Bin, Family
# Tree's relatives/friends popup, Settings) was open exited the whole
# app straight to the TV's home launcher instead of closing it, because
# this app never overrode Android's default back behavior anywhere and
# its screens never push real WebView history entries an overlay could
# "go back" through.
#
# The first fix attempted here -- overriding the classic
# Activity.onBackPressed() -- compiled fine but was never actually
# called on this device: confirmed via logcat that modern Android's
# predictive-back system dispatches through its own
# OnBackPressedDispatcher (`CoreBackPreview: ... Setting back callback
# null`) and does not fall back to the deprecated onBackPressed()
# override. Registering a real OnBackPressedCallback -- the officially
# documented replacement, not disabling predictive back via the
# android:enableOnBackInvokedCallback manifest flag, which would just
# paper over this on today's Android version -- is what actually works.
#
# A second real bug, found by logging the raw value the JS callback
# actually received rather than assumed correct: WebView.
# evaluateJavascript()'s callback receives the JS result JSON-encoded,
# so a JS expression built to return the *string* "true" comes back as
# the literal Java string `"true"` -- quote characters included --
# which never equals the bare string "true" a naive comparison expects.
# This silently failed on every call, always falling through to exit
# the app. The JS below evaluates to a real JS boolean instead, which
# JSON-encodes as the bare word true/false.
if grep -q "OnBackPressedCallback" "$MAIN_ACTIVITY"; then
  echo "Hardware Back button handling already present in $(basename "$MAIN_ACTIVITY"), skipping."
else
  node -e "
    const fs = require('fs');
    const path = '$MAIN_ACTIVITY';
    let content = fs.readFileSync(path, 'utf8');
    const isKotlin = path.endsWith('.kt');

    if (isKotlin) {
      if (!content.includes('import androidx.activity.OnBackPressedCallback')) {
        content = content.replace(
          /import com\.getcapacitor\.BridgeActivity/,
          'import androidx.activity.OnBackPressedCallback\nimport com.getcapacitor.BridgeActivity'
        );
      }
    } else if (!content.includes('import androidx.activity.OnBackPressedCallback;')) {
      content = content.replace(
        /import com\.getcapacitor\.BridgeActivity;/,
        'import androidx.activity.OnBackPressedCallback;\nimport com.getcapacitor.BridgeActivity;'
      );
    }

    const superCall = isKotlin
      ? /(super\.onCreate\(savedInstanceState\)\n)/
      : /(super\.onCreate\(savedInstanceState\);\n)/;
    if (!superCall.test(content)) {
      console.error('SUPER_ONCREATE_NOT_FOUND');
      process.exit(1);
    }
    const registerLine = isKotlin
      ? '    onBackPressedDispatcher.addCallback(this, backPressedCallback)\n'
      : '    getOnBackPressedDispatcher().addCallback(this, backPressedCallback);\n';
    content = content.replace(superCall, \`\$1\${registerLine}\`);

    const classEnd = content.lastIndexOf('}');
    if (classEnd === -1) {
      console.error('CLASS_END_NOT_FOUND');
      process.exit(1);
    }
    const callback = isKotlin
      ? \`
  private val backPressedCallback = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      val webView = bridge?.webView
      if (webView == null) {
        fallThrough()
        return
      }
      webView.evaluateJavascript(
        \\\"(function(){ return !!(window.handleHardwareBack && window.handleHardwareBack()); })()\\\"
      ) { value -> if (value != \\\"true\\\") fallThrough() }
    }

    private fun fallThrough() {
      isEnabled = false
      onBackPressedDispatcher.onBackPressed()
      isEnabled = true
    }
  }
\`
      : \`
  private final OnBackPressedCallback backPressedCallback = new OnBackPressedCallback(true) {
    @Override
    public void handleOnBackPressed() {
      if (getBridge() == null || getBridge().getWebView() == null) {
        fallThrough();
        return;
      }
      getBridge().getWebView().evaluateJavascript(
        \\\"(function(){ return !!(window.handleHardwareBack && window.handleHardwareBack()); })()\\\",
        value -> {
          if (!\\\"true\\\".equals(value)) {
            fallThrough();
          }
        }
      );
    }

    private void fallThrough() {
      setEnabled(false);
      getOnBackPressedDispatcher().onBackPressed();
      setEnabled(true);
    }
  };
\`;
    content = content.slice(0, classEnd) + callback + content.slice(classEnd);
    fs.writeFileSync(path, content);
  " || fail "Automated edit of $(basename "$MAIN_ACTIVITY") for the hardware Back button handling did not match the expected pattern -- add an OnBackPressedCallback by hand that calls window.handleHardwareBack() via evaluateJavascript before falling through to the dispatcher's own default behavior (see MainActivity.java's own version for the exact code)."

  grep -q "OnBackPressedCallback" "$MAIN_ACTIVITY" || fail "Edited $(basename "$MAIN_ACTIVITY") but the hardware Back button handling doesn't look right -- please check it by hand."
  echo "Added hardware Back button handling (closes open overlays before exiting) to $(basename "$MAIN_ACTIVITY")."
fi

# ---------------------------------------------------------------
step "Step 6/9 -- Installing the app icon"
# ---------------------------------------------------------------
for dir in android-plugin/app-icons/mipmap-* android-plugin/app-icons/drawable-*; do
  name="$(basename "$dir")"
  dest="android/app/src/main/res/$name"
  mkdir -p "$dest"
  cp "$dir"/* "$dest/" 2>/dev/null || true
done
echo "Icon set (including the Android TV banner) copied into android/app/src/main/res/"

COLORS_XML="android/app/src/main/res/values/colors.xml"
if [ -f "$COLORS_XML" ]; then
  if grep -q "ic_launcher_background" "$COLORS_XML"; then
    echo "colors.xml already has the background color, skipping."
  else
    node -e "
      const fs = require('fs');
      const path = '$COLORS_XML';
      let content = fs.readFileSync(path, 'utf8');
      if (!/<resources[^>]*>/.test(content)) { console.error('PATTERN_NOT_FOUND'); process.exit(1); }
      content = content.replace(/(<resources[^>]*>)/, '\$1\n    <color name=\"ic_launcher_background\">#4DA3FF</color>');
      fs.writeFileSync(path, content);
    " || fail "Automated edit of colors.xml did not match the expected pattern -- add the line from android-plugin/app-icons/colors_to_add.xml by hand."
    grep -q "ic_launcher_background" "$COLORS_XML" || fail "Edited colors.xml but the result doesn't look right -- please check it by hand."
    echo "Added ic_launcher_background color."
  fi
else
  warn "colors.xml not found at the expected path -- add the color from android-plugin/app-icons/colors_to_add.xml by hand (Step 4 in BUILD_INSTRUCTIONS.md)."
fi

# ---------------------------------------------------------------
step "Step 7/9 -- Allowing local-network HTTP traffic"
# ---------------------------------------------------------------
XML_RES_DIR="android/app/src/main/res/xml"
mkdir -p "$XML_RES_DIR"
cp "android-plugin/network_security_config.xml" "$XML_RES_DIR/network_security_config.xml"
echo "Copied network_security_config.xml."

MANIFEST="android/app/src/main/AndroidManifest.xml"
[ -f "$MANIFEST" ] || fail "AndroidManifest.xml not found at the expected path."

if grep -q "networkSecurityConfig" "$MANIFEST" && grep -q "ACCESS_MEDIA_LOCATION" "$MANIFEST"; then
  echo "AndroidManifest.xml already updated, skipping."
else
  node -e "
    const fs = require('fs');
    const path = '$MANIFEST';
    let content = fs.readFileSync(path, 'utf8');

    const permissions = [
      'android.permission.READ_MEDIA_IMAGES',
      'android.permission.READ_MEDIA_VIDEO',
      'android.permission.ACCESS_MEDIA_LOCATION',
    ];
    let block = '';
    for (const p of permissions) {
      if (!content.includes('android:name=\"' + p + '\"')) {
        block += '    <uses-permission android:name=\"' + p + '\" />\n';
      }
    }
    if (!content.includes('READ_EXTERNAL_STORAGE')) {
      block += '    <uses-permission android:name=\"android.permission.READ_EXTERNAL_STORAGE\" android:maxSdkVersion=\"32\" />\n';
    }

    if (!/<application/.test(content)) { console.error('PATTERN_NOT_FOUND'); process.exit(1); }

    if (block) {
      content = content.replace(/(\s*)(<application)/, '\n' + block + '\$1\$2');
    }
    if (!content.includes('android:networkSecurityConfig')) {
      content = content.replace(/<application/, '<application\n        android:networkSecurityConfig=\"@xml/network_security_config\"');
    }
    fs.writeFileSync(path, content);
  " || fail "Automated edit of AndroidManifest.xml did not match the expected pattern (Step 5 in BUILD_INSTRUCTIONS.md covers this by hand)."

  grep -q "networkSecurityConfig" "$MANIFEST" && grep -q "ACCESS_MEDIA_LOCATION" "$MANIFEST" || fail "Edited AndroidManifest.xml but the result doesn't look right -- please check it by hand."
  echo "AndroidManifest.xml updated with permissions and network config."
fi

# Without this, opening the on-screen keyboard inside any full-screen
# WebView overlay (the People screen's edit card, for one) pans the
# whole page upward instead of resizing the WebView's own viewport --
# meaning anything sized with vh units (a `max-height: 80vh` modal,
# for example) keeps measuring against the PRE-keyboard height, so its
# lower portion silently ends up shifted out of reach below the
# visible area, with no visible error and nothing to scroll back to
# it. Confirmed as the actual cause on a real device: content below a
# text input became permanently unreachable specifically once the
# keyboard was open, not before.
if grep -q "windowSoftInputMode" "$MANIFEST"; then
  echo "windowSoftInputMode already set in AndroidManifest.xml, skipping."
else
  node -e "
    const fs = require('fs');
    const path = '$MANIFEST';
    let content = fs.readFileSync(path, 'utf8');
    const activityTag = /(<activity\b)/;
    if (!activityTag.test(content)) { console.error('ACTIVITY_TAG_NOT_FOUND'); process.exit(1); }
    content = content.replace(activityTag, '\$1\n            android:windowSoftInputMode=\"adjustResize\"');
    fs.writeFileSync(path, content);
  " || fail "Automated edit of AndroidManifest.xml for windowSoftInputMode did not match the expected pattern -- add android:windowSoftInputMode=\"adjustResize\" to the <activity> tag by hand."
  grep -q "windowSoftInputMode" "$MANIFEST" || fail "Edited AndroidManifest.xml but windowSoftInputMode doesn't look right -- please check it by hand."
  echo "Set windowSoftInputMode=adjustResize on MainActivity in AndroidManifest.xml."
fi

# ---------------------------------------------------------------
step "Step 8/9 -- Syncing"
# ---------------------------------------------------------------
npx cap sync android || fail "npx cap sync android failed -- see the error above."

# ---------------------------------------------------------------
step "Step 9/9 -- Opening in Android Studio"
# ---------------------------------------------------------------
echo "Everything that can be automated is done."
echo "Opening the project in Android Studio now -- from there:"
echo "  1. Wait for Gradle sync to finish (first time takes a few minutes)."
echo "  2. Connect your phone by USB with Developer Options + USB Debugging on."
echo "  3. Click the green Run button."
npx cap open android
