package com.bruisecord.locktest;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.text.InputType;
import android.view.View;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;

import org.json.JSONObject;

import java.io.File;
import java.io.FileWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.Objects;

/** Throwaway: does a call in a WebView survive a locked screen? Writes down every 10 seconds what really happens. */
public class MainActivity extends Activity {
    private static final long EVERY_MS = 10_000;

    /**
     * Adds up the page's audio connections. tick() returns the numbers of the call before it, because getStats() is
     * asynchronous. mic and heard are sound energy: they stand still if Android keeps the call but feeds it silence.
     */
    private static final String PROBE = "(() => { if (window.__lock) return; const open = [], P = window.RTCPeerConnection;"
            + "window.RTCPeerConnection = new Proxy(P, { construct(t, a, n) { const p = Reflect.construct(t, a, n); open.push(p); return p } });"
            + "const lock = window.__lock = { last: null, tick() { lock.read(); return lock.last }, async read() {"
            + "const o = { sent: 0, got: 0, mic: 0, heard: 0, calls: 0, state: '' };"
            + "for (const p of open) { if (p.connectionState === 'closed') continue; o.calls++; o.state += p.connectionState + ' ';"
            + "(await p.getStats()).forEach((r) => { if (r.kind !== 'audio') return;"
            + "if (r.type === 'outbound-rtp') o.sent += r.packetsSent || 0;"
            + "if (r.type === 'inbound-rtp') { o.got += r.packetsReceived || 0; o.heard += r.totalAudioEnergy || 0 }"
            + "if (r.type === 'media-source') o.mic += r.totalAudioEnergy || 0 }) }"
            + "lock.last = o } } })()";

    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView web;
    private File log;
    private PermissionRequest asking;
    private JSONObject before;
    private long callStarted;
    private int quietRounds;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        log = new File(getExternalFilesDir(null), "log.txt"); // other apps can't read it, adb can (README)

        web = new WebView(this) {
            @Override
            protected void onWindowVisibilityChanged(int visibility) {
                super.onWindowVisibilityChanged(View.VISIBLE); // a hidden page is slowed down, also during a call
            }
        };
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (isHost(request.getUrl())) return false;
                note("blocked a link to another site");
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript(PROBE, null);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                note("THE PAGE WAS KILLED, crashed=" + detail.didCrash());
                endCall();
                recreate();
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                boolean onlyMic = request.getResources().length == 1
                        && PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0]);
                if (!onlyMic || !isHost(request.getOrigin())) request.deny();
                else if (allowed()) grant(request);
                else {
                    asking = request;
                    requestPermissions(Build.VERSION.SDK_INT >= 33
                            ? new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}
                            : new String[]{Manifest.permission.RECORD_AUDIO}, 1);
                }
            }
        });

        LinearLayout buttons = new LinearLayout(this);
        buttons.addView(button("Address", v -> askAddress()));
        buttons.addView(button("Send log", v -> sendLog()));
        LinearLayout all = new LinearLayout(this);
        all.setOrientation(LinearLayout.VERTICAL);
        all.setFitsSystemWindows(true);
        all.addView(buttons);
        all.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(all);

        if (host() == null) askAddress();
        else web.loadUrl(host());
        main.postDelayed(this::round, EVERY_MS);
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        endCall();
        web.destroy();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        moveTaskToBack(true); // never ends a call by accident
    }

    // ---- microphone ----

    private boolean allowed() {
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        if (asking == null) return;
        if (allowed()) grant(asking);
        else asking.deny();
        asking = null;
    }

    /** The page asks for the microphone when joining. That is on screen, the only time Android lets the service start. */
    private void grant(PermissionRequest request) {
        try {
            startForegroundService(new Intent(this, CallService.class));
        } catch (RuntimeException e) {
            note("SERVICE REFUSED " + e.getClass().getSimpleName());
        }
        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        if (callStarted != 0) return;
        callStarted = SystemClock.elapsedRealtime();
        quietRounds = 0;
        before = null;
        note("microphone on. " + Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE
                + ", WebView " + Objects.requireNonNull(WebView.getCurrentWebViewPackage()).versionName);
    }

    private void endCall() {
        if (callStarted == 0) return;
        note("call over");
        callStarted = 0;
        stopService(new Intent(this, CallService.class));
    }

    // ---- what happened ----

    private void round() {
        main.postDelayed(this::round, EVERY_MS);
        if (callStarted == 0) return;
        boolean[] answered = {false};
        main.postDelayed(() -> {
            if (!answered[0]) note("PAGE DID NOT ANSWER");
        }, EVERY_MS / 2);
        web.evaluateJavascript("window.__lock ? window.__lock.tick() : null", text -> {
            answered[0] = true;
            try {
                if (text == null || text.equals("null")) return;
                JSONObject now = new JSONObject(text);
                if (now.getInt("calls") == 0) {
                    if (++quietRounds == 3) endCall();
                    return;
                }
                quietRounds = 0;
                if (before != null) note(String.format(Locale.ROOT, "sent %s got %s mic %s heard %s  %s",
                        change(now, "sent", "%.0f", "0"), change(now, "got", "%.0f", "0"),
                        change(now, "mic", "%.1e", "SILENT"), change(now, "heard", "%.1e", "SILENT"), now.getString("state").trim()));
                before = now;
            } catch (org.json.JSONException e) {
                note("unreadable answer");
            }
        });
    }

    /** Since the last line. The totals drop when someone leaves or a connection is replaced; that isn't silence. */
    private String change(JSONObject now, String key, String format, String none) throws org.json.JSONException {
        double change = now.getDouble(key) - before.getDouble(key);
        return change < 0 ? "restarted" : change == 0 ? none : String.format(Locale.ROOT, format, change);
    }

    /** One line: time, minutes into the call, screen, network, power, text. No names, addresses or codes. */
    private void note(String text) {
        PowerManager power = getSystemService(PowerManager.class);
        boolean on = power.isInteractive();
        String screen = getSystemService(KeyguardManager.class).isKeyguardLocked() ? on ? "locked" : "locked+off" : on ? "open" : "off";
        // "deep": Android's deep battery saving is on. It only starts on battery, with the phone lying still.
        String supply = getSystemService(BatteryManager.class).isCharging() ? "charging" : power.isDeviceIdleMode() ? "battery,deep" : "battery";
        if (power.isPowerSaveMode()) supply += ",saver"; // the one people switch on themselves
        long seconds = callStarted == 0 ? 0 : (SystemClock.elapsedRealtime() - callStarted) / 1000;
        String line = String.format(Locale.ROOT, "%s %02d:%02d %-10s %-6s %-12s %s%n",
                new SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(new Date()), seconds / 60, seconds % 60, screen, network(), supply, text);
        try (FileWriter out = new FileWriter(log, true)) {
            out.write(line);
        } catch (IOException e) {
            android.util.Log.w("locktest", "log not written");
        }
    }

    private String network() {
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        NetworkCapabilities c = manager.getNetworkCapabilities(manager.getActiveNetwork());
        if (c == null) return "none";
        if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "wifi";
        return c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "mobile" : "other";
    }

    private void sendLog() {
        String text;
        try {
            text = new String(Files.readAllBytes(log.toPath()), StandardCharsets.UTF_8);
        } catch (IOException e) {
            text = "Nothing logged yet.";
        }
        if (text.length() > 100_000) text = text.substring(text.length() - 100_000); // Android refuses to pass on more
        startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), "Send log"));
    }

    // ---- address ----

    private String host() {
        return getSharedPreferences("app", Context.MODE_PRIVATE).getString("host", null);
    }

    private boolean isHost(Uri uri) {
        String saved = host();
        if (saved == null) return false;
        Uri host = Uri.parse(saved);
        return "https".equals(uri.getScheme()) && host.getHost().equalsIgnoreCase(uri.getHost()) && port(host) == port(uri);
    }

    private static int port(Uri uri) {
        return uri.getPort() == -1 ? 443 : uri.getPort();
    }

    private void askAddress() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(host() == null ? "https://" : host());
        new AlertDialog.Builder(this).setTitle("Address of the server").setView(input)
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Open", (d, w) -> {
                    Uri uri = Uri.parse(input.getText().toString().trim());
                    if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getHost().isEmpty() || uri.getUserInfo() != null) {
                        new AlertDialog.Builder(this).setMessage("The address has to start with https://").setPositiveButton("OK", null).show();
                        return;
                    }
                    String address = "https://" + uri.getAuthority() + "/";
                    getSharedPreferences("app", Context.MODE_PRIVATE).edit().putString("host", address).apply();
                    web.loadUrl(address);
                }).show();
    }

    private Button button(String text, View.OnClickListener action) {
        Button b = new Button(this);
        b.setText(text);
        b.setOnClickListener(action);
        return b;
    }
}
