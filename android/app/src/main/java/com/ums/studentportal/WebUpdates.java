package com.ums.studentportal;

import static com.ums.studentportal.WebRelease.BUILTIN;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.SystemClock;
import android.util.Log;
import com.getcapacitor.JSObject;
import java.io.File;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One selection per Android process. Resuming or recreating an Activity never applies a download. */
final class WebUpdates {
    private static WebUpdates instance;
    private final SharedPreferences prefs;
    private final File root;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final int bucket;
    private String active;
    private boolean trial, ready;
    private long nextCheck;

    static synchronized WebUpdates get(Context context) {
        if (instance == null) instance = new WebUpdates(context.getApplicationContext());
        return instance;
    }

    private WebUpdates(Context context) {
        prefs = context.getSharedPreferences("webUpdates", Context.MODE_PRIVATE);
        root = new File(context.getNoBackupFilesDir(), "webUpdates");
        String scope = BuildConfig.VERSION_CODE + ":" + BuildConfig.UPDATE_ORIGIN + ":" +
            BuildConfig.UPDATE_CHANNEL + ":" + BuildConfig.UPDATE_KEY;
        if (!scope.equals(prefs.getString("scope", null))) {
            prefs.edit().clear().putString("scope", scope).putInt("bucket", new SecureRandom().nextInt(100)).commit();
        }
        bucket = prefs.getInt("bucket", 99);
        active = prefs.getString("active", BUILTIN);
        if (prefs.getBoolean("trial", false)) {
            // A previous process died before the new UI acknowledged startup.
            rollback();
        } else if (prefs.contains("pending")) {
            String pending = prefs.getString("pending", BUILTIN);
            boolean valid = prefs.getLong("expires", 0) > System.currentTimeMillis() / 1000;
            trial = valid && !BUILTIN.equals(pending);
            String candidate = valid ? pending : active;
            if (prefs.edit().remove("pending").putBoolean("trial", trial).putString("active", candidate).commit()) {
                active = candidate;
            } else {
                rollback();
            }
        }
        if (!BUILTIN.equals(active) && !WebRelease.complete(new File(root, active))) rollback();
        String keep = active;
        worker.execute(() -> {
            File[] files = root.listFiles();
            if (files != null) for (File f : files) if (!keep.equals(f.getName())) WebRelease.delete(f);
        });
    }

    synchronized File directory() {
        return BUILTIN.equals(active) ? null : new File(root, active);
    }

    private Set<String> blocked() {
        return prefs.getStringSet("blocked", Collections.emptySet());
    }

    private void rollback() {
        Set<String> failed = new HashSet<>(blocked());
        if (!BUILTIN.equals(active)) failed.add(active);
        prefs.edit().putStringSet("blocked", failed).putString("active", BUILTIN)
            .remove("pending").remove("trial").commit();
        active = BUILTIN;
        trial = false;
    }

    synchronized boolean timeout() {
        if (!trial) return false;
        rollback();
        return true;
    }

    synchronized void markReady() {
        if (trial) prefs.edit().remove("trial").commit();
        trial = false;
        ready = true;
        check();
    }

    synchronized JSObject info() {
        JSObject result = new JSObject();
        result.put("version", BuildConfig.VERSION_NAME);
        result.put("build", BuildConfig.VERSION_CODE);
        result.put("bundle", BUILTIN.equals(active) ? BUILTIN : active.substring(0, 10));
        result.put("revision", prefs.getLong("revision", 0));
        result.put("scheduleContactCard", prefs.getBoolean("contact", true));
        return result;
    }

    synchronized void check() {
        long now = SystemClock.elapsedRealtime();
        if (!ready || BuildConfig.UPDATE_ORIGIN.isEmpty() || now < nextCheck) return;
        nextCheck = now + 30 * 60_000L;
        String current = active;
        worker.execute(() -> {
            try {
                WebRelease release = WebRelease.latest();
                if (release.sequence <= prefs.getLong("sequence", 0)) return;
                SharedPreferences.Editor edit = prefs.edit().putLong("sequence", release.sequence).remove("pending");
                if (bucket < release.rollout && !blocked().contains(release.bundle)) {
                    if (!current.equals(release.bundle)) {
                        boolean staged = release.bundle.equals(prefs.getString("pending", null))
                            && WebRelease.complete(new File(root, release.bundle));
                        if (!BUILTIN.equals(release.bundle) && !staged) release.install(root);
                        edit.putString("pending", release.bundle).putLong("expires", release.expires);
                    }
                    edit.putBoolean("contact", release.contact).putLong("revision", release.sequence);
                }
                edit.commit();
            } catch (Exception e) {
                // Offline and invalid releases leave the working copy untouched. No WebView notification.
                if (BuildConfig.DEBUG) Log.w("WebUpdates", "Skipped update", e);
            }
        });
    }
}
