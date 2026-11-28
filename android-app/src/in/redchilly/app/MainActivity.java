package in.redchilly.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;
import android.print.PrintAttributes;
import android.print.PrintJob;
import android.print.PrintManager;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ProgressBar;
import android.widget.FrameLayout;

/** The Red Chilly website (staff portal and guest site) in a full-screen WebView, with file upload, camera and printing. */
public class MainActivity extends Activity {
    private static final String HOME = "https://redchilly.in/";
    private static final String HOST = "redchilly.in";
    private static final int FILE_REQUEST = 1;
    private static final int CAMERA_REQUEST = 2;
    private static final int NOTIFY_REQUEST = 3;
    private static final int CAMERA_FOR_UPLOAD = 4;

    private WebView web;
    private ProgressBar progress;
    private ValueCallback<Uri[]> filePicker;
    private PermissionRequest pendingCamera;
    // A photo taken for an upload field: where the camera writes it, and the pick waiting for the camera permission.
    private Uri cameraPhoto;
    private Uri cameraVideo;
    private java.io.File photoFile;
    private java.io.File videoFile;
    private boolean withVideo;
    private boolean withPhoto;
    private Intent pendingChooser;
    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout root = new FrameLayout(this);
        web = new WebView(this);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        root.addView(progress, new FrameLayout.LayoutParams(-1, 8));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        // The app is only a window onto redchilly.in: pages always follow the site's own caching, so a site update shows up on the next open with no new APK.
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        // Lets the website know it is inside the app (it then leaves the order alarm sound to the phone's notification).
        s.setUserAgentString(s.getUserAgentString() + " RedChillyApp/1.6");

        web.addJavascriptInterface(new Bridge(), "RedChillyApp");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String host = uri.getHost();
                // Google refuses sign-in inside a WebView, so it runs in the browser and comes back through redchilly://open.
                if (HOST.equals(host) && uri.getPath() != null && uri.getPath().equals("/api/auth/google")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri.buildUpon().appendQueryParameter("app", "1").build()));
                    } catch (ActivityNotFoundException ignored) {
                    }
                    return true;
                }
                if (("https".equals(uri.getScheme()) || "http".equals(uri.getScheme())) && host != null && (host.equals(HOST) || host.endsWith("." + HOST))) {
                    return false;
                }
                // Phone, mail, WhatsApp, maps and other sites open in the app meant for them.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap icon) {
                progress.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                // window.print() does nothing in a WebView; send it to Android's print service instead.
                view.evaluateJavascript("window.print=function(){RedChillyApp.print();};", null);
                // Tell the app who is signed in, now and whenever that changes, so it can watch for kitchen orders.
                view.evaluateJavascript("(function(){if(window.__rcSync)return;window.__rcSync=1;var s=function(){try{RedChillyApp.setSession(localStorage.getItem('adminJwt')||'',localStorage.getItem('adminUser')||'');}catch(e){}};s();setInterval(s,5000);})();", null);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int value) {
                progress.setProgress(value);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePicker != null) filePicker.onReceiveValue(null);
                filePicker = callback;
                try {
                    Intent pick = params.createIntent();
                    boolean images = acceptsImages(params.getAcceptTypes());
                    withVideo = acceptsVideo(params.getAcceptTypes());
                    withPhoto = images;
                    Intent chooser = Intent.createChooser(pick, "Choose a file");
                    // For photos (ID documents, pictures) also offer the camera next to the file picker.
                    if (images || withVideo) {
                        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                            launchChooser(chooser, true);
                        } else {
                            pendingChooser = chooser;
                            requestPermissions(new String[] {Manifest.permission.CAMERA}, CAMERA_FOR_UPLOAD);
                        }
                    } else {
                        startActivityForResult(chooser, FILE_REQUEST);
                    }
                } catch (ActivityNotFoundException e) {
                    filePicker = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // Only the camera, and only for the Red Chilly site (the QR scanner uses it).
                if (!HOST.equals(request.getOrigin().getHost())) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(request.getResources());
                } else {
                    pendingCamera = request;
                    requestPermissions(new String[] {Manifest.permission.CAMERA}, CAMERA_REQUEST);
                }
            }
        });

        // Android 13 and later ask before showing notifications.
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, NOTIFY_REQUEST);
        }
        OrderWatchService.startIfSignedIn(this);
        PushRegistrar.fetchAndRegister(this);

        if (state != null) web.restoreState(state);
        else web.loadUrl(opened(getIntent()));
    }

    /** A tapped order notification opens the Orders page; otherwise the home page. */
    private String opened(Intent intent) {
        String url = intent == null ? null : intent.getStringExtra("open");
        // The finished Google sign-in: redchilly://open?u=<the completion page on redchilly.in>.
        if (url == null && intent != null && intent.getData() != null && "redchilly".equals(intent.getData().getScheme())) {
            url = intent.getData().getQueryParameter("u");
        }
        return url != null && url.startsWith(HOME) ? url : HOME;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent.getStringExtra("open") != null || intent.getData() != null) web.loadUrl(opened(intent));
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    /** True when the field takes pictures: no restriction at all, or image/* or a picture type is listed. */
    private static boolean acceptsImages(String[] types) {
        if (types == null || types.length == 0) return true;
        for (String type : types) {
            if (type == null || type.isEmpty() || type.startsWith("image") || type.equals("*/*") || type.equals(".jpg") || type.equals(".jpeg") || type.equals(".png")) return true;
        }
        return false;
    }

    /** True when the field takes videos (video/* or a video type is listed). */
    private static boolean acceptsVideo(String[] types) {
        if (types == null) return false;
        for (String type : types) {
            if (type != null && (type.startsWith("video") || type.equals(".mp4") || type.equals(".mov"))) return true;
        }
        return false;
    }

    /** Shows the file picker with a "take a photo" choice added (and "record a video" when the field takes videos). */
    private void launchChooser(Intent chooser, boolean withCamera) {
        try {
            if (withCamera) {
                java.io.File folder = new java.io.File(getCacheDir(), "camera");
                //noinspection ResultOfMethodCallIgnored
                folder.mkdirs();
                java.util.List<Intent> shots = new java.util.ArrayList<>();
                cameraPhoto = null;
                cameraVideo = null;
                if (withPhoto) {
                    photoFile = java.io.File.createTempFile("photo-", ".jpg", folder);
                    cameraPhoto = androidx.core.content.FileProvider.getUriForFile(this, "in.redchilly.app.files", photoFile);
                    shots.add(new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE)
                            .putExtra(android.provider.MediaStore.EXTRA_OUTPUT, cameraPhoto)
                            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION));
                }
                if (withVideo) {
                    videoFile = java.io.File.createTempFile("video-", ".mp4", folder);
                    cameraVideo = androidx.core.content.FileProvider.getUriForFile(this, "in.redchilly.app.files", videoFile);
                    shots.add(new Intent(android.provider.MediaStore.ACTION_VIDEO_CAPTURE)
                            .putExtra(android.provider.MediaStore.EXTRA_OUTPUT, cameraVideo)
                            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION));
                }
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, shots.toArray(new Intent[0]));
            }
            startActivityForResult(chooser, FILE_REQUEST);
        } catch (java.io.IOException | ActivityNotFoundException e) {
            if (filePicker != null) filePicker.onReceiveValue(null);
            filePicker = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_REQUEST && filePicker != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK) {
                // A photo from the camera comes back with no data; it is in the file we gave the camera.
                if ((data == null || (data.getData() == null && data.getClipData() == null)) && (cameraPhoto != null || cameraVideo != null)) {
                    // Whichever the camera app actually wrote to is the one the person took.
                    result = new Uri[] {cameraVideo != null && videoFile != null && videoFile.length() > 0 ? cameraVideo : cameraPhoto};
                }
                else result = android.webkit.WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            }
            filePicker.onReceiveValue(result);
            filePicker = null;
            cameraPhoto = null;
            cameraVideo = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode == CAMERA_FOR_UPLOAD && pendingChooser != null) {
            // With or without the camera permission the file picker still opens; the camera choice needs it.
            Intent chooser = pendingChooser;
            pendingChooser = null;
            launchChooser(chooser, results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED);
            return;
        }
        if (requestCode == CAMERA_REQUEST && pendingCamera != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) pendingCamera.grant(pendingCamera.getResources());
            else pendingCamera.deny();
            pendingCamera = null;
        }
    }

    /** Phones stop background apps to save battery; ask once to let this one keep running. */
    private void askToStayAwake() {
        SharedPreferences prefs = getSharedPreferences(OrderWatchService.PREFS, MODE_PRIVATE);
        PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
        if (prefs.getBoolean("asked_battery", false) || power.isIgnoringBatteryOptimizations(getPackageName())) return;
        prefs.edit().putBoolean("asked_battery", true).apply();
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException ignored) {
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    /** Called from the page's window.print(). */
    private class Bridge {
        /** The staff session in the page. Kitchen and admin accounts get order notifications in the background. */
        @JavascriptInterface
        public void setSession(String token, String userJson) {
            boolean kitchen = false;
            try {
                if (token != null && !token.isEmpty() && userJson != null && !userJson.isEmpty()) {
                    org.json.JSONArray roles = new org.json.JSONObject(userJson).optJSONArray("roles");
                    for (int i = 0; roles != null && i < roles.length(); i++) {
                        String role = roles.optString(i);
                        if (role.equals("admin") || role.equals("kitchen")) kitchen = true;
                    }
                }
            } catch (org.json.JSONException ignored) {
            }
            SharedPreferences prefs = getSharedPreferences(OrderWatchService.PREFS, MODE_PRIVATE);
            String saved = prefs.getString("token", "");
            String next = kitchen ? token : "";
            if (next.equals(saved)) return;
            if (kitchen) {
                prefs.edit().putString("token", next).putBoolean("push_ok", false).apply();
                main.post(() -> {
                    // Watch for orders right away; once push is confirmed working the watcher is stopped again.
                    OrderWatchService.startIfSignedIn(MainActivity.this);
                    PushRegistrar.fetchAndRegister(MainActivity.this);
                    askToStayAwake();
                });
            } else {
                PushRegistrar.unregister(MainActivity.this, saved);
                prefs.edit().remove("token").apply();
                main.post(() -> stopService(new Intent(MainActivity.this, OrderWatchService.class)));
            }
        }

        @JavascriptInterface
        public void print() {
            main.post(() -> {
                PrintManager manager = (PrintManager) getSystemService(PRINT_SERVICE);
                String name = "Red Chilly";
                final PrintJob job = manager.print(name, web.createPrintDocumentAdapter(name), new PrintAttributes.Builder().build());
                // The page waits for "afterprint" to clear what it printed, so send it once the job has ended.
                final Runnable[] check = new Runnable[1];
                check[0] = () -> {
                    if (job.isCompleted() || job.isCancelled() || job.isFailed()) {
                        web.evaluateJavascript("window.dispatchEvent(new Event('afterprint'));", null);
                    } else {
                        main.postDelayed(check[0], 1000);
                    }
                };
                main.postDelayed(check[0], 1000);
            });
        }
    }
}
