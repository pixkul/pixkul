// Registers the QrScan plugin. A pixkul://connect link (the phone's camera scanned the desktop QR code) is handed to
// QrScanPlugin.onLink() from onCreate (app started by the link) and onNewIntent (app already open).
package com.pixkul.uploader;

// Intent and Uri for pixkul://connect links.
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
  @Override
  public void onCreate(Bundle savedInstanceState) {
    registerPlugin(PhotoAccessPlugin.class);
    registerPlugin(TvModePlugin.class);
    registerPlugin(QrScanPlugin.class);
    super.onCreate(savedInstanceState);
    handleLink(getIntent()); // started by a pixkul://connect link
    getOnBackPressedDispatcher().addCallback(this, backPressedCallback);
    if (getBridge() != null && getBridge().getWebView() != null) {
      getBridge().getWebView().getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
      // super.onCreate() above already started loading https://localhost/
      // before this line could run -- Chromium locks a document's mixed
      // content policy in at that initial navigation commit, so setting
      // the mode afterward doesn't apply to the page already in flight
      // (confirmed via logcat: WebView fell back to its default
      // COMPATIBILITY_MODE, silently hard-blocking every image load from
      // the plain-HTTP PixKul server for the lifetime of that page,
      // while fetch()/XHR calls to the same server only got a warning).
      // Reloading forces a fresh navigation that starts AFTER the
      // corrected setting is in place, so it actually takes effect.
      getBridge().getWebView().reload();
    }
  }

  // a pixkul://connect link while the app is already open (launchMode singleTask).
  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    handleLink(intent);
  }

  // only pixkul://connect is passed on; app.js checks the address inside before using it.
  private void handleLink(Intent intent) {
    if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
    Uri data = intent.getData();
    if (data != null && "pixkul".equals(data.getScheme()) && "connect".equals(data.getHost())) {
      QrScanPlugin.onLink(data.toString());
    }
  }

  // Real bug found live on the Android TV emulator (see CLAUDE.md's TV
  // section): the remote's Back button exited the whole app straight to
  // the TV's home launcher instead of closing Gallery's open lightbox --
  // this app never overrode Android's default back behavior anywhere,
  // and its screens are a single-page app that never pushes real WebView
  // history entries for an overlay opening, so there was nothing for a
  // default "go back in history" to do; Android's default (finish the
  // Activity) won immediately instead.
  //
  // The first fix attempted here -- overriding the classic
  // Activity.onBackPressed() -- compiled fine but was never actually
  // called on this device, confirmed via logcat: modern Android's
  // predictive-back system (`CoreBackPreview: ... Setting back callback
  // null`) intercepts the back gesture through its own
  // OnBackPressedDispatcher and does not fall back to the deprecated
  // onBackPressed() override unless an OnBackPressedCallback is
  // registered on that dispatcher -- confirmed the real cause by reading
  // that exact logcat line at the moment the app incorrectly exited, not
  // guessed. Registering a real OnBackPressedCallback (the officially
  // documented replacement, not disabling predictive back via the
  // android:enableOnBackInvokedCallback manifest flag, which would just
  // paper over this on today's Android version and likely stop being
  // honored at all in a future one) is what actually fixes it.
  //
  // window.handleHardwareBack() (see app.js) knows how to close this
  // app's own overlays (Gallery's lightbox, Smart Query, Bin, Family
  // Tree's relatives/friends popup, Settings, and the cross-screen
  // nav-return stack) and reports whether it did; only fall through to
  // the normal exit-the-app behavior when it reports there was nothing
  // open to close -- done by disabling this callback for one dispatch
  // (falling through to whatever the dispatcher would otherwise have
  // done, i.e. finishing the Activity) and immediately re-enabling it
  // for the next back press.
  //
  // A second real bug, found the same way (logging the raw value
  // evaluateJavascript's callback actually received, not assumed):
  // WebView.evaluateJavascript()'s callback receives the JS
  // expression's result JSON-encoded, not as a plain Java string -- a
  // JS expression returning the *string* "true" comes back as the
  // literal 6-character Java string `"true"`, quote characters
  // included, which never equals the bare Java string "true". The
  // first version of this method's JS explicitly built a JS string
  // (`String(!!...)`), so this comparison silently failed on every
  // single call, always falling through to exit the app regardless of
  // what window.handleHardwareBack() actually returned -- confirmed
  // directly via a logged value of `"true"` (with the quotes) at the
  // exact moment the lightbox should have stayed open but didn't.
  // Fixed by having the JS expression evaluate to a real JS boolean
  // instead of a string -- JSON-encodes as the bare word `true`/
  // `false`, which does equal the corresponding Java string literal.
  private final OnBackPressedCallback backPressedCallback = new OnBackPressedCallback(true) {
    @Override
    public void handleOnBackPressed() {
      if (getBridge() == null || getBridge().getWebView() == null) {
        fallThrough();
        return;
      }
      getBridge().getWebView().evaluateJavascript(
        "(function(){ return !!(window.handleHardwareBack && window.handleHardwareBack()); })()",
        value -> {
          if (!"true".equals(value)) {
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
}
