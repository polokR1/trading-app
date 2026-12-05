# Poloq strategy — agresja kupna/sprzedaży i cykle tygodnia (wersja badawcza)

## Poloq Scalping na Bybit Demo (Windows 0.12.1, Android 0.5.1)

W Centrum Poloq → Scalping wybierz Bybit Demo albo otwórz panel Demo na Androidzie. Klucz handlowy trzeba utworzyć z poziomu konta Demo Trading Bybit Global. Zapisz limity dla wybranego rynku, wybierz 1, 3 lub 5 minut i potwierdź start. Aplikacja używa publicznych transakcji (15/60 s), próbkowanego arkusza top 5, filtrów płynności i wiadomości, a przed wysłaniem zlecenia sprawdza sygnał ponownie. Cel ruchu 0,55% brutto oraz konserwatywny szacunek kosztów są progami eksperymentalnymi, nie prognozą zysku.

Zlecenia obsługuje istniejący rachunek automatu Demo dla danego rynku. Na tym samym rynku jedna strategia może otwierać pozycje w tym samym czasie, a próba wejścia na parę jest ograniczona do jednej na 15 minut. Spot korzysta z pozycji long, Futures z long/short w trybie One-Way lub Hedge, z depozytem izolowanym i dźwignią 1–10× z karty Demo Futures. Zapisana pozycja lub zlecenie zachowuje horyzont scalpingu. Wstrzymanie zatrzymuje nowe wejścia i pozostawia lokalną obsługę ochrony podczas działania silnika. Dane chronologicznych raportów archiwalnych nadal służą do badań. Zlecenia Demo trafiają do `api-demo.bybit.com`; klucz Live jest przechowywany oddzielnie. Po ponownym uruchomieniu automat wymaga ręcznej aktywacji.

## Centrum Poloq (Windows 0.12.0 i Android 0.5.0)

- **Monitoring** zapisuje do pięciu par stałych osobno dla Spot i Futures oraz obserwuje do trzech par z rotacji płynnościowej. Parom z pozycjami przysługuje priorytet subskrypcji. „Włącz sam monitoring” uruchamia publiczne odczyty wybranego rynku bez zleceń i bez symulowanych wejść. Monitoring samodzielny i Scalping dzielą jedną sesję. Po zmianie subskrypcji bufor wymaga ponownego zebrania danych.
- **Modele i trening** pokazują identyfikator profilu, zakres UTC, próbki i wynik późniejszego testu. Trening przyjmuje do pięciu par oddzielonych przecinkiem, przetwarza je kolejno i zapisuje każdy ukończony model oddzielnie. Wybór źródła Auto, przypięty model lub obserwacje bieżące dotyczy Paper. „Rozważany model” to profil sprawdzony przez silnik, a „użyty model” wskazuje źródło oceny. Przypięcie podlega zwykłym progom strategii.
- **Decyzje i odrzucone okazje** pokazują pomiar, próg i wynik sprawdzenia. Ocena kandydata i obsługa zlecenia mają osobne statusy. Wynik po odrzuceniu to szacunek na podstawie późniejszej ceny po 15, 30 lub 60 minutach z uwzględnieniem kosztu założonego w ocenie. Przy przerwie w danych wynik pozostaje nieznany. Statystyki obejmują maksymalnie 1200 zachowanych ocen, a obserwacje odrzuceń maksymalnie 300 próbek.
- **Poloq Scalping Paper** używa publicznych wykonań z 15 i 60 sekund oraz próbkowanego arkusza pięciu najlepszych poziomów. Pozycje są symulowane po bid/ask z założoną prowizją i poślizgiem. Raporty archiwalne 1/3/5 minut korzystają z transakcji i nie odtwarzają arkusza ani ścieżki stop loss. Ich wyniki nie uruchamiają wejść. Symulacja na żywo i raport archiwalny odpowiadają na różne pytania.
- **Kalkulator Futures** szacuje depozyt, wynik po kosztach i poziom likwidacji dla izolowanego kontraktu USDT. Odczyt parametrów Bybit zależy od pary i nominalnej wielkości pozycji. Automat Futures Paper pozwala zapisać dźwignię 1–10× po zatrzymaniu, zamknięciu pozycji i rozliczeniu fundingu. Demo i Live Futures pozwalają wybrać 1–10× w ustawieniach automatu.

**Poloq strategy** to autorska strategia w PoloqP Trading AI. Wykorzystuje rzeczywiście wykonane transakcje giełdowe i ich wartość w USDT, stronę agresora oraz badanie pory dnia i dnia tygodnia. **Nie potrzebuje świec OHLC do obliczenia własnego sygnału**. Pozostałe strategie (Model, Trend, Wybicie) zachowują możliwość korzystania ze świec.

## Co i skąd mierzy

Bybit V5 public WebSocket: w oddzielnych kanałach Spot i linear Futures używamy wyłącznie publicznych subskrypcji publicTrade.{symbol}. Z każdej normalnej transakcji otrzymujemy cenę p, ilość v, znacznik czasu T i stronę takera S. Obliczamy wartość price × size w USDT i dodajemy do strony agresywnych zakupów (Buy) lub sprzedaży (Sell). Transakcje RPI i block trade pomijamy. Nie są potrzebne ani przesyłane prywatne klucze API.

Delta w USDT = agresywne zakupy − agresywna sprzedaż. Znormalizowana agresja = delta / (zakupy + sprzedaż), w zakresie -100% do +100%. Jest to **różnica inicjowanych transakcji**, nie saldo przelewów na giełdę ani całkowity przepływ kapitału w całym rynku: każda transakcja ma zawsze obie strony. Nie wolno na tej podstawie przypisywać ruchu ceny do konkretnej grupy ludzi.

Każdy skaner wskazuje najwyżej 8 najbardziej płynnych par; wspólny transport Spot lub Futures może utrzymywać do 16 różnych par dla kilku równocześnie działających automatów. Subskrypcje są współdzielone tak, aby zatrzymanie Paper nie kasowało aktywnych odczytów Demo/Live. Silnik aktualizuje je bez uwierzytelnienia. Dopiero po potwierdzeniu subskrypcji, 3 minutach ciągłego odbierania transakcji, minimum 36 normalnych wykonaniach o łącznej wartości co najmniej 10 000 USDT i świeżym ostatnim wykonaniu dopuszcza próbę oceny. Przewaga zakupów musi wynosić co najmniej +30% (Spot Long, Futures Long) albo przewaga sprzedaży co najmniej -30% (Futures Short). Po utracie połączenia, błędnych danych lub restarcie cały niedokończony bufor przepływu jest odrzucany. Dodatkowo bezpośrednio przed dopuszczeniem nowego wejścia silnik jeszcze raz sprawdza aktualność ciągłego strumienia i zgodność kierunku agresji; przeterminowany sygnał jest odrzucany.

Bufor przechowuje do 32 768 wykonań na parę. Jeśli duży ruch spowoduje utratę transakcji z aktualnego okna, silnik wstrzymuje ocenę do chwili, gdy będzie ponownie dysponował pełnymi trzema minutami danych.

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

**Bybit Global Live** może wykonać sygnał Poloq po ręcznym potwierdzeniu sesji i osobnej zgodzie na Poloq na danym rynku. Zgoda wygasa po wstrzymaniu lub zamknięciu procesu. Spot działa bez pożyczki. Futures wymaga trybu One-Way lub Hedge, depozytu izolowanego i wyłączonego automatycznego dodawania depozytu. Przy dźwigni 1× kontrakt Bybit musi już mieć tę samą wartość. Powyżej 1× automat może zmienić dźwignię na wolnym kontrakcie po sprawdzeniu warunków ryzyka. Limity zlecenia, ekspozycji i straty obowiązują przed wejściem. Silnik sprawdza aktualny przepływ ponownie przed wysłaniem zlecenia.

Windows i Android przechowują oddzielne sesje i limity. Używaj jednego urządzenia na tym samym koncie i rynku w danej chwili, ponieważ blokady i dzienny limit aplikacji opierają się na lokalnej historii. Wstrzymanie odcina nowe wejścia, a aktywna aplikacja nadal może obsłużyć wyjście ochronne. Stop-loss i trailing-stop są wykonywane lokalnie podczas pracy i połączenia z internetem. Po wymuszonym zatrzymaniu lub restarcie sprawdź stan i otwarte zlecenia bezpośrednio w Bybit.

Jeżeli wybrano wyłącznie Poloq strategy, skanery **nie żądają świec z API Bybit**. W przypadku wyboru wielu strategii pozostałe wybrane modele nadal mogą potrzebować świec do własnych sygnałów. Niezależnie od źródła sygnału obowiązują wcześniej istniejące filtry spreadu, płynności, wiadomości i ryzyka.

To nie jest instrukcja bezpiecznego handlu rzeczywistymi środkami. Lokalne stop-loss i trailing-stop mogą przestać działać przy awarii aplikacji lub Internetu. Przed Live niezbędne jest sprawdzenie ochrony utrzymywanej po stronie Bybit.

## Trening Poloq strategy na historii 1/3/7/30 dni

W Ustawieniach automatu → **Poloq strategy · trening na transakcjach historycznych** wybierz rynek (określa go aktywny panel Spot/Futures), parę USDT, zakres **1, 3, 7 lub 30 zakończonych dni UTC**, datę ostatniego dnia, horyzont ruchu ceny **15, 30 lub 60 minut** i oszacowanie łącznego kosztu wejścia/wyjścia. Kliknij **Trenuj na historii Bybit**. W każdej chwili możesz anulować długie pobieranie; wcześniejszy model pozostanie bez zmian. Po zakończeniu wyniki i grupy godzinowe są zapisywane lokalnie w SQLite: `poloq-history/state.sqlite`. Profile dla 1/3/7/30 dni oraz różnych horyzontów są przechowywane oddzielnie (maksymalnie 20 zapisanych zestawów, ostatni model dla konkretnej kombinacji pary/rynku/zakresu/horyzontu zastępuje jej starszą wersję). W panelu można je porównać obok siebie.

Źródłem są **publiczne dzienne archiwa wykonanych transakcji Bybit**, a nie świece OHLC:
- Spot: `https://public.bybit.com/spot/BTCUSDT/BTCUSDT_YYYY-MM-DD.csv.gz`;
- Futures USDT: `https://public.bybit.com/trading/BTCUSDT/BTCUSDTYYYY-MM-DD.csv.gz`.

Parser odczytuje dane strumieniowo w izolowanym workerze: stronę inicjującą Buy/Sell, ilość, cenę i czas; pomija oznaczone RPI, uwzględnia odwrotną kolejność części archiwów Futures, sprawdza poprawność gzip i kompletność każdego pliku. Wielkie archiwa mają limity pobierania (512 MiB skompresowanych i 3 GiB rozpakowanych na dzień oraz limit rekordów). Nie zamienia nieobecnych transakcji na świece. Jeśli nie ma archiwum za wczoraj, wybierz wcześniejszą datę; model jest budowany **tylko na kompletnym ciągu żądanych dni**.

Moduł pobiera próbki w odstępach równych wybranemu horyzontowi, czyli co 15, 30 lub 60 minut. Tak jak silnik obserwujący rynek mierzy agresję w trzech minutach poprzedzających moment oceny. Kwalifikuje próbkę przy minimum 36 transakcjach, 10 000 USDT wartości i przewadze jednej ze stron co najmniej 30%. Ruch ceny wylicza z ostatnich wykonań w minutach poprzedzających początek i koniec badanego horyzontu. Gdy w jednej z tych minut brakuje wykonania, pomija próbkę. Od wyniku kierunkowego odejmuje szacunkowy koszt transakcji.

Próbki dzieli chronologicznie na około **70% do uczenia i 30% do późniejszego testu**. Do uczenia trafiają wyłącznie próbki z ceną końcową sprzed pierwszego trzyminutowego okna testowego. Wyniki po kosztach są podane oddzielnie dla uczenia i testu. Kolumny ruchu ceny i odsetka wzrostów opisują wszystkie dostępne obserwacje, także te pominięte na granicy obu części. Raport grupuje je według sześciogodzinnych bloków albo godzin UTC, dni roboczych lub weekendów albo konkretnych dni tygodnia, kierunku i siły agresji. Profil uznaje wstępnie za dodatni przy minimalnej liczbie prób w obu częściach, dodatnim średnim wyniku po kosztach w obu częściach i ponad 55% dodatnich prób testowych. Selekcja wielu profili wciąż może prowadzić do nadmiernego dopasowania.

Silnik preferuje najdłuższą dostępną i aktualną historię danej pary zamiast wybierać spośród kilku zakresów ten, który przypadkiem pokazał najwyższy wynik.

Zapisany model historyczny może wspierać sygnał Poloq w aktywnej sesji od chwili zapisania wyniku treningu. Silnik wymaga archiwum zakończonego najwyżej 14 dni temu, profilu pasującego do kierunku i siły agresji oraz pełnego, świeżego okna transakcji z WebSocketu. Jednodniowe modele i zapisy pierwszej wersji pozostają dostępne jako raporty obserwacyjne. W zapisach pierwszej wersji kolumny ruchu ceny obejmują próbę testową. Sam trening nie uruchamia sesji Live.

Dłuższy zakres dostarcza więcej obserwacji tej samej godziny i dnia tygodnia, zależnie od aktywności pary. Wynik opiera się na archiwalnych cenach wykonania i szacowanych kosztach. Jego zastosowanie do symulacji całego zlecenia wymaga osobnego uwzględnienia opóźnień, poślizgu i likwidacji.

## API i dokumentacja

- https://bybit-exchange.github.io/docs/v5/websocket/public/trade
- https://bybit-exchange.github.io/docs/v5/ws/connect
- https://bybit-exchange.github.io/docs/v5/market/recent-trade (ostatnie transakcje; limit Spot 60 i Futures 1000, nie służy do odtwarzania długiej historii w tej wersji)

## Przenoszenie wytrenowanych modeli

W **Wytrenowane modele** wybierz **Zapisz model**, aby utworzyć plik `.poloq.json`. Drugie urządzenie może go otworzyć przez **Importuj model**. Plik zawiera parametry archiwum, statystyki i wyniki walidacji. Aplikacja sprawdza format oraz sumę kontrolną SHA-256 i oznacza model jako importowany.

Importowany model może uczestniczyć w analizie Paper lub Demo. Automat Live korzysta z modeli wytrenowanych lokalnie. Podczas importu plik o tym samym identyfikatorze i tej samej zawartości pozostawia istniejący wpis w bibliotece.
