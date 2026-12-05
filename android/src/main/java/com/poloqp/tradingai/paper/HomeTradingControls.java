package com.poloqp.tradingai.paper;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import android.widget.LinearLayout;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

final class HomeTradingControls {
    static final String POSITION_PROTECTION = "Nowe wejścia wstrzymane · ochrona pozycji włączona";

    private record Card(String title, Button button) {}
    private final Map<String, Card> cards = new LinkedHashMap<>();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Activity activity;
    private final TextView feedback;
    private final TextView details;
    private boolean active, reading;
    private String profile;

    HomeTradingControls(Activity activity, TextView feedback, TextView details) {
        this.activity = activity; this.feedback = feedback; this.details = details;
    }

    void add(LinearLayout parent, String id, String title, String help, Runnable open) {
        Button button = PoloqTrainingDialog.button(parent, title, open);
        PoloqTrainingDialog.label(parent, help);
        cards.put(id, new Card(title, button));
    }

    void show(String id) {
        profile = id;
        details.setVisibility(id == null ? View.GONE : View.VISIBLE);
        if (id != null) details.setText("Odczytywanie wyniku…");
    }

    void setActive(boolean enabled) {
        if (active == enabled) return;
        active = enabled;
        handler.removeCallbacks(poll);
        if (active) poll.run();
    }

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!active) return;
            if (!reading) {
                reading = true;
                PaperService.readActivity(activity, (report, error) -> {
                    reading = false;
                    if (!active || activity.isDestroyed()) return;
                    JSONArray rows = report == null ? null : report.optJSONArray("rows");
                    feedback.setVisibility(rows == null ? View.VISIBLE : View.GONE);
                    if (rows == null) {
                        feedback.setText("Brak aktualnych danych silnika. Ponawiam odczyt.");
                        if (profile != null) details.setText(feedback.getText());
                        for (Card card : cards.values()) card.button().setText(card.title() + " · brak danych");
                        return;
                    }
                    for (int i = 0; i < rows.length(); i++) {
                        JSONObject row = rows.optJSONObject(i);
                        if (row == null) continue;
                        String id = row.optString("id");
                        Card card = cards.get(id);
                        JSONObject stats = row.optJSONObject("results");
                        if (card == null || stats == null) continue;
                        String status = row.optBoolean("closing") ? "Zamykanie pozycji"
                            : row.optBoolean("protecting") ? POSITION_PROTECTION
                            : row.optBoolean("canStop") ? "działa" : "wstrzymany";
                        card.button().setText(card.title() + " · " + status + " · " + amount(stats,"net") + " USDT");
                        JSONObject last = row.optJSONObject("decision");
                        if (id.equals(profile)) details.setText(card.title() + " · dzisiaj " + amount(stats,"net")
                            + " USDT netto · zamknięte " + stats.optInt("closed") + "\nProwizje " + amount(stats,"fees")
                            + " · funding " + amount(stats,"funding") + " USDT · otwarte " + stats.optInt("positions")
                            + " · niezrealizowane " + amount(stats,"unrealized") + " USDT\nStrategie: " + strategies(row.optJSONArray("selection"))
                            + (last == null ? "" : "\nOcena " + last.optString("symbol") + " · " + strategyLabel(last.optString("strategy")) + (last.isNull("modelId") ? "" : " · " + last.optString("modelId")) + " · " + last.optString("reason"))
                            + (row.isNull("lastStrategy") ? "" : " · ostatnie wejście: " + strategyLabel(row.optString("lastStrategy")))
                            + "\n" + row.optString("error",row.optString("message")));
                    }
                });
            }
            handler.postDelayed(this, 3500);
        }
    };

    static String strategyLabel(String id) {
        return switch (id) {
            case "model" -> "Regresja cenowa";
            case "trend" -> "Trend SMA 16/48";
            case "breakout" -> "Wybicie 20 świec";
            case "poloq" -> "Poloq · przepływ i czas";
            case "weekday" -> "Pon.–pt. UTC";
            case "weekend" -> "Weekend UTC";
            case "us-hours" -> "13–19 UTC";
            case "scalp", "scalp-demo" -> "Scalping";
            default -> id;
        };
    }

    static String strategies(JSONArray selection) {
        java.util.ArrayList<String> labels = new java.util.ArrayList<>();
        if (selection != null) for (int i = 0; i < selection.length(); i++) labels.add(strategyLabel(selection.optString(i)));
        return labels.isEmpty() ? "—" : String.join(", ", labels);
    }

    private static String amount(JSONObject value, String key) {
        return value.isNull(key) ? "—" : String.format(Locale.getDefault(), "%.2f", value.optDouble(key));
    }
}
