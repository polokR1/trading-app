package com.poloqp.tradingai.paper;

import static com.poloqp.tradingai.paper.PoloqTrainingDialog.button;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.column;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.input;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.label;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.select;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.view.View;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.Locale;

/** Native research screens with a separate Bybit Demo session panel. */
final class ResearchCenter {
    static final int DECISIONS_SECTION = 2;
    static final int SCALPING_SECTION = 4;
    static final int CALCULATOR_SECTION = 5;
    private static final String[] MARKETS = PoloqTrainingDialog.MARKETS;
    private static final int TEXT = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS;
    private static final int NUMBER = InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL;
    private final Activity activity;
    private final LinearLayout[] pages = new LinearLayout[6];
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final TextView error, monitorStatus, modelStatus, decisionStatus, scalpStatus, riskStatus;
    private final Spinner monitorMarket, modelMarket, modelMode, pinnedModel, decisionMarket, decisionFilter, decisionPeriod, decisionEnvironment;
    private final Spinner scalpMarket, riskSide;
    private final EditText fixedPairs, scalpLimit, scalpLeverage, scalpNotional, scalpFee, scalpSlippage;
    private final EditText riskNotional, riskLeverage, riskEntry, riskStop, riskTake, riskFee, riskSlippage, riskMaintenance, riskFunding, riskSymbol;
    private final Button scalpStart, scalpStop, monitorSave, monitorStart, monitorStop, modelSave, riskCalculate, riskLookup;
    private final TextView riskSpecStatus;
    private JSONObject riskSpec;
    private final DateFormat date = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM);
    private JSONObject snapshot;
    private LiveDialog demoDialog;
    private boolean active, reading, scalpLoaded, refreshAfterRead;
    private int currentSection, loadedMarket = -1;
    private long scalpBusyUntil;
    private String modelCatalog = "";
    private final ArrayList<String> modelIds = new ArrayList<>();
    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!active) return;
            var phase = PaperService.state().phase();
            if (currentSection != 5 && (snapshot == null || phase == PaperService.Phase.RUNNING
                    || phase == PaperService.Phase.STARTING || phase == PaperService.Phase.STOPPING
                    || SystemClock.elapsedRealtime() < scalpBusyUntil)) refresh();
            handler.postDelayed(this, 2200);
        }
    };

    ResearchCenter(Activity activity, LinearLayout parent) {
        this.activity = activity;
        error = label(parent, "");
        error.setTextColor(0xFFFFC984);
        button(parent, "Odśwież dane centrum", this::refresh);
        for (int i = 0; i < pages.length; i++) {
            if (i == 3) continue; // Training is an independent native screen.
            pages[i] = column(activity);
            pages[i].setPadding(0, 0, 0, 0);
            parent.addView(pages[i]);
        }

        LinearLayout monitor = pages[0];
        heading(monitor, "Stały i dynamiczny monitoring");
        label(monitor, "Lista stała: do 5 par na rynek. Do trzech dodatkowych kandydatów wybiera skaner. "
            + "Dane napływają podczas pracy odpowiednich automatów lub obserwatora Paper; samo otwarcie strony nie rozpoczyna handlu.");
        monitorMarket = select(monitor, "Rynek", MARKETS);
        fixedPairs = input(monitor, "Pary USDT oddzielone przecinkami", "", TEXT);
        monitorSave = button(monitor, "Zapisz stałą listę par", this::saveMonitor);
        monitorStart = button(monitor, "Włącz sam monitoring", () -> configureMonitor(true));
        monitorStop = button(monitor, "Wstrzymaj monitoring", () -> configureMonitor(false));
        monitorStart.setEnabled(false);
        monitorStop.setEnabled(false);
        button(monitor, "Wczytaj zapisane pary", () -> { loadedMarket = -1; render(); refresh(); });
        monitorStatus = label(monitor, "Brak odczytu.");
        listen(monitorMarket, () -> { loadedMarket = -1; render(); });

        LinearLayout models = pages[1];
        heading(models, "Biblioteka modeli Poloq");
        label(models, "Model zapisany nie oznacza modelu użytego do decyzji. Przypięcie dotyczy Paper; "
            + "Live zachowuje automatyczne kryteria i ręczną zgodę. Nie pomijamy testów modelu.");
        modelMarket = select(models, "Rynek", MARKETS);
        modelMode = select(models, "Wybór źródła Paper", new String[]{"Automatyczny", "Przypięty model", "Obserwacje na żywo"});
        pinnedModel = select(models, "Model do przypięcia", new String[]{"Brak modelu"});
        modelSave = button(models, "Zapisz wybór modelu Paper", this::saveModel);
        label(models, "Przenieś zapisany model pomiędzy Windows i Androidem w pliku Poloq JSON. Import nie uruchomi handlu. Modele importowane wymagają lokalnego treningu dla Live.");
        button(models, "Eksportuj wytrenowany model", this::chooseExport);
        button(models, "Importuj wytrenowany model", () -> {
            if (activity instanceof MainActivity main) main.importTrainedModel();
        });
        button(models, "Trenuj nowy model", () -> {
            if (activity instanceof MainActivity main) main.showTraining();
        });
        modelStatus = label(models, "Brak odczytu.");
        listen(modelMarket, () -> { modelCatalog = ""; render(); });

        LinearLayout decisions = pages[2];
        heading(decisions, "Decyzje, sygnały i odrzucenia");
        label(decisions, "Ocena sygnału to nie zlecenie. Kontrola ryzyka i potwierdzenie giełdowe są oddzielne.");
        decisionMarket = select(decisions, "Rynek", new String[]{"Oba", "Spot", "Futures"});
        decisionFilter = select(decisions, "Widok", new String[]{"Wszystkie", "Odrzucone", "Dopuszczone"});
        decisionEnvironment = select(decisions, "Tryb", new String[]{"Wszystkie", "Paper", "Demo", "Live"});
        decisionPeriod = select(decisions, "Okres statystyk", new String[]{"Wszystkie zachowane", "Godzina", "Doba", "Tydzień", "30 dni"});
        decisionStatus = label(decisions, "Brak odczytu.");
        listen(decisionMarket, this::render);
        listen(decisionFilter, this::render);
        listen(decisionEnvironment, this::render);
        listen(decisionPeriod, this::render);

        LinearLayout scalp = pages[4];
        heading(scalp, "Poloq Scalping · eksperymentalny Paper");
        label(scalp, "Symulacja obserwuje faktyczny przepływ publicznych transakcji i publiczny arkusz zleceń. Nie używa "
            + "historycznego modelu scalpingu; nie wysyła zleceń do Bybit. Wyniki uwzględniają szacowane koszty.");
        scalpMarket = select(scalp, "Rynek", MARKETS);
        scalpLimit = input(scalp, "Limit pozycji (1–240 min)", "240", NUMBER);
        scalpLeverage = input(scalp, "Dźwignia Futures (1–10×). Depozyt = nominał / dźwignia.", "1", NUMBER);
        scalpNotional = input(scalp, "Wirtualna wartość pozycji (USDT)", "100", NUMBER);
        scalpFee = input(scalp, "Szacowana prowizja jednej strony (b.p.)", "5.5", NUMBER);
        scalpSlippage = input(scalp, "Szacowany poślizg jednej strony (b.p.)", "2", NUMBER);
        scalpStart = button(scalp, "Uruchom Scalping Paper", () -> configureScalp(true));
        scalpStop = button(scalp, "Wstrzymaj Scalping Paper", () -> configureScalp(false));
        scalpStart.setEnabled(false);
        scalpStop.setEnabled(false);
        scalpStatus = label(scalp, "Brak odczytu.");

        LinearLayout risk = pages[5];
        heading(risk, "Kalkulator Futures · szacunek");
        label(risk, "Kalkulator nie zmienia dźwigni Live ani nie składa zlecenia. Depozyt utrzymania, prowizje "
            + "i funding są założeniami; rzeczywista likwidacja zależy od mark price, trybu rachunku i zasad giełdy.");
        riskSide = select(risk, "Kierunek", new String[]{"Long", "Short"});
        riskSymbol = input(risk, "Instrument USDT", "BTCUSDT", TEXT);
        riskNotional = input(risk, "Wartość pozycji (USDT)", "100", NUMBER);
        riskLookup = button(risk, "Pobierz limity instrumentu Bybit", this::lookupRiskSpec);
        riskSpecStatus = label(risk, "Nie sprawdzono parametrów giełdy. Możesz posłużyć się założeniami.");
        riskLeverage = input(risk, "Dźwignia (×)", "1", NUMBER);
        riskEntry = input(risk, "Cena wejścia", "100", NUMBER);
        riskStop = input(risk, "Cena Stop Loss", "99", NUMBER);
        riskTake = input(risk, "Cena Take Profit", "102", NUMBER);
        riskFee = input(risk, "Prowizja jednej strony (b.p.)", "5.5", NUMBER);
        riskSlippage = input(risk, "Poślizg jednej strony (b.p.)", "2", NUMBER);
        riskMaintenance = input(risk, "Depozyt utrzymania (%) · założenie", "0.5", NUMBER);
        riskFunding = input(risk, "Szacowany koszt funding (%)", "0", NUMBER | InputType.TYPE_NUMBER_FLAG_SIGNED);
        riskCalculate = button(risk, "Oblicz szacowane ryzyko", this::calculate);
        riskStatus = label(risk, "Wprowadź parametry i oblicz.");
        setSection(0);
    }

    void setSection(int section) {
        currentSection = section;
        for (int i = 0; i < pages.length; i++) {
            if (pages[i] != null) pages[i].setVisibility(section == i ? View.VISIBLE : View.GONE);
        }
        if (snapshot != null) render();
    }

    void setActive(boolean enabled) {
        if (active == enabled) return;
        active = enabled;
        handler.removeCallbacks(poll);
        if (enabled) { refresh(); poll.run(); }
    }

    void setDemoActive(boolean enabled) {
        if (demoDialog != null) demoDialog.setActive(enabled);
    }

    void dismiss() {
        setActive(false);
        if (demoDialog != null) demoDialog.dismiss();
    }

    void openDemo(int market) {
        if (demoDialog != null) demoDialog.dismiss();
        demoDialog = new LiveDialog(activity, null, LiveCredentialStore.Venue.DEMO);
        demoDialog.selectMarket(market);
    }

    void selectScalpMarket(int market) {
        JSONObject scalp = snapshot == null ? null : snapshot.optJSONObject("scalp");
        if (scalp != null && scalp.optBoolean("active")) {
            error.setText("Scalping Paper już pracuje. Wstrzymaj go przed zmianą rynku.");
            return;
        }
        scalpLoaded = true;
        scalpMarket.setSelection(market == PaperService.FUTURES ? 1 : 0);
    }

    void refreshModelsAfterTransfer() {
        modelCatalog = "";
        if (reading) refreshAfterRead = true;
        else refresh();
    }

    private void chooseExport() {
        if (!(activity instanceof MainActivity main)) return;
        JSONArray models = snapshot == null ? null : snapshot.optJSONArray("models");
        ArrayList<String> ids = new ArrayList<>(), titles = new ArrayList<>();
        rows(models, 100, item -> {
            String id = item.optString("id");
            if (!id.matches("[a-f0-9]{32}")) return;
            ids.add(id);
            titles.add(item.optString("market") + " · " + item.optString("symbol") + " · "
                + item.optInt("days") + " d · " + item.optInt("horizonMinutes") + " min · " + item.optString("endDate"));
        });
        if (ids.isEmpty()) {
            error.setText("Nie ma jeszcze zapisanego modelu do eksportu. Zakończ trening lub import."); return;
        }
        new AlertDialog.Builder(activity).setTitle("Wybierz model do eksportu")
            .setItems(titles.toArray(new String[0]), (dialog, index) -> main.exportTrainedModel(ids.get(index)))
            .setNegativeButton(android.R.string.cancel, null).show();
    }

    private void refresh() {
        if (reading || !active || activity.isFinishing() || activity.isDestroyed()) return;
        reading = true;
        PaperService.readInsights(activity, (report, failure) -> {
            reading = false;
            if (!active || activity.isDestroyed()) { refreshAfterRead = false; return; }
            if (refreshAfterRead) {
                refreshAfterRead = false;
                refresh(); // Discard a snapshot requested before the model import completed.
                return;
            }
            if (failure != null || report == null) {
                error.setText(failure == null ? "Nie udało się odczytać centrum." : failure);
                return;
            }
            snapshot = report;
            error.setText("");
            render();
        });
    }

    private void render() {
        if (snapshot == null || modelStatus == null || riskStatus == null) return;
        switch (currentSection) {
            case 0 -> renderMonitoring();
            case 1 -> renderModels();
            case 2 -> renderDecisions();
            case 4 -> renderScalp();
            default -> { }
        }
    }

    private void renderMonitoring() {
        JSONObject config = monitorConfig(monitorMarket);
        if (config == null) { setText(monitorStatus, "Brak danych rynku."); return; }
        if (loadedMarket != monitorMarket.getSelectedItemPosition()) {
            JSONArray saved = config.optJSONArray("fixed");
            fixedPairs.setText(saved == null || saved.length() == 0 ? "" : join(saved));
            loadedMarket = monitorMarket.getSelectedItemPosition();
        }
        StringBuilder text = new StringBuilder("Stałe: ").append(join(config.optJSONArray("fixed")))
            .append("\nRotujące: ").append(join(config.optJSONArray("rotating")))
            .append("\nSubskrypcje: ").append(join(config.optJSONArray("watching")))
            .append("\nPozycje: ").append(join(config.optJSONArray("positions")));
        JSONObject session = snapshot.optJSONObject("scalp");
        boolean observing = session != null && session.optBoolean("observationOnly");
        boolean busy = SystemClock.elapsedRealtime() < scalpBusyUntil;
        monitorStart.setEnabled(session != null && !session.optBoolean("active") && !busy);
        monitorStop.setEnabled(observing && !busy);
        if (observing) text.append("\nSam monitoring: ").append(session.optJSONObject("settings").optString("market"));
        JSONArray items = config.optJSONArray("items");
        rows(items, 20, item -> {
            text.append("\n\n").append(item.optString("symbol")).append(" · ").append(item.optString("kind"))
                .append(item.optBoolean("ready") ? " · gotowe" : " · oczekiwanie")
                .append("\nTransakcje: ").append(item.optInt("trades"))
                .append(" · Kupno: ").append(num(item, "buyUsdt")).append(" USDT")
                .append(" · Sprzedaż: ").append(num(item, "sellUsdt")).append(" USDT")
                .append("\nDelta: ").append(num(item, "deltaUsdt")).append(" USDT")
                .append(" · Agresja: ").append(percentRatio(item, "imbalance"))
                .append("\nWiek danych: ").append(num(item, "ageMs")).append(" ms · rozgrzewka: ")
                .append(num(item, "warmupMs")).append(" ms")
                .append("\n").append(item.optString("reason"));
        });
        setText(monitorStatus, text.toString());
    }

    private void configureMonitor(boolean enabled) {
        try {
            JSONObject options = new JSONObject().put("enabled", enabled);
            if (enabled) options.put("market", market(monitorMarket)).put("observationOnly", true);
            PaperService.configureScalp(activity, options);
            scalpBusyUntil = SystemClock.elapsedRealtime() + 2500;
            render();
        } catch (RuntimeException | JSONException ex) {
            error.setText("Nie udało się zmienić stanu monitorowania.");
        }
    }

    private void saveMonitor() {
        try {
            LinkedHashSet<String> unique = new LinkedHashSet<>();
            String values = fixedPairs.getText().toString();
            for (String raw : values.split("[,;\\s]+")) {
                String pair = raw.trim().toUpperCase(Locale.ROOT);
                if (pair.isEmpty()) continue;
                if (!pair.matches("[A-Z0-9]{1,32}USDT") || !unique.add(pair)) throw new IllegalArgumentException();
            }
            if (unique.size() > 5) throw new IllegalArgumentException();
            JSONObject patch = new JSONObject().put("market", market(monitorMarket)).put("fixed", new JSONArray(unique));
            monitorSave.setEnabled(false);
            configure(patch, monitorSave, () -> { loadedMarket = -1; });
        } catch (JSONException | IllegalArgumentException failure) {
            error.setText("Wpisz od 0 do 5 różnych symboli USDT, np. BTCUSDT, ETHUSDT.");
        }
    }

    private void renderModels() {
        String selectedMarket = market(modelMarket);
        JSONObject config = monitorConfig(modelMarket);
        JSONArray models = snapshot.optJSONArray("models");
        StringBuilder text = new StringBuilder("Zapisany wybór Paper: ")
            .append(config == null ? "—" : config.optString("mode"))
            .append("\nPrzypięcie: ").append(config == null ? "—" : config.optString("modelId", "—"));
        ArrayList<String> identifiers = new ArrayList<>(), options = new ArrayList<>();
        rows(models, 100, item -> {
            if (!selectedMarket.equals(item.optString("market"))) return;
            String id = item.optString("id");
            if (!id.isBlank() && item.optInt("horizonMinutes") >= 15) { identifiers.add(id); options.add(item.optString("symbol") + " · " + item.optInt("days")
                + " d · " + item.optInt("horizonMinutes") + " min · " + item.optString("endDate")); }
            text.append("\n\n").append(item.optString("symbol")).append(" · ").append(item.optInt("days"))
                .append(" dni · ").append(item.optInt("horizonMinutes")).append(" min")
                .append("\nID: ").append(id).append(" · pochodzenie: ")
                .append("imported".equals(item.optString("origin")) ? "importowany (Paper/Demo)" : "trening lokalny")
                .append("\nDane do ").append(item.optString("endDate")).append(" UTC")
                .append(" · trening ").append(time(item.optLong("generatedAt")))
                .append("\nPróbki: ").append(item.optInt("totalSamples")).append(" · uczące: ")
                .append(item.optInt("trainSamples")).append(" · późniejszy test: ").append(item.optInt("testSamples"))
                .append("\nWynik testu netto: ").append(num(item, "testNetPct")).append("% · trafność testu: ")
                .append(percentRatio(item, "testWinRate"))
                .append("\nGotowe grupy: ").append(item.optInt("validatedGroups"))
                .append(item.optBoolean("eligible") ? " · dopuszczalny profil" : " · raport obserwacyjny / niewystarczający");
        });
        String catalog = selectedMarket + identifiers;
        if (!catalog.equals(modelCatalog)) {
            modelCatalog = catalog;
            modelIds.clear(); modelIds.addAll(identifiers);
            if (options.isEmpty()) options.add("Brak modelu dla rynku");
            var adapter = new ArrayAdapter<>(activity, android.R.layout.simple_spinner_item, options);
            adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
            pinnedModel.setAdapter(adapter);
            int pin = config == null ? -1 : modelIds.indexOf(config.optString("modelId"));
            if (pin >= 0) pinnedModel.setSelection(pin);
            modelMode.setSelection(config == null ? 0 : switch (config.optString("mode")) {
                case "pinned" -> 1;
                case "realtime" -> 2;
                default -> 0;
            });
        }
        if (modelIds.isEmpty()) text.append("\n\nBrak modeli w tym rynku. Otwórz Trening.");
        JSONArray decisions = snapshot.optJSONArray("decisions");
        final boolean[] found = {false};
        rows(decisions, 100, item -> {
            if (!found[0] && selectedMarket.equals(item.optString("market"))) {
                found[0] = true;
                text.append("\n\nOstatnia decyzja: ").append(time(item.optLong("time")))
                    .append(" · ").append(item.optString("symbol")).append(" · ").append(item.optString("environment"))
                    .append("\nŹródło: ").append(item.optString("source", "—"))
                    .append("\nUżyty model: ").append(item.optString("modelId", "—"))
                    .append("\nRozważany model: ").append(item.optString("candidateModelId", "—"))
                    .append("\n").append(item.optString("reason"))
                    .append("\nDobór Poloq: ").append(item.optString("modelReason", "—"));
            }
        });
        setText(modelStatus, text.toString());
    }

    private void saveModel() {
        try {
            int choice = modelMode.getSelectedItemPosition();
            String mode = choice == 1 ? "pinned" : choice == 2 ? "realtime" : "auto";
            int pin = pinnedModel.getSelectedItemPosition();
            if (choice == 1 && (pin < 0 || pin >= modelIds.size())) {
                error.setText("Wybierz zapisany model dla tego rynku."); return;
            }
            JSONObject patch = new JSONObject().put("market", market(modelMarket)).put("mode", mode)
                .put("modelId", choice == 1 ? modelIds.get(pin) : JSONObject.NULL);
            modelSave.setEnabled(false);
            configure(patch, modelSave, () -> { modelCatalog = ""; });
        } catch (JSONException failure) { error.setText("Nieprawidłowy wybór modelu."); }
    }

    private void configure(JSONObject patch, Button save, Runnable after) {
        PaperService.configureInsights(activity, patch, (report, failure) -> {
            if (activity.isDestroyed()) return;
            save.setEnabled(true);
            if (failure != null) error.setText(failure);
            else { after.run(); refresh(); }
        });
    }

    private void renderDecisions() {
        int period = decisionPeriod.getSelectedItemPosition();
        JSONObject periods = snapshot.optJSONObject("periods");
        JSONObject counts = period <= 0 || periods == null ? snapshot.optJSONObject("counts")
            : periods.optJSONObject(new String[]{"", "hour", "day", "week", "month"}[period]);
        StringBuilder text = new StringBuilder("Oceny zapisane (wszystkie rynki i tryby, limit bazy " + snapshot.optInt("historyLimit") + ")");
        long oldest = snapshot.optLong("historyOldestAt");
        if (oldest > 0) text.append("\nNajstarsza zachowana ocena: ").append(time(oldest));
        if (counts != null) {
            text.append(": ").append(counts.optInt("evaluated")).append(" · dopuszczone ")
                .append(counts.optInt("eligible")).append(" · odrzucone ").append(counts.optInt("rejected"))
                .append("\nBlokady zlecenia: ").append(counts.optInt("orderBlocked"))
                .append(" · otwarte Paper: ").append(counts.optInt("orderOpened"))
                .append(" · wysłane do giełdy: ").append(counts.optInt("orderSent"));
            rows(counts.optJSONArray("reasons"), 20, reason -> text.append("\n")
                .append(reason.optString("reason")).append(": ").append(reason.optInt("count")));
        }
        JSONArray decisions = snapshot.optJSONArray("decisions");
        int filteredMarket = decisionMarket.getSelectedItemPosition(), filter = decisionFilter.getSelectedItemPosition();
        int env = decisionEnvironment.getSelectedItemPosition();
        long minTime = period <= 0 ? 0 : System.currentTimeMillis() - new long[]{0, 3600000L, 86400000L, 604800000L, 2592000000L}[period];
        int[] shown = {0};
        rows(decisions, 100, item -> {
            boolean eligible = item.optBoolean("eligible");
            String environment = item.optString("environment");
            if (item.optLong("time") < minTime || env == 1 && !environment.startsWith("paper-")
                    || env == 2 && !"demo-trading".equals(environment) || env == 3 && !"live-trading".equals(environment)) return;
            if (shown[0] >= 25 || filteredMarket == 1 && !"spot".equals(item.optString("market"))
                    || filteredMarket == 2 && !"futures".equals(item.optString("market"))
                    || filter == 1 && eligible || filter == 2 && !eligible) return;
            shown[0]++;
            text.append("\n\n").append(time(item.optLong("time"))).append(" · ")
                .append(item.optString("environment")).append(" · ").append(item.optString("market"))
                .append("\n").append(item.optString("symbol")).append(" · ").append(item.optString("side"))
                .append(eligible ? " · kandydat skanera" : " · brak wejścia")
                .append("\n").append(item.optString("reason"))
                .append("\nStatus zlecenia: ").append(item.optString("orderStatus", "—"))
                .append(" · ").append(item.optString("orderReason", "—"))
                .append("\nSprawdzenie zlecenia: ").append(time(item.optLong("orderCheckedAt")))
                .append("\nOcena Poloq: ").append(item.optBoolean("poloqEvaluated")
                    ? item.optBoolean("poloqReady") ? "dopuszczalna" : item.optString("poloqReason") : "nieoceniona")
                .append("\nŹródło: ").append(item.optString("source", "—")).append(" · model: ").append(item.optString("modelId", "—"))
                .append("\nRozważany profil: ").append(item.optString("candidateModelId", "—"))
                .append(" · ").append(item.optString("profile", "—"))
                .append("\nNetto: ").append(num(item, "netPct")).append("% · koszt: ").append(num(item, "costPct")).append("%");
            rows(item.optJSONArray("gates"), 20, gate -> text.append("\n")
                .append(gate.isNull("passed") ? "–" : gate.optBoolean("passed") ? "✓" : "✗")
                .append(" ").append(gate.optString("label", gate.optString("id")))
                .append(": ").append(gate.optString("value", "—")).append(" / ").append(gate.optString("threshold", "—")));
        });
        if (shown[0] == 0) text.append("\n\nBrak ocen dla tego widoku. Uruchom Paper, aby zbierać dane.");
        JSONArray outcomes = snapshot.optJSONArray("rejectedOutcomes");
        text.append("\n\nObserwacja odrzuconych sygnałów · wycena hipotetyczna, nie wynik zlecenia.");
        if (outcomes == null || outcomes.length() == 0) text.append("\nBrak zakończonych obserwacji.");
        rows(outcomes, 20, item -> {
            String environment = item.optString("environment");
            if (item.optLong("time") < minTime || env == 1 && !environment.startsWith("paper-")
                    || env == 2 && !"demo-trading".equals(environment) || env == 3 && !"live-trading".equals(environment)
                    || filteredMarket == 1 && !"spot".equals(item.optString("market"))
                    || filteredMarket == 2 && !"futures".equals(item.optString("market"))) return;
            text.append("\n\n").append(item.optString("symbol")).append(" · ").append(item.optString("side"))
                .append(" · ").append(environment).append(" · ").append(time(item.optLong("time")))
                .append("\n").append(item.optString("reason"));
            rows(item.optJSONArray("returns"), 3, result -> text.append("\n").append(result.optInt("minutes"))
                .append(" min: ").append(switch (result.optString("state")) {
                    case "measured" -> num(result, "netPct") + "% po kosztach";
                    case "missing" -> "brak odczytu po horyzoncie";
                    default -> "oczekiwanie";
                }));
        });
        setText(decisionStatus, text.toString());
    }

    private void renderScalp() {
        JSONObject scalp = snapshot.optJSONObject("scalp");
        if (scalp == null) { setText(scalpStatus, "Scalping jest niedostępny."); scalpStart.setEnabled(false); scalpStop.setEnabled(false); return; }
        boolean running = scalp.optBoolean("active");
        JSONObject settings = scalp.optJSONObject("settings");
        if (!scalpLoaded && settings != null) {
            scalpLoaded = true;
            scalpMarket.setSelection("futures".equals(settings.optString("market")) ? 1 : 0);
            scalpLimit.setText(settings.optString("maxHoldMinutes","240"));
            scalpLeverage.setText(settings.optString("leverage","1"));
            scalpNotional.setText(settings.optString("notionalUsdt", "100"));
            scalpFee.setText(settings.optString("feeBps", "5.5"));
            scalpSlippage.setText(settings.optString("slippageBps", "2"));
        }
        boolean busy = SystemClock.elapsedRealtime() < scalpBusyUntil;
        scalpStart.setEnabled(!running && !busy); scalpStop.setEnabled(running && !busy);
        for (View field : new View[]{scalpMarket, scalpLimit, scalpLeverage, scalpNotional, scalpFee, scalpSlippage}) field.setEnabled(!running && !busy);
        StringBuilder text = new StringBuilder(running ? "Symulacja działa" : "Wstrzymano symulację")
            .append("\n").append(scalp.optString("message"));
        String operationError = snapshot.optString("scalpOperationError");
        if (!operationError.isBlank()) text.append("\n").append(operationError);
        JSONObject stats = scalp.optJSONObject("stats");
        if (stats != null) text.append("\nZamknięte: ").append(stats.optInt("closed")).append(" · dodatnie: ")
            .append(stats.optInt("wins")).append(" · netto: ").append(num(stats, "netUsdt")).append(" USDT · koszty: ")
            .append(num(stats, "feesUsdt")).append(" USDT");
        JSONObject validation = scalp.optJSONObject("validation");
        if (validation != null) {
            JSONObject training = validation.optJSONObject("training"), test = validation.optJSONObject("test");
            text.append("\nPróba ucząca: ").append(training == null ? 0 : training.optInt("closed"))
                .append(" · średni wynik netto ").append(training == null ? "—" : num(training, "meanNetPct") + "%")
                .append(" · późniejsza próba: ").append(test == null ? 0 : test.optInt("closed"))
                .append(" · średni wynik netto ").append(test == null ? "—" : num(test, "meanNetPct") + "%")
                .append(!validation.optBoolean("sufficient") ? " · za mało próbek" : validation.optBoolean("validated")
                    ? " · obie próby dodatnie po kosztach" : " · brak potwierdzonego dodatniego wyniku po kosztach");
        }
        text.append("\nNiekompletne obserwacje: ").append(scalp.optInt("discarded"));
        text.append("\n").append(scalp.optString("assumptions"));
        text.append("\n\nSygnały");
        rows(scalp.optJSONArray("candidates"), 20, item -> text.append("\n").append(item.optString("symbol"))
            .append(" · ").append(item.optString("side")).append(item.optBoolean("ready") ? " · gotowy" : " · oczekuje")
            .append("\nAgresja 15 s: ").append(percentRatio(item, "imbalance15"))
            .append(" · 60 s: ").append(percentRatio(item, "imbalance60"))
            .append(" · ").append(item.optInt("trades")).append(" transakcji")
            .append("\nArkusz: ").append(percentRatio(item, "bookImbalance")).append(" · spread: ").append(num(item, "spreadPct")).append("%")
            .append(" · bid: ").append(num(item, "bid")).append(" · ask: ").append(num(item, "ask"))
            .append("\n").append(item.optString("reason")));
        text.append("\n\nPozycje symulowane");
        rows(scalp.optJSONArray("positions"), 20, item -> text.append("\n").append(item.optString("symbol"))
            .append(" · ").append(item.optString("side")).append(" · wejście ").append(num(item, "entry"))
            .append(" · do ").append(time(item.optLong("expiresAt"))).append(" · netto ").append(num(item, "netPct")).append("%"));
        text.append("\n\nHistoria symulacji");
        rows(scalp.optJSONArray("history"), 20, item -> text.append("\n").append(item.optString("symbol"))
            .append(" · ").append(item.optString("side")).append(" · ").append(time(item.optLong("closedAt")))
            .append(" · wynik ").append(num(item, "pnlUsdt")).append(" USDT · ").append(item.optString("reason")));
        setText(scalpStatus, text.toString());
    }

    private void configureScalp(boolean enabled) {
        try {
            JSONObject patch = new JSONObject().put("enabled", enabled);
            if (enabled) patch.put("market", market(scalpMarket))
                .put("maxHoldMinutes", number(scalpLimit)).put("leverage", scalpMarket.getSelectedItemPosition() == 0 ? 1 : number(scalpLeverage))
                .put("notionalUsdt", number(scalpNotional)).put("feeBps", number(scalpFee)).put("slippageBps", number(scalpSlippage));
            PaperService.configureScalp(activity, patch);
            scalpBusyUntil = SystemClock.elapsedRealtime() + 3500;
            scalpStart.setEnabled(false); scalpStop.setEnabled(false);
            error.setText("Przekazano polecenie do symulacji.");
            handler.postDelayed(this::refresh, 500);
        } catch (JSONException | RuntimeException failure) { error.setText("Sprawdź wartości i możliwość uruchomienia usługi."); }
    }

    private void lookupRiskSpec() {
        try {
            String pair = riskSymbol.getText().toString().trim().toUpperCase(Locale.ROOT);
            double notional = number(riskNotional);
            if (!pair.matches("[A-Z0-9]{1,32}USDT") || notional < 1 || notional > 1e9) throw new IllegalArgumentException();
            riskLookup.setEnabled(false); riskSpec = null;
            riskSpecStatus.setText("Pobieram publiczne limity Bybit…");
            PaperService.readRiskInstrument(activity, pair, notional, (result, failure) -> {
                if (activity.isDestroyed()) return;
                riskLookup.setEnabled(true);
                if (failure != null || result == null) {
                    riskSpecStatus.setText(failure == null ? "Nie można zweryfikować limitu instrumentu." : failure);
                    return;
                }
                riskSpec = result;
                riskSpecStatus.setText("Bybit · " + result.optString("symbol") + " · " + time(result.optLong("time"))
                    + "\nDźwignia: " + num(result, "minLeverage") + "–" + num(result, "maxLeverage")
                    + "×, krok " + num(result, "leverageStep") + " · limit progu " + num(result, "riskLimitValue") + " USDT"
                    + "\nDepozyt utrzymania: " + num(result, "maintenanceMarginPct") + "%. Przy zmianie symbolu lub wartości pobierz ponownie.");
                try {
                    if (pair.equals(riskSymbol.getText().toString().trim().toUpperCase(Locale.ROOT)) && number(riskNotional) == notional
                            && Double.isFinite(result.optDouble("maintenanceMarginPct"))) {
                        riskMaintenance.setText(result.optString("maintenanceMarginPct"));
                    }
                } catch (RuntimeException ignored) {}
            });
        } catch (RuntimeException failure) { riskSpecStatus.setText("Podaj prawidłowy instrument i wartość pozycji."); }
    }

    private void calculate() {
        try {
            double nominal = number(riskNotional), leverage = number(riskLeverage);
            boolean matching = riskSpec != null && riskSpec.optString("symbol").equals(riskSymbol.getText().toString().trim().toUpperCase(Locale.ROOT))
                && riskSpec.optDouble("notionalUsdt") == nominal;
            if (matching) {
                long age = System.currentTimeMillis() - riskSpec.optLong("time");
                if (age > 300_000 || age < -2000) {
                    riskStatus.setText("Dane limitów są nieaktualne. Pobierz odczyt ponownie."); return;
                }
                double min = riskSpec.optDouble("minLeverage"), max = riskSpec.optDouble("maxLeverage"), step = riskSpec.optDouble("leverageStep");
                double steps = (leverage - min) / step;
                if (leverage < min || leverage > max || Math.abs(steps - Math.rint(steps)) > 1e-6) {
                    riskStatus.setText("Dźwignia nie mieści się w odczytanym przedziale lub kroku Bybit."); return;
                }
            } else if (riskSpec != null) {
                riskStatus.setText("Instrument lub wartość zmieniły się. Pobierz ponownie limity Bybit."); return;
            }
            JSONObject values = new JSONObject().put("side", riskSide.getSelectedItemPosition() == 0 ? "long" : "short")
                .put("notionalUsdt", number(riskNotional)).put("leverage", number(riskLeverage))
                .put("entry", number(riskEntry)).put("stop", number(riskStop)).put("take", number(riskTake))
                .put("feeBps", number(riskFee)).put("slippageBps", number(riskSlippage))
                .put("maintenanceMarginPct", number(riskMaintenance)).put("fundingPct", number(riskFunding));
            riskCalculate.setEnabled(false);
            PaperService.quoteRisk(activity, values, (quote, failure) -> {
                if (activity.isDestroyed()) return;
                riskCalculate.setEnabled(true);
                if (failure != null || quote == null) { riskStatus.setText(failure == null ? "Brak wyniku." : failure); return; }
                riskStatus.setText((matching ? "Dźwignia w zakresie odczytu Bybit; depozyt utrzymania jest założeniem.\n" : "Bez zweryfikowanych limitów giełdy.\n")
                    + "Ilość: " + num(quote, "quantity")
                    + "\nDepozyt: " + num(quote, "marginUsdt") + " USDT"
                    + "\nWynik przy Stop Loss: " + num(quote, "stopLossUsdt") + " USDT"
                    + "\nWynik przy Take Profit: " + num(quote, "takeProfitUsdt") + " USDT"
                    + "\nKoszt pełnego obrotu: " + num(quote, "roundTripCostUsdt") + " USDT"
                    + "\nRyzyko Stop Loss względem depozytu: " + num(quote, "stopRiskPctOfMargin") + "%"
                    + "\nRelacja zysk/ryzyko: " + num(quote, "rewardRisk")
                    + "\nPrzybliżona likwidacja: " + num(quote, "liquidationEstimate")
                    + "\nStop przed likwidacją: " + (quote.optBoolean("stopBeforeLiquidation") ? "tak (założenie)" : "nie")
                    + "\n\n" + join(quote.optJSONArray("warnings")));
            });
        } catch (JSONException | RuntimeException failure) { riskStatus.setText("Podaj prawidłowe liczby i ceny."); }
    }

    private JSONObject monitorConfig(Spinner market) {
        JSONObject monitors = snapshot.optJSONObject("monitors");
        return monitors == null ? null : monitors.optJSONObject(market(market));
    }

    private static String market(Spinner market) { return market.getSelectedItemPosition() == 0 ? "spot" : "futures"; }
    private static double number(EditText input) {
        double value = Double.parseDouble(input.getText().toString().trim().replace(',', '.'));
        if (!Double.isFinite(value)) throw new IllegalArgumentException("Number");
        return value;
    }
    private String time(long timestamp) { return timestamp <= 0 ? "—" : date.format(new Date(timestamp)); }
    private static String num(JSONObject item, String field) {
        double value = item.optDouble(field);
        if (!Double.isFinite(value)) return "—";
        if (value != 0 && Math.abs(value) < 1e-6) return String.format(Locale.getDefault(), "%.5g", value);
        return String.format(Locale.getDefault(), "%.6f", value).replaceFirst("0+$", "").replaceFirst("[.,]$", "");
    }
    private static String percentRatio(JSONObject item, String field) {
        return PoloqTrainingDialog.percent(item.optDouble(field) * 100);
    }
    private static String join(JSONArray values) {
        if (values == null || values.length() == 0) return "—";
        ArrayList<String> rows = new ArrayList<>();
        for (int i = 0; i < Math.min(100, values.length()); i++) rows.add(values.optString(i));
        return String.join(", ", rows);
    }
    private static void rows(JSONArray values, int limit, java.util.function.Consumer<JSONObject> consumer) {
        if (values == null) return;
        for (int i = 0; i < Math.min(limit, values.length()); i++) {
            JSONObject item = values.optJSONObject(i);
            if (item != null) consumer.accept(item);
        }
    }
    private static void listen(Spinner spinner, Runnable callback) {
        spinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> parent, View view, int position, long id) { callback.run(); }
            @Override public void onNothingSelected(AdapterView<?> parent) {}
        });
    }
    private static void heading(LinearLayout layout, String title) {
        TextView heading = label(layout, title);
        heading.setTextSize(22);
        heading.setTextColor(0xFF90E2C2);
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) heading.setAccessibilityHeading(true);
    }
    private static void setText(TextView view, String value) {
        if (!value.contentEquals(view.getText())) view.setText(value);
    }
}
