package com.poloqp.tradingai.paper;

import android.content.Context;
import android.content.SharedPreferences;

final class PaperAlertPreferences {
    private static final String FILE = "paper-alerts";
    private static final String TRADES = "trades";
    private static final String DRAWDOWN = "drawdown";

    private PaperAlertPreferences() {}

    static boolean tradesEnabled(Context context) {
        return preferences(context).getBoolean(TRADES, false);
    }

    static boolean drawdownEnabled(Context context) {
        return preferences(context).getBoolean(DRAWDOWN, false);
    }

    static void setTradesEnabled(Context context, boolean enabled) {
        preferences(context).edit().putBoolean(TRADES, enabled).apply();
    }

    static void setDrawdownEnabled(Context context, boolean enabled) {
        preferences(context).edit().putBoolean(DRAWDOWN, enabled).apply();
    }

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }
}
