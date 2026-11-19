# PoloqP Trading AI — fundament Windows

## Cel i zakres
Rozwinąć istniejący prototyp z PR #1 bez usuwania jego kodu. Aplikacja Windows ma własny proces silnika, lokalny zapis i osobne środowiska `paper`, `bybit-demo`, `live`. W tym etapie wyłącznie Paper wykonuje lokalne transakcje. Żaden adapter nie wysyła żądań sieciowych ani zleceń na giełdę. Nie przyjmujemy i nie przechowujemy kluczy API.

## Decyzje wykonawcze
Wybór implementacyjny asystenta: Electron + JavaScript zamiast wcześniejszej propozycji Python/PySide6. Powód: zachowanie jednego istniejącego silnika strategii, rozliczeń i ryzyka, bez rozbieżnych portów. Python wymagałby przepisania silnika lub utrzymania dwóch runtime; sam panel w przeglądarce nie spełnia oddzielenia cyklu życia silnika od okna. Prototyp `index.html`, `app.js`, `engine.js`, `style.css` pozostaje dostępny offline.

## Granice procesów
Sandboxed renderer (bez Node, bez sieci, z CSP) → zamknięty zestaw metod preload → broker main weryfikujący nadawcę → utilityProcess. Proces silnika jako jedyny modyfikuje konta, konfigurację i SQLite. Żądanie zawsze zawiera jawne środowisko i rynek; wybór zakładki nie zmienia routingu istniejących operacji. Nie udostępniamy ogólnego kanału IPC, plików, URL ani wartości salda/ceny do modyfikacji z renderera.

Okno można zamknąć do zasobnika Windows; działający Paper trwa dalej. Osobne polecenie zakończenia zatrzymuje procesy. Po restarcie automat zawsze zatrzymany; historia i otwarte pozycje odtwarzane. Uśpienie/wyłączenie komputera nie jest pracą 24/7 ani usługą Windows. Nie dodajemy autostartu ani instalatora w tym etapie.

## Środowiska i dane
Trzy oddzielne pliki SQLite pod katalogiem danych użytkownika. Każdy zawiera schemat w wersji 1, identyfikator środowiska, rewizję, snapshot konfiguracji/stanu i dziennik zdarzeń zatwierdzany w tej samej transakcji. Paper przechowuje niezależne konta Spot/Futures; Bybit Demo/Live mają konfiguracje, lecz stan rachunków jest `null`, bez fikcyjnego salda. Endpointy Bybit są metadanymi wewnętrznymi, nie parametrami z UI; brak fallbacku Demo → Live. Uszkodzony zapis lub nowszy schemat blokują uruchomienie, bez cichego resetowania. Kontrola rewizji blokuje nadpisanie zmian innego procesu.

## Polecenia i bezpieczeństwo
Walidacja typów, skończonych liczb, zakresów i nieznanych pól przed mutacją. Nowe wejścia przechodzą istniejący Risk Engine. Ustawienia i limity zapisane oddzielnie per środowisko/rynek. Awaryjne zatrzymanie blokuje nowe wejścia i automat, zachowując możliwość ręcznego zamknięcia oraz SL/TP po wznowieniu kroków. Błędy zapisu zatrzymują automat i nie publikują nieutrwalonego wyniku; błędy IPC nie ujawniają treści żądania. Żądania bez ogólnej automatycznej powtórki. Paper jest symulacją, a rachunkowość JS nie stanowi docelowego ledgeru giełdowego.

## Kryteria odbioru
Dotychczasowe 7 testów; testy walidacji, blokad obu giełdowych środowisk i izolacji konfiguracji; rzeczywisty zapis SQLite i odtworzenie otwartych pozycji/PnL/blokad; rollback i konflikt rewizji; test procesu silnika, pracy bez renderera i zatrzymanego automatu po restarcie; uruchomienie Electron na Windows i kontrola zamkniętego mostu do renderera. Udokumentować wykonane sprawdzenia i pozostające ograniczenia.

## Źródła projektowe
- [Electron security](https://www.electronjs.org/docs/latest/tutorial/security/)
- [Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)
- [Node SQLite](https://nodejs.org/api/sqlite.html)
- [Bybit Demo — osobny endpoint i konto](https://bybit-exchange.github.io/docs/v5/demo)

Aktualny zakres pochodzi z prośby użytkownika z 19.11.2026; wybory technologii i szczegóły tego dokumentu są decyzjami wykonawczymi asystenta w ramach zleconej implementacji.
