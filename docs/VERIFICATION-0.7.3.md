# Weryfikacja 0.7.3 · 20 listopada 2026

Diagnoza połączenia wykazała odrzucenie klucza Live na hoście Demo kodem `10003`. Program rozróżnia teraz tę odpowiedź od pozostałych błędów autoryzacji i podaje instrukcję utworzenia klucza we właściwym środowisku. Komunikaty są stałe; treść odpowiedzi dostawcy i poświadczenia nie trafiają do panelu.

Panel zleceń rozdziela zapisany klucz od zweryfikowanego połączenia. Pierwszy odczyt, zapis lub zmiana klucza wymagają sprawdzenia przez **Odśwież zlecenia**. Formularz odblokowuje udana weryfikacja tożsamości rachunku i uprawnienia Spot Trade. Adapter nadal weryfikuje tożsamość przed każdą operacją; flaga panelu nie zastępuje tej kontroli. Live pozostaje adapterem GET.

Przeszło 137 testów automatycznych i kontrola składni 47 plików JavaScript. Testy obejmują klasyfikację odpowiedzi dostawcy, brak zmiany hosta i ponownego wysyłania, początkowy brak weryfikacji, odmowę autoryzacji, odzyskanie połączenia, zmianę klucza, restart, zamknięcie starego potwierdzenia oraz zachowanie nieznanego wyniku i zamiaru anulowania. Osobny przegląd zmian nie wykazał usterek wymagających poprawki.

Próba produktu na Windows przeszła: zapisany klucz pozostawia formularz zablokowany, a przycisk sprawdzenia połączenia pozostaje dostępny. Sprawdzono także ustawienia PL/EN, pomoc, komunikaty oraz wykres z 399 rzeczywistymi świecami BTCUSDT. Natywny moduł Windows przeszedł kompilację przy odczycie statusu poświadczenia. Próba produktu nie wysyła uwierzytelnionych zleceń ani nie zmienia zapisanych kluczy.

Powstał instalator Windows x64 oraz folder `dist/0.7.3/win-unpacked`. Porównano EXE, archiwum kodu i oba moduły poświadczeń z zawartością instalatora oraz zmienione moduły z aktualnymi źródłami. Instalator jest niepodpisany. SHA-256: `44568DEB0FEF44485028F17234AED0933AEE573184D72CDF36B8B56108411632`.

Aktualizacja z 0.7.2 do 0.7.3 zakończyła się powodzeniem. Sprawdzono wersję, skróty, zainstalowane archiwum kodu oraz niezmienione sumy kontrolne wcześniejszych plików danych. Przed aktualizacją wykonano spójne kopie siedmiu baz SQLite.

Użytkownik samodzielnie utworzył i zapisał właściwy klucz Demo. Rzeczywiste żądania GET do `api-demo.bybit.com` zwróciły `retCode=0` dla uprawnień klucza, portfela i pozycji. W osobnym profilu zleceń sprawdzono również UID i Spot Trade. W zainstalowanej 0.7.3 najpierw potwierdzono blokadę formularza dla zapisanego, niesprawdzonego klucza. Po wybraniu **Odśwież zlecenia** aplikacja wyświetliła **Połączenie z Bybit Demo potwierdzone** i odblokowała formularz. Nie wysyłano zleceń; wykonanie i anulowanie na giełdzie wymagają osobnej próby.
