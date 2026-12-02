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
import java.util.List;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

public final class PaperService extends Service {
    static final String START = "com.poloqp.tradingai.paper.START";
    static final String STOP = "com.poloqp.tradingai.paper.STOP";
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
    private static final AtomicBoolean SETTINGS_DRAIN_SCHEDULED = new AtomicBoolean();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static volatile State state = new State(Phase.IDLE, 0, null);
    private PowerManager.WakeLock wakeLock;
    private Session session;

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
                  boolean canStartNewRiskSession, ModelSettings settings) {
        static Market read(JSONObject json) throws JSONException {
            return new Market(json.getBoolean("running"), json.getString("message"),
                json.optLong("time", 0), readRows(json.getJSONArray("openPositions"), Position::read),
                readRows(json.getJSONArray("closedTrades"), Trade::read),
                json.getDouble("cash"), json.optDouble("equity"), json.getDouble("realized"),
                json.getDouble("fees"), json.optDouble("funding"), json.optDouble("drawdownPct"),
                json.getBoolean("fundingComplete"),
                json.getString("risk"), json.isNull("halt") ? null : json.getString("halt"),
                json.getBoolean("canStartNewRiskSession"), ModelSettings.read(json.getJSONObject("settings")));
        }
    }

    private interface RowReader<T> { T read(JSONObject json) throws JSONException; }

    private static <T> List<T> readRows(JSONArray json, RowReader<T> reader) throws JSONException {
        List<T> rows = new ArrayList<>(json.length());
        for (int i = 0; i < json.length(); i++) rows.add(reader.read(json.getJSONObject(i)));
        return Collections.unmodifiableList(rows);
    }

    record Position(String symbol, String side, double entry, double mark, double net, long openedAt,
                    double stop, double take) {
        static Position read(JSONObject json) throws JSONException {
            return new Position(json.getString("symbol"), json.getString("side"), json.getDouble("entry"),
                json.optDouble("mark"), json.optDouble("net"), json.getLong("openedAt"),
                json.getDouble("stop"), json.getDouble("take"));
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
                         int maxHoldMinutes, double dailyProfitTargetPct, String dailyGoalAction) {
        static ModelSettings read(JSONObject json) throws JSONException {
            return new ModelSettings(json.getDouble("minTurnover"), json.getDouble("maxSpreadPct"),
                json.getInt("analysisSize"), json.getInt("maxHoldMinutes"),
                json.optDouble("dailyProfitTargetPct"), json.optString("dailyGoalAction"));
        }
    }

    private record SettingsRequest(String market, String risk, String settings, Consumer<String> done) {}
    private record SettingsResult(Report report, String error) {}
    private interface RuntimeTask<T> { T run(NodeRuntime runtime) throws Exception; }

    private static final class FuturesRiskConfirmation {}
    private record MarketRequest(int markets, FuturesRiskConfirmation futuresConfirmation) {}

    private static final class Session {
        volatile MarketRequest request;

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

    private static void scheduleSettingsDrain(Context app) {
        if (!SETTINGS_DRAIN_SCHEDULED.compareAndSet(false, true)) return;
        ENGINE.execute(() -> {
            try {
                // The running session consumes requests directly. This handles the idle queue and the end of a session.
                SettingsRequest request;
                while ((request = SETTINGS.poll()) != null) applyIdleSettings(app, request);
            } finally {
                SETTINGS_DRAIN_SCHEDULED.set(false);
                // Catch requests queued just after the final poll while this drain was still marked scheduled.
                if (!SETTINGS.isEmpty()) scheduleSettingsDrain(app);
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

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (STOP.equals(action)) {
            if (session == null) stopSelf();
            else {
                var previous = session.request;
                int markets = previous.markets() & ~intent.getIntExtra(MARKET, ALL_MARKETS);
                requestMarkets(new MarketRequest(markets, (markets & FUTURES) == 0 ? null : previous.futuresConfirmation()));
            }
        } else if (START.equals(action)) {
            int market = intent.getIntExtra(MARKET, 0) & ALL_MARKETS;
            boolean confirmed = market == FUTURES && intent.getBooleanExtra(CONFIRMED_FUTURES_RISK_SESSION, false);
            if (session == null) {
                if (market != 0) start(new MarketRequest(market, confirmed ? new FuturesRiskConfirmation() : null));
                else stopSelf();
            } else {
                var previous = session.request;
                if (previous.markets() != 0 && (previous.markets() & market) == 0 && market != 0) {
                    requestMarkets(new MarketRequest(previous.markets() | market,
                        confirmed ? new FuturesRiskConfirmation() : previous.futuresConfirmation()));
                }
            }
        } else if (session == null) stopSelf();
        return START_NOT_STICKY;
    }

    private void requestMarkets(MarketRequest request) {
        if (session.request.equals(request)) return;
        session.request = request;
        int markets = request.markets();
        Phase phase = markets == 0 ? Phase.STOPPING : state.phase();
        state = new State(phase, markets, state.report());
        if (phase == Phase.STOPPING) publishNotification(R.string.engine_stopping);
    }

    private void start(MarketRequest request) {
        Session active = new Session(request);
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
            if (active.request.markets() != 0) {
                stopped = withRuntime(this, true, runtime -> {
                    Log.i(TAG, "Engine started with Node " + runtime.getExecutor("process.version").executeString());
                    return pump(runtime, active);
                });
            }
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Paper engine failed", error);
            failed = true;
        }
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
        while (true) {
            runtime.await(V8AwaitMode.RunNoWait);
            var request = active.request;
            int requested = request.markets();
            if (requested == 0) {
                runtime.getExecutor("paperRuntime.setMarkets(false, false, false)").executeVoid();
                drainAlerts(runtime, active);
                return Report.read(new JSONObject(runtime.getExecutor("JSON.stringify(paperRuntime.snapshot())").executeString()));
            }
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
            } else if (now >= nextTick) {
                runtime.getExecutor("""
                    if (globalThis.paperRuntimeError) throw paperRuntimeError;
                    paperRuntime.tick();
                    """).executeVoid();
                nextTick = now + TICK_INTERVAL_MS;
            }
            if (now >= nextStatus) {
                drainAlerts(runtime, active);
                String json = runtime.getExecutor("JSON.stringify(paperRuntime.snapshot())").executeString();
                Report report = Report.read(new JSONObject(json));
                String error = validationError;
                MAIN.post(() -> showStatus(active, request, report, error));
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
            SystemClock.sleep(NODE_POLL_MS);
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

    private void showStatus(Session active, MarketRequest request, Report report, String error) {
        if (session != active || active.request != request) return;
        int markets = report.runningMarkets();
        if (markets != request.markets()) {
            active.request = new MarketRequest(markets, (markets & FUTURES) == 0 ? null : request.futuresConfirmation());
        }
        if (!error.isEmpty()) Toast.makeText(this, error, Toast.LENGTH_LONG).show();
        if (markets == 0) {
            state = new State(Phase.STOPPING, 0, report);
            publishNotification(R.string.engine_stopping);
            return;
        }
        boolean first = state.phase() == Phase.STARTING;
        state = new State(Phase.RUNNING, markets, report);
        if (first) publishNotification(R.string.engine_running);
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
            session.request = new MarketRequest(0, null);
            session = null;
            state = new State(Phase.IDLE, 0, state.report());
        }
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
