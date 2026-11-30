package com.meshcall.app;

import android.content.Context;
import android.content.SharedPreferences;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * Receives Firebase Cloud Messaging pushes while MeshCall is closed.
 * The server sends data-only messages: type ("call" | "live" | "message"), title, body, tag, data.
 * The notification opens MeshCall, which reconnects and replays anything missed.
 */
public class MeshFirebaseService extends FirebaseMessagingService {
    static final String PREFS = "meshcall_push";
    static final String KEY_TOKEN = "fcm_token";
    /** A ringing call stops ringing after this long (matches the app's ring timeout). */
    static final long RING_MS = 45_000L;

    @Override
    public void onNewToken(String token) {
        prefs(this).edit().putString(KEY_TOKEN, token).apply();
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> d = message.getData();
        String type = d.getOrDefault("type", "message");
        String title = d.getOrDefault("title", "MeshCall");
        String body = d.getOrDefault("body", "");
        String tag = d.getOrDefault("tag", type + "-" + System.currentTimeMillis());
        boolean call = "call".equals(type) || "live".equals(type);
        NotificationHelper.show(this, tag, title, body, type, d.getOrDefault("data", ""), call ? RING_MS : 0L);
    }

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static String storedToken(Context c) {
        return prefs(c).getString(KEY_TOKEN, "");
    }
}
