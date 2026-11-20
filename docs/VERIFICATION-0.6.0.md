# Weryfikacja 0.6.0 · 20 listopada 2026

Przeszły 102 testy automatyczne. Obejmują zapis ustawień, walidację plików danych, język PL/EN, odczyt Live na kontrolowanych odpowiedziach API, uprawnienia klucza, paginację pozycji USDT i odrębność poświadczeń Demo/Live. `npm run check` sprawdził 42 pliki JavaScript. Audyt zależności zgłosił zero podatności.

`npm run smoke:product` uruchomił rzeczywiste okno Windows. Pobranie wykresu zwróciło 399 zamkniętych świec BTCUSDT. Test potwierdził pomoc, zapis i odtworzenie języka angielskiego oraz powrót do polskiego, konfigurację filtrów, natychmiastowe komunikaty po Start/Stop, historię działań, panel Live i końcowy komunikat błędu brakującego klucza podczas sprawdzania połączenia z otwartych ustawień. Próba używała tymczasowego profilu aplikacji.

`npm run smoke:market -- --auto` potwierdził działanie dotychczasowych symulacji oraz publiczny skan Bybit. W próbie odczytano 388 aktywnych par, 71 spełniało filtry, a model ocenił osiem. Skaner nadal odbierał notowania po schowaniu okna.

Natywne okna dodania API oraz potwierdzenia usunięcia otwarto w Windows i anulowano. Zapisane poświadczenia zachowały ten sam stan obecności przed próbą i po niej. Klucze i sekrety pozostają poza interfejsem HTML i SQLite. Prywatny odczyt poprawnie uwierzytelnionego rachunku pozostaje do potwierdzenia z kluczem użytkownika Bybit Global Unified tylko do odczytu.

Gotowy pakiet Windows odczytał transakcję i ustawienia zapisane przez 0.5.0. Test uruchomił program z systemową ścieżką bez Node.js, pobrał 399 rzeczywistych świec, otworzył ustawienia i pomoc oraz sprawdził obecność obu poświadczeń za pomocą modułów dołączonych do pakietu. Oba wpisy były nieobecne. Po restarcie odzyskał język angielski, zmieniony filtr i zatrzymany automat. Zgodność kluczowych plików instalatora z rozpakowanym programem jest sprawdzana przez sumy SHA-256.

Wykonywanie zleceń giełdowych wymaga kolejnego etapu integracji. Uzgodniona kolejność obejmuje testy wykonywania i uzgadniania zleceń na Bybit Demo, a potem osobną ocenę gotowości do Live.
