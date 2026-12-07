package com.poloqp.tradingai.paper;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.content.res.AssetManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import android.widget.Toast;

import com.caoccao.javet.enums.V8AwaitMode;
import com.caoccao.javet.interop.NodeRuntime;
import com.caoccao.javet.interop.V8Host;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

public final class PaperService extends Service {
    static final String START = "com.poloqp.tradingai.paper.START";
    static final String STOP = "com.poloqp.tradingai.paper.STOP";
    private static final String TRAIN = "com.poloqp.tradingai.paper.TRAIN";
    private static final String TRAIN_OPTIONS = "trainOptions";
    private static final String SCALP = "com.poloqp.tradingai.paper.SCALP";
    private static final String SCALP_OPTIONS = "scalpOptions";
    private static final String LIVE = "com.poloqp.tradingai.paper.LIVE";
    private static final String SCALP_DEMO = "com.poloqp.tradingai.paper.SCALP_DEMO";
    private static final String INTELLIGENCE = "com.poloqp.tradingai.paper.INTELLIGENCE";
    private static final String INTELLIGENCE_OPTIONS = "intelligenceOptions";
    private static final String LIVE_ACTION = "liveAction";
    private static final String DEMO_HORIZON = "demoHorizon";
    static final String MARKET = "market";
    static final String CONFIRMED_FUTURES_RISK_SESSION = "confirmedFuturesRiskSession";
    static final int SPOT = 1;
    static final int FUTURES = 2;
    static final int SPOT_COOLDOWN = 4;
    private static final int ALL_MARKETS = SPOT | FUTURES | SPOT_COOLDOWN;

    private static final String TAG = "PoloqPPaper";
    private static final String CHANNEL = "paper-automation";
    private static final String TRADE_CHANNEL = "paper-trades";
    private static final String DRAWDOWN_CHANNEL = "paper-drawdown";
    private static final int NOTIFICATION_ID = 1;
    private static final long TICK_INTERVAL_MS = 700;
    // Let Node drain larger market responses without waiting for the trading engine tick.
    private static final long NODE_POLL_MS = 30;
    private static final long STATUS_INTERVAL_MS = 1_000;
    private static final long LOG_INTERVAL_MS = 5_000;

    private static final ExecutorService ENGINE = Executors.newSingleThreadExecutor();
    private static final ConcurrentLinkedQueue<SettingsRequest> SETTINGS = new ConcurrentLinkedQueue<>();
    private static final ConcurrentLinkedQueue<ResearchRequest> RESEARCH = new ConcurrentLinkedQueue<>();
    private static final ConcurrentLinkedQueue<RiskLookup> RISK_LOOKUPS = new ConcurrentLinkedQueue<>();
    private static final long RISK_LOOKUP_TIMEOUT_MS = 22_000;
    private static final ConcurrentLinkedQueue<ExchangeRequest> EXCHANGE_SETTINGS = new ConcurrentLinkedQueue<>();
    // The engine thread owns these read-only results. They remain visible when a
    // connection check finishes and its temporary Node runtime is closed.
    private static final Map<ExchangeTarget, JSONObject> EXCHANGE_CHECKS = new HashMap<>();
    private static final AtomicBoolean SETTINGS_DRAIN_SCHEDULED = new AtomicBoolean();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static volatile State state = new State(Phase.IDLE, 0, null);
    private static volatile TrainingOutcome trainingOutcome;
    private static volatile String liveError = "";
    private static volatile String demoError = "";
    private static volatile String scalpError = "";
    private static volatile String intelligenceError = "";
    private PowerManager.WakeLock wakeLock;
    private Session session;
    private int notificationText;

    enum Phase { IDLE, STARTING, RUNNING, STOPPING, FAILED }
    record State(Phase phase, int requestedMarkets, Report report) {}
    record Report(Market spot, Market futures, SpotCooldown spotCooldown) {
        Market market(int id) {
            return switch (id) {
                case SPOT -> spot;
                case FUTURES -> futures;
                default -> throw new IllegalArgumentException("Invalid Paper market");
            };
        }

        int runningMarkets() {
            return (spot.running() ? SPOT : 0) | (futures.running() ? FUTURES : 0)
                | (spotCooldown.running() ? SPOT_COOLDOWN : 0);
        }

        static Report read(JSONObject json) throws JSONException {
            return new Report(Market.read(json.getJSONObject("spot")),
                Market.read(json.getJSONObject("futures")),
                SpotCooldown.read(json.getJSONObject("spotCooldown")));
        }
    }

    record SpotCooldown(boolean running, String status, long startedAt, long quoteAt, long scanAt,
                        int cooldownMinutes, StudyMetrics control, StudyMetrics cooldown) {
        static SpotCooldown read(JSONObject json) throws JSONException {
            return new SpotCooldown(json.getBoolean("running"), json.getString("status"),
                json.optLong("startedAt", 0), json.optLong("quoteAt", 0), json.optLong("scanAt", 0),
                json.getInt("cooldownMinutes"), StudyMetrics.read(json.getJSONObject("control")),
                StudyMetrics.read(json.getJSONObject("cooldown")));
        }
    }

    record StudyMetrics(double net, double realized, long closed, int positions, double maxDrawdownPct,
                        long blockedBars) {
        static StudyMetrics read(JSONObject json) throws JSONException {
            return new StudyMetrics(json.optDouble("net"), json.getDouble("realized"), json.getLong("closed"),
                json.getInt("positions"), json.getDouble("maxDrawdownPct"), json.getLong("blockedBars"));
        }
    }

    record Market(boolean running, String message, long time, List<Position> positions, List<Trade> trades,
                  double cash, double equity, double realized, double fees, double funding,
                  double drawdownPct, boolean fundingComplete, String risk, String halt,
                  boolean canStartNewRiskSession, ModelSettings settings, int leverage) {
        static Market read(JSONObject json) throws JSONException {
            return new Market(json.getBoolean("running"), json.getString("message"),
                json.optLong("time", 0), readRows(json.getJSONArray("openPositions"), Position::read),
                readRows(json.getJSONArray("closedTrades"), Trade::read),
                json.getDouble("cash"), json.optDouble("equity"), json.getDouble("realized"),
                json.getDouble("fees"), json.optDouble("funding"), json.optDouble("drawdownPct"),
                json.getBoolean("fundingComplete"),
                json.getString("risk"), json.isNull("halt") ? null : json.getString("halt"),
                json.getBoolean("canStartNewRiskSession"), ModelSettings.read(json.getJSONObject("settings")),
                json.optInt("leverage", 1));
        }
    }

    private interface RowReader<T> { T read(JSONObject json) throws JSONException; }

    private static <T> List<T> readRows(JSONArray json, RowReader<T> reader) throws JSONException {
        List<T> rows = new ArrayList<>(json.length());
        for (int i = 0; i < json.length(); i++) rows.add(reader.read(json.getJSONObject(i)));
        return Collections.unmodifiableList(rows);
    }

    record Position(String symbol, String side, double entry, double mark, double net, long openedAt,
                    double stop, double take, double trailingTakeProfitPct, double trailingTakeProfitPrice) {
        static Position read(JSONObject json) throws JSONException {
            return new Position(json.getString("symbol"), json.getString("side"), json.getDouble("entry"),
                json.optDouble("mark"), json.optDouble("net"), json.getLong("openedAt"),
                json.getDouble("stop"), json.getDouble("take"),
                json.optDouble("trailingTakeProfitPct", 0), json.optDouble("trailingTakeProfitPrice"));
        }
    }

    record Trade(String symbol, String side, double entry, double exit, long openedAt, long closedAt,
                 double gross, double fees, double funding, boolean fundingComplete, double adjustment,
                 double net, String reason) {
        static Trade read(JSONObject json) throws JSONException {
            return new Trade(json.getString("symbol"), json.getString("side"),
                json.getDouble("entry"), json.getDouble("exit"), json.getLong("openedAt"), json.getLong("closedAt"),
                json.getDouble("gross"), json.getDouble("fees"), json.optDouble("funding"),
                json.getBoolean("fundingComplete"), json.getDouble("adjustment"),
                json.getDouble("net"), json.getString("reason"));
        }
    }

    record ModelSettings(double minTurnover, double maxSpreadPct, int analysisSize,
                         int maxHoldMinutes, double dailyProfitTargetPct, String dailyGoalAction, double trailingTakeProfitPct) {
        static ModelSettings read(JSONObject json) throws JSONException {
            return new ModelSettings(json.getDouble("minTurnover"), json.getDouble("maxSpreadPct"),
                json.getInt("analysisSize"), json.getInt("maxHoldMinutes"),
                json.optDouble("dailyProfitTargetPct"), json.optString("dailyGoalAction"), json.optDouble("trailingTakeProfitPct", 0));
        }
    }

    private record SettingsRequest(String market, String risk, String settings, Consumer<String> done) {}
    private record SettingsResult(Report report, String error) {}
    private enum ResearchAction { STRATEGY, SAVE, LEARNING, STATUS, START, CANCEL, INSIGHTS, ACTIVITY, CONFIGURE, RISK, SCALP, LEVERAGE,
        INTELLIGENCE_STATUS, INTELLIGENCE_CONFIGURE, INTELLIGENCE_REFRESH, INTELLIGENCE_STUDY, MODEL_EXPORT, MODEL_IMPORT }
    private record ResearchRequest(ResearchAction action, String market, String value, BiConsumer<JSONObject, String> done) {}
    private record ResearchResult(JSONObject snapshot, String error) {}
    private record RiskLookup(String symbol, double notional, BiConsumer<JSONObject, String> done) {}
    private record PendingRisk(RiskLookup request, long deadline) {}
    private record TrainingOutcome(String state, String message, String queue) {
        private TrainingOutcome(String state, String message) { this(state, message, null); }
    }
    enum LiveAction { SNAPSHOT, CONFIGURE, STRATEGY, SCANNER, POLICY, SAVE_KEY, REMOVE_KEY, START, STOP, REFRESH, CLOSE }
    private record ExchangeTarget(LiveCredentialStore.Venue venue, int market) {
        boolean demo() { return venue == LiveCredentialStore.Venue.DEMO; }
    }
    private record ExchangeRequest(LiveCredentialStore.Venue venue, LiveAction action, int market, String config,
                                   LiveCredentialStore.Credentials credentials, int horizonMinutes,
                                   BiConsumer<JSONObject, String> done) {
        boolean demo() { return venue == LiveCredentialStore.Venue.DEMO; }
        ExchangeTarget target() { return new ExchangeTarget(venue, market); }
    }
    private interface RuntimeTask<T> { T run(NodeRuntime runtime) throws Exception; }

    private static final class FuturesRiskConfirmation {}
    private record MarketRequest(int markets, FuturesRiskConfirmation futuresConfirmation) {}

    private static final class Session {
        volatile MarketRequest request;
        volatile boolean training;
        volatile boolean stopTraining;
        volatile boolean destroyed;
        volatile boolean exiting;
        volatile boolean live;
        volatile boolean demo;
        volatile boolean stopExchange;
        volatile boolean scalp;
        volatile boolean stopScalp;
        volatile boolean intelligence;
        volatile boolean stopIntelligence;
        PendingRisk pendingRisk;
        long nextExchangeCheck;
        final Set<ExchangeTarget> exchangeChecks = new HashSet<>();
        final ConcurrentLinkedQueue<ResearchRequest> intelligenceRequests = new ConcurrentLinkedQueue<>();
        final ConcurrentLinkedQueue<String> scalpRequests = new ConcurrentLinkedQueue<>();
        final ConcurrentLinkedQueue<String> trainingStarts = new ConcurrentLinkedQueue<>();
        final ConcurrentLinkedQueue<ExchangeRequest> exchangeRequests = new ConcurrentLinkedQueue<>();

        Session(MarketRequest request) { this.request = request; }
    }

    static State state() { return state; }

    static void readSettings(Context context, Consumer<String> done) {
        queueSettings(context, new SettingsRequest("", "", "", done));
    }

    static void saveRisk(Context context, int market, String risk, Consumer<String> done) {
        queueSettings(context, new SettingsRequest(marketName(market), risk, "", done));
    }

    static void saveSettings(Context context, int market, JSONObject settings, Consumer<String> done) {
        queueSettings(context, new SettingsRequest(marketName(market), "", settings.toString(), done));
    }

    static void readStrategy(Context context, int market, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.STRATEGY, marketName(market), "", done));
    }

    static void saveStrategy(Context context, int market, JSONArray selection, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.SAVE, marketName(market), selection.toString(), done));
    }

    static void strategyLearning(Context context, int market, JSONObject options, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.LEARNING, marketName(market), options.toString(), done));
    }

    static void readTraining(Context context, int market, String symbol, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.STATUS, marketName(market), symbol, done));
    }

    static void exportModel(Context context, String modelId, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.MODEL_EXPORT, "", modelId, done));
    }

    static void importModel(Context context, String bundle, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.MODEL_IMPORT, "", bundle, done));
    }

    static void readInsights(Context context, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.INSIGHTS, "", "", done));
    }

    static void readActivity(Context context, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.ACTIVITY, "", "", done));
    }

    static void configureInsights(Context context, JSONObject options, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.CONFIGURE, "", options.toString(), done));
    }

    static void readMarketIntelligence(Context context, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.INTELLIGENCE_STATUS, "", "", done));
    }

    static void studyMarketIntelligence(Context context, JSONObject options, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.INTELLIGENCE_STUDY, "", options.toString(), done));
    }

    // A user-visible foreground session owns all network work, even when
    // no trading or training is active. Null options mean one manual refresh.
    static void marketIntelligenceCommand(Context context, JSONObject options) {
        Intent intent = new Intent(context, PaperService.class).setAction(INTELLIGENCE);
        if (options != null) intent.putExtra(INTELLIGENCE_OPTIONS, options.toString());
        context.startForegroundService(intent);
    }

    static void saveFuturesLeverage(Context context, int leverage, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.LEVERAGE, "", String.valueOf(leverage), done));
    }

    static void quoteRisk(Context context, JSONObject values, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.RISK, "", values.toString(), done));
    }

    static void readRiskInstrument(Context context, String symbol, double notionalUsdt, BiConsumer<JSONObject, String> done) {
        RISK_LOOKUPS.add(new RiskLookup(symbol, notionalUsdt, done));
        scheduleSettingsDrain(context.getApplicationContext());
    }

    static void configureScalp(Context context, JSONObject options) {
        context.startForegroundService(new Intent(context, PaperService.class).setAction(SCALP)
            .putExtra(SCALP_OPTIONS, options.toString()));
    }

    static void startTraining(Context context, JSONObject options) {
        context.startForegroundService(new Intent(context, PaperService.class).setAction(TRAIN)
            .putExtra(TRAIN_OPTIONS, options.toString()));
    }

    static void cancelTraining(Context context, BiConsumer<JSONObject, String> done) {
        queueResearch(context, new ResearchRequest(ResearchAction.CANCEL, "", "", done));
    }

    static void exchangeSettings(Context context, LiveCredentialStore.Venue venue, LiveAction action, int market, JSONObject config,
                             LiveCredentialStore.Credentials credentials, BiConsumer<JSONObject, String> done) {
        if (action == LiveAction.START || action == LiveAction.STOP || action == LiveAction.REFRESH || action == LiveAction.CLOSE) {
            throw new IllegalArgumentException("Exchange command requires foreground service");
        }
        EXCHANGE_SETTINGS.add(new ExchangeRequest(venue, action, market, config == null ? "" : config.toString(), credentials, 0, done));
        scheduleSettingsDrain(context.getApplicationContext());
    }

    static void exchangeCommand(Context context, LiveCredentialStore.Venue venue, LiveAction action, int market, int horizonMinutes) {
        if (action != LiveAction.START && action != LiveAction.STOP && action != LiveAction.REFRESH && action != LiveAction.CLOSE) {
            throw new IllegalArgumentException("Unexpected foreground command");
        }
        exchangeCommand(context, venue, action, market, horizonMinutes, "");
    }

    static void exchangeCommand(Context context, LiveCredentialStore.Venue venue, LiveAction action, int market, int horizonMinutes, String review) {
        marketName(market);
        context.startForegroundService(new Intent(context, PaperService.class)
            .setAction(venue == LiveCredentialStore.Venue.DEMO ? SCALP_DEMO : LIVE)
            .putExtra(LIVE_ACTION, action.name()).putExtra(MARKET, market).putExtra(DEMO_HORIZON, horizonMinutes).putExtra("review", review));
    }

    private static String marketName(int market) {
        return switch (market) {
            case SPOT -> "spot";
            case FUTURES -> "futures";
            default -> throw new IllegalArgumentException("Invalid Paper market");
        };
    }

    private static void queueSettings(Context context, SettingsRequest request) {
        SETTINGS.add(request);
        scheduleSettingsDrain(context.getApplicationContext());
    }

    private static void queueResearch(Context context, ResearchRequest request) {
        RESEARCH.add(request);
        scheduleSettingsDrain(context.getApplicationContext());
    }

    private static void scheduleSettingsDrain(Context app) {
        if (!SETTINGS_DRAIN_SCHEDULED.compareAndSet(false, true)) return;
        ENGINE.execute(() -> {
            try {
                // The running session consumes requests directly. This handles the idle queue and the end of a session.
                SettingsRequest request;
                while ((request = SETTINGS.poll()) != null) applyIdleSettings(app, request);
                ResearchRequest research;
                while ((research = RESEARCH.poll()) != null) applyIdleResearch(app, research);
                RiskLookup lookup;
                while ((lookup = RISK_LOOKUPS.poll()) != null) applyIdleRisk(app, lookup);
                ExchangeRequest exchange;
                while ((exchange = EXCHANGE_SETTINGS.poll()) != null) applyIdleExchange(app, exchange);
            } finally {
                SETTINGS_DRAIN_SCHEDULED.set(false);
                // Catch requests queued just after the final poll while this drain was still marked scheduled.
                if (!SETTINGS.isEmpty() || !RESEARCH.isEmpty() || !EXCHANGE_SETTINGS.isEmpty() || !RISK_LOOKUPS.isEmpty()) scheduleSettingsDrain(app);
            }
        });
    }

    private static void applyIdleSettings(Context app, SettingsRequest request) {
        try {
            completeSettings(request, withRuntime(app, false, runtime -> applySettings(app, runtime, request)));
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Cannot open Paper settings", error);
            completeSettings(request, new SettingsResult(null, app.getString(R.string.settings_failed)));
        }
    }

    private static SettingsResult applySettings(Context context, NodeRuntime runtime, SettingsRequest request) {
        try {
            var globals = runtime.getGlobalObject();
            globals.set("settingsMarket", request.market());
            globals.set("settingsRisk", request.risk());
            globals.set("settingsJson", request.settings());
            String result = runtime.getExecutor("""
                (() => {
                    try {
                        if (settingsRisk) paperRuntime.saveRisk(settingsMarket, settingsRisk);
                        if (settingsJson) paperRuntime.saveSettings(settingsMarket, JSON.parse(settingsJson));
                    } catch (error) {
                        if (error?.code === 'VALIDATION_ERROR' || error?.code === 'STORAGE_ERROR')
                            return JSON.stringify({ error: error.message });
                        throw error;
                    }
                    return JSON.stringify({ report: paperRuntime.snapshot() });
                })()
                """).executeString();
            var resultJson = new JSONObject(result);
            if (resultJson.has("error")) {
                return new SettingsResult(null, resultJson.getString("error"));
            }
            return new SettingsResult(Report.read(resultJson.getJSONObject("report")), null);
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Cannot read or save Paper settings", error);
            return new SettingsResult(null, context.getString(R.string.settings_failed));
        }
    }

    private static void completeSettings(SettingsRequest request, SettingsResult result) {
        MAIN.post(() -> {
            if (result.report() != null) state = new State(state.phase(), state.requestedMarkets(), result.report());
            request.done().accept(result.error());
        });
    }

    private static void applyIdleResearch(Context app, ResearchRequest request) {
        ResearchResult result;
        try {
            result = withRuntime(app, false, runtime -> applyResearch(app, runtime, request));
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Cannot open Paper research", error);
            result = new ResearchResult(null, app.getString(R.string.poloq_failed));
        }
        completeResearch(request, result);
    }

    private static ResearchResult applyResearch(Context context, NodeRuntime runtime, ResearchRequest request) {
        try {
            var globals = runtime.getGlobalObject();
            globals.set("researchMarket", request.market());
            globals.set("researchValue", request.value());
            globals.set("researchAction", request.action().name());
            var result = new JSONObject(runtime.getExecutor("""
                (() => {
                    try {
                        let report;
                        switch (researchAction) {
                            case 'STRATEGY': report = paperRuntime.strategy(researchMarket); break;
                            case 'SAVE': report = paperRuntime.saveStrategy(researchMarket, JSON.parse(researchValue)); break;
                            case 'LEARNING': report = paperRuntime.strategyLearning(researchMarket, JSON.parse(researchValue)); break;
                            case 'STATUS': report = researchValue ? paperRuntime.trainingStatus(researchMarket, researchValue)
                                : paperRuntime.trainingStatus(); break;
                            case 'START': report = paperRuntime.startTraining(JSON.parse(researchValue)); break;
                            case 'CANCEL': report = paperRuntime.cancelTraining(); break;
                            case 'INSIGHTS': report = paperRuntime.researchSnapshot(); break;
                            case 'ACTIVITY': report = paperRuntime.activitySnapshot(); break;
                            case 'MODEL_EXPORT': report = { json: JSON.stringify(paperRuntime.modelExport(researchValue)) }; break;
                            case 'MODEL_IMPORT': report = paperRuntime.modelImport(JSON.parse(researchValue)); break;
                            case 'CONFIGURE': report = paperRuntime.researchConfigure(JSON.parse(researchValue)); break;
                            case 'RISK': report = paperRuntime.riskQuote(JSON.parse(researchValue)); break;
                            case 'SCALP': report = paperRuntime.scalpConfigure(JSON.parse(researchValue)); break;
                            case 'LEVERAGE': report = paperRuntime.saveFuturesLeverage(Number(researchValue)); break;
                            case 'INTELLIGENCE_STATUS': report = paperRuntime.intelligenceSnapshot(); break;
                            case 'INTELLIGENCE_CONFIGURE': report = paperRuntime.intelligenceConfigure(JSON.parse(researchValue)); break;
                            case 'INTELLIGENCE_REFRESH': report = paperRuntime.intelligenceRefresh(); break;
                            case 'INTELLIGENCE_STUDY': report = paperRuntime.intelligenceStudy(JSON.parse(researchValue)); break;
                        }
                        return JSON.stringify({ report });
                    } catch (error) {
                        if (error?.code === 'VALIDATION_ERROR' || error?.code === 'STORAGE_ERROR')
                            return JSON.stringify({ error: error.message });
                        throw error;
                    }
                })()
                """).executeString());
            if (result.has("error")) return new ResearchResult(null, result.getString("error"));
            JSONObject snapshot = result.getJSONObject("report");
            if (request.action() == ResearchAction.INSIGHTS) snapshot.put("scalpOperationError", scalpError);
            if (request.action() == ResearchAction.ACTIVITY) applyActivityDetails(snapshot);
            if (request.action() == ResearchAction.INTELLIGENCE_STATUS) snapshot.put("operationError", intelligenceError);
            TrainingOutcome previous = trainingOutcome;
            if (request.action() == ResearchAction.STATUS && previous != null
                    && "idle".equals(snapshot.optString("state"))) {
                snapshot.put("state", previous.state()).put("message", previous.message());
                if (previous.queue() != null) snapshot.put("queue", new JSONObject(previous.queue()));
            }
            return new ResearchResult(snapshot, null);
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Paper research operation failed", error);
            return new ResearchResult(null, context.getString(R.string.poloq_failed));
        }
    }

    private static void completeResearch(ResearchRequest request, ResearchResult result) {
        MAIN.post(() -> request.done().accept(result.snapshot(), result.error()));
    }

    private static void applyActivityDetails(JSONObject snapshot) throws JSONException {
        var rows = snapshot.getJSONArray("rows");
        for (int i = 0; i < rows.length(); i++) {
            var row = rows.getJSONObject(i);
            switch (row.getString("id")) {
                case "paper-scalp" -> addActivityError(row, scalpError);
                case "market-intelligence" -> addActivityError(row, intelligenceError);
                case "demo-spot" -> addExchangeCheckError(row, LiveCredentialStore.Venue.DEMO, SPOT);
                case "demo-futures" -> addExchangeCheckError(row, LiveCredentialStore.Venue.DEMO, FUTURES);
                case "live-spot" -> addExchangeCheckError(row, LiveCredentialStore.Venue.LIVE, SPOT);
                case "live-futures" -> addExchangeCheckError(row, LiveCredentialStore.Venue.LIVE, FUTURES);
                case "poloq-training" -> {
                    var previous = trainingOutcome;
                    if (previous != null && "idle".equals(row.optString("state"))) {
                        row.put("state", previous.state()).put("message", previous.message());
                        if ("error".equals(previous.state())) addActivityError(row, previous.message());
                    }
                }
                default -> { }
            }
        }
    }

    private static void addActivityError(JSONObject row, String message) throws JSONException {
        if (message != null && !message.isBlank()) row.put("error", message);
    }

    private static void addExchangeCheckError(JSONObject row, LiveCredentialStore.Venue venue, int market) throws JSONException {
        var check = EXCHANGE_CHECKS.get(new ExchangeTarget(venue, market));
        if (row.optBoolean("active") || check == null || check.optLong("checkedAt") <= row.optLong("updatedAt")) return;
        var status = check.optString("status");
        if ("ready".equals(status)) return;
        var failure = check.optJSONObject("failure");
        var message = "interrupted".equals(status) ? "Sprawdzenie połączenia przerwano."
            : "Nie udało się potwierdzić połączenia z Bybit.";
        if (failure != null && !failure.optString("code").isBlank()) message += " " + failure.optString("code") + ".";
        addActivityError(row, message);
        row.put("updatedAt", check.optLong("checkedAt"));
    }

    // A public instrument lookup is asynchronous. In an active engine it is
    // pumped alongside trading tasks, never by sleeping the protection loop.
    private static PendingRisk beginRisk(NodeRuntime runtime, RiskLookup request) throws Exception {
        var globals = runtime.getGlobalObject();
        globals.set("riskSymbol", request.symbol());
        globals.set("riskNotional", request.notional());
        runtime.getExecutor("""
            (() => {
                const seq = globalThis.paperRiskLookupSeq = (globalThis.paperRiskLookupSeq ?? 0) + 1;
                const symbol = riskSymbol, notional = riskNotional;
                globalThis.paperRiskLookupResult = null;
                Promise.resolve().then(() => paperRuntime.riskInstrument(symbol, notional))
                    .then(report => { if (paperRiskLookupSeq === seq) paperRiskLookupResult = { report }; })
                    .catch(error => {
                        if (paperRiskLookupSeq === seq) paperRiskLookupResult = {error: error?.code === 'VALIDATION_ERROR'
                            ? 'Sprawdź parę i wartość pozycji.' : 'Nie udało się pobrać limitów Bybit.'};
                    });
            })()
            """).executeVoid();
        return new PendingRisk(request, SystemClock.elapsedRealtime() + RISK_LOOKUP_TIMEOUT_MS);
    }

    private static ResearchResult pollRisk(NodeRuntime runtime, PendingRisk pending) throws Exception {
        String value = runtime.getExecutor("JSON.stringify(globalThis.paperRiskLookupResult ?? null)").executeString();
        if (!"null".equals(value)) {
            JSONObject result = new JSONObject(value);
            return result.has("error") ? new ResearchResult(null, result.getString("error"))
                : new ResearchResult(result.getJSONObject("report"), null);
        }
        if (SystemClock.elapsedRealtime() >= pending.deadline()) {
            runtime.getExecutor("globalThis.paperRiskLookupSeq++; globalThis.paperRiskLookupResult = null").executeVoid();
            return new ResearchResult(null, "Przekroczono czas odczytu limitów Bybit.");
        }
        return null;
    }

    private static void completeRisk(RiskLookup request, ResearchResult result) {
        MAIN.post(() -> request.done().accept(result.snapshot(), result.error()));
    }

    private static void applyIdleRisk(Context app, RiskLookup request) {
        try {
            var result = withRuntime(app, false, runtime -> {
                PendingRisk pending = beginRisk(runtime, request);
                while (true) {
                    runtime.await(V8AwaitMode.RunNoWait);
                    var current = pollRisk(runtime, pending);
                    if (current != null) return current;
                    SystemClock.sleep(NODE_POLL_MS);
                }
            });
            completeRisk(request, result);
        } catch (Exception | LinkageError failure) {
            completeRisk(request, new ResearchResult(null, "Nie udało się pobrać limitów Bybit."));
        }
    }

    private static void advanceRisk(NodeRuntime runtime, Session session) {
        try {
            if (session.pendingRisk == null) {
                RiskLookup request = RISK_LOOKUPS.poll();
                if (request != null) {
                    try { session.pendingRisk = beginRisk(runtime, request); }
                    catch (Exception | LinkageError failure) {
                        completeRisk(request, new ResearchResult(null, "Nie udało się pobrać limitów Bybit."));
                    }
                }
            }
            if (session.pendingRisk != null) {
                var result = pollRisk(runtime, session.pendingRisk);
                if (result != null) {
                    completeRisk(session.pendingRisk.request(), result);
                    session.pendingRisk = null;
                }
            }
        } catch (Exception | LinkageError failure) {
            cancelRisk(session);
        }
    }

    private static void cancelRisk(Session session) {
        if (session.pendingRisk != null) {
            completeRisk(session.pendingRisk.request(), new ResearchResult(null, "Przerwano odczyt limitów Bybit."));
            session.pendingRisk = null;
        }
    }

    private static void applyIdleExchange(Context context, ExchangeRequest request) {
        ResearchResult result;
        try { result = withRuntime(context, false, runtime -> applyExchange(context, runtime, request)); }
        catch (Exception | LinkageError error) { result = exchangeFailure(context, request); }
        completeExchange(request, result);
    }

    private static ResearchResult exchangeFailure(Context context, ExchangeRequest request) {
        return new ResearchResult(null, context.getString(request.demo() ? R.string.scalp_demo_failed : R.string.live_failed));
    }

    private static void completeExchange(ExchangeRequest request, ResearchResult result) {
        if (request.done() != null) {
            MAIN.post(() -> request.done().accept(result.snapshot(), result.error()));
        } else if (request.demo()) {
            demoError = result.error() == null ? "" : result.error();
        } else {
            liveError = result.error() == null ? "" : result.error();
        }
    }

    private static ResearchResult applyExchange(Context context, NodeRuntime runtime, ExchangeRequest request) {
        try {
            var globals = runtime.getGlobalObject();
            globals.set("liveMarket", marketName(request.market()));
            globals.set("liveConfig", request.config());
            globals.set("liveAction", request.action().name());
            globals.set("exchangeDemo", request.demo());
            globals.set("demoHorizon", request.horizonMinutes());
            var credentials = switch (request.action()) {
                case SAVE_KEY -> request.credentials();
                case START, REFRESH, CLOSE -> LiveCredentialStore.read(context, request.venue());
                default -> null;
            };
            globals.set("liveKey", credentials == null ? null : credentials.key());
            globals.set("liveSecret", credentials == null ? null : credentials.secret());
            JSONObject reply;
            try {
                reply = new JSONObject(runtime.getExecutor("""
                    (() => {
                        try {
                            const venue = exchangeDemo ? "demo-trading" : "live-trading";
                            const read = () => exchangeDemo ? paperRuntime.demoScalpSnapshot(liveMarket) : paperRuntime.liveSnapshot(liveMarket);
                            if (liveAction === 'START') {
                                const current = read();
                                if (JSON.stringify(JSON.parse(liveConfig || "null")) !== JSON.stringify([current.config, current.selection, current.policy, current.scanner]))
                                    throw Object.assign(new Error("Ustawienia zmieniły się. Potwierdź ponownie."), {code:"VALIDATION_ERROR"});
                            }
                            if (liveAction === 'STRATEGY' || liveAction === 'SCANNER' || liveAction === 'POLICY') {
                                paperRuntime.exchangeSettings(venue, liveMarket, liveAction.toLowerCase(), JSON.parse(liveConfig).value);
                            }
                            if (exchangeDemo) {
                                if (liveKey && liveSecret) paperRuntime.setDemoCredentials(liveKey, liveSecret, liveAction !== 'SAVE_KEY');
                                switch (liveAction) {
                                    case 'CONFIGURE': paperRuntime.demoScalpConfigure(liveMarket, JSON.parse(liveConfig)); break;
                                    case 'REMOVE_KEY': paperRuntime.clearDemoCredentials(); break;
                                    case 'START': if (demoHorizon === 0) paperRuntime.demoStart(liveMarket, true); else paperRuntime.demoScalpStart(liveMarket, demoHorizon, true); break;
                                    case 'STOP': paperRuntime.demoScalpStop(liveMarket); break;
                                    case 'REFRESH': paperRuntime.demoScalpRefresh(liveMarket); break;
                                    case 'CLOSE': paperRuntime.demoScalpClose(liveMarket, true); break;
                                }
                                return JSON.stringify({ report: paperRuntime.demoScalpSnapshot(liveMarket) });
                            }
                            if (liveKey && liveSecret) paperRuntime.setLiveCredentials(liveKey, liveSecret);
                            switch (liveAction) {
                                case 'CONFIGURE': paperRuntime.liveConfigure(liveMarket, JSON.parse(liveConfig)); break;
                                case 'REMOVE_KEY': paperRuntime.clearLiveCredentials(); break;
                                case 'START': paperRuntime.liveStart(liveMarket, true, read().selection.includes("poloq")); break;
                                case 'STOP': paperRuntime.liveStop(liveMarket); break;
                                case 'REFRESH': paperRuntime.liveRefresh(liveMarket); break;
                                case 'CLOSE': paperRuntime.liveClose(liveMarket, true); break;
                            }
                            return JSON.stringify({ report: paperRuntime.liveSnapshot(liveMarket) });
                        } catch (error) {
                            return JSON.stringify({ error: ['VALIDATION_ERROR', 'QUOTE_WAIT'].includes(error?.code)
                                ? error.message : exchangeDemo ? 'Operacja Bybit Demo niedostępna.' : 'Operacja Live niedostępna.' });
                        }
                    })()
                    """).executeString());
            } finally {
                globals.delete("liveKey");
                globals.delete("liveSecret");
            }
            if (reply.has("error")) return new ResearchResult(null, reply.getString("error"));
            try {
                if (request.action() == LiveAction.SAVE_KEY) LiveCredentialStore.save(context, request.venue(), credentials);
                if (request.action() == LiveAction.REMOVE_KEY) LiveCredentialStore.remove(context, request.venue());
            } catch (Exception storageError) {
                Log.w(TAG, "Bybit credential storage failed: " + request.venue() + "/" + request.action());
                return new ResearchResult(null, "Magazyn Androida nie zdołał " + (request.action() == LiveAction.SAVE_KEY
                    ? "zapisać klucza." : "usunąć klucza."));
            }
            if (request.action() == LiveAction.SAVE_KEY || request.action() == LiveAction.REMOVE_KEY) {
                EXCHANGE_CHECKS.keySet().removeIf(target -> target.venue() == request.venue());
                if (request.demo()) demoError = ""; else liveError = "";
            }
            JSONObject report = reply.getJSONObject("report");
            report.put("credentialsConfigured", LiveCredentialStore.configured(context, request.venue()));
            report.put("operationError", request.demo() ? demoError : liveError);
            report.put("connectionCheck", EXCHANGE_CHECKS.get(request.target()));
            return new ResearchResult(report, null);
        } catch (Exception | LinkageError error) {
            return exchangeFailure(context, request);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (STOP.equals(action)) {
            if (session == null) stopSelf();
            else {
                if (!intent.hasExtra(MARKET)) {
                    session.trainingStarts.clear();
                    session.stopTraining = true;
                    session.stopExchange = true;
                    session.exchangeRequests.removeIf(request -> request.action() == LiveAction.START);
                    session.scalpRequests.clear();
                    session.stopScalp = true;
                    session.intelligenceRequests.clear();
                    session.stopIntelligence = true;
                }
                var previous = session.request;
                int markets = previous.markets() & ~intent.getIntExtra(MARKET, ALL_MARKETS);
                requestMarkets(new MarketRequest(markets, (markets & FUTURES) == 0 ? null : previous.futuresConfirmation()));
            }
        } else if (START.equals(action)) {
            int market = intent.getIntExtra(MARKET, 0) & ALL_MARKETS;
            boolean confirmed = market == FUTURES && intent.getBooleanExtra(CONFIRMED_FUTURES_RISK_SESSION, false);
            if (session == null) {
                if (market != 0) start(new MarketRequest(market, confirmed ? new FuturesRiskConfirmation() : null), null);
                else stopSelf();
            } else {
                var previous = session.request;
                if ((previous.markets() & market) == 0 && market != 0) {
                    requestMarkets(new MarketRequest(previous.markets() | market,
                        confirmed ? new FuturesRiskConfirmation() : previous.futuresConfirmation()));
                }
            }
        } else if (TRAIN.equals(action)) {
            String options = intent.getStringExtra(TRAIN_OPTIONS);
            if (options == null) {
                if (session == null) stopSelf();
            } else {
                trainingOutcome = null;
                Session active = session;
                if (active == null || !enqueueTraining(active, options)) start(new MarketRequest(0, null), options);
            }
        } else if (SCALP.equals(action)) {
            String options = intent.getStringExtra(SCALP_OPTIONS);
            if (options != null && options.length() <= 4096) {
                scalpError = "";
                Session active = session;
                if (active == null || !enqueueScalp(active, options)) start(new MarketRequest(0, null), null, null, options);
            } else if (session == null) stopSelf();
        } else if (INTELLIGENCE.equals(action)) {
            String options = intent.getStringExtra(INTELLIGENCE_OPTIONS);
            if (options == null || options.length() <= 4096) {
                intelligenceError = "";
                var request = new ResearchRequest(options == null ? ResearchAction.INTELLIGENCE_REFRESH
                    : ResearchAction.INTELLIGENCE_CONFIGURE, "", options == null ? "" : options, null);
                Session active = session;
                if (active == null || !enqueueIntelligence(active, request))
                    start(new MarketRequest(0, null), null, null, null, request);
            } else if (session == null) stopSelf();
        } else if (LIVE.equals(action) || SCALP_DEMO.equals(action)) {
            int market = intent.getIntExtra(MARKET, 0);
            String operation = intent.getStringExtra(LIVE_ACTION);
            if ((market == SPOT || market == FUTURES) && operation != null
                && ("START".equals(operation) || "STOP".equals(operation) || "REFRESH".equals(operation) || "CLOSE".equals(operation))) {
                var venue = SCALP_DEMO.equals(action) ? LiveCredentialStore.Venue.DEMO : LiveCredentialStore.Venue.LIVE;
                int horizon = intent.getIntExtra(DEMO_HORIZON, 0);
                var request = new ExchangeRequest(venue, LiveAction.valueOf(operation), market, intent.getStringExtra("review"), null, horizon, null);
                Session active = session;
                if (active == null || !enqueueExchange(active, request)) start(new MarketRequest(0, null), null, request);
            } else if (session == null) stopSelf();
        } else if (session == null) stopSelf();
        return START_NOT_STICKY;
    }

    private static boolean enqueueTraining(Session active, String options) {
        synchronized (active) {
            if (active.exiting) return false;
            active.trainingStarts.add(options);
            return true;
        }
    }

    private static boolean enqueueScalp(Session active, String options) {
        synchronized (active) {
            if (active.exiting) return false;
            active.scalpRequests.add(options);
            return true;
        }
    }

    private static boolean enqueueIntelligence(Session active, ResearchRequest request) {
        synchronized (active) {
            if (active.exiting) return false;
            active.intelligenceRequests.add(request);
            return true;
        }
    }

    private static boolean enqueueExchange(Session active, ExchangeRequest request) {
        synchronized (active) {
            if (active.exiting) return false;
            active.exchangeRequests.add(request);
            return true;
        }
    }

    private void requestMarkets(MarketRequest request) {
        Session active = session;
        synchronized (active) {
            if (active.exiting && request.markets() != 0) {
                start(request, null);
                return;
            }
            if (active.request.equals(request)) return;
            active.request = request;
        }
        int markets = request.markets();
        Phase phase = markets == 0 && !active.live && !active.demo && active.exchangeRequests.isEmpty()
            && !active.training && active.trainingStarts.isEmpty() && !active.scalp && active.scalpRequests.isEmpty()
            && !active.intelligence && active.intelligenceRequests.isEmpty()
            ? Phase.STOPPING : state.phase();
        state = new State(phase, markets, state.report());
        if (phase == Phase.STOPPING) publishNotification(R.string.engine_stopping);
    }

    private void start(MarketRequest request, String trainingOptions) {
        start(request, trainingOptions, null);
    }

    private void start(MarketRequest request, String trainingOptions, ExchangeRequest exchangeRequest) {
        start(request, trainingOptions, exchangeRequest, null);
    }

    private void start(MarketRequest request, String trainingOptions, ExchangeRequest exchangeRequest, String scalpOptions) {
        start(request, trainingOptions, exchangeRequest, scalpOptions, null);
    }

    private void start(MarketRequest request, String trainingOptions, ExchangeRequest exchangeRequest, String scalpOptions,
                       ResearchRequest intelligenceRequest) {
        Session active = new Session(request);
        if (scalpOptions != null) active.scalpRequests.add(scalpOptions);
        if (intelligenceRequest != null) active.intelligenceRequests.add(intelligenceRequest);
        if (trainingOptions != null) active.trainingStarts.add(trainingOptions);
        if (exchangeRequest != null) active.exchangeRequests.add(exchangeRequest);
        session = active;
        state = new State(Phase.STARTING, request.markets(), state.report());
        try {
            NotificationManager notifications = getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(new NotificationChannel(CHANNEL,
                getString(R.string.notification_channel), NotificationManager.IMPORTANCE_LOW));
            notifications.createNotificationChannel(new NotificationChannel(TRADE_CHANNEL,
                getString(R.string.paper_trade_alert_channel), NotificationManager.IMPORTANCE_LOW));
            notifications.createNotificationChannel(new NotificationChannel(DRAWDOWN_CHANNEL,
                getString(R.string.paper_drawdown_alert_channel), NotificationManager.IMPORTANCE_DEFAULT));
            Notification notification = notification(R.string.engine_starting);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            notificationText = R.string.engine_starting;
            releaseWakeLock();
            PowerManager power = getSystemService(PowerManager.class);
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PoloqP:PaperAutomation");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
            ENGINE.execute(() -> run(active));
        } catch (RuntimeException error) {
            Log.e(TAG, "Cannot start Paper service", error);
            finish(active, true, null);
        }
    }

    private void run(Session active) {
        boolean failed = false;
        Report stopped = null;
        try {
            stopped = withRuntime(this, true, runtime -> {
                Log.i(TAG, "Engine started with Node " + runtime.getExecutor("process.version").executeString());
                return pump(runtime, active);
            });
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Paper engine failed", error);
            failed = true;
            if (active.training || !active.trainingStarts.isEmpty()) {
                trainingOutcome = new TrainingOutcome("error", getString(R.string.poloq_failed));
            }
        }
        for (var target : active.exchangeChecks) {
            var check = EXCHANGE_CHECKS.get(target);
            if (check == null || !"checking".equals(check.optString("status"))) continue;
            try {
                check.put("status", "interrupted").put("checkedAt", System.currentTimeMillis());
            } catch (JSONException error) {
                EXCHANGE_CHECKS.remove(target);
            }
        }
        cancelRisk(active);
        boolean hadError = failed;
        Report finalReport = stopped;
        MAIN.post(() -> finish(active, hadError, finalReport));
    }

    private static <T> T withRuntime(Context context, boolean drain, RuntimeTask<T> task) throws Exception {
        File code = new File(context.getCodeCacheDir(), "paper-engine");
        copyAssets(context.getAssets(), "engine", code);
        File data = new File(context.getNoBackupFilesDir(), "trading-paper");

        try (NodeRuntime runtime = V8Host.getNodeI18nInstance().createV8Runtime()) {
            try {
                var globals = runtime.getGlobalObject();
                globals.set("engineEntry", new File(code, "android-paper.cjs").getAbsolutePath());
                globals.set("paperData", data.getAbsolutePath());
                runtime.getExecutor("""
                    process.on('unhandledRejection', error => {
                        globalThis.paperRuntimeError = error ?? new Error('Paper request rejected');
                    });
                    globalThis.paperRuntime = require('node:module').createRequire(engineEntry)(engineEntry)
                        .createPaperRuntime(paperData);
                    """).executeVoid();
                return task.run(runtime);
            } finally {
                try {
                    runtime.getExecutor("globalThis.paperRuntime?.close()").executeVoid();
                } finally {
                    // Finish the abort callbacks after the backend has cancelled its outstanding requests.
                    if (drain) {
                        long end = SystemClock.elapsedRealtime() + 300;
                        do {
                            runtime.await(V8AwaitMode.RunNoWait);
                            SystemClock.sleep(30);
                        } while (SystemClock.elapsedRealtime() < end);
                    }
                }
            }
        }
    }

    private Report pump(NodeRuntime runtime, Session active) throws Exception {
        MarketRequest appliedRequest = null;
        FuturesRiskConfirmation appliedConfirmation = null;
        long nextTick = 0;
        long nextStatus = 0;
        long nextLog = 0;
        while (!active.destroyed) {
            runtime.await(V8AwaitMode.RunNoWait);
            var request = active.request;
            int requested = request.markets();
            long now = SystemClock.elapsedRealtime();
            String validationError = "";
            if (request != appliedRequest) {
                var confirmation = request.futuresConfirmation();
                boolean startNewRiskSession = confirmation != null && confirmation != appliedConfirmation;
                if (startNewRiskSession) appliedConfirmation = confirmation;
                int previous = appliedRequest == null ? 0 : appliedRequest.markets();
                validationError = applyMarketRequest(runtime, requested, requested ^ previous, startNewRiskSession);
                appliedRequest = request;
                nextTick = now + TICK_INTERVAL_MS;
                nextStatus = nextLog = 0;
            } else if ((requested != 0 || active.live || active.demo || active.scalp || active.intelligence) && now >= nextTick) {
                runtime.getExecutor("""
                    if (globalThis.paperRuntimeError) throw paperRuntimeError;
                    paperRuntime.tick();
                    """).executeVoid();
                nextTick = now + TICK_INTERVAL_MS;
            }
            advanceTraining(runtime, active);
            advanceExchange(runtime, active, now);
            advanceScalp(runtime, active);
            advanceIntelligence(runtime, active);
            synchronized (active) {
                if (active.request == request && requested == 0 && !active.training && active.trainingStarts.isEmpty()
                        && !active.live && !active.demo && active.exchangeRequests.isEmpty() && !active.scalp && active.scalpRequests.isEmpty()
                        && !active.intelligence && active.intelligenceRequests.isEmpty()) {
                    active.exiting = true;
                }
            }
            if (active.exiting) {
                drainAlerts(runtime, active);
                return Report.read(new JSONObject(runtime.getExecutor("JSON.stringify(paperRuntime.snapshot())").executeString()));
            }
            if (now >= nextStatus) {
                drainAlerts(runtime, active);
                String json = runtime.getExecutor("JSON.stringify(paperRuntime.snapshot())").executeString();
                Report report = Report.read(new JSONObject(json));
                String error = validationError;
                boolean training = active.training;
                boolean live = active.live;
                boolean demo = active.demo;
                boolean scalp = active.scalp;
                boolean intelligence = active.intelligence;
                MAIN.post(() -> showStatus(active, request, report, training, live, demo, scalp, intelligence, error));
                nextStatus = now + STATUS_INTERVAL_MS;
                if (now >= nextLog) {
                    Log.i(TAG, "Paper status Spot=" + report.spot().running() + " Futures=" + report.futures().running()
                        + " SpotCooldown=" + report.spotCooldown().running()
                        + " StudyQuoteAt=" + report.spotCooldown().quoteAt()
                        + " StudyScanAt=" + report.spotCooldown().scanAt());
                    nextLog = now + LOG_INTERVAL_MS;
                }
            }
            SettingsRequest settingsRequest = SETTINGS.poll();
            if (settingsRequest != null) completeSettings(settingsRequest, applySettings(this, runtime, settingsRequest));
            ResearchRequest researchRequest = RESEARCH.poll();
            if (researchRequest != null) completeResearch(researchRequest, applyResearch(this, runtime, researchRequest));
            ExchangeRequest exchangeRequest = EXCHANGE_SETTINGS.poll();
            if (exchangeRequest != null) completeExchange(exchangeRequest, applyExchange(this, runtime, exchangeRequest));
            advanceRisk(runtime, active);
            SystemClock.sleep(NODE_POLL_MS);
        }
        return null;
    }

    private void advanceExchange(NodeRuntime runtime, Session active, long now) throws Exception {
        if (active.stopExchange) {
            active.stopExchange = false;
            runtime.getExecutor("""
                paperRuntime.liveStop('spot'); paperRuntime.liveStop('futures');
                paperRuntime.demoScalpStop('spot'); paperRuntime.demoScalpStop('futures');
                """).executeVoid();
        }
        var request = active.exchangeRequests.poll();
        if (request != null) {
            var result = applyExchange(this, runtime, request);
            completeExchange(request, result);
            if (request.action() == LiveAction.REFRESH) {
                if (result.error() == null) {
                    EXCHANGE_CHECKS.put(request.target(), new JSONObject().put("status", "checking"));
                    active.exchangeChecks.add(request.target());
                    active.nextExchangeCheck = 0;
                } else {
                    EXCHANGE_CHECKS.remove(request.target());
                    active.exchangeChecks.remove(request.target());
                }
            }
            if (result.error() == null) {
                if (request.demo()) active.demo = true;
                else active.live = true;
            }
        }
        if (active.live) active.live = runtime.getExecutor("paperRuntime.liveActive()").executeBoolean();
        if (active.demo) active.demo = runtime.getExecutor("paperRuntime.demoScalpActive()").executeBoolean();
        if (!active.exchangeChecks.isEmpty() && (now >= active.nextExchangeCheck || !active.live && !active.demo)) {
            active.nextExchangeCheck = now + STATUS_INTERVAL_MS;
            var checks = active.exchangeChecks.iterator();
            while (checks.hasNext()) {
                ExchangeTarget target = checks.next();
                JSONObject saved = EXCHANGE_CHECKS.get(target);
                if (saved != null && "checking".equals(saved.optString("status"))) {
                    var method = target.demo() ? "demoScalpSnapshot" : "liveSnapshot";
                    var marketName = marketName(target.market());
                    var report = new JSONObject(runtime.getExecutor(
                        "JSON.stringify(paperRuntime." + method + "('" + marketName + "'))").executeString());
                    String reason = report.optString("reasonCode");
                    boolean checking = "checking".equals(reason);
                    if (checking && (target.demo() ? active.demo : active.live)) continue;
                    var failure = report.optJSONObject("lastReadFailure");
                    boolean connected = report.optJSONObject("account") != null && report.getJSONObject("account").optBoolean("connected");
                    boolean readError = "error".equals(report.optString("status")) || "exchange-error".equals(reason)
                        || "rate-limit".equals(reason) || "clock-sync".equals(reason) || "quote-stale".equals(reason) || "order-mismatch".equals(reason);
                    String status = checking ? "interrupted" : failure != null || !connected || readError ? "error" : "ready";
                    EXCHANGE_CHECKS.put(target, new JSONObject().put("status", status).put("reason", reason)
                        .put("failure", failure).put("checkedAt", System.currentTimeMillis()));
                    if (failure != null) Log.w(TAG, "Bybit read check failed: " + target.venue() + "/" + marketName
                        + " " + failure.optString("code") + " " + failure.optString("readStage"));
                }
                checks.remove();
            }
        }
    }

    private void advanceScalp(NodeRuntime runtime, Session active) {
        if (active.stopScalp) {
            active.stopScalp = false;
            active.scalpRequests.clear();
            var result = applyResearch(this, runtime, new ResearchRequest(ResearchAction.SCALP, "", "{\"enabled\":false}", null));
            if (result.error() == null) active.scalp = false;
            else scalpError = result.error();
        }
        String options = active.scalpRequests.poll();
        if (options != null) {
            var result = applyResearch(this, runtime, new ResearchRequest(ResearchAction.SCALP, "", options, null));
            scalpError = result.error() == null ? "" : result.error();
            if (result.error() == null) active.scalp = result.snapshot().optBoolean("active");
        }
    }

    private void advanceIntelligence(NodeRuntime runtime, Session active) throws Exception {
        if (active.stopIntelligence) {
            active.stopIntelligence = false;
            var result = applyResearch(this, runtime, new ResearchRequest(ResearchAction.INTELLIGENCE_CONFIGURE,
                "", "{\"enabled\":false}", null));
            if (result.error() == null) active.intelligence = false;
            else intelligenceError = result.error();
        }
        var request = active.intelligenceRequests.poll();
        if (request != null) {
            var result = applyResearch(this, runtime, request);
            intelligenceError = result.error() == null ? "" : result.error();
            if (result.error() == null) active.intelligence = result.snapshot().optBoolean("enabled")
                || result.snapshot().optBoolean("refreshing");
        }
        if (active.intelligence) active.intelligence = runtime.getExecutor("paperRuntime.intelligenceActive()").executeBoolean();
    }

    private void advanceTraining(NodeRuntime runtime, Session active) throws Exception {
        if (active.stopTraining) {
            active.stopTraining = false;
            if (active.training) runtime.getExecutor("paperRuntime.cancelTraining()").executeVoid();
        }
        String options = active.trainingStarts.poll();
        if (options != null) {
            var result = applyResearch(this, runtime, new ResearchRequest(ResearchAction.START, "", options, null));
            if (result.error() != null) trainingOutcome = new TrainingOutcome("error", result.error());
            else active.training = "running".equals(result.snapshot().optString("state"));
        }
        if (active.training && !runtime.getExecutor("paperRuntime.trainingRunning()").executeBoolean()) {
            var outcome = new JSONObject(runtime.getExecutor("JSON.stringify(paperRuntime.trainingStatus())").executeString());
            JSONObject queue = outcome.optJSONObject("queue");
            trainingOutcome = new TrainingOutcome(outcome.optString("state"), outcome.optString("message"),
                queue == null ? null : queue.toString());
            active.training = false;
        }
    }

    private static String applyMarketRequest(NodeRuntime runtime, int requested, int changed,
                                             boolean startNewRiskSession) throws Exception {
        var globals = runtime.getGlobalObject();
        globals.set("paperSpot", requestedState(SPOT, requested, changed));
        globals.set("paperFutures", requestedState(FUTURES, requested, changed));
        globals.set("paperSpotCooldown", requestedState(SPOT_COOLDOWN, requested, changed));
        globals.set("paperNewRiskSession", startNewRiskSession);
        return runtime.getExecutor("""
            (() => {
                let futures = paperFutures, message = '';
                if (paperNewRiskSession) {
                    try {
                        paperRuntime.startNewFuturesRiskSession(true);
                    } catch (error) {
                        if (error?.code !== 'VALIDATION_ERROR') throw error;
                        message = error.message;
                        futures = paperRuntime.snapshot().futures.running;
                    }
                }
                paperRuntime.setMarkets(paperSpot, futures, paperSpotCooldown);
                return message;
            })()
            """).executeString();
    }

    private static Boolean requestedState(int market, int requested, int changed) {
        // Leave other models alone if one of them halted between a tick and its next status update.
        return (changed & market) == 0 ? null : (requested & market) != 0;
    }

    private static void copyAssets(AssetManager assets, String directory, File destination) throws IOException {
        Files.createDirectories(destination.toPath());
        String[] names = assets.list(directory);
        if (names == null || names.length == 0) throw new IOException("Missing engine assets");
        for (String name : names) {
            String asset = directory + "/" + name;
            File target = new File(destination, name);
            String[] children = assets.list(asset);
            if (children != null && children.length > 0) {
                copyAssets(assets, asset, target);
            } else {
                try (InputStream input = assets.open(asset)) {
                    Files.copy(input, target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
            }
        }
    }

    private void showStatus(Session active, MarketRequest request, Report report, boolean training, boolean live,
                            boolean demo, boolean scalp, boolean intelligence, String error) {
        if (session != active || active.request != request) return;
        int markets = report.runningMarkets();
        if (markets != request.markets()) {
            active.request = new MarketRequest(markets, (markets & FUTURES) == 0 ? null : request.futuresConfirmation());
        }
        if (!error.isEmpty()) Toast.makeText(this, error, Toast.LENGTH_LONG).show();
        if (markets == 0 && !live && !demo && active.exchangeRequests.isEmpty() && !training && active.trainingStarts.isEmpty()
                && !scalp && active.scalpRequests.isEmpty() && !intelligence && active.intelligenceRequests.isEmpty()) {
            state = new State(Phase.STOPPING, 0, report);
            publishNotification(R.string.engine_stopping);
            return;
        }
        state = new State(Phase.RUNNING, markets, report);
        publishNotification(live ? R.string.live_notification : demo ? R.string.scalp_demo_notification : training ? R.string.poloq_training_notification
            : scalp ? R.string.scalp_notification : intelligence ? R.string.intelligence_notification : R.string.engine_running);
    }

    private void finish(Session active, boolean failed, Report report) {
        if (session != active) return;
        session = null;
        state = new State(failed ? Phase.FAILED : Phase.IDLE, 0, report == null ? state.report() : report);
        releaseWakeLock();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
        if (!failed) Log.i(TAG, "Engine stopped");
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
    }

    private void publishNotification(int text) {
        if (notificationText == text) return;
        notificationText = text;
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(text));
    }

    private void drainAlerts(NodeRuntime runtime, Session active) throws Exception {
        var events = new JSONObject(runtime.getExecutor("JSON.stringify(paperRuntime.drainAlerts())").executeString());
        int spotOpened = events.getInt("spotOpened"), spotClosed = events.getInt("spotClosed");
        int futuresOpened = events.getInt("futuresOpened"), futuresClosed = events.getInt("futuresClosed");
        boolean drawdown = events.getBoolean("drawdown");
        if (spotOpened + spotClosed + futuresOpened + futuresClosed == 0 && !drawdown) return;
        MAIN.post(() -> {
            if (session != active) return;
            var manager = getSystemService(NotificationManager.class);
            if (!manager.areNotificationsEnabled() || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)) return;
            if (PaperAlertPreferences.tradesEnabled(this)) {
                publishTrades(manager, 2, R.string.paper_trade_alert_spot, spotOpened, spotClosed);
                publishTrades(manager, 3, R.string.paper_trade_alert_futures, futuresOpened, futuresClosed);
            }
            if (drawdown && PaperAlertPreferences.drawdownEnabled(this)) {
                postAlert(manager, 4, DRAWDOWN_CHANNEL, R.string.paper_drawdown_alert_title,
                    getString(R.string.paper_drawdown_alert_body));
            }
        });
    }

    private void publishTrades(NotificationManager manager, int id, int title, int opened, int closed) {
        if (opened + closed == 0) return;
        postAlert(manager, id, TRADE_CHANNEL, title, getString(R.string.paper_trade_alert_body, opened, closed));
    }

    private void postAlert(NotificationManager manager, int id, String channel, int title, String body) {
        var settings = manager.getNotificationChannel(channel);
        if (settings == null || settings.getImportance() == NotificationManager.IMPORTANCE_NONE) return;
        try {
            manager.notify(id, new Notification.Builder(this, channel)
                .setSmallIcon(R.drawable.ic_paper)
                .setContentTitle(getText(title))
                .setContentText(body)
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .build());
        } catch (SecurityException ignored) {
            // Android can revoke notification access between checking it and posting.
        }
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification notification(int text) {
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, PaperService.class).setAction(STOP), flags);
        Notification.Action stopAction = new Notification.Action.Builder(
            android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_paper), getText(R.string.stop), stop).build();
        return new Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_paper)
            .setContentTitle(getText(R.string.notification_title))
            .setContentText(getText(text))
            .setContentIntent(openApp())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(stopAction)
            .build();
    }

    @Override
    public void onDestroy() {
        if (session != null) {
            session.destroyed = true;
            session = null;
            state = new State(Phase.IDLE, 0, state.report());
        }
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
