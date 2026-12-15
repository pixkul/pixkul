package com.pixkul.uploader;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ContentUris;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Size;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Why this plugin exists at all: a browser-based file upload (the
 * PixKul web app's own "Upload" button, already built and working)
 * cannot request Android's ACCESS_MEDIA_LOCATION permission -- that
 * permission is what tells the OS "give me the real file, GPS EXIF
 * intact" rather than a redacted copy with location data stripped.
 * Browsers structurally cannot request it. A native plugin can. That
 * one permission is the entire reason this app needs to exist.
 *
 * The actual upload is done here, in native code, streaming directly
 * from a ContentResolver InputStream into an HTTP request body --
 * deliberately never buffering a whole file into memory or passing
 * its bytes through the JS bridge. A single 4K video can run past
 * 1GB (confirmed relevant: the PixKul server's own upload endpoint
 * was specifically built with no size cap for exactly this reason),
 * and neither the JS bridge nor an in-memory byte array is a safe way
 * to move a file that size around.
 *
 * Written in Java, not Kotlin, deliberately: Capacitor's default
 * generated Android project has no Kotlin Gradle plugin configured
 * out of the box, and this file needs no Kotlin-specific language
 * feature at all -- every API used here is a plain Java/Android SDK
 * call. Java avoids an entire category of Gradle-configuration risk
 * this way, at the cost of being a little more verbose in a few
 * places (manual null checks instead of Kotlin's ?:, for example).
 *
 * NOTE: written with care but not compiled or run in the environment
 * this was authored in -- no Android SDK there. Report back the exact
 * error and line if this doesn't compile cleanly the first time.
 */
@CapacitorPlugin(
    name = "PhotoAccess",
    permissions = {
        @Permission(
            alias = "media",
            strings = {
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.ACCESS_MEDIA_LOCATION
            }
        ),
        @Permission(
            alias = "mediaLegacy",
            strings = { Manifest.permission.READ_EXTERNAL_STORAGE }
        )
    }
)
public class PhotoAccessPlugin extends Plugin {

    // A single-thread executor for all network/IO work in this
    // plugin. Android throws NetworkOnMainThreadException if a
    // network call happens on the UI thread -- this guarantees every
    // upload and every MediaStore query runs off it, every time,
    // rather than relying on Capacitor's own default threading and
    // hoping it's sufficient for a long-running, large upload.
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();

    private String currentPermissionAlias() {
        // Android 13 (API 33) split the old single READ_EXTERNAL_STORAGE
        // permission into READ_MEDIA_IMAGES/READ_MEDIA_VIDEO. Both paths
        // still need ACCESS_MEDIA_LOCATION alongside them for GPS data
        // specifically -- that part hasn't changed across versions.
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ? "media" : "mediaLegacy";
    }

    // the http(s) VIEW intent "Open original" uses. Only http/https is accepted: the JS passes the saved
    // PixKul server's /api/media/{id} URL, and nothing else should be launchable through this bridge method.
    private Intent viewIntentFor(String url) {
        if (url == null) return null;
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return null;
        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        return intent;
    }

    // is there any app (browser/viewer) that can open this URL? Lets the JS hide "Open original" on a
    // device without one (for example an Android TV box) instead of showing a button that does nothing.
    @PluginMethod
    public void canOpenExternal(PluginCall call) {
        Intent intent = viewIntentFor(call.getString("url"));
        boolean available = intent != null
            && !getContext().getPackageManager().queryIntentActivities(intent, 0).isEmpty();
        JSObject result = new JSObject();
        result.put("available", available);
        call.resolve(result);
    }

    // "Open original". An explicit ACTION_VIEW from the Activity, so it does not depend on the WebView
    // passing a top-level navigation to the system browser (the old window.location route).
    @PluginMethod
    public void openExternal(PluginCall call) {
        Intent intent = viewIntentFor(call.getString("url"));
        if (intent == null) {
            call.reject("Only http(s) links can be opened");
            return;
        }
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No app on this device can open it", e);
        }
    }

    @PluginMethod
    public void checkMediaPermission(PluginCall call) {
        String alias = currentPermissionAlias();
        boolean granted = getPermissionState(alias) == PermissionState.GRANTED;
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }

    @PluginMethod
    public void requestMediaPermission(PluginCall call) {
        String alias = currentPermissionAlias();
        requestPermissionForAlias(alias, call, "mediaPermissionCallback");
    }

    @PermissionCallback
    private void mediaPermissionCallback(PluginCall call) {
        String alias = currentPermissionAlias();
        boolean granted = getPermissionState(alias) == PermissionState.GRANTED;
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }

    /**
     * Lists photos and videos from MediaStore. Deliberately returns
     * only lightweight metadata (id, display name, date, size, mime
     * type) -- never the file's actual bytes, which stay entirely on
     * the native side until the moment of upload. `sinceMs`, when
     * provided, filters to items added since that timestamp, so the
     * JS layer can offer "upload only what's new since last time"
     * without needing to track individual file identity itself.
     */
    @PluginMethod
    public void listMedia(PluginCall call) {
        ioExecutor.execute(() -> {
            try {
                long sinceMs = call.hasOption("sinceMs") ? call.getLong("sinceMs", 0L) : 0L;
                JSArray results = new JSArray();

                Uri[] collectionUris = {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                };
                String[] kinds = { "image", "video" };

                for (int c = 0; c < collectionUris.length; c++) {
                    Uri collectionUri = collectionUris[c];
                    String kind = kinds[c];

                    // capture time. ImageColumns/VideoColumns.DATE_TAKEN are the same
                    // "datetaken" column and exist on every API level this app supports
                    // (MediaColumns.DATE_TAKEN itself is API 29+).
                    String takenColumn = "video".equals(kind)
                        ? MediaStore.Video.VideoColumns.DATE_TAKEN
                        : MediaStore.Images.ImageColumns.DATE_TAKEN;
                    String[] projection = {
                        MediaStore.MediaColumns._ID,
                        MediaStore.MediaColumns.DISPLAY_NAME,
                        MediaStore.MediaColumns.DATE_ADDED,
                        MediaStore.MediaColumns.SIZE,
                        MediaStore.MediaColumns.MIME_TYPE,
                        takenColumn,
                        MediaStore.MediaColumns.DATE_MODIFIED
                    };
                    String selection = sinceMs > 0 ? (MediaStore.MediaColumns.DATE_ADDED + " >= ?") : null;
                    // DATE_ADDED is stored in seconds, not milliseconds.
                    String[] selectionArgs = sinceMs > 0 ? new String[]{ String.valueOf(sinceMs / 1000) } : null;

                    try (Cursor cursor = getContext().getContentResolver().query(
                        collectionUri, projection, selection, selectionArgs,
                        MediaStore.MediaColumns.DATE_ADDED + " DESC"
                    )) {
                        if (cursor != null) {
                            int idCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID);
                            int nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME);
                            int dateCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED);
                            int sizeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE);
                            int mimeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE);
                            // getColumnIndex (not OrThrow): a missing column must only
                            // drop the capture date, never the whole media list.
                            int takenCol = cursor.getColumnIndex(takenColumn);
                            int modifiedCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_MODIFIED);

                            while (cursor.moveToNext()) {
                                long id = cursor.getLong(idCol);
                                Uri itemUri = ContentUris.withAppendedId(collectionUri, id);
                                String name = cursor.getString(nameCol);
                                String mime = cursor.getString(mimeCol);

                                JSObject item = new JSObject();
                                item.put("uri", itemUri.toString());
                                item.put("displayName", name != null ? name : "");
                                long dateAddedMs = cursor.getLong(dateCol) * 1000L;
                                // DATE_TAKEN is in milliseconds; DATE_ADDED and DATE_MODIFIED
                                // are in seconds. 0 or NULL means "not known".
                                long dateTakenMs = (takenCol >= 0 && !cursor.isNull(takenCol)) ? cursor.getLong(takenCol) : 0L;
                                long dateModifiedMs = (modifiedCol >= 0 && !cursor.isNull(modifiedCol)) ? cursor.getLong(modifiedCol) * 1000L : 0L;
                                long sortDateMs = dateTakenMs > 0 ? dateTakenMs : (dateAddedMs > 0 ? dateAddedMs : dateModifiedMs);
                                item.put("dateAddedMs", dateAddedMs);
                                item.put("dateTakenMs", dateTakenMs);
                                item.put("sortDateMs", sortDateMs);
                                item.put("size", cursor.getLong(sizeCol));
                                item.put("mimeType", mime != null ? mime : "");
                                item.put("kind", kind);
                                results.put(item);
                            }
                        }
                    }
                }

                JSObject out = new JSObject();
                out.put("items", results);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Failed to list media: " + e.getMessage(), e);
            }
        });
    }

    /**
     * Returns a small JPEG thumbnail as a base64 data URL, for showing
     * a preview in the media selection list. Deliberately only uses
     * ContentResolver.loadThumbnail (API 29+, Android 10+) rather than
     * also supporting the older, pre-29 Thumbnails provider API --
     * keeps to the one modern, clearly documented method.
     * On a pre-29 device this simply resolves with no thumbnail
     * rather than risk that path; the JS side shows a plain icon
     * instead, a reasonable fallback for what is by now (2026) a
     * shrinking slice of real devices.
     *
     * A data URL is small enough here (a 200x200 JPEG, roughly
     * 5-15KB) to safely cross the JS bridge directly -- unlike the
     * full-size original file uploadMedia handles, which deliberately
     * never does that.
     */
    @PluginMethod
    public void getThumbnail(PluginCall call) {
        String uriString = call.getString("uri");
        if (uriString == null) {
            call.reject("uri is required");
            return;
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            // Omit the key entirely rather than put a null value --
            // the JS side treats a missing dataUrl the same as an
            // explicit null (both are falsy), and this sidesteps any
            // question of which JSONObject.put overload a null value
            // would resolve to.
            call.resolve(new JSObject());
            return;
        }

        ioExecutor.execute(() -> {
            try {
                Uri uri = Uri.parse(uriString);
                Bitmap bitmap = getContext().getContentResolver().loadThumbnail(uri, new Size(200, 200), null);
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                bitmap.compress(Bitmap.CompressFormat.JPEG, 70, baos);
                String base64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);

                JSObject result = new JSObject();
                result.put("dataUrl", "data:image/jpeg;base64," + base64);
                call.resolve(result);
            } catch (Exception e) {
                // A missing/failed thumbnail isn't worth failing the
                // whole list over -- resolve with no image rather
                // than reject, so the JS side can just show a plain
                // icon for this one item and move on.
                call.resolve(new JSObject());
            }
        });
    }

    /**
     * Uploads a single media item, streaming its bytes directly from
     * ContentResolver into the HTTP request body -- the file's full
     * content is never held in memory at once, and never crosses the
     * JS bridge. Talks to the exact same POST /api/upload endpoint
     * the web app's own Upload button already uses, with the same
     * "files" multipart field name, so the server needs no changes
     * at all to accept this.
     */
    @PluginMethod
    public void uploadMedia(PluginCall call) {
        String uriString = call.getString("uri");
        String serverUrl = call.getString("serverUrl");
        String displayName = call.getString("displayName");
        String mimeType = call.getString("mimeType");
        if (mimeType == null) mimeType = "application/octet-stream";
        final String finalMimeType = mimeType;

        if (uriString == null || serverUrl == null || displayName == null) {
            call.reject("uri, serverUrl, and displayName are all required");
            return;
        }

        ioExecutor.execute(() -> {
            InputStream inputStream = null;
            HttpURLConnection connection = null;
            try {
                Uri uri = Uri.parse(uriString);
                inputStream = getContext().getContentResolver().openInputStream(uri);
                if (inputStream == null) {
                    call.reject("Could not open " + displayName + " -- it may have been deleted from the phone");
                    return;
                }

                String boundary = "----PixKulBoundary" + UUID.randomUUID();
                // Strip one or more trailing slashes, matching how a
                // server address typed with or without one should both work.
                String trimmedServerUrl = serverUrl.replaceAll("/+$", "");
                String uploadUrl = trimmedServerUrl + "/api/upload";

                connection = (HttpURLConnection) new URL(uploadUrl).openConnection();
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                // Large videos take real time over WiFi; a short
                // default timeout would fail a legitimate slow
                // upload, not just a genuinely dead connection.
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(120000);
                connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
                connection.setChunkedStreamingMode(65536); // streams the body; never buffers the whole request

                BufferedOutputStream out = new BufferedOutputStream(connection.getOutputStream());
                String partHeader = "--" + boundary + "\r\n"
                    + "Content-Disposition: form-data; name=\"files\"; filename=\"" + displayName + "\"\r\n"
                    + "Content-Type: " + finalMimeType + "\r\n\r\n";
                out.write(partHeader.getBytes("UTF-8"));

                byte[] buffer = new byte[65536];
                int bytesRead;
                long totalBytes = 0L;
                while ((bytesRead = inputStream.read(buffer)) != -1) {
                    out.write(buffer, 0, bytesRead);
                    totalBytes += bytesRead;
                }

                out.write(("\r\n--" + boundary + "--\r\n").getBytes("UTF-8"));
                out.flush();
                out.close();

                int responseCode = connection.getResponseCode();
                InputStream respStream = (responseCode >= 200 && responseCode < 300)
                    ? connection.getInputStream() : connection.getErrorStream();
                String responseBody = "";
                if (respStream != null) {
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] readBuf = new byte[4096];
                    int n;
                    while ((n = respStream.read(readBuf)) != -1) {
                        buf.write(readBuf, 0, n);
                    }
                    responseBody = buf.toString("UTF-8");
                    respStream.close();
                }

                JSObject result = new JSObject();
                result.put("httpStatus", responseCode);
                result.put("bytesSent", totalBytes);
                result.put("responseBody", responseBody);
                call.resolve(result);
            } catch (Exception e) {
                call.reject("Upload failed for " + displayName + ": " + e.getMessage(), e);
            } finally {
                try { if (inputStream != null) inputStream.close(); } catch (Exception ignored) {}
                if (connection != null) connection.disconnect();
            }
        });
    }
}
