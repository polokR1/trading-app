# Test historyczny automatów Paper

`scripts/paper-backtest.js` uruchamia skanery i portfele Auto Paper Spot oraz Auto Futures Paper w oddzielnych portfelach symulacyjnych. Korzysta z publicznych danych Bybit Global. Wymaga Node.js 22.13 lub nowszego.

```powershell
node scripts/paper-backtest.js 2026-08-01 2026-10-01 2026-11-27 .runtime/paper-backtest-nov2026
```

Daty oznaczają północ UTC na początku próby, na granicy obu okresów i na końcu próby. Dzień końcowy jest wyłączony. Po zakończeniu `results.json` zawiera metryki, zamknięte transakcje i wyceny dzienne. `book-sample.json` zawiera pomiary kosztu realizacji przy wartości 1 500 USDT na bieżących migawkach. Pliki wejściowe w podkatalogu `data` można skopiować do świeżego katalogu wynikowego, aby odtworzyć test ze świec bez ponownego pobierania.

## Reguły próby

- Każdy automat i wariant zaczyna oba okresy od 10 000 wirtualnych USDT. Używa niskiego profilu ryzyka, standardowych filtrów i maksymalnego czasu pozycji 60 minut. Próba obejmuje sześć par USDT z listy ustalonej przed testem.
- Decyzje zapadają na początku świecy z ostatnich 399 zamkniętych świec 15-minutowych i obrotu 24 h. Poprzednie świece rozgrzewają model przed startem i przed drugim okresem. Portfele są rozdzielone na granicy okresów.
- Symulacja liczy prowizje Paper, spread i historyczne płatności fundingu. Dla prognozy kosztu Futures używa ostatniej stawki dostępnej przed decyzją jako przybliżenia. Faktyczne rozliczenia uwzględnia w czasie ich zapisu w historii. [Świece Bybit](https://bybit-exchange.github.io/docs/v5/market/kline) · [Historia fundingu](https://bybit-exchange.github.io/docs/v5/market/history-fund-rate)
- Bazowy spread 6 bps oznacza 0,06%. W oddzielnej próbie kosztowej spread wynosi 16 bps. Najlepsze oferty są przybliżone symetrycznie wokół ceny danej świecy. Gdy świeca przecina stop loss i take profit, symulacja przypisuje stop loss. Gdy świeca otwiera się poza stopem, wyjście używa odtworzonej ceny otwarcia.
- Wariant trendu wymaga zgodności kierunku BTC i ETH w oknach 4 h oraz 24 h. Wariant Futures z open interest wymaga wzrostu tej wartości przez 4 h według wpisów godzinowych sprzed decyzji. Każdy filtr porównuje się osobno z bazą przy wspólnych założeniach. [Open interest Bybit](https://bybit-exchange.github.io/docs/v5/market/open-interest)
- Wynik netto wykorzystuje końcową wycenę z kosztem wyjścia z otwartych pozycji. Liczba zamknięć i wygranych obejmuje wyłącznie rzeczywiście zamknięte pozycje symulacji. Maksymalne obsunięcie bazuje na obserwacjach w otwarciu i zamknięciu świecy. Limit obsunięcia zatrzymuje dany portfel do końca okresu.

## Zakres porównania

Pierwsza próba przyjmuje stały spread, pomija odtworzenie ostrzeżeń z komunikatów w czasie historycznym i stosuje pobrane przy teście parametry kontraktów Futures. Sygnały i wyceny mają rozdzielczość 15 minut. Rynek może osiągnąć inne ceny pomiędzy tymi punktami. Dobór sześciu obecnie handlowanych par ogranicza wnioski do tej próby. Futures przybliża cenę referencyjną ceną kontraktu.

Pomiar arkusza liczy cenę średnią kupna i sprzedaży tej samej ilości z maksymalnie 50 poziomów jednej migawki. Pokazuje dostępny rozmiar i różnicę od najlepszego spreadu. Weryfikacja historycznego wpływu głębokości i częściowych wykonań wymaga migawek z okresu próby. [Arkusz zleceń Bybit](https://bybit-exchange.github.io/docs/v5/market/orderbook)
