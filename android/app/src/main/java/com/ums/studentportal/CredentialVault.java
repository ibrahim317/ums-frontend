package com.ums.studentportal;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

import static java.nio.charset.StandardCharsets.UTF_8;

/** App-private ciphertext; the AES key never leaves Android Keystore. */
final class CredentialVault {
    private static final String ALIAS = "sgp.ums.credentials.v1";
    private static final String STORE = "AndroidKeyStore";
    private final SharedPreferences records;
    private final KeyguardManager lock;

    CredentialVault(Context context) {
        records = context.getSharedPreferences("credentialVault", Context.MODE_PRIVATE);
        lock = context.getSystemService(KeyguardManager.class);
    }

    private static synchronized SecretKey key(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance(STORE);
        store.load(null);
        SecretKey existing = (SecretKey) store.getKey(ALIAS, null);
        if (existing != null) return existing;
        if (!create) throw new GeneralSecurityException();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }

    private static String id(String username) throws Exception {
        if (username == null || username.trim().isEmpty() || username.length() > 512) {
            throw new GeneralSecurityException();
        }
        return Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(username.getBytes(UTF_8)), Base64.NO_WRAP);
    }

    void save(String username, String password) throws Exception {
        String account = id(username);
        if (lock.isDeviceLocked() || password == null || password.isEmpty() || password.length() > 4096) {
            throw new GeneralSecurityException();
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        cipher.updateAAD(username.getBytes(UTF_8));
        byte[] plain = password.getBytes(UTF_8);
        try {
            String value = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":" +
                Base64.encodeToString(cipher.doFinal(plain), Base64.NO_WRAP);
            if (!records.edit().putString(account, value).commit()) throw new GeneralSecurityException();
        } finally {
            Arrays.fill(plain, (byte) 0);
        }
    }

    byte[] open(String username) throws Exception {
        if (lock.isDeviceLocked()) throw new GeneralSecurityException();
        String[] parts = records.getString(id(username), "").split(":", 2);
        if (parts.length != 2) throw new GeneralSecurityException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        cipher.updateAAD(username.getBytes(UTF_8));
        return cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP));
    }

    void forget(String username) throws Exception {
        if (!records.edit().remove(id(username)).commit()) throw new GeneralSecurityException();
    }
}
