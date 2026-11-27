# Dzienny cel Auto Paper

Cel jest opcjonalnym ograniczeniem lokalnej symulacji. Nie określa oczekiwanej stopy zwrotu i nie zmienia warunków wejścia, profilu ryzyka, SL/TP ani kosztów. Domyślnie jest wyłączony. Włączenie i zmiana wymagają wstrzymania Auto Paper.

Na karcie **Auto Paper**, w sekcji **Ustawienia automatu**, można wybrać procent od 0,1 do 100 i jedno z dwóch zachowań:

- **Zamknij pozycje i wstrzymaj** — po osiągnięciu celu lokalne pozycje są zamykane po świeżym bid z naliczeniem prowizji. Nowe wejścia czekają na kolejny okres.
- **Tylko pokazuj postęp** — program pokazuje osiągnięcie celu i kontynuuje strategię z dotychczasowymi limitami.

Wynik odnosi się do wartości całego rachunku na początku kolejnych 24 godzin, a nie do wyniku pojedynczego zlecenia. Podstawą jest gotówka i wycena likwidacyjna pozycji po uwzględnieniu kosztu sprzedaży. Okres rozpoczyna pierwsze kompletne świeże notowanie po uruchomieniu. Nie jest to doba kalendarzowa kończąca się o północy. Zmiana ustawień celu po wstrzymaniu rozpoczyna nowy okres po następnym kompletnym odczycie. Ograniczenia obsunięcia pozostają niezależne.

Niepełna lub nieaktualna wycena nie jest traktowana jak zerowy wynik i nie może uruchomić celu. Początek okresu, wartość początkowa i osiągnięcie celu są utrwalane. Restart z niezmienioną konfiguracją zachowuje okres; ponowne uruchomienie automatu wymaga przycisku. Pozostawiony włączony silnik może wrócić do analizy po upływie okresu. Uśpienie komputera i zakończenie aplikacji zatrzymują pracę.

Ustawienie dotyczy wyłącznie Auto Paper. Nie uruchamia giełdowych zleceń Demo ani Live.

## Rozróżnienie trybów

**Paper** i **Paper · notowania Bybit** mają osobne ustawienie automatycznych wejść dla rynku Spot oraz Futures. Włączenie rynku uruchamia kroki lub odczyty cen. Przy wyłączonym ustawieniu automatycznych zleceń te tryby nie otwierają samoczynnie pozycji. Panel pokazuje stan automatycznych zleceń.

**Auto Paper** sam skanuje publiczne pary Spot USDT, jednak obecny model jest tylko długi. Shorty są dostępne w starszym symulatorze Paper → Futures; Auto Paper nie ma jeszcze modelu ani rachunkowości dla automatycznych shortów.

## Zakres sprawdzenia braku transakcji

Odczyt zapisanych ustawień 24 listopada wykazał wyłączone automatyczne wejścia w obu starszych trybach Paper. W Auto Paper nie było zapisanych transakcji. Wersja 0.7.3 nie zapisuje historii każdego skanu, więc na podstawie samej bazy nie można odtworzyć pełnej poprzedniej doby pracy Auto Paper.

Aktualny publiczny skan objął 389 par, 77 przeszło filtr rynku, a 24 historie były aktualne i ciągłe. Żadna z tych par nie spełniła wszystkich warunków. Oddzielny test z 24 godzinami czasu symulowanego nie wykazał zatrzymania harmonogramu. Kontrolowany wzrostowy przebieg cen otworzył pozycję przez rzeczywisty model i portfel; spadkowy oraz wzrost z niewystarczającą przewagą po kosztach nie otworzyły pozycji. Są to sprawdzenia poprawności, nie dowód rentowności.

Znane ograniczenia obejmują stałą listę ośmiu par według obrotu w ustawieniu domyślnym, brak rotacji i brak historii skanów. Zwiększenie próby do 24 par w opisanym odczycie nie dało sygnału. Cel procentowy nie usuwa tych ograniczeń.
