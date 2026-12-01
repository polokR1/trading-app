package com.poloqp.tradingai.paper;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.content.res.AssetManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import com.caoccao.javet.enums.V8AwaitMode;
import com.caoccao.javet.interop.NodeRuntime;
import com.caoccao.javet.interop.V8Host;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class PaperService extends Service {
    static final String START = "com.poloqp.tradingai.paper.START";
    static final String STOP = "com.poloqp.tradingai.paper.STOP";
    static final String MARKET = "market";
    static final int SPOT = 1;
    static final int FUTURES = 2;
    private static final int ALL_MARKETS = SPOT | FUTURES;

    private static final String TAG = "PoloqPPaper";
    private static final String CHANNEL = "paper-automation";
    private static final int NOTIFICATION_ID = 1;
    private static final long TICK_INTERVAL_MS = 700;
    // Let Node drain larger market responses without waiting for the trading engine tick.
    private static final long NODE_POLL_MS = 30;
    private static final long STATUS_INTERVAL_MS = 1_000;
    private static final long LOG_INTERVAL_MS = 5_000;

    private static final ExecutorService ENGINE = Executors.newSingleThreadExecutor();
    private static volatile State state = new State(Phase.IDLE, 0, null);
    private final Handler main = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private Session session;

    enum Phase { IDLE, STARTING, RUNNING, STOPPING, FAILED }
    record State(Phase phase, int requestedMarkets, Report report) {}
    record Report(Market spot, Market futures) {
        static Report read(JSONObject json) throws JSONException {
            return new Report(Market.read(json.getJSONObject("spot")),
                Market.read(json.getJSONObject("futures")));
        }
    }

    record Market(boolean running, String message, long time, int positions, int trades,
                  double cash, double equity, double realized) {
        static Market read(JSONObject json) throws JSONException {
            return new Market(json.getBoolean("running"), json.getString("message"),
                json.optLong("time", 0), json.getInt("positions"), json.getInt("trades"),
                json.getDouble("cash"), json.optDouble("equity"), json.getDouble("realized"));
        }
    }

    private static final class Session {
        volatile int requestedMarkets;

        Session(int markets) { requestedMarkets = markets; }
    }

    static State state() { return state; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (STOP.equals(action)) {
            if (session == null) stopSelf();
            else requestMarkets(session.requestedMarkets & ~intent.getIntExtra(MARKET, ALL_MARKETS));
        } else if (START.equals(action)) {
            int market = intent.getIntExtra(MARKET, 0) & ALL_MARKETS;
            if (session == null) {
                if (market != 0) start(market);
                else stopSelf();
            } else if (session.requestedMarkets != 0) {
                requestMarkets(session.requestedMarkets | market);
            }
        } else if (session == null) stopSelf();
        return START_NOT_STICKY;
    }

    private void requestMarkets(int markets) {
        if (session.requestedMarkets == markets) return;
        session.requestedMarkets = markets;
        Phase phase = markets == 0 ? Phase.STOPPING : state.phase();
        state = new State(phase, markets, state.report());
        if (phase == Phase.STOPPING) publishNotification(R.string.engine_stopping);
    }

    private void start(int markets) {
        Session active = new Session(markets);
        session = active;
        state = new State(Phase.STARTING, markets, state.report());
        try {
            NotificationManager notifications = getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(new NotificationChannel(CHANNEL,
                getString(R.string.notification_channel), NotificationManager.IMPORTANCE_LOW));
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
            finish(active, true);
        }
    }

    private void run(Session active) {
        boolean failed = false;
        try {
            if (active.requestedMarkets != 0) runEngine(active);
        } catch (Exception | LinkageError error) {
            Log.e(TAG, "Paper engine failed", error);
            failed = true;
        }
        boolean hadError = failed;
        main.post(() -> finish(active, hadError));
    }

    private void runEngine(Session active) throws Exception {
        File code = new File(getCodeCacheDir(), "paper-engine");
        copyAssets(getAssets(), "engine", code);
        if (active.requestedMarkets == 0) return;
        File data = new File(getNoBackupFilesDir(), "trading-paper");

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
                Log.i(TAG, "Engine started with Node " + runtime.getExecutor("process.version").executeString());
                pump(runtime, active);
            } finally {
                try {
                    runtime.getExecutor("globalThis.paperRuntime?.close()").executeVoid();
                } finally {
                    // Finish the abort callbacks after the backend has cancelled its outstanding requests.
                    long end = SystemClock.elapsedRealtime() + 300;
                    do {
                        runtime.await(V8AwaitMode.RunNoWait);
                        SystemClock.sleep(30);
                    } while (SystemClock.elapsedRealtime() < end);
                }
            }
        }
    }

    private void pump(NodeRuntime runtime, Session active) throws Exception {
        int appliedMarkets = 0;
        long nextTick = 0;
        long nextStatus = 0;
        long nextLog = 0;
        while (true) {
            runtime.await(V8AwaitMode.RunNoWait);
            int requested = active.requestedMarkets;
            if (requested == 0) break;
            long now = SystemClock.elapsedRealtime();
            if (requested != appliedMarkets) {
                var globals = runtime.getGlobalObject();
                globals.set("paperSpot", (requested & SPOT) != 0);
                globals.set("paperFutures", (requested & FUTURES) != 0);
                runtime.getExecutor("paperRuntime.setMarkets(paperSpot, paperFutures)").executeVoid();
                appliedMarkets = requested;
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
                String json = runtime.getExecutor("JSON.stringify(paperRuntime.snapshot())").executeString();
                Report report = Report.read(new JSONObject(json));
                main.post(() -> showRunning(active, requested, report));
                nextStatus = now + STATUS_INTERVAL_MS;
                if (now >= nextLog) {
                    Log.i(TAG, "Paper status " + json);
                    nextLog = now + LOG_INTERVAL_MS;
                }
            }
            SystemClock.sleep(NODE_POLL_MS);
        }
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

    private void showRunning(Session active, int markets, Report report) {
        if (session != active || active.requestedMarkets != markets) return;
        boolean first = state.phase() == Phase.STARTING;
        state = new State(Phase.RUNNING, markets, report);
        if (first) publishNotification(R.string.engine_running);
    }

    private void finish(Session active, boolean failed) {
        if (session != active) return;
        session = null;
        state = new State(failed ? Phase.FAILED : Phase.IDLE, 0, state.report());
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

    private Notification notification(int text) {
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, PaperService.class).setAction(STOP), flags);
        Notification.Action stopAction = new Notification.Action.Builder(
            android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_paper), getText(R.string.stop), stop).build();
        return new Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_paper)
            .setContentTitle(getText(R.string.notification_title))
            .setContentText(getText(text))
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(stopAction)
            .build();
    }

    @Override
    public void onDestroy() {
        if (session != null) {
            session.requestedMarkets = 0;
            session = null;
            state = new State(Phase.IDLE, 0, state.report());
        }
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
