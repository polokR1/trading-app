# PoloqP Trading AI na Windows

## Instalacja i uruchomienie

Na Windows 10/11 x64 uruchom `PoloqP-Trading-AI-Setup-x64-0.15.0.exe`. Instalator zapisuje program dla bieżącego użytkownika, domyślnie w `%LOCALAPPDATA%\Programs\poloqp-trading-ai`, i tworzy skróty na pulpicie oraz w menu Start. Pakiet ma własne środowisko Electron i nie wymaga osobnej instalacji Node.js. Instalator ma status `NotSigned`.

Możesz też otworzyć `PoloqP Trading AI.exe` w gotowym folderze `win-unpacked`. Jeżeli przenosisz tę wersję, skopiuj cały folder wraz z plikami zasobów. Obie wersje korzystają ze wspólnego katalogu danych aplikacji opisanego niżej.

Odinstalowanie w ustawieniach Windows usuwa pliki programu i skróty oraz zostawia dane symulacji. Przed instalacją kolejnej wersji lub jej usunięciem zakończ aplikację z menu ikony w zasobniku.

## Uruchomienie ze źródeł i budowa instalatora

Do budowy potrzebujesz Node.js co najmniej 22.13 (sprawdzono 22.20.0), npm i dostępu do Internetu przy pierwszym pobraniu narzędzi. Uruchom w folderze tego repozytorium:

```powershell
npm ci
npm run build:windows
```

Instalator i gotowy folder programu znajdziesz w `dist`. Aby uruchomić aplikację bezpośrednio ze źródeł, użyj `npm start` po `npm ci`.

## Automat Bybit

**Ważne:** naciśnięcie Zatrzymaj podczas otwartej pozycji wyłącza nowe wejścia, lecz działający silnik nadal monitoruje stop-loss i zamknięcie aż do rozliczenia pozycji. Nie zamykaj całego programu ani nie usypiaj Windows, jeżeli polegasz na tej lokalnej ochronie. Po restarcie ochrona wymaga ponownego potwierdzonego uruchomienia lub ręcznego zamknięcia pozycji. Nie jest to zlecenie ochronne pozostawione na serwerze Bybit.

Otwórz **Automat Bybit**, w **Bybit Demo** wybierz Spot lub Futures USDT, zapisz limity i dodaj klucz handlowy Demo. Po odświeżeniu połączenia sprawdź stan konta oraz przebieg skanu i wykonania. Live korzysta z własnego klucza, własnych limitów oraz potwierdzenia startu dla wybranego rynku. [Uruchomienie, limity i odtwarzanie zleceń](BYBIT-AUTOMATION.md)

### Czas połączenia z Bybit

Przed podpisaniem odczytu lub zlecenia aplikacja pobiera czas Bybit. Pomiar odbywa się bez klucza, osobno dla Demo i Live. Aplikacja uwzględnia opóźnienie połączenia i może używać pomiaru przez maksymalnie minutę. Wykryty skok zegara lub odpowiedź Bybit z kodem `10002` unieważnia zapisany pomiar. Korekta dotyczy podpisu żądań i oceny aktualności odczytu konta.

Po kodzie `10002` aplikacja ponawia odczyt raz po nowym pomiarze. Żądania złożenia i anulowania zlecenia są wysyłane najwyżej raz. Gdy po wysłaniu wynik jest niepewny, aplikacja sprawdza istniejące zlecenie według jego identyfikatora.

Jeśli pojawi się komunikat o synchronizacji czasu, sprawdź połączenie z giełdą. Przy różnicy powyżej 10 sekund zsynchronizuj zegar przez **Ustawienia Windows → Czas i język → Data i godzina → Synchronizuj teraz**. Systemowy zegar nadal służy do pozostałych pomiarów aplikacji. [Reguła czasu i podpisu Bybit](https://bybit-exchange.github.io/docs/v5/guide)

## Paper z aktualnymi notowaniami

1. Otwórz **Paper · notowania Bybit** i wybierz Spot lub Futures USDT. Para w obu przypadkach to BTCUSDT. Futures oznacza tu symulację kontraktu bezterminowego w USDT.
2. Wybierz **Pobierz notowanie**. Po zweryfikowaniu odpowiedzi zobaczysz ostatni kurs, bid, ask i godzinę odpowiedzi Bybit. Do publicznych cen wystarczy połączenie z internetem.
3. Otwórz i zamknij próbną pozycję. Symulacja wykorzystuje ask do kupna i bid do sprzedaży. Otwarta pozycja jest wyceniana po cenie, po której można ją zamknąć w uproszczonym modelu. Kurs ostatniej transakcji służy do wykresu i sygnałów strategii.
4. Użyj **Uruchom odświeżanie**, by pobierać kolejne notowania mniej więcej co pięć sekund. Gdy włączysz też automatyczne wejścia w ustawieniach tego rynku, zapisane reguły Trend lub Wybicie mogą otwierać lokalne transakcje.

Starsze notowanie pozostaje widoczne z oznaczeniem. Do wykonania lokalnego zlecenia silnik wymaga świeżej odpowiedzi z bieżącej sesji. Po błędzie odczytu, restarcie lub wygaśnięciu notowania wstrzymuje nowe i ręcznie zamykane zlecenia w tym trybie. Stop Loss i Take Profit sprawdza ponownie po nadejściu nowej ceny. Po dłuższej przerwie strategie zbierają nową serię próbek. Skrót **Paper** nadal udostępnia niezależną symulację syntetyczną działającą offline.

Oba tryby mają oddzielne konta Spot i Futures po 10 000 wirtualnych USDT oraz własne limity i historię. W trybie z notowaniami prowizje nadal są przykładowe. Egzekucja zakłada wypełnienie po wyświetlanym bid lub ask. Model pomija głębokość arkusza, poślizg, rzeczywiste opłaty finansowania (funding) i likwidację. [Publiczne notowania Bybit V5](https://bybit-exchange.github.io/docs/v5/market/tickers)

## Auto Paper

Otwórz **Auto Paper**, wybierz poziom ryzyka i kliknij **Uruchom automat**. Skaner i lokalny model na bieżąco przetwarzają publiczne dane Spot USDT z Bybit. Przycisk **Zatrzymaj** wstrzymuje też symulowane wyjścia z pozycji. Do odczytów nie potrzeba klucza. [Strategia, prowizje, limity i zachowanie po wstrzymaniu](AUTO-PAPER.md)

Opcjonalny cel znajdziesz w **Auto Paper → Ustawienia automatu**. Po wstrzymaniu automatu zaznacz opcję, wpisz procent i wybierz działanie po osiągnięciu. Ustawienie 10% oznacza cel netto względem kapitału na początku okresu. Panel Auto Paper pokazuje postęp, kwotę celu i koniec okresu. Domyślnie cel jest wyłączony. [Szczegółowe zasady 24 godzin](DAILY-GOAL.md)

W starszych trybach **Paper** i **Paper · notowania Bybit** samo uruchomienie rynku odświeża ceny. Do samoczynnych zleceń trzeba osobno zaznaczyć automatyczne wejścia w ustawieniach strategii i zapisać ustawienia. Stan jest pokazany przy każdym rynku. **Auto Paper** skanuje Spot, a **Auto Futures Paper** skanuje kontrakty i symuluje long oraz short na osobnym rachunku z dźwignią Paper 1–10×. [Obsługa Auto Futures Paper](AUTO-FUTURES-PAPER.md)

Pliki do sprawdzenia sesji otworzysz przez **Co robi aplikacja → Otwórz dziennik**. [Format dziennika i interpretacja wpisów](DIAGNOSTICS.md)

## Odczyt rachunku Bybit Demo

Możesz teraz skonfigurować połączenie przez **Ustawienia → Połączenie z Bybit → Dodaj lub zmień API**. Wybierz osobno Demo lub Live i wpisz klucz oraz sekret w natywnym oknie Windows. Po zapisaniu użyj **Sprawdź połączenie**. W oknie ustawień pojawi się wynik rzeczywistego odczytu. Przycisk **Usuń zapisane API** wymaga potwierdzenia w oknie Windows. Opisana poniżej ręczna konfiguracja systemowa pozostaje obsługiwana.

Odczyt wymaga klucza HMAC na osobnym rachunku **Bybit Global Demo Trading**. Podgląd obsługuje klucze tylko do odczytu oraz klucze z uprawnieniami handlowymi. Korzystaj z tej funkcji, jeśli Bybit udostępnia ją Twojemu rachunkowi. Każde środowisko używa własnego klucza i stałego hosta. [Dokumentacja Bybit Demo](https://bybit-exchange.github.io/docs/v5/demo)

1. W Windows otwórz **Menedżer poświadczeń → Poświadczenia systemu Windows → Dodaj poświadczenie ogólne**.
2. W polu adresu wpisz `PoloqP/BybitDemo/ReadOnly`. W polu nazwy użytkownika wpisz klucz API Demo, a w polu hasła jego sekret. Wpis pozostaje w systemowym magazynie Windows.
3. W aplikacji wybierz **Bybit Demo → Odczytaj rachunek demo**. Silnik sprawdzi typ klucza, odczyta portfel Unified oraz aktywne pozycje kontraktu BTCUSDT. Wynik ma godzinę ostatniego odczytu i jest widoczny do zakończenia aplikacji.

Odczyt działa wyłącznie po naciśnięciu przycisku. Zakładka **Live** działa w trybie odczytu. W zakładce **Bybit Demo** można osobno podłączyć klucz do ręcznego składania zleceń Spot na środkach demonstracyjnych. [Obsługa zleceń Demo](BYBIT-DEMO-ORDERS.md)

Gdy pojawi się komunikat **Klucz nie pasuje do Bybit Demo**, sprawdź, czy klucz powstał po przełączeniu konta Bybit na **Demo Trading**. Klucz rachunku Live jest przeznaczony do innego środowiska. Dla zleceń Demo utwórz klucz HMAC z uprawnieniem **Spot Trade**, zapisz go przez **Bybit Demo → Dodaj API do zleceń Demo** i kliknij **Odśwież zlecenia**. Formularz odblokuje się dopiero po potwierdzeniu połączenia. Test odświeżenia nie wysyła zleceń. Nasz lokalny automat **Auto Paper** wymaga tylko publicznych notowań i działa bez klucza Demo.

Zmiana zakładki nie przełącza działającego procesu Paper na rachunek giełdowy. Zapisuj ustawienia wybranego rynku jawnie. Zmiana parametrów dotyczy kolejnych wejść; nie powiększa otwartej pozycji ani nie przesuwa jej SL/TP.

## Ustawienia, wykres i pomoc

Przycisk **Ustawienia** pozwala zapisać język i połączenia do podglądu Bybit. Filtry skanowania oraz czas nowych pozycji są w zakładkach automatów. Wstrzymaj wybrany automat, aby zapisać jego ustawienia. Każda otwarta pozycja zachowuje termin zapisany przy wejściu. Model ocenia sygnały w horyzoncie 60 minut.

Propozycje dla danego modelu uwzględniają zapisane skany i ograniczenia liczby odczytów. Program korzysta z ostatnich fragmentów dziennika z okresu do 12 godzin. Gdy brakuje pomiarów, podaje wartości referencyjne. Przy powtarzającym się limicie można zmniejszyć liczbę par analizowanych w jednym skanie. Obok propozycji widać powody zmian. Wstawienie do formularza pozwala sprawdzić wartości przed samodzielnym zapisem. Ocena rentowności ustawień wymaga osobnych prób na porównywalnych danych. [Limity Bybit](https://bybit-exchange.github.io/docs/v5/rate-limit)

Wykres Auto Paper przedstawia ostatnie 96 zamkniętych świec 15-minutowych wybranej pary. Aktualizuje się co około minutę, gdy zakładka jest widoczna. Najedź myszą na wykres, aby odczytać czas i cenę zamknięcia. Przycisk odświeżenia umożliwia ponowienie błędnego odczytu.

**Live** pokazuje prawdziwe saldo Unified i pozycje liniowe USDT z Bybit Global. Podgląd przyjmuje oba typy kluczy i wykonuje żądania GET. Ten adapter wymaga usługi Global Unified. Połączenia do innych regionalnych usług wymagają osobnej integracji. Odczyt rachunku ma godzinę ostatniej odpowiedzi i po 30 sekundach jest oznaczany jako wymagający odświeżenia.

Przycisk **Pomoc** opisuje konfigurację kont, uruchamianie i zatrzymywanie, pracę w zasobniku oraz rozwiązania typowych błędów. Historia komunikatów pokazuje działania w bieżącej sesji, bez przechowywania kluczy lub sekretów.

## Sterowanie pracą automatu
Po uruchomieniu aplikacji odświeżanie i symulowane transakcje automatyczne są wstrzymane, nawet jeśli zapisano preferencję automatycznych zleceń. Zapisz ustawienia i uruchom wybrany rynek. Każdy krok to jedna obserwacja ceny. Czas wyłączenia i uśpienia komputera nie jest uzupełniany zaległymi krokami.

Awaryjne zatrzymanie w zakładkach Paper zatrzymuje wszystkie trzy symulacje i blokuje nowe wejścia. Blokady przetrwają restart. W Paper i Paper z notowaniami można następnie ręcznie zamknąć pozycję albo wykonać krok obsługujący SL/TP. Tryb z notowaniami wymaga świeżej ceny. Ręczne odblokowanie dotyczy wybranego rachunku. W Auto Paper osobny przycisk **Wznów po zatrzymaniu** ponownie włącza pracę automatu.

Zamknięcie okna pozostawia program w zasobniku Windows. Działające timery Paper kontynuują pracę. Menu ikony umożliwia ponowne otwarcie okna oraz zakończenie programu. Zakończenie zatrzymuje silnik. To proces aplikacji użytkownika, nie usługa Windows: nie działa po wylogowaniu, wyłączeniu ani w czasie uśpienia. Autostart nie jest instalowany.

## Dane i odzyskiwanie
Domyślnie dane są pod `%APPDATA%\PoloqP Trading AI\trading-state`. Aktualizacja zachowuje dotychczasowe dane Paper i tworzy osobną bazę dla Auto Paper. Istniejący folder może wyświetlać wcześniejszą pisownię nazwy w Eksploratorze Windows.

```text
trading-state/
  paper/state.sqlite
  paper-market/state.sqlite
  paper-auto/state.sqlite
  paper-futures/state.sqlite
  app-settings/state.sqlite
  demo-orders/state.sqlite
  bybit-demo/state.sqlite
  live/state.sqlite
  logs/diagnostics-YYYY-MM-DD-NNNNNN.jsonl
```

Zapis obejmuje konfiguracje, całe konta Paper, otwarte pozycje, historię, ceny, prowizje, szczyt equity i blokady. Każda zaakceptowana mutacja ma wspólną transakcję SQLite ze zdarzeniem audytu i numerem rewizji. Sam dziennik audytu przechowuje typ operacji i czas UTC, bez treści żądania.

Przed kopiowaniem danych zakończ program z zasobnika. Zachowuj kopię całego katalogu `trading-state`, także ewentualnych plików dziennika SQLite. Nie przenoś bazy między katalogami środowisk. Nie kopiuj bazy zapisanej przez nowszą wersję do starszej aplikacji.

Błąd zapisu, konflikt rewizji lub awaria procesu zatrzymują działanie. Uszkodzone dane/nowszy schemat nie są automatycznie zastępowane nowym kontem. Zakończ aplikację, zachowaj kopię danych, sprawdź dostępne miejsce i uprawnienia katalogu. Ponownie uruchom dopiero po usunięciu przyczyny; nie kasuj bazy, by ukryć błąd. Jeśli polecenie nie uzyskało odpowiedzi, najpierw odczytaj stan po restarcie, zamiast powtarzać je w ciemno.

Snapshot ma limit 8 MiB. To fundament do lokalnych testów; przed długotrwałymi sesjami należy dodać osobny ledger, rotację/archiwizację audytu i mechanizm kopii zapasowych. Przy przekroczeniu limitu zapis i automat zostają zatrzymane.

## Sprawdzenia
```powershell
npm run check
npm test
npm run smoke:desktop
npm run smoke:market
npm run smoke:auto
npm run smoke:product
npm audit --audit-level=high
```

Node 22 oznacza `node:sqlite` jako eksperymentalne i może wypisać ostrzeżenie. Testy uruchomieniowe wymagają środowiska graficznego i używają tymczasowych baz. `smoke:market` sprawdza publiczne notowania i symulowane transakcje Spot i Futures. `smoke:auto` sprawdza skanowanie par, świece, komunikaty oraz uruchomienie i zatrzymanie Auto Paper.

Prototyp przeglądarkowy nadal działa przez otwarcie głównego `index.html`; jego sesja pozostaje ulotna i niezależna od baz wersji Windows.
