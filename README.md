# PoloqP Trading AI

## Wersje testowe

- **Windows 0.14.2:** [pobierz instalator EXE](https://github.com/polokR1/trading-app/releases/tag/windows-v0.14.2).
- **Android 0.7.2:** [pobierz aktualizację APK](https://github.com/polokR1/trading-app/releases/tag/android-v0.7.2). Wydanie zawiera jeden APK z dotychczasowym certyfikatem aktualizacji.

## Funkcje

Windows 0.14.2 i Android 0.7.2 uzgadniają timestamp podpisu API z czasem Bybit osobno dla Demo i Live. Po błędzie czasu automatyczny odczyt może zostać powtórzony raz. Wysłane zlecenia podlegają dotychczasowej weryfikacji i rozliczaniu. [Czas połączenia z Bybit](docs/WINDOWS.md#czas-połączenia-z-bybit)

Windows 0.14.1 i Android 0.7.1 otwierają się na ekranie handlu i podglądu. Przyciski Start i Stop pokazują stan sesji, a **Podgląd działań** przedstawia pracę poszczególnych funkcji i zgłoszone błędy. Scalping symulacyjny jest w sekcji **Paper**. **Wytrenowane modele** pozwalają zapisać do pliku lub zaimportować model Poloq wraz z wynikami jego późniejszej próby. [Przenoszenie modeli](docs/POLOQ-STRATEGY.md#przenoszenie-wytrenowanych-modeli)

Windows 0.13.1 i Android 0.6.1 pokazują potwierdzoną część zlecenia. Po przerwie silnik sprawdza jego parametry i wykonania przed rozliczeniem. Odświeżanie panelu pozwala już wykonywać aktywną ochronę pozycji w tym samym cyklu. [Struktura i rozliczanie zleceń](docs/BYBIT-AUTOMATION.md#rozliczanie-zlecenia)

Windows 0.11.2 i Android 0.4.1 poprawiają obsługę jednoliterowych par USDT, m.in. OUSDT, w pamięci strategii, skanerach i treningu Poloq. Zlecenia Live Poloq wymagają ręcznego potwierdzenia na urządzeniu, z którego uruchamiasz sesję. [Poloq strategy i trening](docs/POLOQ-STRATEGY.md) · [Wersje i paczki](docs/RELEASES.md)

W **Automacie Bybit** wybierz Demo lub Live i kliknij **Odśwież saldo**. Zobaczysz saldo portfela w USDT, łączną wartość rachunku w USD i czas odczytu. Podgląd korzysta z klucza zapisanego w ustawieniach połączenia dla wybranego środowiska.

Wersja 0.10.4 poprawia odczyt ustawień rachunku Futures w Bybit Demo i Live. Gdy automat pomija sygnał z powodu trybu Hedge, zapisuje parę i powód w dzienniku. [Instrukcja automatu Bybit](docs/BYBIT-AUTOMATION.md)

Każdy automat ma własny panel ustawień z objaśnieniami pól. Spot Paper, Futures Paper i każdy rynek Bybit Demo lub Live mają osobne filtry skanowania. Automat Bybit porównuje szacowaną stratę dla różnych wartości stop loss i proponuje kwotę zlecenia na podstawie ustawionych limitów. Propozycję można przejrzeć i wstawić do formularza. Zapis wymaga osobnej akcji. [Instrukcja Windows](docs/WINDOWS.md)

**Uwaga dotycząca bezpieczeństwa:** po zatrzymaniu nowych wejść automat nadal próbuje chronić już otwartą pozycję tak długo, jak działa proces i połączenie z giełdą. Nie jest to natywny stop-loss na Bybit. Po restarcie aplikacji należy świadomie wznowić ochronę lub sprawdzić i zamknąć pozycję. Szczegóły: [Instrukcja automatu Bybit](docs/BYBIT-AUTOMATION.md).

**Automat Bybit** obsługuje Spot i bezterminowe Futures USDT na rachunkach Bybit Global Demo i Live. Każdy rynek ma osobny start, konfigurację kwot, dzienny limit straty i historię wykonań. Zrealizowanie celu ceny uruchamia stop kroczący, którego poziom jest zapisywany i może zmieniać się tylko w stronę lepszej ochrony. Demo składa zlecenia za środki demonstracyjne giełdy. Live wymaga oddzielnego klucza handlowego i potwierdzenia startu w aplikacji. Po aktualizacji oba automaty są zatrzymane. [Instrukcja automatu Bybit](docs/BYBIT-AUTOMATION.md)

Wybierz **Auto Paper**, ustaw ryzyko i kliknij **Uruchom automat**. Aplikacja skanuje aktywne pary Spot rozliczane w USDT z Bybit Global. Na najpłynniejszych parach ocenia przewagę po kosztach przy użyciu lokalnego modelu uczonego na świecach. Symulacja używa prawdziwych publicznych notowań i osobnego salda wirtualnego. [Zasady Auto Paper](docs/AUTO-PAPER.md)

Zakładka **Auto Futures Paper** ocenia pozycje long i short na kontraktach bezterminowych na kryptowaluty i rozlicza je w odrębnym portfelu USDT z izolowanym depozytem 1×. Skany, błędy i lokalne transakcje można odczytać z plików przez **Co robi aplikacja → Otwórz dziennik**. [Zasady Futures Paper](docs/AUTO-FUTURES-PAPER.md) · [Dziennik aplikacji](docs/DIAGNOSTICS.md)

Przycisk **Ustawienia** otwiera konfigurację języka i połączeń podglądu rachunku. **Pomoc** zawiera instrukcje dla trybów handlu. Po kliknięciu akcji program wyświetla postęp i wynik. Sekcja **Co robi aplikacja** przechowuje ostatnie komunikaty bieżącej sesji. Wykres korzysta z publicznych zamkniętych świec Bybit.

**Live** udostępnia odczyt prawdziwego salda Unified i pozycji liniowych USDT z Bybit Global. **Bybit Demo** odczytuje rachunek demonstracyjny. Podgląd przyjmuje klucz tylko do odczytu oraz klucz z uprawnieniem handlu. Natywne okno Windows zapisuje klucz i sekret w Menedżerze poświadczeń. Prywatny rachunek jest odczytywany na żądanie. Automatyczne transakcje w Auto Paper nadal rozliczają się na wirtualnym saldzie.

Zakładka **Bybit Demo** obsługuje ręczne zlecenia BTCUSDT Spot Limit na środkach demonstracyjnych. Składanie, anulowanie i odczyt wykonania korzystają z osobnego klucza Demo z uprawnieniem do handlu Spot. [Instrukcja zleceń Demo](docs/BYBIT-DEMO-ORDERS.md)

Na Windows 10/11 x64 pobierz instalator z podlinkowanego wydania albo uruchom `PoloqP Trading AI.exe` z całego folderu `win-unpacked`. Instalator i gotowe pliki zawierają własne środowisko Electron. [Instrukcja Windows](docs/WINDOWS.md)

Wersja 0.8.0 dodaje opcjonalny dzienny cel Auto Paper: procent netto, kolejne 24 godziny oraz wybór między obserwacją wyniku a zamknięciem pozycji i przerwą po osiągnięciu celu. Cel nie zwiększa ryzyka ani nie wymusza zleceń. Starsze tryby Paper wyraźnie pokazują, kiedy automatyczne wejścia są wyłączone. [Dzienny cel i wyjaśnienie trybów](docs/DAILY-GOAL.md) · [Weryfikacja](docs/VERIFICATION-0.8.0.md)

**Market Intelligence (0.13.0)** to niezależny obserwator wiadomości, kalendarza i reakcji Spot/Futures na publiczne wydarzenia. Umożliwia ręczny start, wybór par i źródeł, zapis SQLite oraz chronologiczne badanie lokalnych pomiarów. Nie składa zleceń. [Instrukcja i ograniczenia](docs/MARKET-INTELLIGENCE.md)

Do pracy ze źródłami potrzebujesz Node.js >=22.13:

```powershell
npm ci
npm start
```

Zamknięcie okna przenosi aplikację do zasobnika. Zakończenie programu jest dostępne w menu ikony. Po restarcie pozycje i historia wracają, a automat pozostaje zatrzymany.

- [Obsługa Windows, lokalizacja danych i odzyskiwanie](docs/WINDOWS.md)
- [Architektura, izolacja i ograniczenia](docs/ARCHITECTURE.md)
- [Weryfikacja 0.6.0](docs/VERIFICATION-0.6.0.md)
- [Projekt etapu](docs/superpowers/specs/2026-11-19-windows-foundation-design.md)

```powershell
npm run check
npm test
npm run smoke:desktop
npm run smoke:market
npm run smoke:auto
npm run smoke:product
```

Sprawdzenia `smoke:market` i `smoke:auto` używają rzeczywistych publicznych danych Bybit i tymczasowych rachunków Paper.

Osobny test historyczny odtwarza oba automaty Paper i porównuje ich wynik po kosztach na danych Bybit. [Uruchomienie i założenia testu](docs/PAPER-BACKTEST.md)

## Zachowany prototyp przeglądarkowy v0.2

Repozytorium zawiera **lokalny prototyp przeglądarkowy**, który stanowi punkt wyjścia do budowy docelowej aplikacji Windows do obsługi Bybit Spot i Futures. Program **nie łączy się jeszcze z giełdą, nie korzysta z API i nie może wysłać prawdziwych zleceń**.

## Uruchomienie

Otwórz `index.html` w przeglądarce na komputerze. Nie trzeba instalować pakietów ani podawać kluczy API.

- **DEMO** — funkcjonalna symulacja dwóch niezależnych rachunków: Spot i Futures USDT. Oba startują z 10 000 wirtualnych USDT.
- **LIVE** — osobny, świadomie zablokowany panel informacyjny. Nie ma aktywnego połączenia z Bybit.
- Dostępne strategie: **Trend (średnie 5/12)** i **Breakout (wybicie z 8 kroków)**.
- Dla każdego rynku DEMO możesz wybrać strategię, ryzyko pozycji (0,5%, 1%, 2%), rozmiar zlecenia, limit straty sesji, maksymalne obsunięcie kapitału i próg zmienności na krok. Futures umożliwia wybór symulowanej dźwigni 1×, 2×, 3× lub 5×.
- Zaznacz **Automatyczne zlecenia Demo**, a następnie **Uruchom rynek**. Handlowanie jest symulowane wyłącznie podczas działania strony i generatora kroków. Możesz również klikać **Następny krok**.
- Panel pokazuje saldo, equity, P&L netto zrealizowany i otwarty, prowizje oraz obsunięcie. Historia transakcji rozdziela P&L brutto, prowizje i P&L netto.
- Ustawienia strategii i ryzyka są zapamiętywane oddzielnie dla Spot i Futures **tylko w bieżącej sesji strony**. Odświeżenie strony resetuje dane.

## Jak działa model ryzyka

1. Zlecenie przechodzi ocenę limitu wielkości pozycji i dostępnego salda.
2. Dopuszczalna wartość nominalna jest ograniczana przez planowany koszt stop-loss i prowizje (wejścia oraz wyjścia przy cenie SL).
3. Przed nową pozycją sprawdzamy limit straty **sesji symulatora**, bieżący drawdown oraz zmienność lokalnie wygenerowanej ceny (odchylenie standardowe procentowych zmian między ostatnimi krokami).
4. Przekroczenie limitu straty sesji lub drawdown powoduje trwałą blokadę **nowych zleceń** do resetu danego rachunku Demo. Przekroczenie progu zmienności wstrzymuje nowe zlecenia do czasu spadku zmienności.
5. Otwarte pozycje nadal podlegają regułom SL/TP, również gdy blokada nowych wejść jest aktywna.

Domyślne poziomy: **2% straty sesji, 5% drawdown, 3% zmienności na krok**. Nie są to uniwersalne, zalecane poziomy dla handlu rzeczywistego.

## Ograniczenia symulacji

- Kurs BTC/USDT jest **syntetyczny i deterministyczny**; nie odzwierciedla rzeczywistych warunków rynkowych.
- Prowizje są **przykładowe**: Spot 0,10% i Futures 0,055% za każde wykonanie. Nie pobieramy aktualnych stawek giełdowych.
- Stały Stop Loss wynosi 2% od ceny wejścia, a Take Profit 4%.
- Wykonanie następuje po bieżącej cenie kroku, również jeśli kurs przeskoczy SL lub TP. Strata może przekroczyć planowany budżet.
- Equity otwartej pozycji obejmuje zapłaconą prowizję wejścia i szacowaną prowizję wyjścia.
- Symulacja Futures **nie modeluje likwidacji, depozytu utrzymania, funding, poślizgu, spreadu ani mechaniki rzeczywistego matching engine**. Funding w historii wynosi 0, ponieważ nie jest symulowany.
- Obecnie dopuszczamy jedną pozycję na rynek. Program nie jest usługą w tle; zamknięcie strony zatrzymuje automat.
- To nie jest jeszcze backtest na danych historycznych ani wiarygodna prognoza rentowności.

## Struktura

- `engine.js` — symulacja rachunku, P&L, prowizje, strategie i ocena ryzyka; działa również z Node.js.
- `app.js` — interfejs, automatyczne kroki rynku i odrębne ustawienia rynków.
- `index.html` i `style.css` — panele Demo i zablokowany Live.
- `tests/engine.test.js` — testy silnika.

Testy (wymagany Node.js 18+):

```bash
node --test tests/engine.test.js
```

## Historyczny plan prototypu v0.2

Punkty 1–2 mają już fundament w wersji Windows v0.3. Szczegóły obecnego zakresu i pozostałych prac opisuje [architektura Windows](docs/ARCHITECTURE.md).

1. Wyodrębnić backend aplikacji Windows, ze stanem utrwalanym w bazie SQLite, niezależny od okna UI.
2. Wprowadzić adaptery środowisk **Paper**, **Bybit Demo** i **Bybit Live** z osobnymi identyfikatorami i uprawnieniami. Zachować wspólny interfejs strategii.
3. Dodać połączenie REST i WebSocket Bybit V5, obsługę limitów API, synchronizację zleceń i sald, deduplikację żądań oraz rekonstrukcję stanu po awarii.
4. Weryfikować uprawnienia konta do instrumentów Spot/Futures. **Nie omijać ograniczeń regionalnych ani wymogów giełdy.**
5. Przechowywać klucze API tylko w bezpiecznym magazynie systemowym backendu, z minimalnymi uprawnieniami i bez praw wypłat. **Nie wprowadzać ich do przeglądarkowej wersji demo.**
6. Rozbudować ledger o wykonania częściowe, prowizje w różnych walutach, funding i dokładne uzgadnianie P&L z Bybit.
7. Dodać realne dzienne limity straty według jednoznacznie ustalonej strefy czasowej i daty resetu, limity całkowitej ekspozycji, korelacji pozycji, kill switch i przełącznik autoryzacji Live.
8. Rozszerzyć test historyczny o odtworzenie arkusza zleceń, poślizgu i częściowych wykonań. [Obecna próba](docs/PAPER-BACKTEST.md)

**Bezpieczeństwo:** żadna strategia ani model AI nie powinny samodzielnie omijać Risk Engine. Handel Live pozostaje wyłączony, dopóki integracja i testy nie zostaną ukończone.
