# Architektura Windows i granice bezpieczeństwa

```mermaid
flowchart LR
  UI[Panel Windows] -->|jawne środowisko i rynek| P[Preload: ograniczone metody]
  P --> M[Main: kontrola nadawcy IPC]
  M --> W[Osobny proces silnika]
  W --> R[Istniejący engine.js: strategie, ryzyko, PnL]
  W --> S[SQLite: transakcja snapshot + audyt]
  S --> A[paper/state.sqlite]
  S --> B[bybit-demo/state.sqlite]
  S --> C[live/state.sqlite]
```

## Odpowiedzialności
`desktop/` zawiera okno, most preload, walidację nadawcy, klienta procesu i worker. Renderer nie ma Node, dostępu do plików, SQL, kluczy ani klienta giełdowego. Nie wylicza stanu rachunków. CSP i filtr zasobów blokują żądania sieciowe; nawigacja, popupy i uprawnienia są odrzucane. Most ma nazwane metody z konkretnymi argumentami, bez dowolnego kanału IPC, ścieżki lub URL od renderera.

`backend/service.js` posiada stan, flagi timerów, routing środowisk, strategie i zatwierdzanie operacji. `backend/validation.js` waliduje polecenia i zapisany stan, odrzucając nieznane pola, niewłaściwe typy, nieskończone liczby i nieznane środowiska/rynki. `backend/store.js` jako jedyny zapisuje SQLite. `engine.js` jest niezmienionym wspólnym modułem istniejącego prototypu i wersji Windows.

Zamknięcie okna pozostawia main, ikonę zasobnika i proces silnika. Awaria procesu nie powoduje automatycznego restartu lub ponowienia żądań; stan błędu blokuje sterowanie. Restart aplikacji odtwarza dane przy zatrzymanych timerach. Broker koreluje odpowiedzi; timeout nie wysyła drugi raz tej samej operacji.

## Granice środowisk
Identyfikatory `paper`, `bybit-demo`, `live` są zamkniętym zbiorem. Polecenie zawsze wskazuje środowisko oraz, gdzie potrzebne, rynek `spot`/`futures`. Nie ma globalnego „aktywnego konta” używanego do routingu zleceń. Konfiguracje mają wspólny schemat, lecz są oddzielnymi danymi. Giełdowe rachunki mają wartość `null`, a nie saldo symulatora.

`backend/adapters.js` definiuje wyłącznie capabilities i wewnętrzne metadane docelowych endpointów. Brak klienta HTTP/WebSocket, podpisywania zleceń, przełącznika Live i fallbacku Demo → Live. Sama obecność URL nie oznacza integracji. [Oficjalna dokumentacja Bybit Demo](https://bybit-exchange.github.io/docs/v5/demo) opisuje odrębne konto i REST `api-demo.bybit.com` oraz ograniczony zestaw funkcji. Nie utożsamiamy Demo z Testnet. Dostępność usług i region konta trzeba osobno zweryfikować przed późniejszą integracją.

## Zapis i spójność
Schemat SQLite v1: `metadata` z tożsamością środowiska, `snapshots` z pełnym stanem i rewizją, `audit_events` z jednym zdarzeniem per rewizja. Przy otwarciu: wersja, struktura tabel, tożsamość, `quick_check`, JSON i schemat domenowy muszą przejść kontrolę. Nie migrujemy nieznanych wersji ani nie resetujemy po błędzie.

Mutacja działa na klonie stanu. `BEGIN IMMEDIATE` i kontrola oczekiwanej rewizji serializują zapis. Snapshot i zdarzenie audytu są zatwierdzane razem przy `synchronous=FULL`; dopiero po COMMIT nowy stan trafia do pamięci i odpowiedzi. Przy błędzie zachowujemy ostatni potwierdzony stan, zatrzymujemy automat i wymagamy sprawdzenia przed restartem. Pliki są lokalne, bez szyfrowania i nie chronią przed złośliwym procesem działającym z prawami tego samego użytkownika.

## Zakres rachunkowości i dalsze etapy
Używany jest dotychczasowy model Paper: syntetyczne ceny, przykładowe prowizje, jedna pozycja na rynek, brak funding/likwidacji/spreadu/poślizgu. Limit straty dotyczy zachowanego rachunku symulatora od początkowych 10 000 USDT, nie resetuje się o północy i nie jest limitem dziennym. Kwoty używają liczb JS i dotychczasowego zaokrąglania — nie jest to docelowy ledger giełdowy.

Do kolejnego etapu pozostają: bezpieczny magazyn sekretów w procesie backendu, jawne podłączenie wyłącznie Bybit Demo, synchronizacja sald/wykonań i niepewnych zleceń, trwałe identyfikatory idempotencji dla API giełdy, dziesiętna rachunkowość wykonanych transakcji, migracje i kopie zapasowe. Live wymaga osobnego przeglądu i implementacji; żadna z tych funkcji nie jest obecnie aktywna.

Zastosowane zalecenia: [Electron security](https://www.electronjs.org/docs/latest/tutorial/security/), [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process), [Node SQLite](https://nodejs.org/api/sqlite.html). Konkretne ustawienia są sprawdzane również w testach tego projektu.
