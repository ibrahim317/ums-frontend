package com.ums.studentportal;

import android.util.Base64;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONObject;

/** Only the native client selects the origin, trust anchor, channel and APK build. */
final class WebRelease {
    static final String BUILTIN = "builtin";
    private static final String BASE = BuildConfig.UPDATE_ORIGIN + "/v1/" +
        BuildConfig.UPDATE_CHANNEL + "/" + BuildConfig.VERSION_CODE + "/";

    final String bundle;
    final long sequence, expires;
    final int rollout;
    final boolean contact;

    private WebRelease(JSONObject data) throws Exception {
        sequence = data.getLong("sequence");
        expires = data.getLong("expires");
        rollout = data.getInt("rollout");
        contact = data.getBoolean("scheduleContactCard");
        bundle = data.getString("bundle");
        if (data.getInt("schema") != 1 || !BuildConfig.UPDATE_CHANNEL.equals(data.getString("channel"))
            || data.getInt("build") != BuildConfig.VERSION_CODE || sequence < 1
            || expires <= System.currentTimeMillis() / 1000 || rollout < 0 || rollout > 100
            || !(BUILTIN.equals(bundle) || bundle.matches("[0-9a-f]{64}"))) {
            throw new IOException("Incompatible release");
        }
    }

    static WebRelease latest() throws Exception {
        JSONObject outer = new JSONObject(new String(fetch("latest.json", 16384), java.nio.charset.StandardCharsets.UTF_8));
        byte[] payload = Base64.decode(outer.getString("payload"), Base64.DEFAULT);
        Signature verifier = Signature.getInstance("SHA256withRSA");
        verifier.initVerify(KeyFactory.getInstance("RSA").generatePublic(
            new X509EncodedKeySpec(Base64.decode(BuildConfig.UPDATE_KEY, Base64.DEFAULT))));
        verifier.update(payload);
        if (!verifier.verify(Base64.decode(outer.getString("signature"), Base64.DEFAULT))) {
            throw new IOException("Invalid release signature");
        }
        return new WebRelease(new JSONObject(new String(payload, java.nio.charset.StandardCharsets.UTF_8)));
    }

    private static byte[] fetch(String file, int limit) throws IOException {
        HttpURLConnection http = (HttpURLConnection) new URL(BASE + file).openConnection();
        try {
            http.setInstanceFollowRedirects(false);
            http.setUseCaches(false);
            http.setConnectTimeout(8000);
            http.setReadTimeout(15000);
            if (http.getResponseCode() != 200 || http.getContentLength() > limit) {
                throw new IOException("Update unavailable");
            }
            try (InputStream input = http.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[16384];
                int n;
                while ((n = input.read(buffer)) != -1) {
                    if (out.size() + n > limit) throw new IOException("Download exceeds limit");
                    out.write(buffer, 0, n);
                }
                return out.toByteArray();
            }
        } finally {
            http.disconnect();
        }
    }

    void install(File root) throws Exception {
        byte[] zip = fetch(bundle + ".zip", 8 << 20);
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(zip);
        StringBuilder hex = new StringBuilder();
        for (byte b : digest) {
            hex.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
        }
        if (!bundle.contentEquals(hex)) throw new IOException("ZIP digest mismatch");

        File stage = new File(root, "staging");
        delete(stage);
        if (!stage.mkdirs()) throw new IOException("Cannot create staging directory");
        try {
            extract(zip, stage);
            File target = new File(root, bundle);
            delete(target);
            if (!stage.renameTo(target)) throw new IOException("Cannot commit bundle");
        } finally {
            delete(stage);
        }
    }

    private static void extract(byte[] zip, File stage) throws IOException {
        int count = 0, remaining = 32 << 20;
        byte[] buffer = new byte[16384];
        try (ZipInputStream input = new ZipInputStream(new ByteArrayInputStream(zip))) {
            ZipEntry entry;
            while ((entry = input.getNextEntry()) != null) {
                File file = new File(stage, entry.getName());
                if (++count > 1024 || entry.isDirectory() ||
                    !file.getCanonicalPath().startsWith(stage.getCanonicalPath() + File.separator)) {
                    throw new IOException("Unexpected archive entry");
                }
                File parent = file.getParentFile();
                if ((!parent.isDirectory() && !parent.mkdirs()) || !file.createNewFile()) {
                    throw new IOException("Cannot create asset");
                }
                try (FileOutputStream out = new FileOutputStream(file)) {
                    int n;
                    while ((n = input.read(buffer)) != -1) {
                        remaining -= n;
                        if (remaining < 0) throw new IOException("Expanded ZIP exceeds limit");
                        out.write(buffer, 0, n);
                    }
                }
            }
        }
        if (!complete(stage)) throw new IOException("Missing entry point");
    }

    static boolean complete(File dir) {
        return new File(dir, "index.html").length() > 0 && new File(dir, "js/main.js").length() > 0;
    }

    static void delete(File dir) {
        File[] children = dir.listFiles();
        if (children != null) for (File child : children) delete(child);
        dir.delete();
    }
}
