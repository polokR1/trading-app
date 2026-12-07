package com.poloqp.tradingai.paper;

import android.app.Activity;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/** Current app activity from the same local snapshot as desktop. */
final class ActivityOverviewPanel {
    private static final long REFRESH_MS = 2500;
    private static final int TEXT_COLOR = 0xffc5d2d7;
    private static final int TITLE_COLOR = 0xfff2f6f7;
    private static final int ACTIVE_COLOR = 0xff90e2c2;
    private static final int ERROR_COLOR = 0xffffc984;
    private static final Group[] GROUPS = {
        new Group("paper", "Paper"),
        new Group("demo", "Bybit Demo"),
        new Group("live", "Bybit Live"),
        new Group("research", "Analiza i trening")
    };

    private final Activity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final DateFormat clock = DateFormat.getTimeInstance(DateFormat.MEDIUM);
    private final DateFormat dateTime = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM);
    private final LinearLayout sections;
    private final TextView freshness;
    private final CheckBox activeOnly;
    private final Map<String, Card> cards = new HashMap<>();
    private List<String> visibleIds;
    private List<Row> rows = Collections.emptyList();
    private PaperService.Phase lastRequestedPhase;
    private boolean visible;
    private boolean reading;
    private boolean loaded;
    private boolean needsRefresh;

    private record Group(String id, String label) {}
    private record Card(TextView title, TextView state, TextView detail, TextView error, TextView time) {}

    private record Row(String id, String group, String label, String state, String message, long updatedAt,
                       boolean active, String error) {
        static Row parse(JSONObject data) {
            return new Row(data.optString("id"), data.optString("group"), data.optString("label"), data.optString("state"),
                data.optString("message"), data.optLong("updatedAt", 0), data.optBoolean("active"),
                data.optString("error"));
        }

        boolean attention() {
            return !error.isBlank() || "error".equals(state) || "failed".equals(state) || "halted".equals(state);
        }
    }

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!visible) return;
            var phase = PaperService.state().phase();
            if (needsRefresh || phase != lastRequestedPhase || phase == PaperService.Phase.RUNNING
                    || phase == PaperService.Phase.STARTING || phase == PaperService.Phase.STOPPING) refresh();
            handler.postDelayed(this, REFRESH_MS);
        }
    };

    ActivityOverviewPanel(Activity activity, LinearLayout parent) {
        this.activity = activity;
        var heading = text(parent, "Podgląd działań", 24, TITLE_COLOR);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) heading.setAccessibilityHeading(true);
        freshness = text(parent, "Odczyt stanu aplikacji…", 14, TEXT_COLOR);
        activeOnly = new CheckBox(activity);
        activeOnly.setText("Aktywne lub wymagające uwagi");
        activeOnly.setMinimumHeight(dp(48));
        parent.addView(activeOnly);
        activeOnly.setOnCheckedChangeListener((button, checked) -> render());
        var reload = PoloqTrainingDialog.button(parent, "Odśwież stan", this::refresh);
        reload.setMinHeight(dp(48));
        sections = new LinearLayout(activity);
        sections.setOrientation(LinearLayout.VERTICAL);
        parent.addView(sections);
    }

    void setActive(boolean enabled) {
        if (visible == enabled) return;
        visible = enabled;
        handler.removeCallbacks(poll);
        if (enabled) {
            needsRefresh = true;
            poll.run();
        }
    }

    private void refresh() {
        if (reading || !visible || activity.isFinishing() || activity.isDestroyed()) return;
        reading = true;
        needsRefresh = false;
        lastRequestedPhase = PaperService.state().phase();
        PaperService.readActivity(activity, (report, failure) -> {
            reading = false;
            if (!visible || activity.isDestroyed()) return;
            JSONArray entries = report == null ? null : report.optJSONArray("rows");
            if (entries == null) {
                freshness.setText(loaded ? "Brak nowego odczytu. Pokazano ostatni dostępny stan."
                    : "Nie udało się odczytać bieżącej aktywności.");
                return;
            }
            ArrayList<Row> next = new ArrayList<>();
            for (int i = 0; i < entries.length() && i < 50; i++) {
                JSONObject entry = entries.optJSONObject(i);
                if (entry == null) continue;
                Row row = Row.parse(entry);
                if ("paper-spot-comparison".equals(row.id()) || "paper-scalp".equals(row.id())) continue;
                if (!row.id().isBlank() && !row.label().isBlank()) next.add(row);
            }
            long at = report.optLong("at", 0);
            long active = next.stream().filter(Row::active).count();
            freshness.setText("Aktywne moduły " + active + " z " + next.size()
                + (at > 0 ? " · odczyt o " + clock.format(new Date(at)) : ""));
            if (!loaded || !rows.equals(next)) {
                loaded = true;
                rows = next;
                render();
            }
        });
    }

    private void render() {
        if (!loaded) return;
        List<Row> ordered = new ArrayList<>();
        for (Group group : GROUPS) {
            ordered.addAll(rows.stream().filter(row -> group.id().equals(row.group()))
                .filter(row -> !activeOnly.isChecked() || row.active() || row.attention())
                .sorted((left, right) -> Integer.compare(rank(left), rank(right))).collect(Collectors.toList()));
        }
        List<String> ids = ordered.stream().map(Row::id).collect(Collectors.toList());
        if (ids.isEmpty() || !ids.equals(visibleIds)) {
            visibleIds = ids;
            cards.clear();
            sections.removeAllViews();
            if (ordered.isEmpty()) text(sections, activeOnly.isChecked()
                ? "Brak aktywnych modułów i błędów." : "Brak danych o modułach.", 15, TEXT_COLOR);
            for (Group group : GROUPS) {
                boolean heading = false;
                for (Row row : ordered) {
                    if (!group.id().equals(row.group())) continue;
                    if (!heading) {
                        var title = text(sections, group.label(), 19, TITLE_COLOR);
                        title.setPadding(0, dp(18), 0, dp(4));
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) title.setAccessibilityHeading(true);
                        heading = true;
                    }
                    cards.put(row.id(), addCard());
                }
            }
        }
        for (Row row : ordered) updateCard(cards.get(row.id()), row);
    }

    private static int rank(Row row) {
        if (row.attention()) return 0;
        return row.active() ? 1 : 2;
    }

    private Card addCard() {
        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(12), dp(10), dp(12), dp(10));
        card.setBackgroundColor(0xff1a252e);
        var parameters = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        parameters.bottomMargin = dp(6);
        sections.addView(card, parameters);
        return new Card(text(card, "", 17, TITLE_COLOR), text(card, "", 14, TEXT_COLOR),
            text(card, "", 14, TEXT_COLOR), text(card, "", 14, ERROR_COLOR), text(card, "", 12, TEXT_COLOR));
    }

    private void updateCard(Card card, Row row) {
        updateText(card.title(), row.label());
        updateText(card.state(), stateLabel(row.state(), row.active()));
        card.state().setTextColor(row.attention() ? ERROR_COLOR : row.active() ? ACTIVE_COLOR : TEXT_COLOR);
        updateText(card.detail(), row.message());
        updateText(card.error(), row.error().equals(row.message()) ? "" : row.error());
        updateText(card.time(), row.updatedAt() > 0 ? "Ostatnia aktualizacja " + dateTime.format(new Date(row.updatedAt())) : "");
    }

    private static void updateText(TextView view, String text) {
        view.setVisibility(text.isBlank() ? View.GONE : View.VISIBLE);
        if (!text.contentEquals(view.getText())) view.setText(text);
    }

    private static String stateLabel(String state, boolean active) {
        return switch (state) {
            case "running", "monitoring", "watching", "active" -> "Działa";
            case "starting" -> "Uruchamianie";
            case "stopping" -> "Zatrzymywanie";
            case "waiting" -> "Oczekiwanie";
            case "refreshing", "checking" -> "Trwa odczyt";
            case "protecting" -> "Ochrona pozycji";
            case "complete", "completed" -> "Zakończono";
            case "partial" -> "Część zadań zakończona";
            case "cancelled" -> "Anulowano";
            case "paused" -> "Wstrzymano";
            case "halted" -> "Zatrzymane przez limit";
            case "error", "failed" -> "Błąd";
            case "unavailable" -> "Niedostępny";
            case "idle", "stopped" -> "Zatrzymany";
            default -> active ? "Aktywny" : "Nieaktywny";
        };
    }

    private TextView text(LinearLayout parent, String copy, int size, int color) {
        TextView view = PoloqTrainingDialog.label(parent, copy);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }

    private int dp(int value) { return Math.round(value * activity.getResources().getDisplayMetrics().density); }
}
