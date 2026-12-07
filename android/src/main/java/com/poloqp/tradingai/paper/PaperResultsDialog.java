package com.poloqp.tradingai.paper;

import android.app.AlertDialog;
import android.content.Context;
import android.widget.ArrayAdapter;

import java.text.DateFormat;
import java.text.NumberFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;

final class PaperResultsDialog {
    private final Context context;
    private final boolean futures;
    private final PaperService.Market market;
    private final DateFormat date = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM);
    private final NumberFormat amounts = NumberFormat.getNumberInstance();
    private final NumberFormat prices = NumberFormat.getNumberInstance();

    PaperResultsDialog(Context context, int marketId, PaperService.Market market) {
        this.context = context;
        this.futures = marketId == PaperService.FUTURES;
        this.market = market;
        amounts.setMinimumFractionDigits(2);
        amounts.setMaximumFractionDigits(2);
        prices.setMaximumFractionDigits(12);
    }

    AlertDialog show() {
        List<String> rows = new ArrayList<>();
        rows.add(context.getString(R.string.results_snapshot, date.format(new Date())));
        rows.add(summary());
        rows.add(context.getString(R.string.results_positions, market.positions().size()));
        for (var position : market.positions()) rows.add(positionRow(position));
        rows.add(context.getString(R.string.results_trades, market.trades().size()));
        for (var trade : market.trades()) rows.add(tradeRow(trade));
        return new AlertDialog.Builder(context)
            .setTitle(futures ? R.string.results_title_futures : R.string.results_title_spot)
            .setAdapter(new ArrayAdapter<>(context, R.layout.paper_result_row, rows), null)
            .setPositiveButton(R.string.settings_close, null)
            .show();
    }

    String preview() {
        List<String> rows = new ArrayList<>();
        rows.add(summary());
        rows.add(context.getString(R.string.results_positions, market.positions().size()));
        for (var position : market.positions()) rows.add(positionRow(position));
        rows.add(context.getString(R.string.results_trades, market.trades().size()));
        int end = Math.min(20, market.trades().size());
        for (int i = 0; i < end; i++) rows.add(tradeRow(market.trades().get(i)));
        if (market.trades().size() > end) rows.add("Pełna historia po naciśnięciu przycisku wyników.");
        return String.join("\n\n", rows);
    }

    private String summary() {
        String drawdown = Double.isFinite(market.drawdownPct())
            ? context.getString(R.string.results_percent, amounts.format(market.drawdownPct()))
            : context.getString(R.string.no_quote);
        String text = context.getString(R.string.results_totals, money(market.equity()), money(market.cash()),
            money(market.realized()), money(market.fees()), drawdown);
        if (futures) {
            text += "\n" + context.getString(R.string.results_funding, money(market.funding()));
            if (!market.fundingComplete()) text += " · " + context.getString(R.string.results_funding_pending);
        }
        return text;
    }

    private String positionRow(PaperService.Position position) {
        String take = position.trailingTakeProfitPct() <= 0 ? price(position.take())
            : Double.isFinite(position.trailingTakeProfitPrice()) ? price(position.trailingTakeProfitPrice())
            : "czeka na próg";
        return context.getString(R.string.results_position_row, position.symbol(), side(position.side()),
            date.format(new Date(position.openedAt())), price(position.entry()), price(position.mark()),
            money(position.net()), price(position.stop()), take);
    }

    private String tradeRow(PaperService.Trade trade) {
        String text = context.getString(R.string.results_trade_row, trade.symbol(), side(trade.side()),
            date.format(new Date(trade.openedAt())), date.format(new Date(trade.closedAt())),
            price(trade.entry()), price(trade.exit()), trade.reason(), money(trade.gross()), money(trade.fees()),
            money(trade.net()));
        if (futures) {
            text += "\n" + context.getString(R.string.results_funding, money(trade.funding()));
            if (!trade.fundingComplete()) text += " · " + context.getString(R.string.results_funding_pending);
            if (trade.adjustment() != 0) {
                text += "\n" + context.getString(R.string.results_settlement_adjustment, money(trade.adjustment()));
            }
        }
        return text;
    }

    private String side(String side) {
        return context.getString("short".equals(side) ? R.string.results_short :
            futures ? R.string.results_long : R.string.results_buy);
    }

    private String money(double value) {
        return Double.isFinite(value) ? context.getString(R.string.usdt, amounts.format(value))
            : context.getString(R.string.no_quote);
    }

    private String price(double value) {
        return Double.isFinite(value) ? prices.format(value)
            : context.getString(R.string.no_quote);
    }
}
