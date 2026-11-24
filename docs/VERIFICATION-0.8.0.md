# Weryfikacja 0.8.0 · 24 listopada 2026

Sprawdzono zgłoszenie braku transakcji. Zapisane konfiguracje starszych trybów Paper miały `auto=false`; działały kroki i pobieranie notowań, a nie automatyczne wejścia. Auto Paper miał osobne konto bez zapisanych transakcji. Ograniczeniem poprzedniej wersji jest brak historii skanów pozwalającej potwierdzić całą minioną dobę.

Aktualny publiczny skan przeanalizował 24 poprawne historie z 389 dostępnych par i 77 spełniających filtr rynku. Żadna nie spełniła kryteriów wejścia. Próba z 24 godzinami czasu symulowanego wykonała 10 286 odczytów cen i 1436 skanów bez zakleszczenia. Oddzielny kontrolowany przebieg wzrostowy otworzył pozycję przez rzeczywisty model i portfel. Te próby nie dowodzą rentowności strategii ani przyczyny każdej chwili poprzedniej sesji.

Przeszło 166 testów oraz kontrola składni 50 plików JavaScript. Nowe testy obejmują dzienny cel, prowizje, próg równy celowi, wyjście wszystkich lokalnych pozycji, tryb obserwacji, brak cen, przejście 24 godzin, restart, zmianę konfiguracji i ścisłą migrację. Podczas niezależnego przeglądu wykryto blokowanie ochronnego wyjścia, gdy inny instrument nie miał ceny. Poprawkę potwierdzono testem regresji oraz osobnym odtworzeniem dla celu włączonego i wyłączonego. Przegląd końcowy nie wykazał dalszych usterek blokujących.

Próba produktu na Windows potwierdziła czytelny stan wyłączonych automatycznych zleceń Paper, zapis oraz odtworzenie celu 10% w trybie obserwacji, obsługę PL/EN, ustawienia, pomoc i wykres z 399 rzeczywistymi świecami BTCUSDT. Używała oddzielnego katalogu danych. Nie wysyłano zleceń giełdowych.

Zbudowano i zainstalowano Windows x64 0.8.0 oraz zapisano pliki `dist/0.8.0/win-unpacked`. Zawartość instalatora porównano z plikami programu, a zmienione moduły z aktualnymi źródłami. Instalator jest niepodpisany. SHA-256: `2A7E4519A86CF9742A1F38DAEF8F9F50D990FCB64BC4DD5E3526F8079DA67393`.

Przed aktualizacją wykonano spójne kopie siedmiu baz SQLite. Instalator zachował wcześniejsze pliki danych i oba skróty. Po pierwszym uruchomieniu porównano wszystkie siedem zapisanych stanów z kopiami. Migracje dodały wyłącznie wyłączony cel dzienny i jego domyślne ustawienia w dwóch bazach; pozostałe wartości, salda, pozycje, historia oraz konfiguracje zostały zachowane.

Procesy zainstalowanej aplikacji uruchomiły się, a migracje zostały odczytane. Natywna kontrola okna otrzymała czarny obraz bez treści panelu i odmowę aktywacji okna. Nie potwierdzono w ten sposób wyglądu zainstalowanego interfejsu; brak takiego potwierdzenia jest odrębny od udanej próby produktu na osobnym profilu. Poproszono użytkownika o informację, czy widzi normalny panel czy puste okno. Nie składano zleceń giełdowych ani nie zmieniano kluczy API.
