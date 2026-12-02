# Poloq strategy — agresja kupna/sprzedaży i cykle tygodnia (wersja badawcza)

**Poloq strategy** to autorska strategia w PoloqP Trading AI. Wykorzystuje rzeczywiście wykonane transakcje giełdowe i ich wartość w USDT, stronę agresora oraz badanie pory dnia i dnia tygodnia. **Nie potrzebuje świec OHLC do obliczenia własnego sygnału**. Pozostałe strategie (Model, Trend, Wybicie) zachowują możliwość korzystania ze świec.

## Co i skąd mierzy

Bybit V5 public WebSocket: w oddzielnych kanałach Spot i linear Futures używamy wyłącznie publicznych subskrypcji publicTrade.{symbol}. Z każdej normalnej transakcji otrzymujemy cenę p, ilość v, znacznik czasu T i stronę takera S. Obliczamy wartość price × size w USDT i dodajemy do strony agresywnych zakupów (Buy) lub sprzedaży (Sell). Transakcje RPI i block trade pomijamy. Nie są potrzebne ani przesyłane prywatne klucze API.

Delta w USDT = agresywne zakupy − agresywna sprzedaż. Znormalizowana agresja = delta / (zakupy + sprzedaż), w zakresie -100% do +100%. Jest to **różnica inicjowanych transakcji**, nie saldo przelewów na giełdę ani całkowity przepływ kapitału w całym rynku: każda transakcja ma zawsze obie strony. Nie wolno na tej podstawie przypisywać ruchu ceny do konkretnej grupy ludzi.

Każdy skaner wskazuje najwyżej 8 najbardziej płynnych par; wspólny transport Spot lub Futures może utrzymywać do 16 różnych par dla kilku równocześnie działających automatów. Subskrypcje są współdzielone tak, aby zatrzymanie Paper nie kasowało aktywnych odczytów Demo/Live. Silnik aktualizuje je bez uwierzytelnienia. Dopiero po potwierdzeniu subskrypcji, 3 minutach ciągłego odbierania transakcji, minimum 36 normalnych wykonaniach o łącznej wartości co najmniej 10 000 USDT i świeżym ostatnim wykonaniu dopuszcza próbę oceny. Przewaga zakupów musi wynosić co najmniej +30% (Spot Long, Futures Long) albo przewaga sprzedaży co najmniej -30% (Futures Short). Po utracie połączenia, błędnych danych lub restarcie cały niedokończony bufor przepływu jest odrzucany. Dodatkowo bezpośrednio przed dopuszczeniem nowego wejścia silnik jeszcze raz sprawdza aktualność ciągłego strumienia i zgodność kierunku agresji; przeterminowany sygnał jest odrzucany.

**Duża agresja nie oznacza automatycznie zyskownego sygnału.** Dopiero zmierzone wyniki przeszłych podobnych sytuacji mogą dać wstępną podstawę do wejścia.

## Jak silnik uczy się pór tygodnia

Niezależna lokalna baza SQLite zapisuje próbki rzeczywistej presji kupna/sprzedaży. Aby nie utracić historii weekendów, dla każdej pary i każdego sześciogodzinnego okresu UTC rejestruje najwyżej jedną nową próbkę na dzień, z godziną obserwacji rotowaną codziennie. Odróżnia to pomiary zgromadzone przez wiele tygodni od krótkich chwil dużej aktywności. Zapisuje cenę dostępną **w chwili obserwacji**, a wynik po kosztach oblicza dopiero z aktualnego odczytu kursu po co najmniej 15 minutach. Jeśli nastąpi długa przerwa, próbkę oznacza jako niekompletną; nie używa ostatniej znanej ceny do dopisywania rzekomych rezultatów.

Wyniki analizujemy w ośmiu grupach: dzień roboczy/weekend × cztery sześciogodzinne okna UTC. W każdej grupie i dla każdej pary/kierunku badanie wymaga **minimum 30 zamkniętych pomiarów**, chronologicznie dzielonych na pierwsze 60% (część referencyjna) i późniejsze 40% (część sprawdzająca). Obie średnie po kosztach muszą być dodatnie, a więcej niż 55% wyników późniejszego okresu dodatnich. Nawet wtedy jest to **hipoteza statystyczna do badania**, nie gwarancja ani pełny walk-forward.

W pamięci do 15 000 ostatnich obserwacji agregowane są również wyniki we wszystkich 168 godzinach UTC (poniedziałek–niedziela × 24h). Zobaczysz je w panelu wyboru strategii w sekcji „Poloq strategy — zaobserwowany przepływ i kalendarz UTC”. Dane do tej pamięci są gromadzone **tylko podczas aktywnego działania skanera/połączenia z WebSocket**; aplikacja nie odtwarza brakujących historycznych transakcji na podstawie świec. Wymóg 30 pomiarów w tej samej grupie godzinowej może wymagać wielu tygodni, zwłaszcza w weekendy. Nie należy traktować braku sygnałów podczas zbierania próbek jako awarii.

## Użycie i bezpieczeństwo

1. W ustawieniach Spot Paper, Futures Paper lub Bybit Demo/Live wybierz **Poloq strategy** i zapisz po zatrzymaniu wybranego automatu. Możesz połączyć ją z Modelem, Trendem lub Wybiciem.
2. Uruchom Paper i sprawdź w skanerze kolumny „Kupno (USDT)”, „Sprzedaż (USDT)” i „Agresja (%)”. Bez danych pozostanie znak „—” lub uzasadnienie odrzucenia.
3. Nie traktuj danych z pierwszych minut jako sygnału. Przez okres gromadzenia obserwacji strategia będzie najczęściej blokować nowe wejścia, co jest zamierzone.
4. Porównuj zapisane wyniki po kosztach, liczebność próbek, okresy referencyjne i późniejsze, a następnie przeprowadź niezależny test walk-forward oraz na giełdowym Demo.

W obecnej wersji **Poloq strategy jest obserwacyjna na Live**: widać wartości przepływu i wyniki badania, ale jej własny sygnał nie może uruchomić rzeczywistego zlecenia. W Paper i Bybit Demo może otwierać symulowane/testowe wejścia, gdy ma wystarczająco dużo danych. To zabezpieczenie będzie można rozważyć do zmiany dopiero po niezależnych testach i wdrożeniu ochronnych zleceń giełdowych.

Jeżeli wybrano wyłącznie Poloq strategy, skanery **nie żądają świec z API Bybit**. W przypadku wyboru wielu strategii pozostałe wybrane modele nadal mogą potrzebować świec do własnych sygnałów. Niezależnie od źródła sygnału obowiązują wcześniej istniejące filtry spreadu, płynności, wiadomości i ryzyka.

To nie jest instrukcja bezpiecznego handlu rzeczywistymi środkami. Lokalne stop-loss i trailing-stop mogą przestać działać przy awarii aplikacji lub Internetu. Przed Live niezbędne jest sprawdzenie ochrony utrzymywanej po stronie Bybit.

## API i dokumentacja

- https://bybit-exchange.github.io/docs/v5/websocket/public/trade
- https://bybit-exchange.github.io/docs/v5/ws/connect
- https://bybit-exchange.github.io/docs/v5/market/recent-trade (ostatnie transakcje; limit Spot 60 i Futures 1000, nie służy do odtwarzania długiej historii w tej wersji)
