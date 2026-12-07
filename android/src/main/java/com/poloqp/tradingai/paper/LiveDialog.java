package com.poloqp.tradingai.paper;

import static com.poloqp.tradingai.paper.PoloqTrainingDialog.button;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.column;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.input;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.label;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.marketId;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.scroll;
import static com.poloqp.tradingai.paper.PoloqTrainingDialog.select;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.text.format.DateFormat;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.AdapterView;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONArray;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Date;

final class LiveDialog {
    private record Limit(String field, String label) {}
    private static final String CLOCK_SYNC_HELP = "Nie udało się uzgodnić czasu z Bybit. Sprawdź połączenie i automatyczną datę i godzinę telefonu.";
    private static final Limit[] LIMITS = {
        new Limit("orderLimit", "Limit pojedynczego zlecenia (USDT)"),
        new Limit("exposureLimit", "Limit ekspozycji (USDT)"),
        new Limit("dailyLossLimit", "Dzienny limit straty (USDT)"),
        new Limit("slippageBps", "Maks. poślizg zlecenia (b.p.)"),
        new Limit("stopLossPct", "Stop-loss (%)"),
        new Limit("trailActivationPct", "Zysk aktywujący trailing-stop (%)"),
        new Limit("trailDistancePct", "Odległość trailing-stop (%)"),
        new Limit("leverage", "Dźwignia Futures (1–10×). Start zezwala ustawić ją na wolnym kontrakcie."),
        new Limit("trailingTakeProfitPct", "Kroczący take profit (%). Dźwignia powyżej 1×. Odstęp 0,3–3% lub 0, aby wyłączyć."),
        new Limit("maxHoldMinutes", "Maksymalny czas pozycji (min, do 2880)")
    };
    private static final String LOCAL_PROTECTION = "Stop-loss i trailing-stop wykonuje aplikacja podczas pracy i przy dostępie do internetu. "
        + "Uśpienie, zatrzymanie procesu lub restart telefonu mogą przerwać ochronę.";

    private final Activity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AlertDialog dialog;
    private final LiveCredentialStore.Venue venue;
    private final boolean demo;
    private final String venueName;
    private final LinearLayout form, controlGroup, settingsGroup, positionsGroup;
    private boolean active;
    private final Spinner market;
    private static final int[] DEMO_MINUTES = {0, 1, 3, 5, 15, 30, 60, 120, 240, 480, 720, 1440, 2880};
    private final Spinner horizon;
    private final TextView state;
    private final TextView demoOrders;
    private final Button start, stop, refreshExchange, checkConnection, close, configure, removeKey;
    private boolean reading;
    private long busyUntil;
    private int shownMarket = -1;
    private PaperService.Phase lastPhase;
    private JSONObject snapshot;

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!visible()) return;
            var phase = PaperService.state().phase();
            if (shownMarket != currentMarket() || SystemClock.elapsedRealtime() < busyUntil
                    || phase != lastPhase || phase != PaperService.Phase.IDLE) refresh();
            handler.postDelayed(this, 1300);
        }
    };

    LiveDialog(Activity activity) { this(activity, null); }

    LiveDialog(Activity activity, LinearLayout parent) { this(activity, parent, LiveCredentialStore.Venue.LIVE); }

    LiveDialog(Activity activity, LinearLayout parent, LiveCredentialStore.Venue venue) {
        this.activity = activity;
        this.venue = venue;
        demo = venue == LiveCredentialStore.Venue.DEMO;
        venueName = demo ? "Bybit Demo" : "Live";
        form = column(activity);
        label(form, demo ? "Bybit Demo · środki wirtualne. Zlecenia i wykonania obsługuje konto Demo na giełdzie. " + LOCAL_PROTECTION
            : "Rzeczywiste pieniądze. Strategie wybierasz osobno dla każdego rynku. " + LOCAL_PROTECTION);
        label(form, "Spot bez pożyczki. Futures USDT: One-Way lub Hedge (oba sloty muszą być początkowo wolne od zewnętrznej ekspozycji), izolowany depozyt i wybrana dźwignia 1–10×.");
        market = select(form, "Rynek", PoloqTrainingDialog.MARKETS);
        state = label(form, "Odczytywanie stanu " + venueName + "…");
        state.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        stop = button(form, "Wstrzymaj nowe wejścia", () -> command(PaperService.LiveAction.STOP, currentMarket()));
        controlGroup = section(form);
        settingsGroup = section(form);
        positionsGroup = section(form);
        horizon = demo ? select(controlGroup, "Sposób handlu Demo", java.util.Arrays.stream(DEMO_MINUTES).mapToObj(m -> m == 0 ? "Strategie wybrane poniżej" : "Scalping · " + m + " min").toArray(String[]::new)) : null;
        start = button(controlGroup, demo ? "Sprawdź start Demo" : "Sprawdź start Live", this::confirmStart);
        button(settingsGroup, "Strategie i filtry czasu", this::editStrategies);
        button(settingsGroup, "Samouczenie strategii",
            () -> new StrategyLearningDialog(activity, currentMarket(), demo ? "demo-trading" : "live-trading").show());
        button(settingsGroup, "Źródło modelu Poloq", this::editPolicy);
        button(settingsGroup, "Ustawienia skanera", this::editScanner);
        label(settingsGroup, "Strategie generują sygnały wejścia. Filtry ograniczają czas handlu w UTC. Skaner wybiera płynne pary do oceny.");
        button(settingsGroup, demo ? "Dodaj lub zmień API Bybit Demo" : "Dodaj lub zmień API Bybit Global", this::editKey);
        checkConnection = button(settingsGroup, "Sprawdź połączenie z " + venueName,
            () -> command(PaperService.LiveAction.REFRESH, currentMarket()));
        removeKey = button(settingsGroup, "Usuń klucz z telefonu", this::confirmKeyRemoval);
        configure = button(settingsGroup, "Ustaw limity " + venueName, this::editLimits);
        refreshExchange = button(positionsGroup, "Odśwież stan giełdy", () -> command(PaperService.LiveAction.REFRESH, currentMarket()));
        close = button(positionsGroup, "Zamknij pozycję automatu", this::confirmClose);
        demoOrders = demo ? label(positionsGroup, "Historia rozliczonych zleceń Demo") : null;
        for (Button button : new Button[]{start, stop, refreshExchange, checkConnection, close, configure, removeKey}) button.setEnabled(false);
        if (parent == null) {
            dialog = new AlertDialog.Builder(activity).setTitle(demo ? "Bybit Demo" : "Bybit Live").setView(scroll(form))
                .setPositiveButton("Zamknij", null).create();
            dialog.setOnDismissListener(ignored -> setActive(false));
            dialog.show();
            setActive(true);
        } else {
            dialog = null;
            form.setPadding(0, 0, 0, 0);
            parent.addView(form);
        }
        market.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> parent, View view, int index, long id) {
                // Never expose controls for the previous market while the newly selected market is loading.
                if (shownMarket != currentMarket()) { snapshot = null; render(); if (visible()) refresh(); }
            }
            @Override public void onNothingSelected(AdapterView<?> parent) {
                snapshot = null; shownMarket = -1; render();
            }
        });
    }

    private static LinearLayout section(LinearLayout parent) {
        var group = new LinearLayout(parent.getContext());
        group.setOrientation(LinearLayout.VERTICAL);
        parent.addView(group);
        return group;
    }

    void setSection(int index) {
        controlGroup.setVisibility(index == 0 ? View.VISIBLE : View.GONE);
        positionsGroup.setVisibility(index == 1 ? View.VISIBLE : View.GONE);
        settingsGroup.setVisibility(index != 1 ? View.VISIBLE : View.GONE);
    }

    private boolean visible() { return active && (dialog == null || dialog.isShowing()); }
    void setActive(boolean enabled) {
        if (active == enabled) return;
        active = enabled;
        handler.removeCallbacks(poll);
        if (enabled) { shownMarket = -1; poll.run(); }
    }

    void dismiss() { setActive(false); if (dialog != null) dialog.dismiss(); }

    void selectMarket(int selectedMarket) {
        market.setSelection(selectedMarket == PaperService.FUTURES ? 1 : 0);
        shownMarket = -1;
        snapshot = null;
        render();
        if (visible()) refresh();
    }

    private int currentMarket() { return marketId(market.getSelectedItemPosition()); }

    private void refresh() {
        if (reading || !visible()) return;
        int selected = currentMarket();
        if (shownMarket != selected) {
            snapshot = null;
            render();
        }
        reading = true;
        var phase = PaperService.state().phase();
        PaperService.exchangeSettings(activity, venue, PaperService.LiveAction.SNAPSHOT, selected, null, null, (report, error) -> {
            reading = false;
            if (!visible() || selected != currentMarket()) return;
            lastPhase = phase;
            shownMarket = selected;
            snapshot = report;
            render();
            if (error != null) state.setText(error);
        });
    }

    private boolean running() { return snapshot != null && snapshot.optBoolean("running"); }

    private int selectedHorizon() { return demo ? DEMO_MINUTES[Math.max(0, horizon.getSelectedItemPosition())] : 0; }

    private void render() {
        boolean available = snapshot != null && shownMarket == currentMarket();
        boolean credentials = available && snapshot.optBoolean("credentialsConfigured");
        boolean changing = SystemClock.elapsedRealtime() < busyUntil;
        boolean protecting = available && snapshot.optBoolean("protecting");
        boolean closing = available && snapshot.optBoolean("closing");
        boolean pending = available && snapshot.optJSONObject("pending") != null;
        boolean active = running() || protecting || closing;
        JSONObject position = available ? snapshot.optJSONObject("position") : null;
        JSONObject connection = available ? snapshot.optJSONObject("connectionCheck") : null;
        boolean checking = connection != null && "checking".equals(connection.optString("status"));
        start.setEnabled(credentials && !changing && !active && !pending && snapshot.optJSONObject("config") != null);
        if (demo) horizon.setEnabled(available && !changing && !active && !pending);
        stop.setEnabled(available && (running() || closing));
        stop.setVisibility(running() || closing ? View.VISIBLE : View.GONE);
        start.setVisibility(running() || closing ? View.GONE : View.VISIBLE);
        close.setEnabled(credentials && !changing && !closing && !pending && position != null);
        refreshExchange.setEnabled(credentials && !changing && !checking && !closing);
        checkConnection.setEnabled(refreshExchange.isEnabled());
        configure.setEnabled(available && !changing && !active);
        removeKey.setEnabled(credentials && !changing && !active && !pending && position == null && !snapshot.optBoolean("fundingPending"));
        if (!available) { state.setText("Odczytywanie stanu " + venueName + "…"); return; }
        JSONObject stats = snapshot.optJSONObject("results");
        String result = "Dzisiaj netto " + money(stats,"net") + " USDT · zamknięte " + (stats == null ? "—" : stats.optInt("closed"))
            + "\nProwizje " + money(stats,"fees") + " · funding " + money(stats,"funding") + " USDT · niezrealizowane " + money(stats,"unrealized") + " USDT";
        String statusText = closing ? "Zamykanie pozycji" : protecting ? HomeTradingControls.POSITION_PROTECTION
            : running() ? venueName + " włączony" : venueName + " wstrzymany";
        String text = result + "\nStrategie: " + (snapshot.optBoolean("scalpDemo") ? "Scalping Demo" : HomeTradingControls.strategies(snapshot.optJSONArray("selection"))) + policyDescription() + "\n" + statusText
            + (credentials ? " · klucz zapisany" : " · dodaj klucz handlowy " + venueName)
            + (snapshot.optJSONObject("config") == null ? "\nZapisz limity dla tego rynku." : "")
            + "\n" + (credentials ? describeConnection(connection) + "\n" : "") + snapshot.optString("message");
        if (demo && snapshot.optBoolean("scalpDemo")) text += "\nSesja Scalping Demo · " + snapshot.optInt("scalpMinutes") + " min";
        if (pending) {
            JSONObject order = snapshot.optJSONObject("pending");
            String filled = order.isNull("filledQty") ? "—" : order.optString("filledQty");
            String status = order.optString("status");
            if (status.equals("awaiting-fills")) status = "Oczekiwanie na wykonania i prowizje";
            text += "\n" + order.optString("symbol") + " · " + order.optString("side") + " · " + status
                + "\nPotwierdzona ilość " + filled + " / " + order.optString("qty")
                + " · limit " + order.optString("price") + " USDT";
        }
        if (position != null) {
            text += "\nPozycja: " + position.optString("symbol") + " · " + position.optString("side")
                + " · ilość: " + position.optString("qty");
            if (position.optDouble("trailingTakeProfitPct", 0) > 0) text += "\nKroczący take profit · "
                + (position.isNull("trailingTakeProfitPrice") ? "czeka na próg" : position.optString("trailingTakeProfitPrice"));
            if (!active && !pending) text += "\nOchrona lokalna jest wstrzymana. Sprawdź pozycję w Bybit.";
        }
        String error = snapshot.optString("operationError");
        if (!error.isBlank()) text += "\n" + error;
        JSONObject activeFailure = snapshot.optJSONObject("lastReadFailure");
        if (activeFailure != null && (connection == null || connection.optJSONObject("failure") == null)) {
            text += "\n" + describeReadFailure(activeFailure);
        }
        if (!text.contentEquals(state.getText())) state.setText(text);
        if (demo) renderDemoOrders();
    }

    private String describeConnection(JSONObject connection) {
        if (connection == null) return "Klucz jest zapisany lokalnie. Sprawdź połączenie, aby potwierdzić dostęp do rachunku.";
        long checkedAt = connection.optLong("checkedAt");
        String time = checkedAt > 0 ? " · " + DateFormat.getTimeFormat(activity).format(new Date(checkedAt)) : "";
        return switch (connection.optString("status")) {
            case "checking" -> "Sprawdzam połączenie z " + venueName + "…";
            case "ready" -> "Odczyt rachunku " + venueName + " potwierdzony" + time;
            case "interrupted" -> "Sprawdzenie połączenia przerwano" + time;
            default -> {
                JSONObject failure = connection.optJSONObject("failure");
                yield (failure != null ? describeReadFailure(failure) : switch (connection.optString("reason")) {
                    case "account-mismatch" -> "Zapisane zlecenie lub pozycja należy do innego rachunku. Przywróć jego klucz.";
                    case "no-key" -> "Brakuje klucza handlowego dla tego środowiska.";
                    case "quote-stale" -> "Nie otrzymano świeżego notowania Bybit.";
                    case "rate-limit" -> "Bybit ograniczył zapytania. Spróbuj ponownie za chwilę.";
                    case "clock-sync" -> CLOCK_SYNC_HELP;
                    default -> "Nie udało się potwierdzić połączenia z " + venueName + ".";
                }) + time;
            }
        };
    }

    private String describeReadFailure(JSONObject failure) {
        String clock = switch (failure.optString("clockDetail")) { case "round-trip" -> "Zbyt długi czas odpowiedzi. "; case "offset" -> "Za duża różnica czasu. "; case "clock-jump" -> "Zmiana zegara podczas pomiaru. "; case "invalid-time" -> "Nieprawidłowy czas serwera. "; case "unavailable" -> "Brak odpowiedzi serwera czasu. "; default -> ""; };
        String stage = clock + switch (failure.optString("readStage")) {
            case "identity" -> "Sprawdzenie klucza";
            case "wallet" -> "Odczyt salda";
            case "open-orders" -> "Odczyt zleceń";
            case "account-info" -> "Odczyt ustawień rachunku";
            case "position" -> "Odczyt pozycji";
            case "instrument" -> "Odczyt reguł instrumentu";
            case "quote" -> "Odczyt notowania";
            default -> "Połączenie z Bybit";
        };
        String code = failure.optString("code");
        String detail = switch (code) {
            case "DEMO_KEY_ENVIRONMENT" -> "Bybit odrzucił klucz. Utwórz klucz HMAC w Bybit Global po przełączeniu na Demo Trading.";
            case "LIVE_KEY_ENVIRONMENT" -> "Bybit odrzucił klucz. Sprawdź klucz Live i region konta.";
            case "DEMO_AUTH", "LIVE_AUTH" -> "Sprawdź klucz, sekret, ograniczenia adresów IP i automatyczną datę telefonu.";
            case "BYBIT_TRADE_PERMISSION_REQUIRED", "DEMO_TRADE_PERMISSION_REQUIRED" ->
                "Klucz nie ma uprawnień handlowych dla wybranego rynku.";
            case "BYBIT_RATE_LIMITED" -> "Bybit ograniczył zapytania. Spróbuj ponownie za chwilę.";
            case "BYBIT_TIME_SYNC" -> CLOCK_SYNC_HELP;
            case "BYBIT_UNAVAILABLE" -> "Brak odpowiedzi Bybit. Sprawdź sieć i ponów odczyt.";
            case "BYBIT_INVALID_RESPONSE" -> "Bybit zwrócił niepełne dane wymagane do sprawdzenia.";
            default -> "Odczyt Bybit zakończył się błędem.";
        };
        int exchangeCode = failure.optInt("exchangeCode", 0);
        return stage + " · " + detail + (exchangeCode != 0 ? " Kod Bybit " + exchangeCode + "." : "");
    }

    private String policyDescription() {
        JSONArray selection = snapshot.optJSONArray("selection");
        if (snapshot.optBoolean("scalpDemo") || selection == null) return "";
        for (int i = 0; i < selection.length(); i++) if ("poloq".equals(selection.optString(i))) {
            JSONObject policy = snapshot.optJSONObject("policy");
            if (policy == null) return "";
            return " · źródło Poloq: " + switch (policy.optString("mode")) {
                case "realtime" -> "bieżący przepływ";
                case "pinned" -> "wybrany model " + policy.optString("modelId");
                default -> "wybór automatyczny";
            };
        }
        return "";
    }

    private void renderDemoOrders() {
        StringBuilder text = new StringBuilder("Ostatnie rozliczone zlecenia Demo");
        var orders = snapshot.optJSONArray("orders");
        int shown = 0;
        if (orders != null) for (int i = 0; i < orders.length() && shown < 5; i++) {
            var order = orders.optJSONObject(i);
            if (order == null) continue;
            shown++;
            text.append("\n").append(order.optString("symbol")).append(" · ").append(order.optString("side"))
                .append(order.isNull("scalpMinutes") ? "" : " · Scalping " + order.optInt("scalpMinutes") + " min")
                .append(" · ").append(order.optString("status"))
                .append(" · wykonano ").append(order.optString("filledQty"));
            if (!order.isNull("netPnl")) text.append(" · wynik ").append(order.optString("netPnl")).append(" USDT");
        }
        if (shown == 0) text.append("\nBrak zleceń w zapisanej historii.");
        if (!text.toString().contentEquals(demoOrders.getText())) demoOrders.setText(text.toString());
    }

    private void command(PaperService.LiveAction action, int selectedMarket) {
        try {
            PaperService.exchangeCommand(activity, venue, action, selectedMarket, selectedHorizon());
            busyUntil = SystemClock.elapsedRealtime() + 1800;
            render();
            state.setText("Przekazano polecenie do silnika " + venueName + "…");
            handler.postDelayed(this::refresh, 350);
        } catch (RuntimeException error) { state.setText(demo ? R.string.scalp_demo_failed : R.string.live_failed); }
    }

    private void confirmStart() {
        JSONObject config = snapshot == null ? null : snapshot.optJSONObject("config");
        if (config == null || shownMarket != currentMarket() || !start.isEnabled()) return;
        int selectedMarket = currentMarket();
        int selectedMinutes = selectedHorizon();
        var contents = column(activity);
        JSONArray selection = snapshot.optJSONArray("selection");
        if (selection == null) return;
        String reviewedSettings = new JSONArray().put(config).put(selection).put(snapshot.opt("policy")).put(snapshot.opt("scanner")).toString();
        label(contents, market.getSelectedItem() + " · " + (selectedMinutes > 0 ? "Scalping " + selectedMinutes + " min" : HomeTradingControls.strategies(selection) + policyDescription())
            + (demo ? " · środki Demo" : " · rzeczywiste środki"));
        label(contents, "Zlecenie do " + config.optString("orderLimit") + " USDT · ekspozycja do "
            + config.optString("exposureLimit") + " USDT · limit dzienny " + config.optString("dailyLossLimit") + " USDT");
        if (selectedMarket == PaperService.FUTURES) label(contents, "Dźwignia " + config.optInt("leverage",1) + "×. Powyżej 1× automat może ustawić ją na wolnym kontrakcie po sprawdzeniu progu ryzyka.");
        JSONObject risk = snapshot.optJSONObject("risk");
        JSONArray scenarios = risk == null ? null : risk.optJSONArray("scenarios");
        if (scenarios != null) for (int i = 0; i < scenarios.length(); i++) {
            JSONObject scenario = scenarios.optJSONObject(i);
            if (scenario != null && scenario.optDouble("stopLossPct") == config.optDouble("stopLossPct")) {
                label(contents, "Szacowana strata przy stop-loss dla pełnego zlecenia: " + money(scenario, "lossUsdt")
                    + " USDT z buforem kosztów. Luka cenowa może zwiększyć stratę.");
                break;
            }
        }
        double trailingPct = config.optDouble("trailingTakeProfitPct", 0);
        if (trailingPct > 0) label(contents, "Kroczący take profit · odstęp " + PaperSettingsDialog.decimal(trailingPct) + "% ceny.");
        label(contents, LOCAL_PROTECTION);
        var consent = new CheckBox(activity);
        consent.setText(demo ? "Zezwalam na automatyczne zlecenia na koncie Demo w tej sesji."
            : "Zezwalam wybranym strategiom na rzeczywiste zlecenia w tej sesji.");
        contents.addView(consent);
        var review = new AlertDialog.Builder(activity).setTitle(demo ? "Potwierdź start Demo" : "Potwierdź start Bybit Live").setView(contents)
            .setNegativeButton("Wróć", null).setPositiveButton(demo ? "Uruchom Demo" : "Uruchom Live", (ignored, which) -> {
                JSONObject latest = snapshot == null ? null : snapshot.optJSONObject("config");
                if (consent.isChecked() && selectedMarket == currentMarket() && selectedMinutes == selectedHorizon() && start.isEnabled() && latest != null
                    && config.toString().equals(latest.toString())) {
                    PaperService.exchangeCommand(activity, venue, PaperService.LiveAction.START, selectedMarket, selectedMinutes, reviewedSettings);
                }
            }).show();
        review.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
        consent.setOnCheckedChangeListener((box, checked) -> review.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(checked));
    }

    private void confirmClose() {
        JSONObject position = snapshot == null ? null : snapshot.optJSONObject("position");
        if (position == null || shownMarket != currentMarket() || !close.isEnabled()) return;
        int selectedMarket = currentMarket();
        new AlertDialog.Builder(activity).setTitle("Zamknij pozycję " + venueName)
            .setMessage("Wstrzymaj nowe wejścia i zleć zamknięcie " + position.optString("symbol")
                + " · " + position.optString("side") + " · " + position.optString("qty") + ". Wykonanie potwierdza Bybit.")
            .setNegativeButton("Wróć", null).setPositiveButton("Zleć zamknięcie", (ignored, which) -> {
                JSONObject current = snapshot == null ? null : snapshot.optJSONObject("position");
                if (selectedMarket == currentMarket() && close.isEnabled() && current != null
                    && position.optLong("openedAt") == current.optLong("openedAt")
                    && position.optString("qty").equals(current.optString("qty"))
                    && position.optString("symbol").equals(current.optString("symbol"))) {
                    command(PaperService.LiveAction.CLOSE, selectedMarket);
                }
            }).show();
    }

    private static String money(JSONObject values, String key) {
        return values == null || values.isNull(key) ? "—" : String.format(java.util.Locale.getDefault(), "%.2f", values.optDouble(key));
    }

    private void editStrategies() {
        if (snapshot == null || running()) return;
        int selected = currentMarket();
        String[] ids = {"model","trend","breakout","poloq","weekday","weekend","us-hours"};
        String[] labels = java.util.Arrays.stream(ids).map(HomeTradingControls::strategyLabel).toArray(String[]::new);
        boolean[] checked = new boolean[ids.length];
        JSONArray selection = snapshot.optJSONArray("selection");
        if (selection == null) return;
        for (int i = 0; i < ids.length; i++) for (int k = 0; k < selection.length(); k++)
            if (ids[i].equals(selection.optString(k))) checked[i] = true;
        new AlertDialog.Builder(activity).setTitle("Strategie · " + venueName)
            .setMultiChoiceItems(labels, checked, (d,i,on) -> checked[i] = on)
            .setPositiveButton("Zapisz", (d,w) -> {
                JSONArray choices = new JSONArray();
                for (int i = 0; i < ids.length; i++) if (checked[i]) choices.put(ids[i]);
                saveOption(selected, PaperService.LiveAction.STRATEGY, choices);
            }).setNegativeButton("Wróć", null).show();
    }

    private void editPolicy() {
        if (snapshot == null || running()) return;
        int selected = currentMarket();
        JSONArray models = snapshot.optJSONArray("models");
        if (models == null) return;
        String[] labels = new String[2 + models.length()];
        labels[0] = "Automatyczny wybór"; labels[1] = "Bieżący przepływ";
        for (int i = 0; i < models.length(); i++) {
            JSONObject m = models.optJSONObject(i);
            labels[i + 2] = m.optString("symbol") + " · " + m.optInt("days") + " dni do " + m.optString("endDate")
                + " · " + m.optInt("horizonMinutes") + " min · grupy po walidacji " + m.optInt("validatedGroups");
        }
        new AlertDialog.Builder(activity).setTitle("Źródło sygnałów Poloq").setItems(labels, (d,i) -> {
            try { saveOption(selected, PaperService.LiveAction.POLICY, new JSONObject()
                .put("mode", i == 0 ? "auto" : i == 1 ? "realtime" : "pinned")
                .put("modelId", i < 2 ? JSONObject.NULL : models.getJSONObject(i - 2).getString("id"))); }
            catch (JSONException ex) { state.setText("Nie można odczytać modelu."); }
        }).show();
    }

    private void editScanner() {
        if (snapshot == null || running()) return;
        int selected = currentMarket();
        JSONObject scanner = snapshot.optJSONObject("scanner");
        if (scanner == null) return;
        var form = column(activity);
        var fields = new LinkedHashMap<String, EditText>();
        for (Limit limit : new Limit[]{new Limit("minTurnover","Minimalny obrót dobowy (USDT)"),
                new Limit("maxSpreadPct","Maks. różnica bid/ask (%)"), new Limit("analysisSize","Liczba par analizowanych w skanie")}) {
            fields.put(limit.field(), input(form, limit.label(), scanner.optString(limit.field()), InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL));
        }
        new AlertDialog.Builder(activity).setTitle("Skaner · " + venueName).setView(form).setNegativeButton("Wróć",null)
            .setPositiveButton("Zapisz",(d,w) -> {
                try {
                    JSONObject options = new JSONObject();
                    for (var e : fields.entrySet()) options.put(e.getKey(), Double.parseDouble(e.getValue().getText().toString().replace(',', '.')));
                    saveOption(selected, PaperService.LiveAction.SCANNER, options);
                } catch (JSONException | NumberFormatException ex) { state.setText("Wpisz wartości liczbowe."); }
            }).show();
    }

    private void saveOption(int selected, PaperService.LiveAction action, Object value) {
        try {
            PaperService.exchangeSettings(activity, venue, action, selected, new JSONObject().put("value", value), null, (report,error) -> {
                if (error == null) refresh(); else new AlertDialog.Builder(activity).setMessage(error).setPositiveButton("OK",null).show();
            });
        } catch (JSONException ex) { state.setText("Błąd ustawień."); }
    }

    private void editLimits() {
        int selectedMarket = currentMarket();
        JSONObject config = snapshot.optJSONObject("config");
        var form = column(activity);
        var fields = new LinkedHashMap<String, EditText>();
        for (Limit limit : LIMITS) {
            if (selectedMarket != PaperService.FUTURES
                && ("leverage".equals(limit.field()) || "trailingTakeProfitPct".equals(limit.field()))) continue;

            String saved = config == null || config.isNull(limit.field()) ? "" : config.optString(limit.field());
            if (saved.isEmpty() && limit.field().equals("leverage")) saved = "1";
            if (saved.isEmpty() && limit.field().equals("maxHoldMinutes")) saved = "2880";
            if (saved.isEmpty() && limit.field().equals("trailingTakeProfitPct")) saved = "0";
            fields.put(limit.field(), input(form, limit.label(), saved, InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL));
        }
        var feedback = label(form, "");
        var editor = new AlertDialog.Builder(activity).setTitle("Limity " + venueName + " · " + market.getSelectedItem()).setView(scroll(form))
            .setNegativeButton("Wróć", null).setPositiveButton("Zapisz", null).show();
        Button save = editor.getButton(AlertDialog.BUTTON_POSITIVE);
        save.setOnClickListener(clicked -> {
            try {
                var values = new JSONObject();
                for (Map.Entry<String, EditText> field : fields.entrySet()) {
                    String text = field.getValue().getText().toString().trim().replace(',', '.');
                    if (text.isEmpty() && "maxHoldMinutes".equals(field.getKey())) continue;
                    double amount = Double.parseDouble(text);
                    if ("trailingTakeProfitPct".equals(field.getKey()) && amount == 0) continue;
                    values.put(field.getKey(), amount);
                }
                save.setEnabled(false);
                PaperService.exchangeSettings(activity, venue, PaperService.LiveAction.CONFIGURE, selectedMarket, values, null, (report, error) -> {
                    if (!editor.isShowing()) return;
                    if (error == null) { editor.dismiss(); refresh(); }
                    else { feedback.setText(error); save.setEnabled(true); }
                });
            } catch (NumberFormatException | JSONException error) { feedback.setText("Wpisz poprawne wartości limitów."); }
        });
    }

    private void editKey() {
        var form = column(activity);
        label(form, demo ? "Utwórz klucz HMAC z uprawnieniami handlowymi w trybie Bybit Demo Trading. Magazyn Androida przechowuje ten klucz oddzielnie od klucza Live."
            : "Użyj klucza handlowego HMAC z Bybit Global. Klucz i sekret zapisuje magazyn Androida.");
        int password = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD;
        EditText key = input(form, "Klucz API", "", password);
        EditText secret = input(form, "Sekret API", "", password);
        key.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        secret.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        key.setSaveEnabled(false);
        secret.setSaveEnabled(false);
        var feedback = label(form, "");
        var editor = new AlertDialog.Builder(activity).setTitle(demo ? "Klucz Bybit Demo Trading" : "Klucz Bybit Global Live").setView(scroll(form))
            .setNegativeButton("Wróć", null).setPositiveButton("Zapisz klucz", null).create();
        if (editor.getWindow() != null) editor.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        editor.show();
        Button save = editor.getButton(AlertDialog.BUTTON_POSITIVE);
        save.setOnClickListener(clicked -> {
            String enteredKey = key.getText().toString().trim(), enteredSecret = secret.getText().toString().trim();
            if (!enteredKey.matches("[!-~]{1,128}") || !enteredSecret.matches("[!-~]{1,128}")) {
                feedback.setText(demo ? "Wpisz klucz i sekret z Bybit Demo Trading." : "Wpisz klucz i sekret z Bybit Global."); return;
            }
            save.setEnabled(false);
            feedback.setText("Zapisywanie klucza w magazynie Androida…");
            PaperService.exchangeSettings(activity, venue, PaperService.LiveAction.SAVE_KEY, currentMarket(), null,
                new LiveCredentialStore.Credentials(enteredKey, enteredSecret), (report, error) -> {
                    if (!editor.isShowing()) return;
                    if (error == null) {
                        key.getText().clear(); secret.getText().clear(); editor.dismiss();
                        if (report != null && report.optString("market").equals(currentMarket() == PaperService.FUTURES ? "futures" : "spot")) {
                            snapshot = report;
                            shownMarket = currentMarket();
                            render();
                        }
                        refresh();
                    } else { feedback.setText(error); save.setEnabled(true); }
                });
        });
        editor.setOnDismissListener(ignored -> { key.getText().clear(); secret.getText().clear(); });
    }

    private void confirmKeyRemoval() {
        new AlertDialog.Builder(activity).setTitle("Usuń klucz " + venueName + " z telefonu")
            .setMessage("Usunięcie klucza dotyczy obu rynków na tym urządzeniu.")
            .setNegativeButton("Wróć", null).setPositiveButton("Usuń klucz", (ignored, which) ->
                PaperService.exchangeSettings(activity, venue, PaperService.LiveAction.REMOVE_KEY, currentMarket(), null, null,
                    (report, error) -> { if (error == null) refresh(); else state.setText(error); })).show();
    }
}
