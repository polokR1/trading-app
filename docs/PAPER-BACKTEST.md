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

## Próba progu wejścia i stop loss

```powershell
node scripts/paper-tuning.js .runtime/paper-backtest-nov2026 2026-06-01 .runtime/paper-tuning-nov2026
```

Skrypt odtwarza dwa poprzednie okresy i sprawdza wcześniejszy zakres od podanej daty do początku testu pierwotnego. Wymaga poprzedniego `results.json` i korzysta z jego par, profilu ryzyka oraz filtrów. Wynik zapisuje do `tuning-results.json` w katalogu nowej próby. Dodatkowe dane pozostają w `check-data`. Pełne wyniki bazowe na poprzednich danych muszą być zgodne co do transakcji, wycen i metryk.

| Wariant | Minimalna prognoza netto | Stop loss | Minimum transakcji w walidacji |
|---|---:|---:|---:|
| Baza | 0,08% | 2% | 5 |
| Próg 0,04% | 0,04% | 2% | 5 |
| Próg 0% | 0% | 2% | 5 |
| Stop 1,5% | 0,08% | 1,5% | 5 |
| Stop 2,5% | 0,08% | 2,5% | 5 |
| Trzy transakcje walidacyjne | 0,08% | 2% | 3 |

Wszystkie warianty przyjmują spread 0,06%. Próg netto jest używany do wyboru prób w walidacji, w bieżącej prognozie i przy sprawdzeniu ceny wejścia. Zmiana stop loss wpływa na walidację oraz na poziom stopu, wielkość i zamknięcie pozycji. Walidacja nadal wymaga dodatniego średniego wyniku i większości zyskownych transakcji. Parametry są przekazywane przez lokalny skrypt testowy. Automat uruchamiany z aplikacji korzysta z wartości domyślnych.

## Wybór strategii z uwzględnieniem wiadomości

```powershell
node scripts/paper-news-archive.js 2026-10-01 2026-11-26 wiadomosci.json
node scripts/paper-strategy-selection.js 2026-10-01 2026-10-19 2026-11-07 2026-11-26 wiadomosci.json .runtime/paper-strategies
```

Wybierz cztery daty UTC z co najmniej siedmioma dniami na każdy okres. Opcja `--mirror` pobiera publiczne dane rynku z drugiego oficjalnego adresu Bybit Global. Skrypt testuje trzy reguły wejścia. Model bazowy używa regresji. Strategia trendu używa średnich z 16 i 48 świec oraz wymaga zgodności z kierunkiem BTC i ETH. Strategia wybicia sprawdza zamknięcie ponad maksimum lub pod minimum wcześniejszych 20 świec. W dwóch strategiach technicznych próg kosztów jest porównywany z ruchem szacowanym z zakresu ostatnich 16 zamkniętych świec. Każdy wariant ma wersję z pauzą na wiadomości. W czasie pauzy symulacja obsługuje wyjścia z istniejących pozycji.

Archiwum GDELT przeszukuje ostatnie 85 dni pod kątem wiadomości o wymienionych bankach centralnych i kryptowalutach. Używa listy domen i fraz zapisanej w skrypcie. Przyjmuje godzinę pauzy zaczynającą się 15 minut po czasie zarejestrowania artykułu przez GDELT. Opóźnienie jest założeniem testowym. Frazy i domeny ograniczają zakres wiadomości. [GDELT DOC 2.0](https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/)

Możesz również podać własne archiwum JSON. Wpisz zakres `coverageFrom` i `coverageTo` oraz tablicę `events`. Dla każdego zdarzenia podaj `knownAt` (czas, od którego informacja była dostępna), `startsAt`, `endsAt` i `source` (adres HTTPS). Daty zapisuj jako `RRRR-MM-DDTHH:MM:SSZ`. Zaplanowana pauza może zaczynać się przed samym wydarzeniem, gdy termin opublikowano już wcześniej.

Spot i Futures mają osobne rankingi. W obu pierwszych okresach, przy obu założeniach spreadu (0,06% i 0,16%), wariant musi osiągnąć dodatni wynik netto, mieć co najmniej 10 zamkniętych pozycji i obsunięcie poniżej 3%. Selekcja porównuje najgorszą różnicę między stopą zwrotu a obsunięciem. Późniejsze okno sprawdza pierwszą strategię z rankingu według tych samych warunków. Jeśli nie przejdzie, raport zapisuje brak kwalifikacji.

Plik `strategy-selection.json` zawiera ranking, decyzję, metryki każdego okresu i skrót archiwum wiadomości. Raport służy do oceny Paper. Wybór działa w skrypcie historycznym i wymaga osobnego podłączenia do automatu w aplikacji.
