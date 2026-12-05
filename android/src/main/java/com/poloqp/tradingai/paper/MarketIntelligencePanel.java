package com.poloqp.tradingai.paper;

import static com.poloqp.tradingai.paper.PoloqTrainingDialog.button;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.column;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.input;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.label;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.select;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.DateFormat;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.Locale;

/** Read-only news, macroeconomic events and measured market responses. */
final class MarketIntelligencePanel {
    private final Activity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final DateFormat date = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM);
    private final LinearLayout[] pages = new LinearLayout[6];
    private final TextView error, overview, news, calendar, reactions, study, sourceStatus;
    private final Button start, stop, refresh, save, studyButton;
    private final EditText symbols;
    private final Spinner studyDays, studyHorizon;
    private final LinearLayout sourceChoices;
    private final LinkedHashMap<String, CheckBox> checks = new LinkedHashMap<>();
    private JSONObject snapshot;
    private boolean active, reading, loadingSettings;
    private long busyUntil;
    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!active) return;
            var phase = PaperService.state().phase();
            if (snapshot == null || phase == PaperService.Phase.RUNNING || phase == PaperService.Phase.STARTING
                    || phase == PaperService.Phase.STOPPING || SystemClock.elapsedRealtime() < busyUntil
                    || snapshot.optBoolean("enabled") || snapshot.optBoolean("refreshing")) read();
            handler.postDelayed(this, 2200);
        }
    };

    MarketIntelligencePanel(Activity activity, LinearLayout parent) {
        this.activity = activity;
        error = label(parent, "");
        error.setTextColor(0xFFFFC984);
        for (int i = 0; i < pages.length; i++) {
            pages[i] = column(activity);
            pages[i].setPadding(0, 0, 0, 0);
            parent.addView(pages[i]);
        }

        heading(pages[0], "Poloq Market Intelligence");
        label(pages[0], "Analiza publicznych informacji i reakcji rynku. Nie składa zleceń, nie uruchamia Paper, Demo ani Live. "
            + "Zbieranie działa tylko podczas ręcznie rozpoczętej sesji; system Android może ją zatrzymać.");
        start = button(pages[0], "Uruchom obserwację", () -> setEnabled(true));
        stop = button(pages[0], "Zatrzymaj obserwację", () -> setEnabled(false));
        refresh = button(pages[0], "Pobierz informacje teraz", () -> command(null));
        start.setEnabled(false); stop.setEnabled(false); refresh.setEnabled(false);
        overview = label(pages[0], "Brak odczytu.");

        heading(pages[1], "Wiadomości i publikacje");
        label(pages[1], "Źródło oficjalne nie oznacza przewidywalnej reakcji ceny. Ważność jest oceną kategorii, nie rekomendacją kupna/sprzedaży.");
        news = label(pages[1], "Brak zapisanych wiadomości.");
        news.setTextIsSelectable(true);

        heading(pages[2], "Kalendarz gospodarczy");
        label(pages[2], "Daty prezentowane według strefy telefonu. Wydarzenie planowane nie oznacza potwierdzonej publikacji.");
        calendar = label(pages[2], "Brak zapisanych wydarzeń.");
        calendar.setTextIsSelectable(true);

        heading(pages[3], "Reakcje rynku po informacji");
        label(pages[3], "Zmiana ceny po zdarzeniu wskazuje współwystępowanie, a nie jego przyczynę. "
            + "Brak pomiaru oznacza brak wiarygodnej obserwacji. Opóźniony odczyt nie jest cofanym sygnałem handlowym.");
        reactions = label(pages[3], "Brak zapisanych reakcji.");

        heading(pages[4], "Badanie historycznych reakcji");
        label(pages[4], "Badanie opiera się na już zapisanych lokalnych obserwacjach. Wybór długiego okresu nie uzupełnia automatycznie braków archiwum. "
            + "Późniejsza walidacja statystyczna nie potwierdza rentowności i nie aktywuje strategii Live.");
        studyDays = select(pages[4], "Zakres (dni)", new String[]{"1", "3", "7", "30", "90", "180", "365"});
        studyDays.setSelection(3);
        studyHorizon = select(pages[4], "Czas po wydarzeniu (min)", new String[]{"1", "5", "15", "30", "60"});
        studyHorizon.setSelection(2);
        studyButton = button(pages[4], "Przelicz badanie", this::runStudy);
        study = label(pages[4], "Brak wykonanego badania.");

        heading(pages[5], "Źródła i ustawienia");
        label(pages[5], "Dostęp bez kluczy Bybit i bez klucza AI. Tylko publiczne, z góry określone adresy. "
            + "Źródła społecznościowe (X, Reddit, Telegram) pozostają niepodłączone.");
        symbols = input(pages[5], "Pary USDT (1–5, rozdzielone przecinkami)", "", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS);
        sourceChoices = column(activity);
        sourceChoices.setPadding(0, 0, 0, 0);
        pages[5].addView(sourceChoices);
        save = button(pages[5], "Zapisz źródła i pary", this::saveSettings);
        save.setEnabled(false);
        button(pages[5], "Wczytaj zapisane ustawienia", () -> { loadingSettings = true; applySettings(); read(); });
        sourceStatus = label(pages[5], "Brak odczytu stanu źródeł.");
        setSection(0);
    }

    void setSection(int section) {
        for (int i = 0; i < pages.length; i++) pages[i].setVisibility(i == section ? View.VISIBLE : View.GONE);
        if (active) read();
    }

    void setActive(boolean enabled) {
        if (active == enabled) return;
        active = enabled;
        handler.removeCallbacks(poll);
        if (active) { read(); poll.run(); }
    }

    private void read() {
        if (!active || reading || activity.isFinishing() || activity.isDestroyed()) return;
        reading = true;
        PaperService.readMarketIntelligence(activity, (result, failure) -> {
            reading = false;
            if (!active || activity.isDestroyed()) return;
            if (failure != null || result == null) {
                error.setText(failure == null ? "Brak odczytu Market Intelligence." : failure);
                return;
            }
            final boolean first = snapshot == null;
            snapshot = result;
            if (first || loadingSettings) applySettings();
            error.setText(result.optString("operationError", ""));
            render();
        });
    }

    private void setEnabled(boolean enabled) {
        try { command(new JSONObject().put("enabled", enabled)); }
        catch (JSONException impossible) { error.setText("Nieprawidłowa konfiguracja."); }
    }

    private void command(JSONObject options) {
        try {
            PaperService.marketIntelligenceCommand(activity, options);
            busyUntil = SystemClock.elapsedRealtime() + 12_000;
            // The service command is asynchronous; the next status refresh will
            // acknowledge it instead of pretending that the network succeeded.
            error.setText("Zlecono operację obserwatora. Oczekiwanie na odczyt…");
            handler.postDelayed(this::read, 350);
        } catch (RuntimeException failure) { error.setText("Android nie pozwolił uruchomić obserwacji w tle."); }
    }

    private void applySettings() {
        if (snapshot == null) return;
        JSONObject config = snapshot.optJSONObject("config");
        if (config == null) return;
        symbols.setText(join(config.optJSONArray("symbols")));
        JSONArray sources = snapshot.optJSONArray("sources");
        JSONObject enabled = config.optJSONObject("sources");
        checks.clear();
        sourceChoices.removeAllViews();
        for (int i = 0; sources != null && i < sources.length(); i++) {
            JSONObject source = sources.optJSONObject(i);
            if (source == null) continue;
            String id = source.optString("id");
            if (id.isEmpty()) continue;
            CheckBox check = new CheckBox(activity);
            check.setText(source.optString("label", id));
            check.setTextColor(0xFFE5EEEF);
            check.setMinHeight(Math.round(48 * activity.getResources().getDisplayMetrics().density));
            check.setChecked(enabled != null && enabled.optBoolean(id));
            sourceChoices.addView(check);
            checks.put(id, check);
        }
        loadingSettings = false;
        save.setEnabled(!checks.isEmpty());
    }

    private void saveSettings() {
        try {
            JSONArray pairs = new JSONArray();
            for (String pair : symbols.getText().toString().trim().toUpperCase(Locale.ROOT).split("[,;\\s]+")) {
                if (!pair.isEmpty()) pairs.put(pair);
            }
            if (pairs.length() < 1 || pairs.length() > 5) { error.setText("Wpisz od 1 do 5 par USDT."); return; }
            JSONObject sources = new JSONObject();
            for (var entry : checks.entrySet()) sources.put(entry.getKey(), entry.getValue().isChecked());
            command(new JSONObject().put("sources", sources).put("symbols", pairs));
        } catch (JSONException failure) { error.setText("Nieprawidłowa konfiguracja."); }
    }

    private void runStudy() {
        try {
            JSONObject options = new JSONObject()
                .put("days", Integer.parseInt(studyDays.getSelectedItem().toString()))
                .put("horizonMinutes", Integer.parseInt(studyHorizon.getSelectedItem().toString()));
            studyButton.setEnabled(false);
            study.setText("Przeliczanie zapisanych pomiarów…");
            PaperService.studyMarketIntelligence(activity, options, (result, failure) -> {
                if (activity.isDestroyed()) return;
                studyButton.setEnabled(true);
                if (failure != null || result == null) { study.setText(failure == null ? "Brak wyniku." : failure); return; }
                StringBuilder text = new StringBuilder("Okres: ").append(result.optInt("days")).append(" dni · horyzont ")
                    .append(result.optInt("horizonMinutes")).append(" min\nWydarzenia: ")
                    .append(result.optInt("totalEvents")).append(" · pomiary: ").append(result.optInt("totalMeasurements"));
                JSONArray groups = result.optJSONArray("groups");
                for (int i = 0; groups != null && i < Math.min(groups.length(), 60); i++) {
                    JSONObject group = groups.optJSONObject(i);
                    if (group == null) continue;
                    text.append("\n\n").append(group.optString("category")).append(" · ").append(group.optString("market"))
                        .append(" · ").append(group.optString("symbol")).append("\nPróby wcześniejsze/późniejsze: ")
                        .append(group.optInt("trainCount")).append(" / ").append(group.optInt("validationCount"))
                        .append("\nŚrednia wcześniejsza: ").append(pct(group, "trainMeanPct"))
                        .append(" · późniejsza: ").append(pct(group, "validationMeanPct"))
                        .append("\nZgodność kierunku późniejsza: ").append(pct(group, "validationDirectionAccuracyPct"))
                        .append(" · ").append(switch (group.optString("status")) {
                            case "validated" -> "zgodność w badaniu";
                            case "not-confirmed" -> "niepotwierdzony";
                            default -> "za mało danych";
                        });
                }
                if (groups == null || groups.length() == 0) text.append("\nBrak grup z pomiarami w wybranym okresie.");
                study.setText(text.append("\n\n").append(result.optString("disclaimer", "")).toString());
            });
        } catch (JSONException | RuntimeException failure) { studyButton.setEnabled(true); study.setText("Nieprawidłowy zakres badania."); }
    }

    private void render() {
        boolean enabled = snapshot.optBoolean("enabled"), refreshing = snapshot.optBoolean("refreshing");
        boolean available = !"unavailable".equals(snapshot.optString("status"));
        start.setEnabled(available && !enabled && !refreshing);
        stop.setEnabled(enabled || refreshing);
        refresh.setEnabled(available && !refreshing);
        JSONObject summary = snapshot.optJSONObject("summary");
        if (summary == null) summary = new JSONObject();
        StringBuilder status = new StringBuilder(enabled ? "Obserwacja aktywna" : "Obserwacja zatrzymana");
        if (refreshing) status.append(" · pobieranie źródeł");
        status.append("\nWydarzenia: ").append(summary.optInt("eventCount"))
            .append("\nWiadomości: ").append(summary.optInt("newsCount"))
            .append(" · planowane: ").append(summary.optInt("scheduledCount"))
            .append("\nPomiary: ").append(summary.optInt("measuredCount"))
            .append(" · oczekujące: ").append(summary.optInt("pendingCount"))
            .append(" · brakujące: ").append(summary.optInt("missingCount"));
        JSONObject marketData = snapshot.optJSONObject("marketData");
        if (marketData != null) {
            for (String market : new String[]{"spot", "futures"}) {
                JSONObject data = marketData.optJSONObject(market);
                if (data != null) status.append("\n").append(market.equals("spot") ? "Spot" : "Futures")
                    .append(": ").append(stateLabel(data.optString("status"))).append(" · ").append(time(data.optLong("lastAt")))
                    .append(" · gotowy przepływ: ").append(data.has("flowReady") ? data.optInt("flowReady") : "—")
                    .append(market.equals("futures") ? " · likwidacje: " + (data.has("liquidationReady") ? data.optInt("liquidationReady") : "—") : "");
            }
        }
        status.append("\n\n").append(snapshot.optString("disclaimer", ""));
        setText(overview, status.toString());

        StringBuilder newsRows = new StringBuilder(), calendarRows = new StringBuilder();
        JSONArray events = snapshot.optJSONArray("events");
        int newsCount = 0, calendarCount = 0;
        for (int i = 0; events != null && i < events.length(); i++) {
            JSONObject event = events.optJSONObject(i);
            if (event == null) continue;
            boolean scheduled = "scheduled".equals(event.optString("kind"));
            if (scheduled && calendarCount++ < 60) eventRow(calendarRows, event, true);
            if (!scheduled && newsCount++ < 60) eventRow(newsRows, event, false);
        }
        setText(news, newsRows.length() == 0 ? "Brak zapisanych wiadomości." : newsRows.toString());
        setText(calendar, calendarRows.length() == 0 ? "Brak zapisanych wydarzeń." : calendarRows.toString());

        StringBuilder reactionRows = new StringBuilder();
        JSONArray observed = snapshot.optJSONArray("reactions");
        for (int i = 0; observed != null && i < Math.min(observed.length(), 80); i++) {
            JSONObject reaction = observed.optJSONObject(i);
            if (reaction == null) continue;
            if (reactionRows.length() > 0) reactionRows.append("\n\n");
            reactionRows.append(reaction.optString("symbol")).append(" · ").append(reaction.optString("market"))
                .append("\nZdarzenie: ").append(reactionTitle(events, reaction.optString("eventId")))
                .append("\nPomiar bazowy: ").append(time(reaction.optLong("baselineAt")))
                .append(" · cena: ").append(num(reaction, "baseline"));
            appendMetrics(reactionRows, reaction.optJSONObject("baselineMetrics"));
            JSONArray returns = reaction.optJSONArray("returns");
            for (int j = 0; returns != null && j < returns.length(); j++) {
                JSONObject measure = returns.optJSONObject(j);
                if (measure == null) continue;
                reactionRows.append("\n").append(measure.optInt("minutes")).append(" min: ")
                    .append(pct(measure, "pct")).append(" · ").append(stateLabel(measure.optString("state")))
                    .append(" · ").append(time(measure.optLong("observedAt")));
                if ("measured".equals(measure.optString("state"))) appendMetrics(reactionRows, measure.optJSONObject("metrics"));
            }
        }
        setText(reactions, reactionRows.length() == 0 ? "Brak zapisanych reakcji." : reactionRows.toString());

        StringBuilder sourceRows = new StringBuilder();
        JSONArray sources = snapshot.optJSONArray("sources");
        for (int i = 0; sources != null && i < sources.length(); i++) {
            JSONObject source = sources.optJSONObject(i);
            if (source == null) continue;
            if (sourceRows.length() > 0) sourceRows.append("\n\n");
            sourceRows.append(source.optString("label")).append(": ").append(stateLabel(source.optString("status")))
                .append(source.optBoolean("official") ? " · źródło oficjalne" : " · indeks zewnętrzny")
                .append("\nOstatni sukces: ").append(time(source.optLong("lastSuccess")))
                .append("\nNastępne pobranie: ").append(time(source.optLong("nextPoll")))
                .append("\n").append(source.optString("detail", ""));
        }
        JSONArray unconnected = snapshot.optJSONArray("unconnectedSources");
        for (int i = 0; unconnected != null && i < unconnected.length(); i++) {
            JSONObject source = unconnected.optJSONObject(i);
            if (source != null) sourceRows.append("\n\n").append(source.optString("label"))
                .append(" · niepodłączone\n").append(source.optString("detail"));
        }
        setText(sourceStatus, sourceRows.length() == 0 ? "Brak odczytu stanu źródeł." : sourceRows.toString());
    }

    private void eventRow(StringBuilder rows, JSONObject event, boolean scheduled) {
        if (rows.length() > 0) rows.append("\n\n");
        rows.append(event.optString("title", "Bez tytułu")).append("\nŹródło: ").append(event.optString("source"))
            .append(" · ").append(event.optString("category"))
            .append(" · ").append(event.optString("importance").equals("high") ? "ważne" : "zwykłe")
            .append("\n").append(scheduled ? "Planowane: " : "Opublikowano: ")
            .append(time(event.optLong(scheduled ? "eventAt" : "publishedAt")))
            .append("\nOdebrano: ").append(time(event.optLong("receivedAt")))
            .append("\nPary: ").append(join(event.optJSONArray("assets")));
        if (event.optBoolean("cancelled")) rows.append("\nAnulowane lub zmieniona godzina wydarzenia.");
        String url = event.optString("url", "");
        if (url.startsWith("https://")) rows.append("\n").append(url);
    }

    private static String reactionTitle(JSONArray events, String id) {
        for (int i = 0; events != null && i < events.length(); i++) {
            JSONObject event = events.optJSONObject(i);
            if (event != null && id.equals(event.optString("id"))) return event.optString("title", id);
        }
        return id;
    }

    private static void appendMetrics(StringBuilder text, JSONObject metrics) {
        if (metrics == null) return;
        JSONObject flow = metrics.optJSONObject("flow");
        text.append("\nObrót 24h: ").append(num(metrics, "turnover")).append(" USDT");
        if (flow == null) text.append(" · brak próbki przepływu Poloq");
        else text.append("\nPrzepływ taker kupno/sprzedaż: ").append(num(flow, "buyUsdt")).append(" / ")
            .append(num(flow, "sellUsdt")).append(" USDT · delta: ").append(num(flow, "deltaUsdt"))
            .append(" USDT · liczba transakcji: ").append(flow.optInt("trades"));
        if (metrics.has("fundingRate") && !metrics.isNull("fundingRate"))
            text.append("\nFunding (stopa): ").append(num(metrics, "fundingRate"));
        if (metrics.has("openInterest") && !metrics.isNull("openInterest"))
            text.append(" · Open Interest: ").append(num(metrics, "openInterest"));
        JSONObject liquidations = metrics.optJSONObject("liquidations");
        if (liquidations != null) text.append("\nLikwidacje (").append(liquidations.optLong("windowMs") / 1000)
            .append(" s), Long/Short: ").append(liquidations.optInt("longCount")).append(" / ").append(liquidations.optInt("shortCount"))
            .append(" · wartość szacunkowa przy cenie bankructwa: ").append(num(liquidations, "longNotional"))
            .append(" / ").append(num(liquidations, "shortNotional")).append(" USDT");
    }

    private static String stateLabel(String value) {
        return switch (value) {
            case "ok", "measured", "ready" -> "odczytano";
            case "loading" -> "pobieranie";
            case "error" -> "błąd";
            case "disabled" -> "wyłączone";
            case "idle" -> "nie pobierano";
            case "pending" -> "oczekuje";
            case "missing" -> "brak próbki";
            case "stale" -> "nieaktualne";
            case "unavailable" -> "niedostępne";
            default -> value.isEmpty() ? "—" : value;
        };
    }

    private String time(long timestamp) { return timestamp <= 0 ? "—" : date.format(new Date(timestamp)); }
    private static String pct(JSONObject item, String field) {
        if (!item.has(field) || item.isNull(field)) return "—";
        double value = item.optDouble(field);
        return Double.isFinite(value) ? String.format(Locale.getDefault(), "%.3f%%", value) : "—";
    }
    private static String num(JSONObject item, String field) {
        if (item == null || !item.has(field) || item.isNull(field)) return "—";
        double value = item.optDouble(field);
        return Double.isFinite(value) ? String.format(Locale.getDefault(), "%.8g", value) : "—";
    }
    private static String join(JSONArray values) {
        if (values == null || values.length() == 0) return "";
        StringBuilder result = new StringBuilder();
        for (int i = 0; i < values.length(); i++) {
            if (i > 0) result.append(", ");
            result.append(values.optString(i));
        }
        return result.toString();
    }
    private static void heading(LinearLayout page, String title) {
        TextView view = label(page, title);
        view.setTextSize(22);
        view.setTextColor(0xFF90E2C2);
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) view.setAccessibilityHeading(true);
    }
    private static void setText(TextView view, String text) {
        if (!text.contentEquals(view.getText())) view.setText(text);
    }
}
