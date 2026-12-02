# PoloqP Trading AI — silnik wielu strategii i trwała pamięć

## Strategie jako źródła sygnału

W zakładkach **Auto Paper (Spot)**, **Auto Futures Paper** oraz **Automat Bybit** (Demo/Live, Spot/Futures) otwórz **Ustawienia automatu → Strategie silnika**. Po zatrzymaniu wybranego automatu zaznacz jedną lub więcej reguł i kliknij **Zapisz wybrane strategie**.

Dostępne niezależne strategie wejścia:
- **Model regresyjny** — dotychczasowa prognoza ridge i historyczna walidacja.
- **Trend SMA 16/48** — momentum zgodne z kierunkiem średnich z 16 i 48 zamkniętych świec 15-minutowych.
- **Wybicie 20 świec** — wybicie na zamkniętej świecy powyżej ostatnich 20 szczytów (Long) lub poniżej 20 minimów (Short).

Wybranie kilku strategii oznacza **OR**: wystarczy, że jedna z nich da sygnał spełniający swoje warunki. Silnik porównuje dostępne wyniki netto po założonych kosztach i bierze najwyżej oceniony. Regresja jest obliczana tylko wtedy, gdy jest wybrana. **Trend i Wybicie nie wymagają pozytywnego sygnału regresji.**

Filtry **Dni robocze UTC**, **Weekend UTC** i **13:00–19:00 UTC** jedynie ograniczają moment nowych wejść. Same nie tworzą pozycji. Wybrane dni robocze + weekend oznaczają dowolny dzień. Filtr godzin działa niezależnie od filtrów dni. Co najmniej jedna strategia generująca sygnały jest obowiązkowa.

## Ocena strategii i ryzyko

Dla Trend i Wybicie symulator liczy wyniki tylko ze świec zamkniętych przed bieżącym sygnałem i rozdziela historyczne wejścia o co najmniej cztery świece. Test przyjmuje gorszą kolejność wykonania stop-loss/take-profit na niejednoznacznych świecach. Warunki dopuszczenia: minimum 5 historycznych wejść, dodatni średni wynik po oszacowanych kosztach, większość dodatnich wyników i dodatnie oszacowanie netto bieżącej pozycji. Zbyt mało próbek, przerwy w świecach i brak danych powodują brak sygnału.

**To nie jest test out-of-sample, prognoza ani gwarancja zysku.** Reguły godzinowe i wyniki poszczególnych strategii trzeba sprawdzić w długim badaniu walk-forward, na giełdowym Demo i przy rzeczywistych spreadach. Jeden odczyt 400 świec 15-minutowych obejmuje około 100 godzin, nie potwierdza przewagi określonej godziny tygodnia.

Niezależnie od strategii obowiązują: limity ekspozycji i strat, płynność, spread, koszty, ocena komunikatów giełdowych i bezpieczeństwo zleceń. Filtry blokują tylko nowe wejścia, nie wyjścia ochronne. **Zapis strategii nie uruchamia automatu ani żadnego zlecenia Live**.

## Trwałe wyniki Paper

Silnik zapisuje wybory dla sześciu oddzielnych kombinacji środowisko/rynek do odrębnej bazy SQLite w katalogu danych użytkownika Electron, w podfolderze trading-state/strategy-memory/state.sqlite. Na Windows katalog Electron jest pod %APPDATA% i zależy od nazwy aplikacji. Baza nie zawiera kluczy API ani sekretów.

Baza przechowuje maksymalnie 1200 ostatnich rozliczonych transakcji Paper, z czasem otwarcia/zamknięcia, parą, przypisanym zestawem strategii, wynikiem netto, prowizją i fundingiem. Rezultat pojedynczej transakcji jest **netto i zawiera prowizje**. Nie odejmuj wyświetlanych kosztów ponownie. Transakcje sprzed instalacji tego modułu nie są bez podstawy przypisywane do aktualnej strategii, również po restarcie.

W ustawieniach przyciskiem **Analizuj zapisane wyniki** można odświeżyć wyniki danego rynku Paper: podział na użyte zestawy, liczbę zamknięć, zwycięstwa, P&L i prowizje oraz pory wejść w UTC. Po co najmniej 30 zamknięciach jednego zestawu, dodatnim wyniku i >52% zyskownych zamknięć silnik może pokazać **wstępną** propozycję zestawu. Przycisk **Wczytaj sugerowany zestaw z pamięci (Paper)** tylko wstawia wybór; wymagany jest ręczny zapis i dalszy test poza próbą. Nigdy nie uruchamia Live.

Wyniki Live/Demo nie są kopiowane do uczenia; odczyty salda oraz opłat z Bybit pozostają w oddzielnym panelu. Nowy moduł zapisuje **wyniki obserwacyjne i wybory strategii**, a nie surowe prywatne transakcje giełdowe ani eksportowalne wagi regresji. Regresja nadal dopasowuje współczynniki na aktualnych świecach; zapis wytrenowanych wag będzie osobnym, wersjonowanym zadaniem wymagającym kontroli przydatności i ważności danych.

## Spójny interfejs

Wszystkie strony handlowe korzystają z tych samych kart wyników i zasad prezentacji: **zielony** dla dodatnich zysków netto, **czerwony** dla strat netto, prowizji/obsunięcia, neutralny dla zera, kreska dla brakujących wycen. W Paper Spot i Futures pokazany jest również wynik otwartych pozycji; rozliczony wynik i szacowana wycena nie są mylone.

**Bezpieczeństwo Live:** lokalny program nie jest zabezpieczeniem giełdowym. Uśpienie Windows, utrata sieci lub zamknięcie aplikacji mogą przerwać lokalną ochronę. Przed prawdziwym handlem konieczne są niezależne giełdowe zlecenia ochronne i testy Demo.
