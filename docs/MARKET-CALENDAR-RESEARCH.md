# Analiza cykli rynku (UTC) — PoloqP Trading AI

Celem jest sprawdzenie hipotezy: aktywność, płynność i skuteczność tych samych strategii mogą zależeć od pory dnia i dnia tygodnia. Eksperyment nie zmienia automatycznego handlu Demo ani Live. Filtry działają tylko podczas testu historycznego Paper.

## Co mierzymy

- 168 komórek: 7 dni (poniedziałek = 0, niedziela = 6) × 24 godziny UTC.
- Dla każdej pary i rynku Spot/Futures: liczba kompletnych godzin, średni obrót w USDT, zakres ceny (high–low), zwrot open–close oraz udział godzin rosnących.
- Osobno okres bazowy (reference) i późniejszy okres weryfikacyjny (evaluation). Nieciągłe świece lub niepełne godziny powodują błąd zamiast fikcyjnych statystyk.
- Żaden z tych parametrów sam nie ujawnia, kto agresywnie kupował lub sprzedawał. Historyczne świece OHLCV nie wystarczają do wyliczenia CVD ani zmian pełnej głębokości arkusza.

## Jak uruchomić

Najpierw wykonaj standardowy test Paper i zapisz dane:

~~~powershell
node scripts/paper-backtest.js 2026-08-01 2026-10-01 2026-11-27 .runtime/paper-backtest-nov2026
~~~

Następnie uruchom na zapisanych danych, bez ponownego pobierania:

~~~powershell
node scripts/paper-calendar-study.js .runtime/paper-backtest-nov2026
~~~

Nowy raport market-calendar-report.json będzie obok oryginalnego results.json. Program nie nadpisze istniejącego raportu ani nie wyśle zlecenia giełdowego.

Raport pokazuje bazę bez filtra oraz sześć z góry ustalonych wariantów: dni robocze, weekend, godziny UTC 00–07, 08–12, 13–17 i 18–23. Używa tej samej logiki skanowania, kosztów i portfela, co istniejący backtest. Pary i rynki są rozpatrywane oddzielnie. Warianty filtrują tylko nowe wejścia, nie ochronę już otwartej pozycji. Porównanie sprawdza zgodność bazowej liczby zamknięć i wyniku netto z poprzednim testem.

## Zasady analizy

1. Nie dobieraj godziny po zobaczeniu wyniku weryfikacyjnego. Jeżeli wybór powstał z 168 komórek na pierwszym okresie, okres ewaluacyjny musi pozostać nietknięty.
2. Porównuj wyniki po kosztach, liczbę niezależnych transakcji i obsunięcie, nie tylko odsetek świec rosnących.
3. Sesje USA i Europy przesuwają się z czasem letnim. W tym etapie przedziały są stałymi godzinami UTC, a nie etykietami lokalnych sesji.
4. Warunki rynku zmieniają się. W kolejnym etapie zbadaj wiele lat i sprawdź walk-forward.
5. Brak automatycznej zmiany Live. Ewentualny filtr czasu w działającym bocie wymaga osobnego przeglądu ryzyka.

## Kolejny krok: rzeczywisty przepływ zleceń

W celu badania przewagi kupujących nad sprzedającymi potrzebne są publiczne transakcje z oznaczeniem strony agresora (np. publicTrade Bybit WebSocket), zapisywane z czasem i numerami sekwencji, oraz migawki arkusza. Endpoint recent-trade podaje tylko ograniczoną liczbę najnowszych transakcji i sam w sobie nie jest archiwum wielomiesięcznym.

Powinno to powstać jako osobny, niewykonujący zleceń kolektor danych. Dopiero wtedy można porównywać CVD, imbalance i cykle tygodnia w warunkach testu przyczynowego.

Dokumentacja Bybit: https://bybit-exchange.github.io/docs/v5/market/kline i https://bybit-exchange.github.io/docs/v5/websocket/public/trade
