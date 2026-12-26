// QrScan: connect the phone app by scanning the QR code shown on the PixKul computer.
// scan() asks for the camera (only when Scan is pressed), then opens the zxing-android-embedded scan screen (QR only)
// and resolves {text}, {cancelled: true}, {permissionDenied: true} or {noCamera: true} (Android TV).
// takePendingLink() and the "pixkulLink" event hand over pixkul://connect links.
// The permission is asked here, not by the scan screen, because the scan screen answers a refusal with its own
// "camera encountered a problem" dialog. MainActivity stores links that start the app; the event covers links that
// arrive while it is open.
package com.pixkul.uploader;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PermissionState;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanIntentResult;
import com.journeyapps.barcodescanner.ScanOptions;

// camera permission owned by this plugin, asked only when Scan QR code is pressed.
@CapacitorPlugin(name = "QrScan", permissions = { @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }) })
public class QrScanPlugin extends Plugin {
  // a pixkul:// link that started or resumed the app, kept until app.js takes it.
  private static String pendingLink = null;
  private static QrScanPlugin instance = null;

  @Override
  public void load() {
    instance = this;
  }

  /** Called by MainActivity for every incoming pixkul://connect link. */
  static void onLink(String link) {
    pendingLink = link;
    QrScanPlugin p = instance;
    if (p != null) {
      JSObject ev = new JSObject();
      ev.put("link", link);
      p.notifyListeners("pixkulLink", ev, true);
    }
  }

  @PluginMethod
  public void takePendingLink(PluginCall call) {
    JSObject ret = new JSObject();
    ret.put("link", pendingLink);
    pendingLink = null;
    call.resolve(ret);
  }

  @PluginMethod
  public void scan(PluginCall call) {
    if (!getContext().getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
      JSObject ret = new JSObject();
      ret.put("noCamera", true);
      call.resolve(ret);
      return;
    }
    // ask first; the scanner opens only with the permission granted.
    if (getPermissionState("camera") != PermissionState.GRANTED) {
      requestPermissionForAlias("camera", call, "onCameraPermission");
      return;
    }
    openScanner(call);
  }

  @PermissionCallback
  private void onCameraPermission(PluginCall call) {
    if (getPermissionState("camera") == PermissionState.GRANTED) {
      openScanner(call);
    } else {
      JSObject ret = new JSObject();
      ret.put("cancelled", true);
      ret.put("permissionDenied", true);
      call.resolve(ret);
    }
  }

  private void openScanner(PluginCall call) {
    ScanOptions options = new ScanOptions();
    options.setDesiredBarcodeFormats(ScanOptions.QR_CODE);
    options.setPrompt("Point the camera at the QR code on the PixKul computer");
    options.setBeepEnabled(false);
    options.setOrientationLocked(false);
    Intent intent = new ScanContract().createIntent(getContext(), options);
    startActivityForResult(call, intent, "onScanResult");
  }

  @ActivityCallback
  private void onScanResult(PluginCall call, ActivityResult result) {
    if (call == null) return;
    ScanIntentResult r = ScanIntentResult.parseActivityResult(result.getResultCode(), result.getData());
    JSObject ret = new JSObject();
    if (r == null || r.getContents() == null) {
      ret.put("cancelled", true);
      Intent data = r != null ? r.getOriginalIntent() : null;
      if (data != null && data.hasExtra("MISSING_CAMERA_PERMISSION")) ret.put("permissionDenied", true);
    } else {
      ret.put("text", r.getContents());
    }
    call.resolve(ret);
  }
}
