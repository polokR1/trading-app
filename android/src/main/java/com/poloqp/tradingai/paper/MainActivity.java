package com.poloqp.tradingai.paper;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.text.DateFormat;
import java.text.NumberFormat;
import java.util.Date;
import java.util.function.IntConsumer;

public final class MainActivity extends Activity {
    private static final int NOTIFICATION_PERMISSION = 1;
    private static final String PENDING_MARKET = "pendingMarket";
    private static final String PENDING_RISK_CONFIRMATION = "pendingRiskConfirmation";
    private final Handler handler = new Handler(Looper.getMainLooper());
    private ModelFileTransfer modelTransfer;
    private Object detailBackCallback;
    private final DateFormat clock = DateFormat.getTimeInstance(DateFormat.MEDIUM);
    private final NumberFormat amounts = NumberFormat.getNumberInstance();
    private int pendingMarket;
    private boolean pendingRiskConfirmation;
    private TextView spotStatus;
    private TextView futuresStatus;
    private TextView cooldownStatus;
    private TextView controlMetrics;
    private TextView cooldownMetrics;
    private TextView engineStatus;
    private TextView notificationStatus;
    private TextView spotSettingsStatus;
    private TextView futuresSettingsStatus;
    private Button spotAction;
    private Button futuresAction;
    private Button cooldownAction;
    private Button spotSettings;
    private Button futuresSettings;
    private Button spotResults;
    private Button futuresResults;
    private Button futuresLeverage;
    private boolean resumed;
    private boolean readingSettings;
    private String settingsReadError;
    private AlertDialog alertOptions;
    private AlertDialog paperResults;
    private LiveDialog liveDialog;
    private PoloqTrainingDialog trainingDialog;
    private View alertPermissionStatus;
    private PaperService.State lastState;
    private ResearchCenter researchCenter;
    private MarketIntelligencePanel intelligencePanel;
    private ActivityOverviewPanel activityOverview;
    private HomeTradingControls homeTrading;
    private TextView homeSummary, spotHistory, futuresHistory;
    private int mainPage, subPage, paperPage;
    private final int[] lastSubpages = new int[7];
    private final int[] paperSubpages = new int[2];
    private static final String[] MAIN_TABS = {"Pulpit", "Paper", "Live", "Centrum Poloq", "Ustawienia", "Market Intelligence", "Podgląd działań"};
    private static final String[] PAPER_TABS = {"Spot", "Futures", "Porównanie", "Scalping"};
    private static final int PAPER_SCALPING = 3;
    private static final String[] PAPER_SECTIONS = {"Przegląd", "Pozycje i historia", "Ustawienia"};
    private static final String[] LIVE_TABS = {"Sterowanie", "Pozycja i zlecenia", "Limity i API"};
    private static final String[] RESEARCH_TABS = {"Monitoring", "Modele", "Decyzje", "Trening", "Kalkulator Futures"};
    private static final String[] ACTIVITY_TABS = {"Aktywne moduły", "Decyzje i odrzucenia"};
    private static final String[] INTELLIGENCE_TABS = {"Przegląd", "Wiadomości", "Kalendarz", "Reakcje", "Badanie", "Źródła"};
    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            render();
            handler.postDelayed(this, 350);
        }
    };

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        amounts.setMinimumFractionDigits(2);
        amounts.setMaximumFractionDigits(2);
        setContentView(R.layout.main);
        View root = findViewById(R.id.screen);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                var bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            }
            return insets;
        });
        spotStatus = findViewById(R.id.spot_status);
        futuresStatus = findViewById(R.id.futures_status);
        cooldownStatus = findViewById(R.id.spot_cooldown_status);
        controlMetrics = findViewById(R.id.spot_cooldown_control_metrics);
        cooldownMetrics = findViewById(R.id.spot_cooldown_variant_metrics);
        engineStatus = findViewById(R.id.engine_status);
        notificationStatus = findViewById(R.id.notification_status);
        spotAction = findViewById(R.id.spot_action);
        futuresAction = findViewById(R.id.futures_action);
        cooldownAction = findViewById(R.id.spot_cooldown_action);
        spotSettings = findViewById(R.id.spot_settings);
        futuresSettings = findViewById(R.id.futures_settings);
        spotResults = findViewById(R.id.spot_results);
        futuresResults = findViewById(R.id.futures_results);
        spotSettingsStatus = findViewById(R.id.spot_settings_status);
        futuresSettingsStatus = findViewById(R.id.futures_settings_status);
        futuresLeverage = PoloqTrainingDialog.button(findViewById(R.id.futures_options), "Dźwignia Paper Futures", this::editLeverage);
        spotAction.setOnClickListener(v -> toggle(PaperService.SPOT));
        futuresAction.setOnClickListener(v -> toggle(PaperService.FUTURES));
        cooldownAction.setOnClickListener(v -> toggle(PaperService.SPOT_COOLDOWN));
        spotSettings.setOnClickListener(v -> openSettings(PaperService.SPOT));
        futuresSettings.setOnClickListener(v -> openSettings(PaperService.FUTURES));
        spotResults.setOnClickListener(v -> showResults(PaperService.SPOT));
        futuresResults.setOnClickListener(v -> showResults(PaperService.FUTURES));
        findViewById(R.id.app_notification_options).setOnClickListener(v -> showAlertOptions());
        findViewById(R.id.poloq_strategy).setOnClickListener(v -> PoloqTrainingDialog.showStrategies(this));
        trainingDialog = new PoloqTrainingDialog(this, findViewById(R.id.page_poloq));
        findViewById(R.id.poloq_training).setVisibility(View.GONE);
        liveDialog = new LiveDialog(this, findViewById(R.id.page_live));
        findViewById(R.id.live_panel).setVisibility(View.GONE);
        researchCenter = new ResearchCenter(this, findViewById(R.id.page_research));
        intelligencePanel = new MarketIntelligencePanel(this, findViewById(R.id.page_intelligence));
        activityOverview = new ActivityOverviewPanel(this, findViewById(R.id.page_activity));
        homeSummary = findViewById(R.id.home_summary);
        modelTransfer = new ModelFileTransfer(this, researchCenter);
        setupLauncher();
        spotHistory = findViewById(R.id.spot_history_summary);
        futuresHistory = findViewById(R.id.futures_history_summary);
        findViewById(R.id.pause_everything).setOnClickListener(v -> new AlertDialog.Builder(this)
            .setTitle(R.string.navigation_pause_all)
            .setMessage("Wstrzymaj Paper, nowe wejścia Demo i Live, scalping, trening i Market Intelligence. Nadal możesz monitorować ochronę otwartych pozycji giełdowych.")
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton("Wstrzymaj", (dialog, button) ->
                startService(new Intent(this, PaperService.class).setAction(PaperService.STOP)))
            .show());
        var prefs = getPreferences(MODE_PRIVATE);
        // On fresh app launch the user always sees the six primary actions.
        mainPage = saved == null ? 0 : clampPage(saved.getInt("mainPage", 0), MAIN_TABS.length);
        paperPage = clampPage(prefs.getInt("paperPage", 0), PAPER_TABS.length);
        for (int i = 0; i < lastSubpages.length; i++) lastSubpages[i] = prefs.getInt("subPage" + i, 0);
        for (int i = 0; i < paperSubpages.length; i++) paperSubpages[i] = prefs.getInt("paperSub" + i, 0);
        if (saved != null) {
            pendingMarket = saved.getInt(PENDING_MARKET);
            pendingRiskConfirmation = saved.getBoolean(PENDING_RISK_CONFIRMATION);
            modelTransfer.restore(saved);
        }
        applyNavigation(false);
    }

    private void setupLauncher() {
        LinearLayout actions = findViewById(R.id.launcher_actions);
        PoloqTrainingDialog.button(actions, "Modele aplikacji", this::showApplicationModels);
        PoloqTrainingDialog.button(actions, "Wytrenowane modele", () -> openDetail(3, 1));
        Button launchSpot = PoloqTrainingDialog.button(actions, "Uruchom handel Spot", () -> {});
        Button launchFutures = PoloqTrainingDialog.button(actions, "Uruchom handel Futures", () -> {});
        Button launchScalp = PoloqTrainingDialog.button(actions, "Uruchom scalping", () -> {});
        homeTrading = new HomeTradingControls(this, findViewById(R.id.home_trading_status),
            launchSpot, () -> chooseTradingEnvironment(PaperService.SPOT),
            launchFutures, () -> chooseTradingEnvironment(PaperService.FUTURES), launchScalp, this::chooseScalpingEnvironment);
        PoloqTrainingDialog.button(actions, "Podgląd działań", () -> openDetail(6, 0));
        PoloqTrainingDialog.button(actions, "Więcej informacji i ustawień", () -> openDetail(4, 0));
        for (int i = 0; i < actions.getChildCount(); i++) {
            Button action = (Button) actions.getChildAt(i);
            action.setMinHeight(Math.round(52 * getResources().getDisplayMetrics().density));
            action.setTextSize(16);
        }
        findViewById(R.id.back_to_home).setOnClickListener(v -> openDetail(0, 0));
    }

    private void showApplicationModels() {
        LinearLayout page = PoloqTrainingDialog.column(this);
        PoloqTrainingDialog.label(page, "Modele wbudowane i ich zastosowania. Wybór strategii Paper nie uruchamia handlu. Modele uczone z historii znajdują się oddzielnie w Wytrenowane modele.");
        PoloqTrainingDialog.label(page, "Poloq Strategy: przepływ transakcji, agresja i cykle czasu.\nModel AI: ocena statystyczna.\nTrend: ruch w kierunku trendu.\nWybicie: zmiana poziomu ceny.\nPoloq Scalping: osobne krótkie horyzonty w Paper i Bybit Demo.");
        AlertDialog details = new AlertDialog.Builder(this).setTitle("Modele aplikacji").setView(PoloqTrainingDialog.scroll(page))
            .setPositiveButton("Zamknij", null).create();
        PoloqTrainingDialog.button(page, "Wybierz strategie Paper Spot/Futures", () -> {
            details.dismiss(); PoloqTrainingDialog.showStrategies(this);
        });
        PoloqTrainingDialog.button(page, "Zobacz ustawienia scalpingu", () -> { details.dismiss(); openDetail(1, PAPER_SCALPING); });
        PoloqTrainingDialog.button(page, "Biblioteka wytrenowanych modeli", () -> { details.dismiss(); openDetail(3, 1); });
        details.show();
    }

    private void chooseTradingEnvironment(int market) {
        String name = market == PaperService.SPOT ? "Spot" : "Futures";
        new AlertDialog.Builder(this).setTitle("Uruchom handel " + name)
            .setItems(new String[]{"Paper – lokalna symulacja", "Bybit Demo – test giełdowy scalpingu", "Bybit Live – rzeczywiste środki"}, (dialog, which) -> {
                if (which == 0) {
                    int index = market == PaperService.SPOT ? 0 : 1;
                    paperSubpages[index] = 0;
                    openDetail(1, index);
                } else if (which == 1) {
                    researchCenter.openDemo(market);
                } else {
                    openDetail(2, 0);
                    liveDialog.selectMarket(market);
                }
            }).setNegativeButton(android.R.string.cancel, null).show();
    }

    private void chooseScalpingEnvironment() {
        new AlertDialog.Builder(this).setTitle("Uruchom scalping")
            .setItems(new String[]{"Paper Spot – lokalna symulacja", "Paper Futures – lokalna symulacja"}, (dialog, which) -> {
                openDetail(1, PAPER_SCALPING);
                researchCenter.selectScalpMarket(which == 0 ? PaperService.SPOT : PaperService.FUTURES);
            }).setNegativeButton(android.R.string.cancel, null).show();
    }

    private void openDetail(int page, int section) {
        mainPage = clampPage(page, MAIN_TABS.length);
        lastSubpages[mainPage] = section;
        applyNavigation(true);
    }

    void showTraining() { openDetail(3, 3); }
    void exportTrainedModel(String id) { modelTransfer.beginExport(id); }
    void importTrainedModel() { modelTransfer.beginImport(); }

    // Modern back gestures use the dispatcher on Android 13+; this override is
    // only the legacy fallback for API 26–32.
    @SuppressLint("GestureBackNavigation")
    @Override public void onBackPressed() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU && mainPage != 0) openDetail(0, 0);
        else super.onBackPressed();
    }

    private void updateDetailBack(boolean active) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        if (active && detailBackCallback == null) {
            OnBackInvokedCallback callback = () -> openDetail(0, 0);
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
            detailBackCallback = callback;
        } else if (!active && detailBackCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback((OnBackInvokedCallback) detailBackCallback);
            detailBackCallback = null;
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        modelTransfer.result(request, result, data);
    }

    private static int clampPage(int page, int count) { return page >= 0 && page < count ? page : 0; }
    private void showOnly(int selected, int... ids) {
        for (int i = 0; i < ids.length; i++) findViewById(ids[i]).setVisibility(i == selected ? View.VISIBLE : View.GONE);
    }

    private void tabs(int id, String[] names, int selected, IntConsumer click) {
        LinearLayout row = findViewById(id);
        row.removeAllViews();
        row.setVisibility(names.length == 0 ? View.GONE : View.VISIBLE);
        ((View) row.getParent()).setVisibility(names.length == 0 ? View.GONE : View.VISIBLE);
        for (int i = 0; i < names.length; i++) {
            final int index = i;
            Button button = new Button(this);
            button.setAllCaps(false);
            button.setText(names[i]);
            button.setSelected(i == selected);
            button.setTextColor(i == selected ? 0xFF90E2C2 : 0xFFF2F6F7);
            button.setMinHeight(Math.round(48 * getResources().getDisplayMetrics().density));
            button.setOnClickListener(v -> click.accept(index));
            row.addView(button);
            if (i == selected && row.getParent() instanceof HorizontalScrollView horizontal) {
                horizontal.post(() -> horizontal.smoothScrollTo(button.getLeft(), 0));
            }
        }
    }

    private void applyNavigation(boolean scrollToTop) {
        String[] subs = switch (mainPage) {
            case 1 -> PAPER_TABS;
            case 2 -> LIVE_TABS;
            case 3 -> RESEARCH_TABS;
            case 5 -> INTELLIGENCE_TABS;
            case 6 -> ACTIVITY_TABS;
            default -> new String[0];
        };
        subPage = clampPage(lastSubpages[mainPage], subs.length);
        if (mainPage == 1) paperPage = subPage;
        updateDetailBack(mainPage != 0);
        findViewById(R.id.back_to_home).setVisibility(mainPage == 0 ? View.GONE : View.VISIBLE);
        tabs(R.id.main_tabs, mainPage == 0 ? new String[0] : MAIN_TABS, mainPage, index -> {
            mainPage = index; applyNavigation(true);
        });
        tabs(R.id.sub_tabs, subs, subPage, index -> {
            lastSubpages[mainPage] = index; applyNavigation(true);
        });
        int visible = switch (mainPage) {
            case 0 -> 0;
            case 1 -> subPage == PAPER_SCALPING ? 4 : 1;
            case 2 -> 2;
            case 3 -> subPage == 3 ? 3 : 4;
            case 5 -> 6;
            case 6 -> subPage == 0 ? 7 : 4;
            default -> 5;
        };
        showOnly(visible, R.id.page_home, R.id.page_paper, R.id.page_live, R.id.page_poloq,
            R.id.page_research, R.id.page_more, R.id.page_intelligence, R.id.page_activity);
        if (visible == 1) {
            showOnly(paperPage, R.id.page_spot, R.id.page_futures, R.id.page_compare);
            if (paperPage < 2) {
                int section = clampPage(paperSubpages[paperPage], PAPER_SECTIONS.length);
                tabs(R.id.paper_tabs, PAPER_SECTIONS, section, index -> {
                    paperSubpages[paperPage] = index; applyNavigation(true);
                });
                if (paperPage == 0) showOnly(section, R.id.spot_overview, R.id.spot_history, R.id.spot_options);
                else showOnly(section, R.id.futures_overview, R.id.futures_history, R.id.futures_options);
            } else tabs(R.id.paper_tabs, new String[0], 0, ignored -> {});
        }
        if (visible == 2) liveDialog.setSection(subPage);
        liveDialog.setActive(resumed && visible == 2);
        trainingDialog.setActive(resumed && visible == 3);
        if (visible == 4) {
            int section = switch (mainPage) {
                case 1 -> ResearchCenter.SCALPING_SECTION;
                case 6 -> ResearchCenter.DECISIONS_SECTION;
                default -> subPage == 4 ? ResearchCenter.CALCULATOR_SECTION : subPage;
            };
            researchCenter.setSection(section);
        }
        researchCenter.setActive(resumed && visible == 4);
        activityOverview.setActive(resumed && visible == 7);
        homeTrading.setActive(resumed && visible == 0);
        if (visible == 6) intelligencePanel.setSection(subPage);
        intelligencePanel.setActive(resumed && visible == 6);
        if (scrollToTop) ((ScrollView) findViewById(R.id.content_scroll)).scrollTo(0, 0);
        var edit = getPreferences(MODE_PRIVATE).edit().putInt("mainPage", mainPage).putInt("paperPage", paperPage);
        for (int i = 0; i < lastSubpages.length; i++) edit.putInt("subPage" + i, lastSubpages[i]);
        for (int i = 0; i < paperSubpages.length; i++) edit.putInt("paperSub" + i, paperSubpages[i]);
        edit.apply();
        lastState = null;
        if (resumed) render();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        refreshNotificationStatus();
        lastState = null;
        if (PaperService.state().report() == null) readSettings(null);
        applyNavigation(false);
        researchCenter.setDemoActive(true);
        refresh.run();
    }

    @Override protected void onPause() {
        resumed = false;
        handler.removeCallbacks(refresh);
        liveDialog.setActive(false);
        trainingDialog.setActive(false);
        researchCenter.setActive(false);
        researchCenter.setDemoActive(false);
        activityOverview.setActive(false);
        homeTrading.setActive(false);
        intelligencePanel.setActive(false);
        super.onPause();
    }

    @Override protected void onDestroy() {
        updateDetailBack(false);
        if (alertOptions != null) alertOptions.dismiss();
        if (paperResults != null) paperResults.dismiss();
        if (liveDialog != null) liveDialog.dismiss();
        if (trainingDialog != null) trainingDialog.dismiss();
        if (researchCenter != null) researchCenter.dismiss();
        if (intelligencePanel != null) intelligencePanel.setActive(false);
        super.onDestroy();
    }

    @Override protected void onSaveInstanceState(Bundle saved) {
        saved.putInt(PENDING_MARKET, pendingMarket);
        saved.putInt("mainPage", mainPage);
        modelTransfer.save(saved);
        saved.putBoolean(PENDING_RISK_CONFIRMATION, pendingRiskConfirmation);
        super.onSaveInstanceState(saved);
    }

    private void toggle(int market) {
        var state = PaperService.state();
        if (state.phase() == PaperService.Phase.STOPPING) return;
        if ((state.requestedMarkets() & market) != 0) {
            startService(new Intent(this, PaperService.class).setAction(PaperService.STOP)
                .putExtra(PaperService.MARKET, market));
            return;
        }
        if (market == PaperService.FUTURES && canStartNewRiskSession(state)) {
            new AlertDialog.Builder(this)
                .setTitle(R.string.futures_new_risk_session)
                .setMessage(R.string.futures_new_risk_message)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.futures_new_risk_confirm, (dialog, button) -> {
                    if (resumed && canStartNewRiskSession(PaperService.state())) requestStart(market, true);
                })
                .show();
        } else requestStart(market, false);
    }

    private static boolean canStartNewRiskSession(PaperService.State state) {
        return state.phase() != PaperService.Phase.STOPPING && (state.requestedMarkets() & PaperService.FUTURES) == 0
            && state.report() != null && state.report().futures().canStartNewRiskSession();
    }

    private void requestStart(int market, boolean confirmedRiskSession) {
        var preferences = getPreferences(MODE_PRIVATE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                && !preferences.getBoolean("askedNotifications", false)) {
            preferences.edit().putBoolean("askedNotifications", true).apply();
            pendingMarket = market;
            pendingRiskConfirmation = confirmedRiskSession;
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_PERMISSION);
        } else startEngine(market, confirmedRiskSession);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != NOTIFICATION_PERMISSION) return;
        int market = pendingMarket;
        boolean confirmedRiskSession = pendingRiskConfirmation;
        pendingMarket = 0;
        pendingRiskConfirmation = false;
        refreshNotificationStatus();
        if (results.length > 0 && market != 0) startEngine(market, confirmedRiskSession);
    }

    private void startEngine(int market, boolean confirmedRiskSession) {
        if (confirmedRiskSession && !canStartNewRiskSession(PaperService.state())) return;
        try {
            startForegroundService(new Intent(this, PaperService.class).setAction(PaperService.START)
                .putExtra(PaperService.MARKET, market)
                .putExtra(PaperService.CONFIRMED_FUTURES_RISK_SESSION, confirmedRiskSession));
        } catch (IllegalStateException | SecurityException error) {
            Toast.makeText(this, R.string.start_failed, Toast.LENGTH_LONG).show();
        }
    }

    private void showAlertOptions() {
        View content = getLayoutInflater().inflate(R.layout.paper_alert_options, null);
        Switch trades = content.findViewById(R.id.paper_alert_trades);
        Switch drawdown = content.findViewById(R.id.paper_alert_drawdown);
        trades.setChecked(PaperAlertPreferences.tradesEnabled(this));
        drawdown.setChecked(PaperAlertPreferences.drawdownEnabled(this));
        trades.setOnCheckedChangeListener((button, checked) -> PaperAlertPreferences.setTradesEnabled(this, checked));
        drawdown.setOnCheckedChangeListener((button, checked) -> PaperAlertPreferences.setDrawdownEnabled(this, checked));
        alertPermissionStatus = content.findViewById(R.id.paper_alert_permission_off);
        content.findViewById(R.id.paper_alert_system_settings).setOnClickListener(v -> openNotificationSettings());
        refreshNotificationStatus();
        alertOptions = new AlertDialog.Builder(this)
            .setTitle(R.string.paper_alert_options_title)
            .setView(content)
            .setPositiveButton(R.string.settings_close, null)
            .create();
        alertOptions.setOnDismissListener(dialog -> {
            if (alertOptions == dialog) {
                alertOptions = null;
                alertPermissionStatus = null;
            }
        });
        alertOptions.show();
    }

    private void openNotificationSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
        } catch (ActivityNotFoundException error) {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null)));
        }
    }

    private void refreshNotificationStatus() {
        int visibility = getSystemService(NotificationManager.class).areNotificationsEnabled() ? View.GONE : View.VISIBLE;
        notificationStatus.setVisibility(visibility);
        if (alertPermissionStatus != null) alertPermissionStatus.setVisibility(visibility);
    }

    private void readSettings(Runnable ready) {
        if (readingSettings) return;
        readingSettings = true;
        settingsReadError = null;
        lastState = null;
        render();
        PaperService.readSettings(this, error -> {
            if (isDestroyed() || isFinishing()) return;
            readingSettings = false;
            settingsReadError = error;
            lastState = null;
            if (!resumed) return;
            render();
            if (ready != null) {
                if (error == null) ready.run();
                else Toast.makeText(this, error, Toast.LENGTH_LONG).show();
            }
        });
    }

    private void openSettings(int market) {
        if (!canEdit(PaperService.state(), market)) return;
        readSettings(() -> {
            var current = PaperService.state();
            if (canEdit(current, market) && current.report() != null) {
                new PaperSettingsDialog(this, market, current.report().market(market)).show();
            }
        });
    }

    private boolean canEdit(PaperService.State state, int market) {
        return resumed && (state.requestedMarkets() & market) == 0 && state.phase() != PaperService.Phase.STOPPING;
    }

    private void editLeverage() {
        var current = PaperService.state();
        var m = current.report() == null ? null : current.report().futures();
        if (m == null || !canEdit(current, PaperService.FUTURES) || !m.positions().isEmpty() || !m.fundingComplete()) return;
        LinearLayout contents = PoloqTrainingDialog.column(this);
        PoloqTrainingDialog.label(contents, "Dźwignia 1–10× dotyczy tylko symulacji Paper Futures. Live pozostaje 1×. Większa dźwignia zwiększa ekspozycję względem depozytu i ryzyko likwidacji.");
        Spinner choice = PoloqTrainingDialog.select(contents, "Dźwignia Paper", new String[]{"1","2","3","4","5","6","7","8","9","10"});
        choice.setSelection(Math.max(0, Math.min(9, m.leverage() - 1)));
        new AlertDialog.Builder(this).setTitle("Dźwignia Futures Paper").setView(contents)
            .setNegativeButton(android.R.string.cancel, null).setPositiveButton("Zapisz", (dialog, button) -> {
                PaperService.saveFuturesLeverage(this, choice.getSelectedItemPosition() + 1, (report, error) -> {
                    if (isDestroyed()) return;
                    if (error != null) Toast.makeText(this, error, Toast.LENGTH_LONG).show();
                    else readSettings(null);
                });
            }).show();
    }

    private void render() {
        PaperService.State current = PaperService.state();
        if (current.equals(lastState)) return;
        lastState = current;
        var phase = current.phase();
        var report = current.report();
        boolean spot = (current.requestedMarkets() & PaperService.SPOT) != 0;
        boolean futures = (current.requestedMarkets() & PaperService.FUTURES) != 0;
        boolean cooldown = (current.requestedMarkets() & PaperService.SPOT_COOLDOWN) != 0;
        spotAction.setEnabled(phase != PaperService.Phase.STOPPING);
        futuresAction.setEnabled(phase != PaperService.Phase.STOPPING);
        spotAction.setText(spot ? R.string.stop_spot : R.string.start_spot);
        futuresAction.setText(futures ? R.string.stop_futures : canStartNewRiskSession(current)
            ? R.string.futures_new_risk_session : R.string.start_futures);
        cooldownAction.setText(cooldown ? R.string.paper_cooldown_stop : R.string.paper_cooldown_start);
        spotSettings.setEnabled(!readingSettings && canEdit(current, PaperService.SPOT));
        futuresSettings.setEnabled(!readingSettings && canEdit(current, PaperService.FUTURES));
        spotResults.setEnabled(report != null);
        futuresResults.setEnabled(report != null);
        var future = report == null ? null : report.futures();
        futuresLeverage.setEnabled(future != null && canEdit(current, PaperService.FUTURES)
            && future.positions().isEmpty() && future.fundingComplete());
        futuresLeverage.setText("Dźwignia Paper Futures · " + (future == null ? "—" : future.leverage() + "×"));
        spotSettings.setText(spot ? R.string.settings_pause_spot : R.string.settings_spot);
        futuresSettings.setText(futures ? R.string.settings_pause_futures : R.string.settings_futures);
        int phaseText = switch (phase) {
            case IDLE -> R.string.engine_idle;
            case STARTING -> R.string.engine_starting;
            case RUNNING -> R.string.engine_running;
            case STOPPING -> R.string.engine_stopping;
            case FAILED -> R.string.engine_failed;
        };
        if (engineStatus.getTag() == null || !engineStatus.getTag().equals(phaseText)) {
            engineStatus.setText(phaseText);
            engineStatus.setTag(phaseText);
        }
        renderMarket(spotStatus, report == null ? null : report.spot(), spot);
        renderMarket(futuresStatus, report == null ? null : report.futures(), futures);
        var study = report == null ? null : report.spotCooldown();
        boolean studyBlocked = study != null && ("error".equals(study.status()) || "halted".equals(study.status()));
        cooldownAction.setEnabled(phase != PaperService.Phase.STOPPING && (cooldown || !studyBlocked));
        renderCooldown(study, cooldown);
        renderSettings(spotSettingsStatus, report == null ? null : report.spot(), true);
        renderSettings(futuresSettingsStatus, report == null ? null : report.futures(), false);
        if (mainPage == 0) {
            homeSummary.setText("Paper Spot: " + (spot ? "aktywny" : "wstrzymany")
                + " · Futures: " + (futures ? "aktywny" : "wstrzymany"));
        }
        if (mainPage == 1 && paperPage < 2 && paperSubpages[paperPage] == 1) {
            TextView history = paperPage == 0 ? spotHistory : futuresHistory;
            int id = paperPage == 0 ? PaperService.SPOT : PaperService.FUTURES;
            history.setText(report == null ? getString(R.string.no_quote) : new PaperResultsDialog(this, id, report.market(id)).preview());
        }
    }

    private void renderCooldown(PaperService.SpotCooldown study, boolean requested) {
        int status = R.string.paper_cooldown_stopped;
        if (study != null && "error".equals(study.status())) {
            status = R.string.paper_cooldown_error;
        } else if (study != null && "halted".equals(study.status())) {
            status = R.string.paper_cooldown_halted;
        } else if (requested) {
            status = study == null || !study.running() ? R.string.engine_starting
                : "waiting".equals(study.status()) ? R.string.paper_cooldown_waiting
                    : R.string.paper_cooldown_running;
        }
        String text = getString(status);
        if (study != null && study.scanAt() > 0) {
            text = getString(R.string.paper_cooldown_scan_time, text, clock.format(new Date(study.scanAt())));
        }
        cooldownStatus.setText(text);
        renderStudyMetrics(controlMetrics, study == null ? null : study.control());
        renderStudyMetrics(cooldownMetrics, study == null ? null : study.cooldown());
    }

    private void renderStudyMetrics(TextView label, PaperService.StudyMetrics metrics) {
        if (metrics == null) {
            label.setText(R.string.no_quote);
            return;
        }
        double drawdown = metrics.maxDrawdownPct();
        String percent = Double.isFinite(drawdown) ? getString(R.string.paper_cooldown_percent, amounts.format(drawdown))
            : getString(R.string.no_quote);
        label.setText(getString(R.string.paper_cooldown_compare_metrics, money(metrics.net()), metrics.closed(),
            percent, metrics.blockedBars()));
    }

    private void renderSettings(TextView label, PaperService.Market market, boolean spot) {
        if (market == null) {
            label.setText(settingsReadError == null ? getString(R.string.settings_loading) : settingsReadError);
            return;
        }
        var settings = market.settings();
        String text = getString(R.string.settings_summary,
            getString(PaperSettingsDialog.riskLabel(market.risk())), settings.analysisSize(),
            settings.maxHoldMinutes(), PaperSettingsDialog.decimal(settings.maxSpreadPct()),
            PaperSettingsDialog.decimal(settings.minTurnover()));
        if (spot) {
            double target = settings.dailyProfitTargetPct();
            String goal = target == 0 ? getString(R.string.settings_daily_off)
                : getString(R.string.settings_daily_summary, PaperSettingsDialog.decimal(target),
                    getString("observe".equals(settings.dailyGoalAction()) ? R.string.settings_daily_observe_short
                        : R.string.settings_daily_pause_short));
            text += "\n" + goal;
        }
        label.setText(text);
    }

    private void renderMarket(TextView label, PaperService.Market market, boolean requested) {
        String message = marketMessage(market, requested);
        if (market == null) {
            label.setText(message);
            return;
        }
        String time = market.time() > 0 ? clock.format(new Date(market.time())) : getString(R.string.no_quote);
        label.setText(getString(R.string.market_summary, message, money(market.equity()), money(market.cash()),
            money(market.realized()), time, market.positions().size(), market.trades().size()));
    }

    private void showResults(int marketId) {
        var report = PaperService.state().report();
        if (report != null) {
            paperResults = new PaperResultsDialog(this, marketId, report.market(marketId)).show();
        }
    }

    private String marketMessage(PaperService.Market market, boolean requested) {
        if (market != null && (market.halt() != null || (requested && market.running()))) return market.message();
        return getString(requested ? R.string.engine_starting : R.string.market_stopped);
    }

    private String money(double value) {
        return Double.isFinite(value) ? getString(R.string.usdt, amounts.format(value)) : getString(R.string.no_quote);
    }
}
