package com.poloqp.tradingai.paper;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Reflect running sessions on the launcher and pause their entry commands. */
final class HomeTradingControls {
    private static final long STOP_TIMEOUT_MS = 12_000;

    private record Row(String id, String label, boolean canStop, boolean scalping) {}
    private record Control(Button button, String title, String startLabel, Runnable open) {}

    private final Activity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Control[] controls;
    private final TextView feedback;
    private final Map<String, Long> pending = new HashMap<>();
    private List<Row> rows = Collections.emptyList();
    private PaperService.Phase lastPhase;
    private boolean visible;
    private boolean reading;
    private boolean confirmed;
    private boolean readFailed;

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!visible) return;
            var phase = PaperService.state().phase();
            if (!confirmed || phase != lastPhase || phase == PaperService.Phase.RUNNING
                    || phase == PaperService.Phase.STARTING || phase == PaperService.Phase.STOPPING
                    || !pending.isEmpty()) request();
            handler.postDelayed(this, pending.isEmpty() ? 2500 : 800);
        }
    };

    HomeTradingControls(Activity activity, TextView feedback, Button spot, Runnable openSpot, Button futures, Runnable openFutures,
                        Button scalp, Runnable openScalp) {
        this.activity = activity;
        this.feedback = feedback;
        controls = new Control[] {
            new Control(spot, "handel Spot", "Uruchom handel Spot", openSpot),
            new Control(futures, "handel Futures", "Uruchom handel Futures", openFutures),
            new Control(scalp, "scalping", "Uruchom scalping", openScalp)
        };
        for (int i = 0; i < controls.length; i++) {
            int index = i;
            controls[i].button().setOnClickListener(v -> activate(index));
        }
        render();
    }

    void setActive(boolean enabled) {
        if (visible == enabled) return;
        visible = enabled;
        handler.removeCallbacks(poll);
        if (enabled) {
            confirmed = false;
            readFailed = false;
            render();
            poll.run();
        }
    }

    private void request() {
        if (reading || !visible || activity.isDestroyed() || activity.isFinishing()) return;
        reading = true;
        lastPhase = PaperService.state().phase();
        PaperService.readActivity(activity, (report, error) -> {
            reading = false;
            if (!visible || activity.isDestroyed()) return;
            JSONArray entries = report == null ? null : report.optJSONArray("rows");
            confirmed = entries != null;
            readFailed = !confirmed;
            if (confirmed) {
                ArrayList<Row> updated = new ArrayList<>();
                for (int i = 0; i < entries.length() && i < 50; i++) {
                    JSONObject entry = entries.optJSONObject(i);
                    if (entry == null || !entry.has("canStop")) continue;
                    updated.add(new Row(entry.optString("id"), entry.optString("label"),
                        entry.optBoolean("canStop"), entry.optBoolean("scalping")));
                }
                rows = updated;
            }
            updatePending();
            render();
        });
    }

    private void updatePending() {
        var iterator = pending.entrySet().iterator();
        long now = SystemClock.elapsedRealtime();
        while (iterator.hasNext()) {
            var command = iterator.next();
            if (confirmed && rows.stream().anyMatch(row -> command.getKey().equals(row.id()) && !row.canStop())) {
                iterator.remove();
            } else if (now >= command.getValue()) {
                iterator.remove();
                message("Brak potwierdzenia wstrzymania. Sprawdź Podgląd działań.");
            }
        }
    }

    private void render() {
        feedback.setVisibility(readFailed ? View.VISIBLE : View.GONE);
        if (readFailed) feedback.setText("Odczyt stanu handlu nie powiódł się. Aplikacja ponawia odczyt.");
        for (int i = 0; i < controls.length; i++) {
            Control control = controls[i];
            List<Row> active = activeFor(i);
            boolean stopping = active.stream().anyMatch(row -> pending.containsKey(row.id()));
            control.button().setEnabled(confirmed && !stopping);
            if (stopping) {
                control.button().setText("Wstrzymywanie…");
            } else if (active.isEmpty()) {
                control.button().setText(control.startLabel());
            } else {
                control.button().setText("Zatrzymaj " + control.title()
                    + (active.size() == 1 ? " · " + environment(active.get(0)) : " · " + active.size() + " sesje"));
            }
        }
    }

    private static String environment(Row row) {
        if (row.id().startsWith("paper-")) return "Paper";
        if (row.id().startsWith("demo-")) return row.scalping() ? "Bybit Demo Scalping" : "Bybit Demo";
        return "Bybit Live";
    }

    private List<Row> activeFor(int index) {
        ArrayList<Row> result = new ArrayList<>();
        for (Row row : rows) {
            if (!row.canStop()) continue;
            if (index == 2 ? "paper-scalp".equals(row.id()) : marketFor(row.id()) == market(index)) result.add(row);
        }
        return result;
    }

    private static int market(int index) { return index == 0 ? PaperService.SPOT : PaperService.FUTURES; }

    private static int marketFor(String id) {
        return switch (id) {
            case "paper-spot", "demo-spot", "live-spot" -> PaperService.SPOT;
            case "paper-futures", "demo-futures", "live-futures" -> PaperService.FUTURES;
            default -> 0;
        };
    }

    private void activate(int index) {
        if (!confirmed) return;
        var active = activeFor(index);
        if (active.isEmpty()) {
            controls[index].open().run();
        } else if (active.size() == 1) {
            pause(active.get(0));
        } else {
            String[] labels = active.stream().map(row -> "Zatrzymaj " + row.label()).toArray(String[]::new);
            new AlertDialog.Builder(activity).setTitle("Wybierz sesję do wstrzymania")
                .setItems(labels, (dialog, selected) -> pause(active.get(selected)))
                .setNegativeButton(android.R.string.cancel, null).show();
        }
    }

    private void pause(Row selected) {
        String id = selected.id();
        if (!confirmed || pending.containsKey(id)
                || rows.stream().noneMatch(row -> row.canStop() && id.equals(row.id()))) return;
        try {
            if ("paper-scalp".equals(id)) {
                PaperService.configureScalp(activity, new JSONObject().put("enabled", false));
            } else if (id.startsWith("paper-")) {
                activity.startService(new Intent(activity, PaperService.class).setAction(PaperService.STOP)
                    .putExtra(PaperService.MARKET, marketFor(id)));
            } else {
                var venue = id.startsWith("demo-") ? LiveCredentialStore.Venue.DEMO : LiveCredentialStore.Venue.LIVE;
                PaperService.exchangeCommand(activity, venue, PaperService.LiveAction.STOP, marketFor(id), 0);
            }
        } catch (RuntimeException | JSONException failure) {
            message("Nie udało się przekazać polecenia wstrzymania.");
            return;
        }
        pending.put(id, SystemClock.elapsedRealtime() + STOP_TIMEOUT_MS);
        render();
        handler.removeCallbacks(poll);
        handler.postDelayed(poll, 800);
    }

    private void message(String text) {
        Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
    }
}
