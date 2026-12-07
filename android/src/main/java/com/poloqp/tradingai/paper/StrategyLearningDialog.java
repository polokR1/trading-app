package com.poloqp.tradingai.paper;

import android.app.Activity;
import android.app.AlertDialog;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Locale;

final class StrategyLearningDialog {
    private static final String[] MODES = {"off", "observe", "adaptive"};
    private static final String[] LABELS = {"Wyłączone", "Obserwuj", "Dostosuj skan Paper"};

    private final Activity activity;
    private final int market;
    private final String environment;
    private LinearLayout rows;
    private AlertDialog dialog;
    private TextView feedback;

    StrategyLearningDialog(Activity activity, int market, String environment) {
        this.activity = activity;
        this.market = market;
        this.environment = environment;
    }

    void show() {
        var root = PoloqTrainingDialog.column(activity);
        feedback = PoloqTrainingDialog.label(root, "Odczytywanie historii strategii…");
        rows = new LinearLayout(activity);
        rows.setOrientation(LinearLayout.VERTICAL);
        root.addView(rows);
        dialog = new AlertDialog.Builder(activity)
            .setTitle("Samouczenie strategii · " + (market == PaperService.SPOT ? "Spot" : "Futures"))
            .setView(PoloqTrainingDialog.scroll(root)).setPositiveButton("Zamknij", null).show();
        request(null, null);
    }

    private void request(String strategy, String mode) {
        var options = new JSONObject();
        try {
            if (environment != null) options.put("environment", environment);
            if (strategy != null) options.put("strategy", strategy).put("mode", mode);
        } catch (JSONException error) {
            feedback.setText("Nie udało się przygotować ustawienia.");
            return;
        }
        rows.setVisibility(android.view.View.GONE);
        feedback.setText(strategy == null ? "Odczytywanie historii strategii…" : "Zapisywanie trybu…");
        PaperService.strategyLearning(activity, market, options, (report, error) -> {
            if (activity.isDestroyed() || !dialog.isShowing()) return;
            rows.setVisibility(android.view.View.VISIBLE);
            if (error != null) {
                feedback.setText(error);
                return;
            }
            render(report);
        });
    }

    private void render(JSONObject report) {
        JSONObject learning = report.optJSONObject("learning");
        JSONArray strategies = learning == null ? null : learning.optJSONArray("strategies");
        if (strategies == null) {
            feedback.setText("Brak dostępnych danych samouczenia.");
            return;
        }
        boolean adaptive = learning.optBoolean("adaptiveAvailable");
        feedback.setText(adaptive ? "Źródło: rozliczone transakcje Paper tego rynku. Tryb adaptacyjny może czasowo pomijać jedną słabą strategię."
            : "Źródło: rozliczone transakcje Paper tego rynku. W Demo i Live dostępna jest obserwacja.");
        rows.removeAllViews();
        for (int i = 0; i < strategies.length(); i++) {
            JSONObject item = strategies.optJSONObject(i);
            if (item == null) continue;
            String id = item.optString("strategy");
            String title = HomeTradingControls.strategyLabel(id);
            int current = "adaptive".equals(item.optString("mode")) ? 2 : "observe".equals(item.optString("mode")) ? 1 : 0;
            var button = PoloqTrainingDialog.button(rows, title + " · " + LABELS[current], () ->
                new AlertDialog.Builder(activity).setTitle(title)
                    .setItems(adaptive ? LABELS : new String[]{LABELS[0], LABELS[1]}, (selected, index) -> request(id, MODES[index]))
                    .setNegativeButton("Wróć", null).show());
            button.setEnabled(!report.optBoolean("running"));
            JSONObject validation = item.optJSONObject("validation");
            String evidence = validation == null ? "" : " · późniejsza próba " + validation.optInt("trades")
                + " · " + String.format(Locale.getDefault(), "%.2f USDT", validation.optDouble("netUsdt", 0));
            PoloqTrainingDialog.label(rows, status(item.optString("status")) + evidence);
            JSONArray mistakes = item.optJSONArray("mistakes");
            var reasons = new java.util.StringJoiner(" · ");
            if (mistakes != null) for (int j = 0; j < mistakes.length(); j++) {
                JSONObject reason = mistakes.optJSONObject(j);
                if (reason != null) reasons.add(reason.optString("reason") + " " + reason.optInt("trades"));
            }
            if (reasons.length() > 0) PoloqTrainingDialog.label(rows, "Powody strat · " + reasons);
        }
    }

    private static String status(String value) {
        return switch (value) {
            case "off" -> "Wyłączone";
            case "insufficient" -> "Za mało rozliczonych prób";
            case "review" -> "Powtarzalna strata po kosztach";
            case "retain" -> "Brak podstaw do ograniczenia";
            case "suppressed" -> "Tymczasowo pomijana w Paper";
            case "retained-last" -> "Sygnał pozostaje włączony";
            default -> value;
        };
    }
}
