# Zlecenia Bybit Demo

Zakładka **Bybit Demo → Zlecenia Bybit Demo Spot** pozwala ręcznie kupować i sprzedawać BTC/USDT ze środków demonstracyjnych na Bybit Global. Używa zleceń Limit GTC. Zakładka **Live** służy do odczytu rzeczywistego rachunku. Strategia Auto Paper działa na swoim wirtualnym portfelu.

## Konfiguracja i próba

1. Przełącz rachunek na **Demo Trading** w Bybit Global. Dopiero w tym trybie otwórz profil → **API** i utwórz klucz HMAC z uprawnieniem do handlu **Spot Trade**. Klucz Live jest przeznaczony do innego środowiska. [Dokumentacja Bybit Demo](https://bybit-exchange.github.io/docs/v5/demo)
2. Otwórz **Bybit Demo** w aplikacji i wybierz **Dodaj API do zleceń Demo**. Wpisz dane w natywnym oknie Windows. Klucz trafia do wpisu `PoloqP/BybitDemo/Trading`. Klucz do podglądu salda i pozycji pozostaje oddzielnym wpisem.
3. Wybierz **Odśwież zlecenia**, aby sprawdzić połączenie bez składania zlecenia. Program weryfikuje uprawnienie `SpotTrade` i UID konta w odpowiedzi Bybit. Komunikat **Połączenie z Bybit Demo potwierdzone** odblokowuje formularz. Sam komunikat o zapisaniu klucza potwierdza tylko obecność wpisu w Windows.
4. Wybierz kierunek, wpisz ilość BTC i cenę w USDT. W szczegółach sprawdź wartość zlecenia i kliknij **Wyślij zlecenie Demo**.
5. Poczekaj na stan **Aktywne**, **Częściowo wykonane** albo **Wykonane**. Przycisk **Anuluj zlecenie** dotyczy niewykonanej części własnego aktywnego zlecenia. Przyjęcie żądania anulowania wymaga jeszcze potwierdzenia przez odczyt stanu.

Program pobiera skok ceny, krok ilości, minimalną wartość i maksymalną ilość zlecenia Limit z aktualnych reguł BTCUSDT. Lokalny limit wartości jednego zlecenia wynosi 100 USDT. Program śledzi do pięciu aktywnych zleceń wysłanych z bieżącej instalacji oraz do 100 zapisów w historii. Automat Spot Demo może wystartować po rozliczeniu ręcznych zleceń. [Reguły instrumentów Bybit](https://bybit-exchange.github.io/docs/v5/market/instrument)

## Gdy wynik jest nieznany

Jeśli Bybit odrzuci klucz kodem `10003`, program pokazuje instrukcję właściwego środowiska i blokuje przygotowanie kolejnego zlecenia do czasu ponownej weryfikacji. Po zmianie klucza wybierz **Odśwież zlecenia**. Program nie przełącza połączenia na Live ani nie usuwa wpisanego klucza. [Kody odpowiedzi Bybit](https://bybit-exchange.github.io/docs/v5/error)

Jeśli po wysłaniu zlecenia odpowiedź zaginie, wybierz **Odśwież zlecenia**. Aplikacja sprawdza zapisany identyfikator w zleceniach bieżących i historii. Wynik nieznany blokuje kolejne zlecenia do czasu uzgodnienia. W trakcie pracy aplikacja odświeża aktywne zlecenia mniej więcej co 15 sekund. Po restarcie wybierz ręczne odświeżenie na tym samym rachunku Demo.

Opcja **Zarchiwizuj nieustalony wynik** dotyczy wysyłki bez potwierdzenia, bez identyfikatora giełdowego i bez wykonań. Jest dostępna od dwóch minut do 24 godzin od wysłania, po sprawdzeniu aktywnych zleceń i historii. Sprawdź stan na rachunku Bybit Demo przed potwierdzeniem. Aplikacja ponawia odczyt. Archiwizacja dotyczy zapisu lokalnego. Zlecenie już przyjęte lub częściowo wykonane czeka na rozliczenie również przy pustej historii.

Zamknięcie programu nie anuluje zleceń przyjętych przez Bybit. Przy awarii lub utracie dostępu sprawdź aktywne zlecenia bezpośrednio na stronie Bybit Demo. Historia dostawcy jest dostępna przez ograniczony czas. [Odczyt zleceń Bybit](https://bybit-exchange.github.io/docs/v5/order/open-order) · [Historia Bybit](https://bybit-exchange.github.io/docs/v5/order/order-list)

## Zakres etapu

Ten formularz obsługuje ręczne zlecenia Spot Demo na Windows. Automatyczne zlecenia Demo i Live mają osobne panele i wymagają osobnego uruchomienia. [Automat Bybit](BYBIT-AUTOMATION.md)
