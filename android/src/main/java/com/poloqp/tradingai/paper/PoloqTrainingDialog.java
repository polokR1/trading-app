package com.poloqp.tradingai.paper;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Locale;

final class PoloqTrainingDialog {
    static final String[] MARKETS = {"Spot", "Futures USDT"};
    private static final String[] PERIODS = {"1", "3", "7", "30"};
    private static final String[] HORIZONS = {"1", "3", "5", "15", "30", "60"};
    private static final String[] DAYS = {"Niedziela", "Poniedziałek", "Wtorek", "Środa", "Czwartek", "Piątek", "Sobota"};
    private final Activity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AlertDialog dialog;
    private boolean active;
    private final Spinner market, days, horizon, view, day;
    private final EditText symbol, end, cost;
    private final TextView status;
    private final Button start, cancel;
    private boolean reading;
    private boolean pending;
    private int emptyReads;
    private int reportedMarket = -1;
    private String reportedPair = "";
    private JSONObject lastReport;

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!visible()) return;
            if (pending || lastReport == null || "running".equals(lastReport.optString("state"))
                    || reportedMarket != market.getSelectedItemPosition() || !pair().equals(reportedPair)
                    || PaperService.state().phase() != PaperService.Phase.IDLE) refresh();
            else if (lastReport != null) render(lastReport, reportedPair);
            handler.postDelayed(this, 1600);
        }
    };

    PoloqTrainingDialog(Activity activity) { this(activity, null); }

    PoloqTrainingDialog(Activity activity, LinearLayout parent) {
        this.activity = activity;
        LinearLayout form = column(activity);
        market = select(form, "Rynek", MARKETS);
        symbol = input(form, "Do 5 par USDT oddzielonych przecinkami", "BTCUSDT", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS);
        label(form, "Wiele par jest trenowanych kolejno. Raport poniżej podsumowuje pierwszą wpisaną parę; pozostałe znajdziesz w bibliotece modeli.");
        days = select(form, "Pełne dni UTC", PERIODS);
        days.setSelection(2);
        horizon = select(form, "Horyzont w minutach", HORIZONS);
        horizon.setSelection(3);
        label(form, "Horyzont 1/3/5 min: raport badawczy scalpingu, bez aktywacji handlu. Horyzont 15/30/60 min: standardowa Poloq strategy.");
        end = input(form, "Ostatni dzień UTC (RRRR-MM-DD)", LocalDate.now(ZoneOffset.UTC).minusDays(1).toString(), InputType.TYPE_CLASS_DATETIME | InputType.TYPE_DATETIME_VARIATION_DATE);
        cost = input(form, "Łączny koszt (%)", "0.20", InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL);
        start = button(form, "Trenuj na historii Bybit", this::start);
        cancel = button(form, "Przerwij trening", this::cancel);
        start.setEnabled(false);
        cancel.setEnabled(false);
        view = select(form, "Wyniki UTC", new String[]{"Godziny", "Dzień tygodnia i godzina", "Bloki sześciogodzinne"});
        day = select(form, "Dzień tygodnia", DAYS);
        day.setEnabled(false);
        status = label(form, "Odczytywanie modeli…");
        if (parent == null) {
            dialog = new AlertDialog.Builder(activity).setTitle(R.string.poloq_training).setView(scroll(form))
                .setPositiveButton("Zamknij", null).create();
            dialog.setOnDismissListener(ignored -> setActive(false));
            dialog.show();
            setActive(true);
        } else {
            dialog = null;
            form.setPadding(0, 0, 0, 0);
            parent.addView(form);
        }
    }

    private boolean visible() { return active && (dialog == null || dialog.isShowing()); }
    void setActive(boolean enabled) {
        if (active == enabled) return;
        active = enabled;
        handler.removeCallbacks(poll);
        if (enabled) { refresh(); poll.run(); }
    }

    void dismiss() { setActive(false); if (dialog != null) dialog.dismiss(); }

    private void cancel() {
        PaperService.cancelTraining(activity, (report, error) -> {
            if (error != null) status.setText(error);
            else refresh();
        });
    }

    private void start() {
        try {
            var pairs = pairs();
            if (pairs.isEmpty()) throw new IllegalArgumentException();
            LocalDate date = LocalDate.parse(end.getText().toString().trim());
            double fee = Double.parseDouble(cost.getText().toString().replace(',', '.'));
            if (!date.isBefore(LocalDate.now(ZoneOffset.UTC))
                    || !Double.isFinite(fee) || fee < 0.05 || fee > 3) throw new IllegalArgumentException();
            var options = new JSONObject().put("market", market.getSelectedItemPosition() == 0 ? "spot" : "futures")
                .put("days", Integer.parseInt(days.getSelectedItem().toString()))
                .put("endDate", date.toString()).put("horizonMinutes", Integer.parseInt(horizon.getSelectedItem().toString()))
                .put("costPct", fee);
            if (pairs.size() == 1) options.put("symbol", pairs.iterator().next());
            else options.put("symbols", new JSONArray(pairs));
            PaperService.startTraining(activity, options);
            pending = true;
            emptyReads = 0;
            start.setEnabled(false);
            status.setText("Uruchamianie treningu…");
        } catch (RuntimeException | JSONException error) {
            status.setText("Sprawdź do 5 unikalnych par USDT, datę zakończonego dnia UTC i koszt od 0,05% do 3%.");
        }
    }

    private void refresh() {
        if (reading) return;
        reading = true;
        int selectedMarket = market.getSelectedItemPosition();
        String selectedPair = pair();
        PaperService.readTraining(activity, marketId(selectedMarket), selectedPair, (report, error) -> {
            reading = false;
            if (!visible() || selectedMarket != market.getSelectedItemPosition() || !selectedPair.equals(pair())) return;
            if (error != null) { pending = false; start.setEnabled(true); status.setText(error); }
            else {
                reportedMarket = selectedMarket;
                reportedPair = selectedPair;
                lastReport = report;
                render(report, selectedPair);
            }
        });
    }

    private LinkedHashSet<String> pairs() {
        var result = new LinkedHashSet<String>();
        for (String token : symbol.getText().toString().split("[,;\\s]+")) {
            String value = token.trim().toUpperCase(Locale.ROOT);
            if (value.isEmpty()) continue;
            if (!value.matches("[A-Z0-9]{1,32}USDT") || !result.add(value) || result.size() > 5) return new LinkedHashSet<>();
        }
        return result;
    }

    private String pair() {
        var pairs = pairs();
        return pairs.isEmpty() ? "" : pairs.iterator().next();
    }

    private void render(JSONObject report, String pair) {
        String state = report.optString("state");
        if (!"idle".equals(state) || ++emptyReads > 4) pending = false;
        boolean working = "running".equals(state);
        start.setEnabled(!pending && !working && !"unavailable".equals(state));
        cancel.setEnabled(working);
        int mode = view.getSelectedItemPosition();
        day.setEnabled(mode == 1);
        StringBuilder text = new StringBuilder(pending ? "Uruchamianie treningu…" : report.optString("message"));
        JSONObject progress = report.optJSONObject("progress");
        if (working && progress != null) text.append("\nDni: ").append(progress.optInt("finished"))
            .append('/').append(progress.optInt("total")).append(" · transakcje: ").append(progress.optLong("rows"));
        JSONObject queue = report.optJSONObject("queue");
        if (queue != null) {
            text.append("\nKolejka ").append(queue.optInt("completed")).append('/').append(queue.optInt("total"));
            if (!queue.isNull("current")) text.append(" · ").append(queue.optString("current"));
            JSONArray failures = queue.optJSONArray("failures");
            if (failures != null) for (int i = 0; i < failures.length(); i++) {
                JSONObject item = failures.optJSONObject(i);
                if (item != null) text.append("\n").append(item.optString("symbol")).append(" — ").append(item.optString("message"));
            }
        }
        JSONArray models = report.optJSONArray("models");
        int period = Integer.parseInt(days.getSelectedItem().toString());
        int movement = Integer.parseInt(horizon.getSelectedItem().toString());
        JSONObject selected = null;
        if (models != null) for (int i = 0; i < models.length(); i++) {
            JSONObject item = models.optJSONObject(i);
            if (item != null && item.optString("symbol").equals(pair) && item.optInt("days") == period
                    && item.optInt("horizonMinutes") == movement) { selected = item; break; }
        }
        if (selected == null) {
            text.append("\n\nBrak zapisanego profilu dla wybranej pary, okresu i horyzontu.");
        } else {
            text.append("\n\n").append(pair).append(" · do ").append(selected.optString("endDate")).append(" UTC")
                .append("\nTransakcje: ").append(selected.optLong("historicalTrades"))
                .append(" · uczenie: ").append(selected.optInt("trainSamples"))
                .append(" · test: ").append(selected.optInt("testSamples"))
                .append("\nWynik testu po kosztach: ").append(percent(selected.optDouble("testNetPct")))
                .append(" · potwierdzone grupy: ").append(selected.optInt("validatedGroups"));
            JSONArray rows = selected.optJSONArray(mode == 0 ? "byHour" : mode == 1 ? "byWeekHour" : "byTime");
            if (rows != null) for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row == null) continue;
                String kind = row.optString("kind");
                if (mode == 1 && !kind.equals("day-" + day.getSelectedItemPosition())) continue;
                String dayLabel = mode == 1 ? day.getSelectedItem().toString() : "weekday".equals(kind) ? "Pon.–pt." : "Weekend";
                text.append(String.format(Locale.getDefault(), "%n%n%s · %02d:00 · %s · %s", dayLabel, row.optInt("hour"),
                    "long".equals(row.optString("side")) ? "Kupujący" : "Sprzedający",
                    "high".equals(row.optString("strength")) ? "duża agresja" : "umiarkowana agresja"));
                text.append("\nRuch ceny: ").append(percent(row.optDouble("priceChangePct")))
                    .append(" · wzrosty: ").append(percent(row.optDouble("priceUpRate") * 100))
                    .append(" · próby: ").append(row.optInt("movementSamples", row.optInt("testSamples")))
                    .append("\nPóźniejszy test po kosztach: ").append(percent(row.optDouble("testNetPct")));
            }
        }
        String result = text.toString();
        if (!result.contentEquals(status.getText())) status.setText(result);
    }

    static void showStrategies(Activity activity) {
        new AlertDialog.Builder(activity).setTitle(R.string.poloq_strategy).setItems(MARKETS,
            (dialog, selectedMarket) -> loadStrategies(activity, marketId(selectedMarket), MARKETS[selectedMarket])).show();
    }

    private static void loadStrategies(Activity activity, int market, String title) {
        PaperService.readStrategy(activity, market, (report, error) -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            if (error != null) { Toast.makeText(activity, error, Toast.LENGTH_LONG).show(); return; }
            JSONArray choices = report.optJSONArray("available"), selected = report.optJSONArray("selection");
            if (choices == null || selected == null) return;
            var active = new HashSet<String>();
            for (int i = 0; i < selected.length(); i++) active.add(selected.optString(i));
            String[] ids = new String[choices.length()], labels = new String[choices.length()];
            boolean[] checked = new boolean[choices.length()];
            for (int i = 0; i < ids.length; i++) {
                JSONObject choice = choices.optJSONObject(i);
                if (choice == null) return;
                ids[i] = choice.optString("id");
                labels[i] = choice.optString("label");
                checked[i] = active.contains(ids[i]);
            }
            String warning = "";
            if (report.optBoolean("learningError")) {
                warning = "Nie można zapisywać historii strategii. Sprawdź lokalną pamięć aplikacji i uruchom ją ponownie.";
            }
            if (report.optBoolean("poloqStorageError")) {
                warning += (warning.isEmpty() ? "" : "\n") + "Poloq strategy: błąd lokalnej bazy obserwacji. Wejścia tej strategii są wstrzymane.";
            }
            String heading = "Strategie Paper · " + title;
            var builder = new AlertDialog.Builder(activity);
            if (warning.isEmpty()) builder.setTitle(heading);
            else {
                var header = column(activity);
                var headingView = label(header, heading);
                headingView.setTextSize(20);
                var warningView = label(header, warning);
                warningView.setTextColor(activity.getColor(android.R.color.holo_orange_light));
                builder.setCustomTitle(header);
            }
            var dialog = builder.setMultiChoiceItems(labels, checked, (ignored, index, enabled) -> checked[index] = enabled)
                .setNegativeButton("Wróć", null).setPositiveButton("Zapisz", null).show();
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(clicked -> {
                var selection = new JSONArray();
                for (int i = 0; i < ids.length; i++) if (checked[i]) selection.put(ids[i]);
                clicked.setEnabled(false);
                PaperService.saveStrategy(activity, market, selection, (saved, failure) -> {
                    if (!dialog.isShowing()) return;
                    if (failure == null) dialog.dismiss();
                    else { clicked.setEnabled(true); Toast.makeText(activity, failure, Toast.LENGTH_LONG).show(); }
                });
            });
        });
    }

    static int marketId(int index) { return index == 0 ? PaperService.SPOT : PaperService.FUTURES; }

    static String percent(double number) {
        return Double.isFinite(number) ? String.format(Locale.getDefault(), "%.2f%%", number) : "—";
    }

    static LinearLayout column(Activity activity) {
        var result = new LinearLayout(activity);
        result.setOrientation(LinearLayout.VERTICAL);
        int inset = Math.round(20 * activity.getResources().getDisplayMetrics().density);
        result.setPadding(inset, inset / 2, inset, inset / 2);
        return result;
    }

    static ScrollView scroll(LinearLayout contents) {
        var result = new ScrollView(contents.getContext());
        result.addView(contents);
        return result;
    }

    static TextView label(LinearLayout form, String text) {
        var result = new TextView(form.getContext());
        result.setText(text);
        form.addView(result);
        return result;
    }

    static EditText input(LinearLayout form, String name, String initial, int type) {
        var result = new EditText(form.getContext());
        result.setId(View.generateViewId());
        label(form, name).setLabelFor(result.getId());
        result.setSingleLine(true);
        result.setInputType(type);
        result.setText(initial);
        form.addView(result);
        return result;
    }

    static Spinner select(LinearLayout form, String name, String[] choices) {
        var result = new Spinner(form.getContext());
        result.setId(View.generateViewId());
        label(form, name).setLabelFor(result.getId());
        var adapter = new ArrayAdapter<>(form.getContext(), android.R.layout.simple_spinner_item, choices);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        result.setAdapter(adapter);
        form.addView(result);
        return result;
    }

    static Button button(LinearLayout form, String text, Runnable click) {
        var result = new Button(form.getContext());
        result.setAllCaps(false);
        result.setText(text);
        result.setOnClickListener(ignored -> click.run());
        form.addView(result);
        return result;
    }
}
