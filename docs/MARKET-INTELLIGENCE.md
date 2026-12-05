# Poloq Market Intelligence (wydanie testowe 0.13.0 / Android 0.6.0)

## Uruchomienie

W Windows otwórz **Market Intelligence**, w Androidzie przycisk **Market Intelligence**. W ustawieniach wybierz od jednej do pięciu par USDT (domyślnie BTC, ETH, SOL, XRP, BNB) i źródła. Następnie ręcznie włącz obserwacje. Odczyt źródeł można wywołać również bez stałej obserwacji. Częstotliwość odświeżania jest ograniczona przez ustawienia poszczególnych źródeł.

Na Windows obserwacje działają, kiedy działa silnik aplikacji, również po schowaniu okna do zasobnika; ustawienie pozostaje zapisane. Na Androidzie pracują jako usługa pierwszoplanowa, niezależnie od automatów; po zakończeniu procesu wymagają ponownego ręcznego startu. Uśpienie, utrata sieci lub ograniczenia systemowe mogą przerwać pomiary. Nie jest to gwarantowany monitoring 24/7.

## Źródła i dane

Moduł pobiera publiczne nagłówki z oficjalnego RSS FED, EBC i SEC, kalendarz FOMC ze strony miesięcznej FED, harmonogram BLS (ICS) oraz komunikaty Bybit. Opcjonalny GDELT indeksuje wiadomości, lecz może ograniczać liczbę żądań. Na ekranie widać stan, ostatni udany odczyt i kolejny dozwolony termin; nieudany odczyt nie jest zastępowany wymyślonymi informacjami. Terminy są przechowywane jako UNIX-ms UTC, a interfejs pokazuje lokalny czas urządzenia. Sentyment z Reddit, X i Telegram nie jest jeszcze zbierany: wymaga autoryzacji i zgodności z warunkami dostępu, w tym odrębnych zgód na wykorzystanie danych w treningu.

Dozwolone cele HTTPS i metody GET są z góry ograniczone. Bez przekazywania kluczy giełdy, bez pobierania stron ze znalezionych linków, bez poleceń zleceń. Nagłówki i URL są traktowane jako niezaufany tekst. Informacje o wadze i instrumentach są heurystyką tytułu, nie interpretacją całego artykułu ani wiarygodną oceną sentymentu.

## Reakcje Spot i Futures

Gdy obserwacje są aktywne, publiczne notowania obu rynków są próbkowane co około 20 s. Niezależny publiczny strumień wykonanych transakcji Poloq zbiera agresję zlecających przez pełne 3-minutowe okno. Oddzielny strumień Futures rejestruje liczbę likwidacji long/short i ich przybliżoną wartość (ilość × cena bankructwa, nie cena faktycznego wykonania); wymaga pełnego okna i aktywnego połączenia. O ile giełda dostarcza dane, zapisywane są też spread, obroty 24h, funding i Open Interest Futures. Brak metryki to `null`, nie zero. Obserwator nie wykorzystuje ani nie zastępuje kanałów WebSocket dotychczasowych strategii.

Wiadomość: punktem odniesienia jest rzeczywiste notowanie do 45 s po odebraniu świeżej informacji (nagłówek sprzed najwyżej 15 min). Zaplanowane wydarzenie: ostatni rzeczywisty odczyt z minuty przed planowaną godziną, o ile termin był już znany. To **nie jest pomiar od potwierdzonego momentu publikacji**. Reakcje mierzy się po 1, 5, 15, 30 i 60 minutach w granicach 45 s od celu. Po przerwie bez odpowiedniego odczytu zostaje brak danych. GDELT udostępnia czas indeksacji, nie czas publikacji artykułu.

SQLite `market-intelligence/state.sqlite` to niezależny lokalny rejestr, nie historia transakcji ani portfel. Limit retencji: do 365 dni, 700 wydarzeń i 1600 rekordów reakcji (zdarzenie × rynek × para). Starsze wyniki mogą zostać wcześniej usunięte po osiągnięciu limitu. Wiadomości już historyczne można pokazać, ale nie dorabiamy im reakcji cenowych, których nie zarejestrowała aplikacja.

## Badanie historyczne i ograniczenia

Wybór 1/3/7/30/90/180/365 dni oraz horyzontu 1/5/15/30/60 min filtruje **lokalnie zgromadzone** dane. Nie pobiera wieloletniego archiwum publikacji. Grupowanie według kategorii, rynku i symbolu; jeden rekord zdarzenia na grupę, bez nakładających się okien. Podział chronologiczny uczy kierunek średniej na wcześniejszej części i sprawdza na późniejszej: co najmniej 20 wcześniejszych + 10 późniejszych pomiarów. Status potwierdzenia kierunku wymaga zgodnej średniej i dolnej granicy Wilsona 95% trafności powyżej 50%; bez korekty wielu porównań. Wcześniejszy lub późniejszy wynik sam w sobie nie dowodzi przewagi, przyczynowości ani zysku po kosztach.

Market Intelligence nie zmienia reguł Poloq Strategy, Scalping, Paper, Demo ani Live. Nie twierdzi, że wydarzenie spowodowało ruch ceny. Wpływ informacji na rzeczywiste decyzje i porównanie strategii z wariantem opartym o newsy wymagają odrębnego, zwalidowanego eksperymentu Paper/Demo po zebraniu danych.
