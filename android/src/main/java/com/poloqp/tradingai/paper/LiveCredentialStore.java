package com.poloqp.tradingai.paper;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class LiveCredentialStore {
    private static final String ALIAS = "PoloqP.BybitLive.v1";
    private static final String PREFS = "bybit-live-vault";
    private static final String ENTRY = "encrypted";

    record Credentials(String key, String secret) {}

    static boolean configured(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).contains(ENTRY);
    }

    private static SecretKey key(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.getKey(ALIAS, null) instanceof SecretKey saved) return saved;
        if (!create) throw new IllegalStateException("Live key unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build());
        return generator.generateKey();
    }

    static void save(Context context, Credentials value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] plain = new JSONArray().put(value.key()).put(value.secret()).toString().getBytes(StandardCharsets.UTF_8);
        try {
            String encoded = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":"
                + Base64.encodeToString(cipher.doFinal(plain), Base64.NO_WRAP);
            if (!context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(ENTRY, encoded).commit()) {
                throw new IllegalStateException("Cannot save Live credentials");
            }
        } finally { Arrays.fill(plain, (byte) 0); }
    }

    static Credentials read(Context context) throws Exception {
        String encoded = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(ENTRY, null);
        if (encoded == null) return null;
        String[] parts = encoded.split(":", 2);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        byte[] plain = cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP));
        try {
            var value = new JSONArray(new String(plain, StandardCharsets.UTF_8));
            return new Credentials(value.getString(0), value.getString(1));
        } finally { Arrays.fill(plain, (byte) 0); }
    }

    static void remove(Context context) throws Exception {
        if (!context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(ENTRY).commit()) {
            throw new IllegalStateException("Cannot remove Live credentials");
        }
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        store.deleteEntry(ALIAS);
    }
}
