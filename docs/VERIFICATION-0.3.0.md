# Sprawdzenie v0.3.0 — 19.11.2026

Sprawdzenia wykonano lokalnie na Windows x64, Node.js 22.20.0, npm 11.6.2 i Electron 45.4.1. Dane były lokalnymi symulacjami; nie użyto konta, kluczy ani API Bybit.

## Wyniki
| Sprawdzenie | Wynik |
| --- | --- |
| Dotychczasowy `node --test tests/engine.test.js` przed zmianami | 7/7 |
| Pełny `npm test` po implementacji i poprawce przeglądu | 35/35 |
| `npm run check` | 19 plików JS, poprawna składnia |
| `npm audit --audit-level=high` | 0 zgłoszonych podatności |
| `git diff --check` | Brak błędów białych znaków |
| `npm run smoke:desktop` | PASS w rzeczywistym Electronie na Windows |

Testy SQLite używają prawdziwych plików: otwarcie/zamknięcie/restart, izolacja trzech środowisk, dwaj zapisujący z różnymi rewizjami, uszkodzenia, zły schemat i tożsamość, rollback wymuszony triggerem. Testy serwisu weryfikują odtworzenie pozycji, kosztów i historii, niezależne ustawienia Spot/Futures, brak wykonania dla Bybit Demo/Live, walidację payloadów, awaryjne zatrzymanie, zachowanie blokad ryzyka i pracę bez renderera.

Smoke uruchamia produkcyjne moduły main/worker/preload/panel w osobnym runtime testowym, bez flag testowych w kodzie produktu. Weryfikuje brak `require`, `process` i `Buffer` w rendererze, zamknięty most, odrzucenie IPC od innego okna, blokadę sieci i dowolnych plików, prawdziwy utilityProcess z SQLite, zakładki i zapisy konfiguracji, kupno/zamknięcie/historię/PnL, odtworzenie pozycji i blokady, pracę po ukryciu okna, ikonę zasobnika, ponowne otwarcie, zakończenie procesu, zatrzymany automat po restarcie i widoczną blokadę po awarii procesu. Zrzuty Paper i Bybit zostały obejrzane; nie stwierdzono nakładania elementów lub uciętych kontrolek w sprawdzonym rozmiarze okna.

## Przegląd i poprawki
Niezależny przegląd wykrył brak utrwalania blokady ryzyka po automatycznym wejściu, gdy sam koszt prowizji doprowadzał equity do limitu straty. Test regresji najpierw zawiódł na pustym `haltReason`, następnie przeszedł po kontroli limitów również po wejściu automatu. Potwierdza zachowanie blokady po odbiciu ceny i restarcie. Dodatkowo poprawiono inicjalizację katalogu testowego dla świeżego checkoutu i oczekiwanie na faktyczne zakończenie procesu silnika.

Oryginalne `app.js`, `engine.js`, `index.html`, `style.css` i `tests/engine.test.js` pozostały bez zmian względem początkowego PR.

## Granice weryfikacji
Te sprawdzenia dotyczą fundamentu aplikacji. Obejmują uruchomienie ze źródeł i symulację na lokalnych danych. Sprawdzenie pakietu Windows jest opisane niżej. Weryfikacja nie obejmowała integracji giełdowej, uprawnień rachunku, autostartu, zaniku zasilania ani wielodniowego obciążenia. Node 22 emituje informacyjne ostrzeżenie o eksperymentalnym `node:sqlite`.

Workflow GitHub Actions dodano dla Windows i Ubuntu. Wyniki lokalne nie oznaczają automatycznie zaliczenia zdalnego workflow; jego aktualny status jest widoczny w PR.

## Pakiet Windows x64

`npm ci` i `npm run build:windows` utworzyły instalator NSIS i folder `win-unpacked`. W obu wersjach uruchomiono gotowy EXE z systemową ścieżką `PATH` bez Node.js. Aplikacja otworzyła i zamknęła transakcję Paper, po restarcie odtworzyła ustawienia i PnL, a Bybit Demo i Live odrzuciły zlecenia.

Instalacja próbna w osobnym folderze utworzyła wpis bieżącego użytkownika w ustawieniach Windows oraz skróty na pulpicie i w menu Start. Deinstalator usunął kopię testową, wpis i oba skróty. Instalator ma wersję 0.3.0 i jest niepodpisany.
