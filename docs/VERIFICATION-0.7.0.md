# Weryfikacja 0.7.0 · 20 listopada 2026

Przeszło 121 testów automatycznych. Sprawdziły podpis żądań Bybit, ograniczenie zapisu do hosta Demo, format ceny i ilości, uprawnienia klucza, przypisanie zleceń do rachunku, przyjęcie zlecenia, częściowe wykonanie, anulowanie, timeout, restart i archiwizację nieustalonego wyniku. Test interfejsu potwierdził wymaganie potwierdzenia dla wysłania, anulowania i archiwizacji oraz pojedyncze żądanie po podwójnym kliknięciu. Kontrola składni objęła 47 plików JavaScript. Audyt zależności zgłosił zero podatności.

Sprawdzenie w Electronie na Windows potwierdziło dostępność panelu wyłącznie w zakładce Demo, odczyt stanu oddzielnego poświadczenia oraz blokadę formularza przy braku klucza. Przeszły też dotychczasowe sprawdzenia Paper, ustawień PL/EN, pomocy i wykresu z prawdziwymi danymi Bybit.

Publiczny odczyt Bybit zwrócił dla BTCUSDT skok ceny 0,1 USDT, skok ilości 0,000001 BTC i minimum 5 USDT podczas tej próby. Silnik pobiera aktualne parametry przed każdą próbą wysłania. [Reguły instrumentów Bybit](https://bybit-exchange.github.io/docs/v5/market/instrument)

Rozpakowany program 0.7.0 uruchomiono z testowym profilem zapisanym przez 0.6.0. Odtworzył angielski, zmieniony filtr i transakcję Paper. Natywny moduł Windows wykazał brak klucza do zleceń Demo.

Podpisane zlecenia sprawdzono na kontrolowanych odpowiedziach. Próba z rachunkiem Bybit Global Demo wymaga skonfigurowanego klucza Spot Trade. Zlecenia Live pozostają wyłączone. [Instrukcja zleceń Demo](BYBIT-DEMO-ORDERS.md)
