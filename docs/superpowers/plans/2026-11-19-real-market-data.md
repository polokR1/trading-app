# Real market data implementation plan

The 0.4.0 Windows build adds a separate Paper book for actual BTCUSDT quotes and a read-only Bybit Demo account view. Existing Paper data and the browser prototype remain usable. This stage excludes exchange orders and any API keys in the desktop web panel.

1. Read fixed public BTCUSDT Spot and USDT perpetual tickers in the backend. Validate the instrument, bid, ask and exchange response time. Require a new quote in the running session and reject stale or replayed data.
2. Keep market Paper in `paper-market/state.sqlite` with its own risk settings, quotes, positions and history. Use real bid/ask for simulated fills and estimated exit value. An interrupted fetch cannot bypass pause or emergency stop. Emergency stop halts both Paper books and arming applies to one.
3. Read the optional Bybit Demo HMAC credential from Windows Credential Manager. Verify read-only permission using the dedicated Demo host and allow only wallet and BTCUSDT position GETs. Keep the returned account view in memory. Use the app's trusted bridge without opening renderer networking.
4. Test isolation, restart, stale data, spread and late responses with deterministic fixtures. Exercise real public Spot and Futures in the complete Windows GUI through an isolated profile. Test the private read contract with fixtures and report whether a genuine Demo key was available.
5. Produce a self-contained Windows package, verify the installed path, and update the existing project draft PR after checking the final branch.
