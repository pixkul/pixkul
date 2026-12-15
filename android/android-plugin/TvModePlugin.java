package com.pixkul.uploader;

import android.app.UiModeManager;
import android.content.Context;
import android.content.res.Configuration;
import android.content.pm.PackageManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Why this plugin exists at all: Capacitor's own JS bridge has no
 * built-in way to ask "is this actually running on an Android TV
 * right now" -- that's a native-only signal (UiModeManager), not
 * something derivable from screen size or touch support alone (a
 * large tablet has neither of those and still isn't a TV; a TV box
 * can in principle expose a touch digitizer for testing). Per
 * Google's own Android TV guidance, the correct authoritative check
 * is UiModeManager.getCurrentModeType() == UI_MODE_TYPE_TELEVISION,
 * which is exactly what this plugin does and nothing more.
 *
 * A single-APK, dual-launcher app (this one) needs this at JS
 * startup to decide whether to render the touch phone UI or the
 * D-pad-navigable TV UI -- see app.js's own use of this plugin's
 * isTelevision() result.
 *
 * Written in Java, matching PhotoAccessPlugin.java's own reasoning
 * for why (no Kotlin Gradle plugin configured in this project, and
 * nothing here needs a Kotlin-specific language feature anyway).
 *
 * NOTE: written with care but not compiled or run in the environment
 * this was authored in -- no Android SDK there. Report back the exact
 * error and line if this doesn't compile cleanly the first time.
 */
@CapacitorPlugin(name = "TvMode")
public class TvModePlugin extends Plugin {

    @PluginMethod
    public void isTelevision(PluginCall call) {
        Context context = getContext();
        UiModeManager uiModeManager = (UiModeManager) context.getSystemService(Context.UI_MODE_SERVICE);
        boolean isTv = uiModeManager != null && uiModeManager.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;

        // Supplementary signal only, not the authoritative check the
        // method name promises -- FEATURE_LEANBACK reflects what the
        // device DECLARES it supports, not the mode the app is
        // actually running in right now (a phone could theoretically
        // ship this feature flag; a TV box could in principle boot
        // into a non-television UI mode). Returned alongside the real
        // answer purely so a future debugging session doesn't have to
        // re-derive it from scratch if the two ever disagree on some
        // device.
        boolean hasLeanbackFeature = context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK);

        JSObject result = new JSObject();
        result.put("isTelevision", isTv);
        result.put("hasLeanbackFeature", hasLeanbackFeature);
        call.resolve(result);
    }
}
