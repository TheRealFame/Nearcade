package org.cutefame.nearsectogether;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.util.Base64;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

public class MainActivity extends BridgeActivity {
    private boolean isImmersiveActive = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        try {
            getWindow().setNavigationBarColor(Color.BLACK);
            getWindow().setStatusBarColor(Color.BLACK);
            View decorView = getWindow().getDecorView();
            if (decorView != null) {
                decorView.setBackgroundColor(Color.BLACK);
                decorView.setOnSystemUiVisibilityChangeListener(new View.OnSystemUiVisibilityChangeListener() {
                    @Override
                    public void onSystemUiVisibilityChange(int visibility) {
                        if (isImmersiveActive && ((visibility & View.SYSTEM_UI_FLAG_HIDE_NAVIGATION) == 0
                                || (visibility & View.SYSTEM_UI_FLAG_FULLSCREEN) == 0)) {
                            decorView.post(new Runnable() {
                                @Override
                                public void run() {
                                    if (isImmersiveActive) {
                                        applyImmersiveMode(true);
                                    }
                                }
                            });
                        }
                    }
                });
                ViewCompat.setOnApplyWindowInsetsListener(decorView, (v, insets) -> {
                    if (isImmersiveActive) {
                        v.setPadding(0, 0, 0, 0);
                        Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
                        if (ime.bottom > 0) {
                            return ViewCompat.onApplyWindowInsets(
                                v,
                                new WindowInsetsCompat.Builder(insets)
                                    .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.NONE)
                                    .build()
                            );
                        }
                        return WindowInsetsCompat.CONSUMED;
                    }
                    return ViewCompat.onApplyWindowInsets(v, insets);
                });
            }
        } catch (Exception ignored) {}
        applyImmersiveMode(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                getWindow().setAttributes(lp);
            } catch (Exception ignored) {}
        }
        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                android.webkit.CookieManager cookieManager = android.webkit.CookieManager.getInstance();
                cookieManager.setAcceptCookie(true);
                cookieManager.setAcceptThirdPartyCookies(this.bridge.getWebView(), true);
                syncTextZoom();
                this.bridge.getWebView().getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                this.bridge.getWebView().addJavascriptInterface(new AndroidNativeClipboard(), "AndroidClipboard");
                this.bridge.getWebView().addJavascriptInterface(new AndroidNativeWS(), "AndroidWS");
            }
            getOnBackPressedDispatcher().addCallback(this, new androidx.activity.OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    try {
                        if (bridge != null && bridge.getWebView() != null) {
                            String currentUrl = bridge.getWebView().getUrl();
                            String appUrl = bridge.getAppUrl();
                            if (currentUrl != null && appUrl != null && (!currentUrl.startsWith(appUrl) || currentUrl.contains("viewer.html"))) {
                                applyImmersiveMode(false);
                                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                                bridge.getWebView().loadUrl(appUrl);
                                return;
                            }
                        }
                    } catch (Exception ignored) {}
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                }
            });
        } catch (Exception ignored) {}
    }

    private void syncTextZoom() {
        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                float fontScale = getResources().getConfiguration().fontScale;
                this.bridge.getWebView().getSettings().setTextZoom((int) (fontScale * 100));
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onResume() {
        super.onResume();
        syncTextZoom();
        if (isImmersiveActive) {
            applyImmersiveMode(true);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && isImmersiveActive) {
            applyImmersiveMode(true);
        }
    }

    public void applyImmersiveMode(final boolean enable) {
        isImmersiveActive = enable;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    WindowCompat.setDecorFitsSystemWindows(getWindow(), !enable);
                    if (enable) {
                        getWindow().addFlags(
                            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                            | WindowManager.LayoutParams.FLAG_FULLSCREEN
                        );
                        getWindow().setNavigationBarColor(Color.BLACK);
                        getWindow().setStatusBarColor(Color.BLACK);
                    } else {
                        getWindow().clearFlags(
                            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                            | WindowManager.LayoutParams.FLAG_FULLSCREEN
                        );
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        WindowInsetsController insetsController = getWindow().getInsetsController();
                        if (insetsController != null) {
                            if (enable) {
                                insetsController.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                                insetsController.setSystemBarsBehavior(
                                    WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                                );
                            } else {
                                insetsController.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                            }
                        }
                    }
                    View decorView = getWindow().getDecorView();
                    if (decorView != null) {
                        if (enable) {
                            decorView.setBackgroundColor(Color.BLACK);
                            decorView.setSystemUiVisibility(
                                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                            );
                        } else {
                            decorView.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                        }
                        ViewCompat.requestApplyInsets(decorView);
                    }
                } catch (Exception ignored) {}
            }
        });
    }

    @Override
    public void onBackPressed() {
        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                String currentUrl = this.bridge.getWebView().getUrl();
                String appUrl = this.bridge.getAppUrl();
                if (currentUrl != null && appUrl != null && (!currentUrl.startsWith(appUrl) || currentUrl.contains("viewer.html"))) {
                    applyImmersiveMode(false);
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                    this.bridge.getWebView().loadUrl(appUrl);
                    return;
                }
            }
        } catch (Exception ignored) {}
        super.onBackPressed();
    }

    public class AndroidNativeClipboard {
        @JavascriptInterface
        public String getClipboard() {
            final AtomicReference<String> result = new AtomicReference<>("");
            final CountDownLatch latch = new CountDownLatch(1);
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                        if (clipboard != null && clipboard.hasPrimaryClip() && clipboard.getPrimaryClip().getItemCount() > 0) {
                            CharSequence text = clipboard.getPrimaryClip().getItemAt(0).getText();
                            if (text != null) {
                                result.set(text.toString());
                            }
                        }
                    } catch (Exception ignored) {}
                    finally {
                        latch.countDown();
                    }
                }
            });
            try {
                latch.await(500, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {}
            return result.get();
        }

        @JavascriptInterface
        public boolean setClipboard(final String text) {
            final AtomicBoolean success = new AtomicBoolean(false);
            final CountDownLatch latch = new CountDownLatch(1);
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                        if (clipboard != null) {
                            ClipData clip = ClipData.newPlainText("Nearcade", text);
                            clipboard.setPrimaryClip(clip);
                            success.set(true);
                        }
                    } catch (Exception ignored) {}
                    finally {
                        latch.countDown();
                    }
                }
            });
            try {
                latch.await(500, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {}
            return success.get();
        }

        @JavascriptInterface
        public String getSystemAccentColor() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    try {
                        int color = getColor(android.R.color.system_accent1_500);
                        if ((0xFFFFFF & color) != 0) {
                            return String.format("#%06X", (0xFFFFFF & color));
                        }
                    } catch (Exception ignored) {}
                    try {
                        int color = getColor(android.R.color.system_accent1_600);
                        if ((0xFFFFFF & color) != 0) {
                            return String.format("#%06X", (0xFFFFFF & color));
                        }
                    } catch (Exception ignored) {}
                    try {
                        int resId = getResources().getIdentifier("system_accent1_500", "color", "android");
                        if (resId != 0) {
                            int color = getResources().getColor(resId, getTheme());
                            if ((0xFFFFFF & color) != 0) {
                                return String.format("#%06X", (0xFFFFFF & color));
                            }
                        }
                    } catch (Exception ignored) {}
                }
                android.util.TypedValue typedValue = new android.util.TypedValue();
                if (getTheme().resolveAttribute(android.R.attr.colorAccent, typedValue, true) && typedValue.data != 0) {
                    return String.format("#%06X", (0xFFFFFF & typedValue.data));
                }
                int attrId = getResources().getIdentifier("colorAccent", "attr", getPackageName());
                if (attrId != 0 && getTheme().resolveAttribute(attrId, typedValue, true) && typedValue.data != 0) {
                    return String.format("#%06X", (0xFFFFFF & typedValue.data));
                }
            } catch (Exception ignored) {}
            return "";
        }

        @JavascriptInterface
        public String getNativeThemeJson() {
            try {
                boolean isDark = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES;
                String accent = getSystemAccentColor();
                if (accent == null || accent.isEmpty() || !accent.startsWith("#")) {
                    accent = "#c084fc";
                }
                String bg, surface, surfaceHover, sidebar, text, muted, border;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    try {
                        if (isDark) {
                            int cBg = getColor(android.R.color.system_neutral1_900);
                            int cSurf = getColor(android.R.color.system_neutral1_800);
                            int cSurfHover = getColor(android.R.color.system_neutral1_700);
                            bg = String.format("#%06X", (0xFFFFFF & cBg));
                            surface = String.format("#%06X", (0xFFFFFF & cSurf));
                            surfaceHover = String.format("#%06X", (0xFFFFFF & cSurfHover));
                            sidebar = surface;
                            text = "#f3f4f6";
                            muted = "#9ca3af";
                            border = "rgba(255,255,255,0.1)";
                        } else {
                            int cBg = getColor(android.R.color.system_neutral1_50);
                            int cSurf = getColor(android.R.color.system_neutral1_100);
                            int cSurfHover = getColor(android.R.color.system_neutral1_200);
                            bg = String.format("#%06X", (0xFFFFFF & cBg));
                            surface = String.format("#%06X", (0xFFFFFF & cSurf));
                            surfaceHover = String.format("#%06X", (0xFFFFFF & cSurfHover));
                            sidebar = surface;
                            text = "#111827";
                            muted = "#4b5563";
                            border = "rgba(0,0,0,0.1)";
                        }
                    } catch (Exception e) {
                        bg = isDark ? "#121214" : "#f8f9fa";
                        surface = isDark ? "#1e1e24" : "#ffffff";
                        surfaceHover = isDark ? "#282830" : "#f1f3f5";
                        sidebar = surface;
                        text = isDark ? "#f3f4f6" : "#111827";
                        muted = isDark ? "#9ca3af" : "#4b5563";
                        border = isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.1)";
                    }
                } else {
                    bg = isDark ? "#121214" : "#f8f9fa";
                    surface = isDark ? "#1e1e24" : "#ffffff";
                    surfaceHover = isDark ? "#282830" : "#f1f3f5";
                    sidebar = surface;
                    text = isDark ? "#f3f4f6" : "#111827";
                    muted = isDark ? "#9ca3af" : "#4b5563";
                    border = isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.1)";
                }
                return String.format("{\"bg\":\"%s\",\"surface\":\"%s\",\"surfaceHover\":\"%s\",\"sidebar\":\"%s\",\"text\":\"%s\",\"muted\":\"%s\",\"border\":\"%s\",\"accent\":\"%s\"}",
                    bg, surface, surfaceHover, sidebar, text, muted, border, accent);
            } catch (Exception ignored) {}
            return "";
        }

        @JavascriptInterface
        public void setImmersive(final boolean enabled) {
            applyImmersiveMode(enabled);
        }

        @JavascriptInterface
        public void setOrientation(final String mode) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if ("landscape".equalsIgnoreCase(mode)) {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                        } else if ("portrait".equalsIgnoreCase(mode)) {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
                        } else {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                        }
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void backToDashboard() {
            applyImmersiveMode(false);
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                        if (bridge != null && bridge.getWebView() != null) {
                            String appUrl = bridge.getAppUrl();
                            if (appUrl != null) {
                                bridge.getWebView().loadUrl(appUrl);
                            }
                        }
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public int getStatusBarHeight() {
            try {
                int resourceId = getResources().getIdentifier("status_bar_height", "dimen", "android");
                if (resourceId > 0) {
                    return getResources().getDimensionPixelSize(resourceId);
                }
            } catch (Exception ignored) {}
            return 0;
        }

        @JavascriptInterface
        public float getFontScale() {
            try {
                return getResources().getConfiguration().fontScale;
            } catch (Exception ignored) {}
            return 1.0f;
        }
    }

    public class AndroidNativeWS {
        private final OkHttpClient client = new OkHttpClient.Builder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build();
        private final ConcurrentHashMap<Integer, WebSocket> sockets = new ConcurrentHashMap<>();

        private void emitToJs(final String js) {
            try {
                if (bridge != null && bridge.getWebView() != null) {
                    bridge.getWebView().post(() -> {
                        try {
                            if (bridge != null && bridge.getWebView() != null) {
                                bridge.getWebView().evaluateJavascript(js, null);
                            }
                        } catch (Exception ignored) {}
                    });
                }
            } catch (Exception ignored) {}
        }

        private String jsonStr(String s) {
            if (s == null) return "null";
            StringBuilder sb = new StringBuilder("\"");
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                        else sb.append(c);
                }
            }
            sb.append("\"");
            return sb.toString();
        }

        @JavascriptInterface
        public void connect(final int id, final String url) {
            try {
                Request req = new Request.Builder().url(url).build();
                WebSocket ws = client.newWebSocket(req, new WebSocketListener() {
                    @Override
                    public void onOpen(WebSocket webSocket, Response response) {
                        emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'open');");
                    }

                    @Override
                    public void onMessage(WebSocket webSocket, String text) {
                        emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'message', " + jsonStr(text) + ", false);");
                    }

                    @Override
                    public void onMessage(WebSocket webSocket, ByteString bytes) {
                        String b64 = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
                        emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'message', " + jsonStr(b64) + ", true);");
                    }

                    @Override
                    public void onClosing(WebSocket webSocket, int code, String reason) {
                        webSocket.close(code, reason);
                    }

                    @Override
                    public void onClosed(WebSocket webSocket, int code, String reason) {
                        sockets.remove(id);
                        emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'close', " + code + ", " + jsonStr(reason) + ");");
                    }

                    @Override
                    public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                        sockets.remove(id);
                        emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'error', " + jsonStr(t.getMessage()) + ");");
                        emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'close', 1006, " + jsonStr(t.getMessage()) + ");");
                    }
                });
                sockets.put(id, ws);
            } catch (Exception e) {
                emitToJs("window.__androidWsDispatch && window.__androidWsDispatch(" + id + ", 'error', " + jsonStr(e.getMessage()) + ");");
            }
        }

        @JavascriptInterface
        public void send(final int id, final String text) {
            WebSocket ws = sockets.get(id);
            if (ws != null) ws.send(text);
        }

        @JavascriptInterface
        public void sendBinary(final int id, final String base64) {
            WebSocket ws = sockets.get(id);
            if (ws != null) ws.send(ByteString.decodeBase64(base64));
        }

        @JavascriptInterface
        public void close(final int id, final int code, final String reason) {
            WebSocket ws = sockets.remove(id);
            if (ws != null) {
                try { ws.close(code > 0 ? code : 1000, reason != null ? reason : ""); } catch (Exception ignored) {}
            }
        }
    }
}
