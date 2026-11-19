# Uruchamianie i obsługa Windows — v0.3.0

## Wymagania i uruchomienie
Windows 10/11 x64, Node.js co najmniej 22.13 (sprawdzono 22.20.0) i npm. Nie jest potrzebne konto Bybit. W folderze repozytorium:

```powershell
npm ci
npm start
```

Electron jest przypięty w lockfile; pierwsze uruchomienie może pobrać jego pliki. To wersja uruchamiana ze źródeł, bez podpisanego instalatora EXE/MSI. Nie uruchamiaj programu jako administrator.

## Trzy środowiska
- **Paper** — lokalne konta Spot/Futures po 10 000 wirtualnych USDT, syntetyczne ceny, istniejące strategie Trend/Breakout i kontrola ryzyka.
- **Bybit Demo** — osobne konfiguracje Spot/Futures, bez połączenia, salda i składania zleceń.
- **Live** — osobne konfiguracje Spot/Futures, rzeczywisty handel trwale niedostępny w tej wersji. Nie ma przełącznika, który może go włączyć.

Zmiana zakładki nie przełącza działającego procesu Paper na rachunek giełdowy. Zapisuj ustawienia wybranego rynku jawnie. Zmiana parametrów dotyczy kolejnych wejść; nie powiększa otwartej pozycji ani nie przesuwa jej SL/TP.

## Automat i zatrzymanie
Po uruchomieniu aplikacji timer obu rynków jest zatrzymany, nawet jeśli zapisano preferencję automatycznych zleceń. Sprawdź ustawienia, zapisz je i uruchom kroki wybranego rynku. Każdy krok jest jedną obserwacją sztucznej ceny. Nie odtwarzamy zaległych kroków za czas wyłączenia/uśpienia komputera.

Awaryjne zatrzymanie Paper zatrzymuje oba timery i blokuje nowe wejścia. Flaga przetrwa restart. Można nadal ręcznie zamknąć pozycję albo wykonać krok obsługujący SL/TP. Jawne odblokowanie nie uruchamia timerów i nie usuwa blokad Risk Engine. Po limicie straty/obsunięcia konto pozostaje zablokowane; w tej wersji nie ma przycisku kasowania historii lub resetu rachunku.

Zamknięcie okna pozostawia program w zasobniku Windows. Działające timery Paper kontynuują pracę. Menu ikony umożliwia ponowne otwarcie okna oraz zakończenie programu. Zakończenie zatrzymuje silnik. To proces aplikacji użytkownika, nie usługa Windows: nie działa po wylogowaniu, wyłączeniu ani w czasie uśpienia. Autostart nie jest instalowany.

## Dane i odzyskiwanie
Domyślnie dane są pod `%APPDATA%\PoloQP Trading AI\trading-state`. Każde środowisko ma własny plik:

```text
trading-state/
  paper/state.sqlite
  bybit-demo/state.sqlite
  live/state.sqlite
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
npm audit --audit-level=high
```

Node 22 oznacza `node:sqlite` jako eksperymentalne i może wypisać ostrzeżenie. Test smoke wymaga działającego środowiska graficznego Windows i uruchamia prawdziwy runtime Electron z tymczasowymi bazami; nie używa rachunku ani API Bybit. Testy nie dowodzą odporności na fizyczną awarię dysku lub zaniki zasilania we wszystkich konfiguracjach.

Prototyp przeglądarkowy nadal działa przez otwarcie głównego `index.html`; jego sesja pozostaje ulotna i niezależna od baz wersji Windows.
