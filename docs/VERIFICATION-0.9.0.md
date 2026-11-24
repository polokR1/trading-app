# Weryfikacja 0.9.0 · 24 listopada 2026

Pakiet Windows x64 został zbudowany w formacie NSIS. Instalator jest niepodpisany. SHA-256 pliku `PoloqP-Trading-AI-Setup-x64-0.9.0.exe` wynosi `0351CB3478CAEE79373C5A5FF98067D0963B347362A3E9CB1885A75B1DCE2839`. Porównano pliki wyodrębnione z instalatora z wersją przenośną, a 21 zaktualizowanych plików w archiwum aplikacji z kodem źródłowym bieżącej wersji.

Aktualizacja z 0.8.0 do 0.9.0 zachowała skróty na pulpicie i w menu Start. Przed instalacją utworzono lokalną kopię stanu. Po uruchomieniu zawartość dotychczasowych siedmiu baz SQLite odpowiadała zawartości kopii. Auto Futures Paper utworzył osobną bazę. Okno zainstalowanej wersji pokazało nową zakładkę z wstrzymanym automatem. Przycisk **Otwórz dziennik** otworzył właściwy katalog w Eksploratorze. Plik zawiera wpisy uruchomienia procesu i pracy silnika.

Na oddzielnym profilu Windows próba produktu pobrała dane publiczne Bybit. Wykres BTCUSDT zawierał 399 zamkniętych świec, katalog obejmował 834 kontrakty bezterminowe USDT, a skaner przy ustawieniu próby ocenił cztery kontrakty w obu kierunkach. Po restarcie zachował poziom ryzyka oraz był wstrzymany. Próba desktopowa sprawdziła też izolację interfejsu i działanie zatrzymania awaryjnego.

W `npm test` przeszły 223 testy. `npm run check` sprawdził składnię 63 plików JavaScript. Testy automatu potwierdziły otwarcie i rozliczenie pozycji long oraz short, kontrolę limitów i kosztów, zapis pozycji po restarcie i wstrzymanie nowych wejść dla nierozliczonego fundingu.

W osobnej próbie z nieruchomą ceną i przesuwanym zegarem odtworzono 24 godziny. Dla każdego z automatów Spot i Futures zapisano 1441 wpisów `heartbeat` i 1441 wpisów `scan-complete`. Dwa pliki za granicą daty UTC zawierały łącznie 5773 poprawne wpisy JSONL. Każda decyzja o pominięciu miała zapisany powód. Próba obejmuje zapis i zmianę plików dziennika w czasie symulowanym. Próba całodobowa na bieżącym rynku pozostaje do wykonania. W opisanych próbach nie składano zleceń giełdowych.
