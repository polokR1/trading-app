# Auto Paper · automatyczna symulacja Spot USDT

Otwórz **Auto Paper**, wybierz profil ryzyka i kliknij **Uruchom automat**. Rachunek zaczyna od 10 000 wirtualnych USDT. Automat pokazuje liczbę par, kandydatów, powód pominięcia zakupu, prowizje i historię. Działa również po schowaniu okna do zasobnika, dopóki pracuje aplikacja i komputer.

**Zatrzymaj** przerywa zakupy, sprzedaż i odświeżanie cen. Zapisane pozycje pozostają otwarte, a ich bieżąca wycena pojawi się po wznowieniu i odczycie świeżych cen. **Zakończ** w menu ikony zasobnika zamyka silnik. Po ponownym uruchomieniu wracają saldo, historia, profil i pozycje. Wznowienie wymaga przycisku.

## Sygnały i koszty

- Co około osiem sekund silnik pobiera publiczne ceny kupna i sprzedaży. Od wersji 0.9.1 wybiera kandydatów z aktywnych par Spot USDT oznaczonych przez Bybit jako standardowe krypto lub `adventure`. Pomija tokenizowane akcje i nieznane klasy. Domyślny filtr wymaga obrotu 24-godzinnego co najmniej 1 mln USDT i spreadu do 0,20%. [Notowania Bybit](https://bybit-exchange.github.io/docs/v5/market/tickers) · [Typy instrumentów Bybit](https://bybit-exchange.github.io/docs/v5/enum#symboltype)
- Od wersji 0.9.2 skaner co około minutę sprawdza kolejną grupę do ośmiu płynnych par, zaczynając od największego obrotu. Po przejściu listy rozpoczyna nowy cykl. **Pary sprawdzone w cyklu** uwzględniają również próby z niepełną historią. **Pary ocenione w ostatnim skanie** mają poprawny wynik modelu z najnowszej grupy.
- Lokalny model regresji grzbietowej korzysta z 280 do 400 kolejnych zamkniętych świec 15-minutowych. Prognozuje zmianę ceny w ciągu godziny na podstawie zmiany kursu, zmienności i obrotu. Ostatnich 80 świec służy do oddzielnej walidacji chronologicznej. Walidacja uwzględnia progi stop i cel, w tym ostrożne rozstrzygnięcie świecy dotykającej obu progów. Wejście wymaga szacunku netto co najmniej 0,08%, co najmniej pięciu rozłącznych transakcji walidacyjnych, dodatniego średniego wyniku netto i większości zyskownych transakcji w tej próbie. [Świece Bybit](https://bybit-exchange.github.io/docs/v5/market/kline)
- Symulacja kupuje po najlepszym ask i sprzedaje po najlepszym bid. Naliczana przykładowa prowizja to 0,10% wartości po każdej stronie. Szacunek przed zakupem odejmuje spread, obie prowizje i bufor ceny 0,10%, a następnie sprawdza warunki przy bieżącej cenie. Wypełnienie całej pozycji po najlepszej cenie jest uproszczeniem. Głębokość arkusza, częściowe wykonania i faktyczny poślizg pozostają do zamodelowania.
- Program pobiera nagłówki z najnowszej strony anglojęzycznych komunikatów Bybit i pokazuje publikacje z ostatnich siedmiu dni. Blokuje wejście, gdy w tytule ostrzeżenia o wycofaniu, zawieszeniu lub pracach serwisowych rozpozna symbol pary lub aktywa. Filtr obejmuje wyłącznie aktualnie pobrane tytuły. Awaria odczytu komunikatów blokuje zakupy. [Komunikaty Bybit](https://bybit-exchange.github.io/docs/v5/announcement)

## Ryzyko i wynik

Od wersji 0.8.0 można włączyć [dzienny cel netto](DAILY-GOAL.md). Domyślnie jest wyłączony. Osiągnięcie celu może tylko zmienić wskaźnik albo zamknąć lokalne pozycje i wstrzymać nowe wejścia do końca kolejnych 24 godzin. Konfiguracja celu nie zmienia poniższych kryteriów, kosztów ani limitów ryzyka. Auto Paper pozostaje strategią długą Spot.

| Profil | Planowana strata na nową pozycję | Limit liczby pozycji przy zakupie | Limit zaangażowania przy zakupie | Próg obsunięcia od szczytu sesji |
| --- | ---: | ---: | ---: | ---: |
| Niski | 0,5% | 1 | 15% | 3% |
| Średni | 1% | 2 | 35% | 5% |
| Wysoki | 2% | 3 | 55% | 8% |

Automat może otworzyć najwyżej jedną nową, długą pozycję na zamkniętą świecę całego rachunku. Pozycja jest sprawdzana pod kątem stop loss 2%, take profit 4% i czasu od otwarcia. Maksymalny czas nowych pozycji od 60 do 240 minut, filtry skanu i dzienny cel są w sekcji **Ustawienia automatu** na karcie **Auto Paper**. Każda pozycja zapamiętuje własny czas przy wejściu. Model ocenia sygnały w horyzoncie godziny. Symulowana sprzedaż używa świeżego bid po przekroczeniu progu. Skok ceny lub opóźnione notowanie może zwiększyć stratę ponad budżet.

Limit obsunięcia blokuje nowe wejścia i zamyka pozycje, dla których jest świeża cena. Jeśli brakuje ceny choć jednej pozycji, łączna wycena i kolejne zakupy są wstrzymane. Wznowienie po zakończeniu takiego zatrzymania rozpoczyna nową sesję ryzyka z pozostałym saldem i zachowaną historią. Zmiana profilu jest możliwa po wstrzymaniu. Limity liczby pozycji i zaangażowania obowiązują przy zakupie. Stop loss i take profit zapisane w otwartych pozycjach pozostają na swoich poziomach.

Walidacja obejmuje około 20 godzin i używa oszacowanych kosztów, dlatego wynik z tej próby nie wystarcza do oceny długoterminowej rentowności. Następny sprawdzian to test na dłuższych okresach oraz porównanie do prostej strategii przy tych samych kosztach i ryzyku. Skanowanie innych giełd i wiadomości z niezależnych źródeł wymaga osobnych integracji. W tej wersji zlecenia na giełdzie są zablokowane.
