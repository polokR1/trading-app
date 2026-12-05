package com.poloqp.tradingai.paper;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.widget.Toast;


import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Transfer model JSON only via a document URI explicitly selected by the user.
 * The shared engine verifies the checksum/schema and enforces import restrictions.
 * No raw snapshots, credentials, broad storage permission or automatic Live action.
 */
final class ModelFileTransfer {
    private static final int CREATE_MODEL = 1201;
    private static final int OPEN_MODEL = 1202;
    private static final int MAX_BYTES = 2 * 1024 * 1024;
    private static final String EXPORT_ID_KEY = "modelTransfer.pendingId";
    private static final ExecutorService FILES = Executors.newSingleThreadExecutor();
    private final MainActivity activity;
    private final ResearchCenter center;
    private String pendingExportId;
    private boolean busy;

    ModelFileTransfer(MainActivity activity, ResearchCenter center) {
        this.activity = activity;
        this.center = center;
    }

    void save(Bundle saved) { saved.putString(EXPORT_ID_KEY, pendingExportId); }
    void restore(Bundle saved) { pendingExportId = saved.getString(EXPORT_ID_KEY); }

    void beginExport(String id) {
        if (busy || pendingExportId != null) { message("Poczekaj na zakończenie transferu modelu."); return; }
        if (id == null || !id.matches("[a-f0-9]{32}")) { message("Nieprawidłowy identyfikator modelu."); return; }
        pendingExportId = id;
        try {
            activity.startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("application/json")
                    .putExtra(Intent.EXTRA_TITLE, "Poloq-model-" + id.substring(0, 12) + ".json"), CREATE_MODEL);
        } catch (ActivityNotFoundException | SecurityException failure) {
            pendingExportId = null;
            message("System nie udostępnił wyboru dokumentu.");
        }
    }

    void beginImport() {
        if (busy || pendingExportId != null) { message("Poczekaj na zakończenie transferu modelu."); return; }
        try {
            activity.startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/json", "text/plain", "application/octet-stream"}), OPEN_MODEL);
        } catch (ActivityNotFoundException | SecurityException failure) {
            message("System nie udostępnił wyboru dokumentu.");
        }
    }

    void result(int request, int code, Intent data) {
        if (request != CREATE_MODEL && request != OPEN_MODEL) return;
        String exportId = pendingExportId;
        if (request == CREATE_MODEL) pendingExportId = null;
        if (code != Activity.RESULT_OK || data == null || data.getData() == null || busy) return;
        Uri uri = data.getData();
        if (!"content".equals(uri.getScheme())) { message("Wybierz dokument za pomocą systemowego selektora."); return; }
        if (request == CREATE_MODEL) {
            if (exportId == null || !exportId.matches("[a-f0-9]{32}")) { message("Wybierz model ponownie."); return; }
            exportDocument(uri, exportId);
        } else importDocument(uri);
    }

    private void exportDocument(Uri target, String modelId) {
        busy = true;
        PaperService.exportModel(activity, modelId, (bundle, failure) -> {
            if (failure != null || bundle == null) {
                busy = false;
                message(failure == null ? "Nie udało się wyeksportować modelu." : failure);
                return;
            }
            FILES.execute(() -> {
                try {
                    // Preserve the exact engine JSON, including number formatting, through transfer.
                    byte[] bytes = bundle.getString("json").getBytes(StandardCharsets.UTF_8);
                    if (bytes.length == 0 || bytes.length > MAX_BYTES) throw new IOException("Bounded model document");
                    try (var output = activity.getContentResolver().openOutputStream(target, "wt")) {
                        if (output == null) throw new IOException("Document unavailable");
                        output.write(bytes);
                        output.flush();
                    }
                    finish("Model wyeksportowany. Możesz przenieść zapisany plik JSON na inne urządzenie.", false);
                } catch (Exception failureIo) {
                    finish("Nie udało się zapisać pliku modelu. Sprawdź wybrane miejsce i spróbuj ponownie.", false);
                }
            });
        });
    }

    private void importDocument(Uri source) {
        busy = true;
        FILES.execute(() -> {
            try {
                // Content providers are not required to report a reliable size.
                ByteArrayOutputStream data = new ByteArrayOutputStream();
                try (var input = activity.getContentResolver().openInputStream(source)) {
                    if (input == null) throw new IOException("Document unavailable");
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        if (count == 0) continue;
                        if (data.size() + count > MAX_BYTES) throw new IOException("Model exceeds 2 MiB");
                        data.write(buffer, 0, count);
                    }
                }
                String json = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(data.toByteArray())).toString();
                if (!json.isEmpty() && json.charAt(0) == '\uFEFF') json = json.substring(1);
                checkDepth(json);
                // Keep original UTF-8 model JSON intact for the shared engine's checksum.
                final String checked = json;
                activity.runOnUiThread(() -> PaperService.importModel(activity, checked, (report, failure) -> {
                    busy = false;
                    if (failure != null || report == null) {
                        message(failure == null ? "Nie udało się zaimportować modelu." : failure);
                    } else {
                        message("Model zweryfikowany i zapisany. Sam import nie uruchamia handlu.");
                        if (!activity.isDestroyed()) center.refreshModelsAfterTransfer();
                    }
                }));
            } catch (Exception failure) {
                finish("Odczyt nieudany. Wybierz prawidłowy dokument JSON modelu o rozmiarze do 2 MiB.", false);
            }
        });
    }

    // Reject deeply nested malicious data before the native JSON parser enters recursion.
    static void checkDepth(String text) throws IOException {
        boolean string = false, escaped = false;
        int depth = 0;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (string) {
                if (escaped) escaped = false;
                else if (c == '\\') escaped = true;
                else if (c == '"') string = false;
            } else if (c == '"') string = true;
            else if (c == '{' || c == '[') {
                if (++depth > 32) throw new IOException("Excess model nesting");
            } else if (c == '}' || c == ']') {
                if (--depth < 0) throw new IOException("Invalid model nesting");
            }
        }
        if (string || escaped || depth != 0) throw new IOException("Incomplete model JSON");
    }

    private void finish(String text, boolean refresh) {
        activity.runOnUiThread(() -> {
            busy = false;
            message(text);
            if (refresh && !activity.isDestroyed()) center.refreshModelsAfterTransfer();
        });
    }

    private void message(String text) {
        if (!activity.isFinishing() && !activity.isDestroyed()) Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
    }
}
