# Dziennik aplikacji

Na panelu **Co robi aplikacja** wybierz **Otwórz dziennik**. Windows otworzy folder `%APPDATA%\PoloqP Trading AI\trading-state\logs`. Każdy wiersz pliku `diagnostics-YYYY-MM-DD-NNNNNN.jsonl` jest osobnym wpisem. Daty nazw plików są w UTC, a pole `time` podaje czas UTC w milisekundach od początku 1970 roku. Pole `sessionId` identyfikuje uruchomienie procesu.

| Wpis | Co sprawdzić |
| --- | --- |
| `session-start`, `session-end`, `worker-start`, `worker-stop` | Wersja i granice pracy procesu. Nagłe wyłączenie może pozostawić ostatni wpis bez znacznika zakończenia. |
| `heartbeat` | Co minutę utrwalany jest stan automatów Paper i aktywnych automatów Bybit albo automatów z pozycją lub zleceniem do rozliczenia. Przerwa między wpisami pomaga wykryć uśpienie komputera lub zamknięcie procesu. |
| `scan-complete` | `filtered` to liczba par spełniających filtry rynku, `scanned` od wersji 0.9.2 to liczba sprawdzonych w bieżącym cyklu, a `analyzed` to liczba ocenionych przez model w ostatnim skanie. `eligible` na poziomie wpisu to liczba dopuszczonych kandydatów, a `eligible` w kandydacie to jego decyzja. |
| `quote-error`, `scan-error`, `operation-error` | Stałe kody błędów transmisji, skanowania i rozliczeń. Dla odczytów automatu Bybit pole `readStage` wskazuje etap, np. `wallet` lub `position`. Gdy Bybit zwraca kod błędu API, pole `exchangeCode` zapisuje jego wartość liczbową. |
| `engine-start`, `engine-stop`, `trade-open`, `trade-close`, `funding`, `risk-stop`, `daily-goal` | Włączenie i zatrzymanie automatów, transakcje wirtualne, rozliczone kwoty fundingu i limity. |
| `state-transition`, `operation-complete` | Przesunięcie stopu kroczącego zapisuje kod `trailing-stop` i poziom ceny. Uzgodnienie potwierdzonego zlecenia giełdowego zapisuje działanie `exchangeSettle`. Szczegóły wykonań widzisz w panelu. |

Wyniki audytu nie cofają się do wcześniejszych sesji. Aplikacja zapisuje nowe pliki po zmianie daty UTC lub po osiągnięciu limitu 8 MiB. Zachowuje do 14 plików. Dane diagnostyczne pozostają lokalnie. Pola są ograniczone do znanych kodów, liczb, symboli i metadanych operacji. Dziennik nie zawiera kluczy, sekretów, nagłówków żądań, odpowiedzi prywatnego rachunku ani kwot rzeczywistego portfela.

Podczas próby pozostaw silnik uruchomiony, a komputer aktywny. Schowanie okna do zasobnika pozostawia proces silnika włączony. Po 24 godzinach w folderze porównaj znaczniki `heartbeat`, `scan-complete` oraz `trade-open`. Brak wejść z powodem `no-eligible-candidates` oznacza, że sprawdzone sygnały nie przeszły kryteriów. Brak całych odcinków `heartbeat` oznacza, że w pliku nie ma dowodu ciągłej pracy w tym czasie.
