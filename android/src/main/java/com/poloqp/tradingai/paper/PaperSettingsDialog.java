package com.poloqp.tradingai.paper;

import android.app.AlertDialog;
import android.content.DialogInterface;
import android.graphics.Rect;
import android.text.InputType;
import android.text.method.DigitsKeyListener;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.math.BigDecimal;
import java.text.DecimalFormatSymbols;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;

final class PaperSettingsDialog {
    private static final String[] RISKS = {"low", "medium", "high"};

    private final MainActivity activity;
    private final int marketId;
    private final Map<String, EditText> fields = new LinkedHashMap<>();
    private final PaperService.ModelSettings settings;
    private String risk;
    private AlertDialog dialog;
    private Button riskButton;
    private Spinner goalAction;
    private TextView errorText;

    PaperSettingsDialog(MainActivity activity, int marketId, PaperService.Market market) {
        this.activity = activity;
        this.marketId = marketId;
        settings = market.settings();
        risk = market.risk();
    }

    void show() {
        ScrollView scroll = new ScrollView(activity);
        LinearLayout content = new LinearLayout(activity);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(12), dp(24), dp(12));
        content.setFocusableInTouchMode(true);
        content.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        scroll.addView(content);

        riskButton = new Button(activity);
        riskButton.setAllCaps(false);
        riskButton.setMinimumHeight(dp(48));
        setRiskLabel();
        riskButton.setOnClickListener(v -> showRisk());
        addRow(content, riskButton);
        addNumber(content, "minTurnover", R.string.settings_turnover, R.string.settings_turnover_range,
            settings.minTurnover(), true);
        addNumber(content, "maxSpreadPct", R.string.settings_spread, R.string.settings_spread_range,
            settings.maxSpreadPct(), true);
        addNumber(content, "analysisSize", R.string.settings_scan, R.string.settings_scan_range,
            settings.analysisSize(), false);
        addNumber(content, "maxHoldMinutes", R.string.settings_hold, R.string.settings_hold_range,
            settings.maxHoldMinutes(), false);

        if (marketId == PaperService.SPOT) {
            addNumber(content, "dailyProfitTargetPct", R.string.settings_daily, R.string.settings_daily_range,
                settings.dailyProfitTargetPct(), true);
            addGoalAction(content);
        } else {
            addNumber(content, "trailingTakeProfitPct", R.string.settings_trailing_take_profit,
                R.string.settings_trailing_take_profit_range, settings.trailingTakeProfitPct(), true);
        }

        errorText = new TextView(activity);
        errorText.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        errorText.setVisibility(View.GONE);
        addRow(content, errorText);

        dialog = new AlertDialog.Builder(activity)
            .setTitle(marketId == PaperService.SPOT ? R.string.settings_spot : R.string.settings_futures)
            .setView(scroll)
            .setNegativeButton(R.string.settings_close, null)
            .setPositiveButton(R.string.settings_save, null)
            .create();
        dialog.setOnShowListener(d -> dialog.getButton(DialogInterface.BUTTON_POSITIVE)
            .setOnClickListener(v -> save()));
        dialog.show();
        content.requestFocus();
        dialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
            | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    }

    private void addNumber(LinearLayout content, String key, int title, int range, double value, boolean fraction) {
        EditText field = new EditText(activity);
        field.setId(View.generateViewId());
        field.setKeyListener(DigitsKeyListener.getInstance(fraction ? "0123456789,." : "0123456789"));
        field.setRawInputType(InputType.TYPE_CLASS_NUMBER | (fraction ? InputType.TYPE_NUMBER_FLAG_DECIMAL : 0));
        field.setSingleLine(true);
        field.setSelectAllOnFocus(true);
        field.setText(decimal(value));
        addLabel(content, title, field.getId());
        addRow(content, field);
        TextView hint = new TextView(activity);
        hint.setText(range);
        addRow(content, hint);
        fields.put(key, field);
    }

    private void addGoalAction(LinearLayout content) {
        goalAction = new Spinner(activity);
        goalAction.setId(View.generateViewId());
        goalAction.setMinimumHeight(dp(48));
        ArrayAdapter<String> actions = new ArrayAdapter<>(activity, android.R.layout.simple_spinner_item, new String[] {
            activity.getString(R.string.settings_daily_pause),
            activity.getString(R.string.settings_daily_observe)
        });
        actions.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        goalAction.setAdapter(actions);
        goalAction.setSelection("observe".equals(settings.dailyGoalAction()) ? 1 : 0);
        addLabel(content, R.string.settings_daily_action, goalAction.getId());
        addRow(content, goalAction);
    }

    private void addLabel(LinearLayout content, int text, int fieldId) {
        TextView label = new TextView(activity);
        label.setText(text);
        label.setLabelFor(fieldId);
        label.setPadding(0, dp(12), 0, 0);
        addRow(content, label);
    }

    private static void addRow(LinearLayout content, View row) {
        content.addView(row, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private void save() {
        errorText.setVisibility(View.GONE);
        JSONObject values = new JSONObject();
        for (var entry : fields.entrySet()) {
            EditText field = entry.getValue();
            try {
                values.put(entry.getKey(), Double.parseDouble(field.getText().toString().replace(',', '.')));
            } catch (NumberFormatException | JSONException error) {
                field.requestFocus();
                field.setError(activity.getString(R.string.settings_invalid_number));
                return;
            }
        }
        if (goalAction != null) {
            try {
                values.put("dailyGoalAction", goalAction.getSelectedItemPosition() == 1 ? "observe" : "pause");
            } catch (JSONException error) {
                showError(activity.getString(R.string.settings_failed));
                return;
            }
        }
        setPending(dialog, true);
        fields.values().forEach(field -> field.setEnabled(false));
        riskButton.setEnabled(false);
        if (goalAction != null) goalAction.setEnabled(false);
        PaperService.saveSettings(activity, marketId, values, error -> {
            if (activity.isDestroyed() || !dialog.isShowing()) return;
            if (error == null) {
                dialog.dismiss();
                Toast.makeText(activity, R.string.settings_saved, Toast.LENGTH_SHORT).show();
                return;
            }
            setPending(dialog, false);
            fields.values().forEach(field -> field.setEnabled(true));
            riskButton.setEnabled(true);
            if (goalAction != null) goalAction.setEnabled(true);
            showError(error);
        });
    }

    private void showError(String error) {
        errorText.setText(error);
        errorText.setVisibility(View.VISIBLE);
        errorText.post(() -> errorText.requestRectangleOnScreen(
            new Rect(0, 0, errorText.getWidth(), errorText.getHeight())));
    }

    private void showRisk() {
        int[] selected = {Arrays.asList(RISKS).indexOf(risk)};
        String[] labels = new String[RISKS.length];
        for (int i = 0; i < RISKS.length; i++) {
            labels[i] = activity.getString(riskLabel(RISKS[i]));
        }
        AlertDialog picker = new AlertDialog.Builder(activity)
            .setTitle(R.string.settings_risk)
            .setSingleChoiceItems(labels, selected[0], (d, index) -> selected[0] = index)
            .setNegativeButton(R.string.settings_close, null)
            .setPositiveButton(R.string.settings_save_risk, null)
            .create();
        picker.setOnShowListener(d -> picker.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(v -> {
            setPending(picker, true);
            picker.getListView().setEnabled(false);
            PaperService.saveRisk(activity, marketId, RISKS[selected[0]], error -> {
                if (activity.isDestroyed() || !picker.isShowing()) return;
                if (error == null) {
                    risk = PaperService.state().report().market(marketId).risk();
                    setRiskLabel();
                    picker.dismiss();
                    Toast.makeText(activity, R.string.settings_risk_saved, Toast.LENGTH_SHORT).show();
                } else {
                    setPending(picker, false);
                    picker.getListView().setEnabled(true);
                    Toast.makeText(activity, error, Toast.LENGTH_LONG).show();
                }
            });
        }));
        picker.show();
    }

    private void setRiskLabel() {
        riskButton.setText(activity.getString(R.string.settings_risk_button, activity.getString(riskLabel(risk))));
    }

    private static void setPending(AlertDialog dialog, boolean pending) {
        dialog.setCancelable(!pending);
        dialog.setCanceledOnTouchOutside(!pending);
        dialog.getButton(DialogInterface.BUTTON_POSITIVE).setEnabled(!pending);
        dialog.getButton(DialogInterface.BUTTON_NEGATIVE).setEnabled(!pending);
    }

    static int riskLabel(String risk) {
        return switch (risk) {
            case "low" -> R.string.settings_risk_low;
            case "medium" -> R.string.settings_risk_medium;
            case "high" -> R.string.settings_risk_high;
            default -> throw new IllegalArgumentException("Invalid Paper risk");
        };
    }

    static String decimal(double value) {
        char separator = DecimalFormatSymbols.getInstance().getDecimalSeparator();
        if (separator != ',') separator = '.';
        return BigDecimal.valueOf(value).stripTrailingZeros().toPlainString().replace('.', separator);
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }
}
