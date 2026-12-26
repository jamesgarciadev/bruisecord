package com.bruisecord.voicetest;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONException;
import org.json.JSONObject;

/** One screen that shows what the Rust side reports. */
public class MainActivity extends Activity {
    static {
        System.loadLibrary("bruisecord_voice_test");
    }

    private static native void start(String server, String key, String device);
    private static native String status();
    private static native void talk();
    private static native void finishCall();

    private final Handler handler = new Handler(Looper.getMainLooper());
    private SharedPreferences saved;
    private WifiManager.WifiLock wifi;
    private EditText server;
    private EditText key;
    private View form;
    private TextView message;
    private TextView big;
    private TextView detail;
    private Button talk;
    private Button again;
    private String shown = "";

    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
            draw(status());
            handler.postDelayed(this, 200);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        saved = getPreferences(MODE_PRIVATE);
        int mode = Build.VERSION.SDK_INT >= 29
                ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
        wifi = ((WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE))
                .createWifiLock(mode, "voice-test");
        build();
        useLink(getIntent());
    }

    private void build() {
        LinearLayout inputs = column();
        server = input("Address, like 192.168.1.20:8790", InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(saved.getString("server", ""));
        inputs.addView(label("Address of the test page"));
        inputs.addView(server);
        inputs.addView(button("Get a key", v -> begin("")));
        inputs.addView(label("Or enter the other person's key"));
        key = input("6 characters", InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS
                | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        key.setFilters(new InputFilter[] {new InputFilter.AllCaps(), new InputFilter.LengthFilter(6)});
        inputs.addView(key);
        inputs.addView(button("Join", v -> {
            if (key.length() == 6) {
                begin(key.getText().toString());
            } else {
                key.setError("A key has 6 characters");
            }
        }));
        form = inputs;

        message = label("");
        big = label("");
        big.setTextSize(44);
        big.setTextIsSelectable(true);
        detail = label("");
        talk = button("Turn on microphone and talk", v -> askToTalk());
        again = button("Start again", v -> {
            finishCall();
            key.setText("");
        });

        LinearLayout all = column();
        int edge = dp(20);
        all.setPadding(edge, edge, edge, edge);
        for (View view : new View[] {message, big, detail, form, talk, again}) {
            all.addView(view);
        }
        ScrollView scroll = new ScrollView(this);
        scroll.addView(all);
        setContentView(scroll);
    }

    private void begin(String code) {
        String address = server.getText().toString().trim();
        if (address.isEmpty()) {
            server.setError("Enter the address shown on the test page");
            return;
        }
        saved.edit().putString("server", address).apply();
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(server.getWindowToken(), 0);
        start(address, code, "Android app (" + Build.MODEL + ")");
    }

    private void askToTalk() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            talk();
        } else {
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, 1);
        }
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            talk();
        }
    }

    private void draw(String json) {
        if (json == null || json.equals(shown)) {
            return;
        }
        shown = json;
        try {
            JSONObject now = new JSONObject(json);
            String phase = now.getString("phase");
            boolean done = phase.equals("done") || phase.equals("talking");
            String text = now.getString("error");
            switch (phase) {
                case "connecting": text = "Connecting…"; break;
                case "waiting": text = "Give this key to the other person. Waiting for them…"; break;
                case "measuring": text = "Measuring. This takes about 15 seconds. Keep this app open."; break;
                case "done": text = "Voice delay, one way:"; break;
                case "talking": text = "Your microphone is on. Voice delay, one way:"; break;
                default: break;
            }
            put(message, text);
            put(big, done ? now.getLong("delay") + " ms" : phase.equals("waiting") ? now.getString("key") : "");
            put(detail, now.getString("detail"));
            form.setVisibility(phase.equals("idle") ? View.VISIBLE : View.GONE);
            talk.setVisibility(phase.equals("done") ? View.VISIBLE : View.GONE);
            again.setVisibility(done || phase.equals("waiting") ? View.VISIBLE : View.GONE);
            again.setText(phase.equals("talking") ? "Stop" : "Start again");
            if (phase.equals("idle") == wifi.isHeld()) {
                if (wifi.isHeld()) {
                    wifi.release();
                } else {
                    wifi.acquire();
                }
            }
        } catch (JSONException e) {
            put(message, "Something went wrong: " + e.getMessage());
        }
    }

    /** The page's "Open the app" link: bruisecord-voice-test://192.168.1.20:8790 */
    private void useLink(Intent intent) {
        Uri link = intent.getData();
        if (link != null && link.getAuthority() != null) {
            server.setText(link.getAuthority());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        useLink(intent);
    }

    @Override
    protected void onStart() {
        super.onStart();
        handler.post(refresh);
    }

    @Override
    protected void onStop() {
        super.onStop();
        handler.removeCallbacks(refresh);
        // Never leave the microphone on out of sight. A test may continue, so the key can be sent.
        if (shown.contains("\"talking\"")) {
            finishCall();
        }
    }

    @Override
    protected void onDestroy() {
        if (isFinishing()) {
            finishCall();
        }
        if (wifi.isHeld()) {
            wifi.release();
        }
        super.onDestroy();
    }

    private static void put(TextView view, String text) {
        view.setText(text);
        view.setVisibility(text.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private TextView label(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(17);
        view.setPadding(0, dp(12), 0, dp(4));
        return view;
    }

    private EditText input(String hint, int type) {
        EditText view = new EditText(this);
        view.setHint(hint);
        view.setInputType(InputType.TYPE_CLASS_TEXT | type);
        view.setSingleLine(true);
        return view;
    }

    private Button button(String text, View.OnClickListener action) {
        Button view = new Button(this);
        view.setText(text);
        view.setOnClickListener(action);
        return view;
    }

    private int dp(int size) {
        return Math.round(size * getResources().getDisplayMetrics().density);
    }
}
