# Architektura Windows i granice bezpieczeństwa

```mermaid
flowchart LR
  UI[Panel Windows] -->|jawne środowisko i rynek| P[Preload: ograniczone metody]
  P --> M[Main: kontrola nadawcy IPC]
  M --> W[Osobny proces silnika]
  W --> R[Istniejący engine.js: strategie, ryzyko, PnL]
  W --> X[Auto Paper: skaner, model i portfel]
  W --> S[SQLite: transakcja snapshot + audyt]
  S --> A[paper/state.sqlite]
  S --> Q[paper-market/state.sqlite]
  S --> F[paper-auto/state.sqlite]
  S --> B[bybit-demo/state.sqlite]
  S --> C[live/state.sqlite]
  S --> G[exchange-demo i exchange-live Spot oraz Futures]
  W -->|Publiczne GET| T[Bybit: katalog, notowania, świece i komunikaty]
  W -->|Tylko odczyt po kliknięciu| D[Bybit Global Demo i Live Unified]
  W -->|Potwierdzone zlecenia i odczyt stanu| E[Bybit Demo Spot]
  W -->|Limit IOC i uzgadnianie wykonań| H[Automat Bybit Global Demo i Live]
  W --> U[app-settings: język i poprzednie ustawienia]
  S --> N[model-settings/state.sqlite: ustawienia automatów]
```

## Odpowiedzialności
`desktop/` zawiera okno, most preload, walidację nadawcy, klienta procesu i worker. Renderer nie ma Node, dostępu do plików, SQL, kluczy ani klienta giełdowego. Nie wylicza stanu rachunków. CSP i filtr zasobów blokują żądania sieciowe; nawigacja, popupy i uprawnienia są odrzucane. Most ma nazwane metody z konkretnymi argumentami, bez dowolnego kanału IPC, ścieżki lub URL od renderera.

`backend/service.js` zarządza stanem i timerami, kieruje polecenia do właściwego trybu i zatwierdza operacje. `backend/validation.js` odrzuca nieznane pola, niewłaściwe typy, nieskończone liczby i nieznane środowiska lub rynki. `backend/store.js` jako jedyny zapisuje SQLite. `engine.js` jest wspólny dla prototypu przeglądarkowego i wersji Windows. Przekazanie notowania włącza wycenę bid/ask w Paper.

Zamknięcie okna pozostawia main, ikonę zasobnika i proces silnika. Awaria procesu nie powoduje automatycznego restartu lub ponowienia żądań; stan błędu blokuje sterowanie. Restart aplikacji odtwarza dane przy zatrzymanych timerach. Broker koreluje odpowiedzi; timeout nie wysyła drugi raz tej samej operacji.

## Granice środowisk
Identyfikatory `paper`, `paper-market`, `paper-auto`, `bybit-demo`, `live` są zamkniętym zbiorem. Pola poleceń zależą od środowiska i, gdzie potrzebne, rynku `spot` lub `futures`. Auto Paper ma cztery osobne metody. Każda w głównym procesie otrzymuje na stałe `paper-auto`. Osobne bazy zapisują konfiguracje każdego trybu. Stan symulatora pozostaje oddzielony od widoku odczytu rachunku Demo.

`backend/bybit.js` dopuszcza stałe ścieżki do publicznego odczytu, prywatnego odczytu i operacji zleceń. Publiczne notowania z `api.bybit.com` są pobierane bez poświadczeń. Podgląd `api-demo.bybit.com` sprawdza przez `query-api`, że klucz ma poprawny typ uprawnień `readOnly=0` lub `readOnly=1`, następnie odczytuje portfel Unified i aktywne pozycje liniowe BTCUSDT. Klucz pochodzi z Menedżera poświadczeń Windows i trafia do oddzielnego procesu silnika przez prywatny potok. Odpowiedź rachunku po walidacji jest trzymana w pamięci. [Bybit Demo](https://bybit-exchange.github.io/docs/v5/demo) · [Uprawnienia klucza](https://bybit-exchange.github.io/docs/v5/user/apikey-info)

Silnik uruchamia maksymalnie jedno żądanie notowania na rynek. Wynik może zmienić bazę dopiero na kroku serwisu, po sprawdzeniu instrumentu, cen i czasu odpowiedzi. Każda zaakceptowana próbka musi być nowsza od poprzedniej i mieć mniej niż 15 sekund. Czas ważności jest dodatkowo mierzony niezależnym zegarem monotonicznym, więc cofnięcie zegara Windows nie przywraca ważności ceny. Spóźniony wynik anulowanego żądania jest odrzucany. Adresy, przekierowania i ścieżki są poza kontrolą panelu. Zapisane wcześniej ceny można zobaczyć po restarcie, a pierwsze wykonanie lokalne wymaga nowego notowania.

`backend/demo-orders.js` obsługuje ręczne zlecenia Spot BTCUSDT Demo pod stałym adresem `api-demo.bybit.com`. Utrwala zamiar wysłania zlecenia i `orderLinkId` przed POST. Odpowiedź z przyjęcia zlecenia nie zmienia wykonanej ilości. Stan potwierdza odczyt zleceń bieżących i historii. Utrata odpowiedzi lub restart podczas wysyłania zachowuje ten sam identyfikator do uzgodnienia. Anulowanie podlega takiemu samemu sprawdzeniu. Szczegóły i identyfikator rachunku Demo są zapisane w osobnej bazie. [Przyjęcie zlecenia Bybit](https://bybit-exchange.github.io/docs/v5/order/create-order) · [Przyjęcie anulowania](https://bybit-exchange.github.io/docs/v5/order/cancel-order)

## Zapis i spójność

Panel zleceń Demo rozdziela obecność wpisu poświadczeń (`configured`) od weryfikacji rachunku i uprawnienia Spot Trade (`verified`). Flaga weryfikacji jest ulotna, resetuje się po zmianie klucza oraz restarcie, a po błędzie autoryzacji blokuje akcje formularza. Odczyt **Odśwież zlecenia** pozostaje dostępny do sprawdzenia i odzyskania połączenia. Każda operacja adaptera nadal przechodzi odrębną kontrolę tożsamości i UID. Odpowiedź `10003` ma osobny kod i stały komunikat dla Demo oraz Live; program nie przełącza hosta automatycznie.

`backend/app-operations.js` obsługuje odczyt wykresu i prywatnego rachunku oraz konfigurację połączeń. Ustawienia aplikacji udostępniają wybór języka. Klucze są wprowadzane w odrębnym oknie Windows przez dołączony moduł `manage-credential.ps1`. Panel otrzymuje jedynie informację o obecności klucza i wyniku operacji. Demo i Live używają różnych stałych nazw w Menedżerze poświadczeń. Anulowanie zachowuje wcześniejszy wpis.

`backend/model-settings.js` zapisuje ustawienia lokalne w `model-settings/state.sqlite` według środowiska i rynku. Profil przed pierwszym zapisem odczytuje wartości początkowe z `app-settings/state.sqlite`. Po zapisie automat używa własnych filtrów. Paper Spot zapisuje tam również cel dobowy, a oba automaty Paper zapisują maksymalny czas nowej pozycji. Limity zleceń i zabezpieczenia giełdowe są częścią istniejącego zapisu właściwego rachunku. `backend/automation-advice.js` odczytuje ograniczony wycinek logu dla wybranego automatu i zwraca propozycję filtrów do sprawdzenia w formularzu. Zapis ustawień jest osobną operacją.

Odczyt Live używa stałego hosta `api.bybit.com`, przyjmuje oba typy uprawnień `readOnly=0` i `readOnly=1` i pobiera konto Unified oraz pozycje liniowe USDT z ograniczoną paginacją. Niezależnie od typu klucza ten adapter wykonuje wyłącznie GET. Nie przełącza hosta automatycznie. Klucze innych regionalnych usług wymagają osobnej integracji. Rachunek i wykres są odczytywane asynchronicznie bez blokowania timera silnika.

Schemat SQLite v1: `metadata` z tożsamością środowiska, `snapshots` z pełnym stanem i rewizją, `audit_events` z jednym zdarzeniem per rewizja. Przy otwarciu: wersja, struktura tabel, tożsamość, `quick_check`, JSON i schemat domenowy muszą przejść kontrolę. Nie migrujemy nieznanych wersji ani nie resetujemy po błędzie.

Mutacja działa na klonie stanu. `BEGIN IMMEDIATE` i kontrola oczekiwanej rewizji serializują zapis. Snapshot i zdarzenie audytu są zatwierdzane razem przy `synchronous=FULL`; dopiero po COMMIT nowy stan trafia do pamięci i odpowiedzi. Przy błędzie zachowujemy ostatni potwierdzony stan, zatrzymujemy automat i wymagamy sprawdzenia przed restartem. Pliki są lokalne, bez szyfrowania i nie chronią przed złośliwym procesem działającym z prawami tego samego użytkownika.

## Auto Paper

`backend/auto-paper.js` zarządza anulowalnym pobieraniem notowań i analizą. `auto-scan.js` ustala listę kandydatów i sprawdza ich koszty oraz komunikaty na podstawie publicznych odczytów GET. `auto-model.js` analizuje świece lokalnie. `auto-portfolio.js` rozlicza wirtualny portfel i odrzuca niespójny zapis. Model i ceny nie są zapisywane w bazie Auto Paper. Baza zachowuje historię ostatnich 250 zamknięć, łączne wyniki, otwarte pozycje, profil i próg ostatniej sesji ryzyka. Zlecenia wirtualne są zatwierdzane wyłącznie w kroku silnika. Zatrzymanie anuluje spóźnione odczyty. [Reguły i limity Auto Paper](AUTO-PAPER.md)

## Zakres rachunkowości i dalsze etapy

`paper-futures` ma oddzielny rachunek i cztery metody silnika z trwale przypisanym środowiskiem. `futures-scan.js` pobiera publiczne ceny, specyfikacje i świece USDT perpetual. `futures-model.js` współdzieli dopasowanie regresji z Auto Paper, a osobno waliduje long i short. Portfel utrwala depozyt, prowizję, wynik i czasy rozliczania fundingu. Przy niepotwierdzonym zdarzeniu wycena może pozostać niepełna, a ochronne wyjścia pozostają aktywne przy dostępnej cenie. [Zasady i ograniczenia symulacji](AUTO-FUTURES-PAPER.md)

Proces silnika zapisuje dziennik JSONL o ograniczonym schemacie. Przycisk w panelu otwiera wyłącznie dedykowany katalog logów aplikacji. Schemat odrzuca pola poświadczeń, surowe wyjątki oraz odpowiedzi rachunku. [Dziennik aplikacji](DIAGNOSTICS.md)

Wersja 0.8.0 dodaje do `app-settings` pola `dailyProfitTargetPct` i `dailyGoalAction`, a do rachunku Auto Paper sześciopolowy dziennik okresu `dailyGoal`. Migracje przyjmują wyłącznie dokładnie zweryfikowane starsze struktury i zapisują zmianę transakcyjnie. Dziennik utrwala początek i koniec 24 godzin, początkową wycenę oraz moment osiągnięcia celu. Wskaźniki są wyliczane ze świeżej wyceny likwidacyjnej, poza zapisanym dziennikiem. Tryb `pause` nadal pobiera ceny do następnego okresu, ale nie skanuje nowych wejść w czasie przerwy. Niepełna wycena blokuje cel i nowe zakupy; zwykłe wyjścia ochronne dla znanych świeżych cen pozostają aktywne.
Paper i Paper z notowaniami przyjmują przykładowe prowizje i jedną pozycję na rynek. Symulacje z publicznymi cenami obliczają wykonanie na najlepszej cenie zakupu lub sprzedaży i sprawdzają SL/TP po stronie potrzebnej do zamknięcia. Pomijają poślizg, głębokość, funding i likwidację. Kwoty używają liczb JS.

## Automat giełdowy Spot i Futures

`backend/exchange-trading.js` zarządza czterema niezależnymi bazami ryzyka i wykonań. `exchange-scan.js` uruchamia te same skanery i ranking co Paper na świeżych danych publicznych. `exchange-order-policy.js` wyznacza ilość i cenę przez arytmetykę stałoprzecinkową oraz limity ryzyka. `exchange-state.js` uzgadnia potwierdzone wykonania, prowizje, początkowy koszt pozycji, dzienny wynik i funding. Dzienny zapis jest przypisany do UID rachunku. Pozycję Futures wiąże z wykonaniami numer sekwencji Bybit.

Jedno aktywne zlecenie na rynek i środowisko trafia do SQLite przed wysyłką. Odczyt aktywnych zleceń, historii i wykonań może zmienić utrwaloną pozycję. Automat ponawia odczyt niejednoznacznej operacji tym samym identyfikatorem. Wysyłka używa stałego adresu dla zapisanego profilu i autoryzacji handlu na danym rynku. Tryby Demo i Live są wstrzymane po starcie procesu. [Limity i obsługa w Windows](BYBIT-AUTOMATION.md)

Zastosowane zalecenia: [Electron security](https://www.electronjs.org/docs/latest/tutorial/security/), [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process), [Node SQLite](https://nodejs.org/api/sqlite.html). Konkretne ustawienia są sprawdzane również w testach tego projektu.
