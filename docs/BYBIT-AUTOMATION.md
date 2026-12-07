# Automat Bybit w PoloqP Trading AI

Panel **Automat Bybit** rozdziela środki demonstracyjne **Bybit Demo** i rzeczywiste **Bybit Live**. Oba tryby skanują publiczny rynek Bybit Global. Spot kupuje krypto za USDT i sprzedaje część nabytą przez automat. Futures zarządza pozycjami long lub short na bezterminowych kontraktach rozliczanych w USDT. Każde środowisko i rynek może mieć jedną zarządzaną pozycję w tym samym czasie.

## Podgląd portfela

Wybierz środowisko **Demo** lub **Live** i kliknij **Odśwież saldo** nad ustawieniami automatu. Kartę zasila klucz z sekcji **API do podglądu konta**. Zobaczysz saldo portfela w USDT, godzinę odczytu oraz łączną wartość rachunku w USD, jeśli Bybit ją zwraca. Zakładka Live lub Bybit Demo pokazuje również salda w innych walutach i pozycje na rachunku podglądu.

## Próba w Demo

1. W Bybit Global przełącz się na **Demo Trading** i w ustawieniach API utwórz klucz HMAC do handlu. Uprawnienia to **Spot Trade** dla Spot i **Contract Trade** z dostępem **Order** oraz **Position** dla Futures. Jeden klucz handlowy danego środowiska może mieć oba zestawy uprawnień.
2. W PoloqP wybierz **Demo Spot** lub **Demo Futures**. W ustawieniach połączenia dodaj klucz i zapisz wartości limitów. Futures obsługuje One-Way oraz Hedge. Wybrana strona wymaga izolowanego depozytu, dźwigni zgodnej z potwierdzonymi ustawieniami (1–10×) i wyłączonego automatycznego dodawania depozytu.
3. Kliknij **Odśwież stan giełdy** i sprawdź wynik odczytu. Następnie kliknij **Uruchom automat**. Skan wyświetla czas, liczbę sprawdzonych par, najlepszego kandydata oraz powód pominięcia. Przejrzyj w historii giełdy cały cykl od wejścia do wyjścia przed osobnym startem w Live.

W trybie **Hedge** automat przed wejściem sprawdza obie strony pozycji na danej parze. Obie muszą być puste, bez aktywnych zleceń. Następnie automat zapisuje indeks wybranej strony i zamyka własną pozycję z tym samym indeksem i flagą `reduceOnly`. [Tryby pozycji Bybit](https://bybit-exchange.github.io/docs/v5/position/position-mode)

## Sugestia limitu zlecenia

Wybierz Demo albo Live oraz rynek Spot lub Futures. W sekcji **Limity automatu** uzupełnij pola i kliknij **Sprawdź limity ryzyka**. Aplikacja porównuje stop loss 1,5%, 2%, 2,5% i wartość z formularza. Dla każdej wartości pokazuje szacunek straty przy wpisanym limicie zlecenia oraz sugerowaną kwotę. Obliczenie używa tych samych zasad określania wielkości wejścia co automat, z pełnym dostępnym budżetem dziennym i pojemnością limitu ekspozycji.

Szacunek obejmuje ruch ceny do stopu, rezerwę kosztów i wpisany poślizg po obu stronach. Faktyczna strata może wzrosnąć przy gorszej cenie, przerwie w połączeniu albo częściowym wykonaniu. Wyliczenie dotyczy wybranego rynku. Podczas pracy automatu można porównać zapisaną konfigurację. Przycisk **Wstaw proponowaną kwotę** edytuje formularz zatrzymanego automatu. Zatwierdź zmianę osobno przyciskiem **Zapisz limity**.

Demo rozlicza zlecenia na demonstracyjnym rachunku giełdy. Paper rozlicza transakcje wewnątrz aplikacji. Konto Global Demo posiada osobny identyfikator i oddzielny adres API. [Bybit Demo Trading](https://bybit-exchange.github.io/docs/v5/demo) · [Uprawnienia API](https://bybit-exchange.github.io/docs/v5/user/apikey-info)

## Start w Live

Wybierz **Automat Bybit → Bybit Live → Dodaj lub zmień API do handlu**. Formularz zapisuje dane w osobnej pozycji Menedżera poświadczeń dla automatu. Zakładka **Live** poza automatem służy do podglądu rachunku i korzysta z własnego wpisu. Dla Spot automat wymaga klucza z **Spot Trade**, a dla Futures z **Contract Trade** i uprawnieniami **Order** oraz **Position**. Przy starcie aplikacja pokazuje rynek i zapisane limity. Każdy rynek wymaga osobnego potwierdzenia. Zmiana zakładki pozwala obserwować inny rynek podczas pracy uruchomionego automatu. Oddzielny subrachunek Unified pozwala utrzymać środki próby i pozycje osobno. [Uprawnienia API](https://bybit-exchange.github.io/docs/v5/user/apikey-info)

Jeśli automat jest zatrzymany i nie rozlicza pozycji ani zlecenia, **Odśwież stan giełdy** sprawdza uprawnienia, stan rachunku, parametry instrumentu i notowanie na parze kontrolnej BTCUSDT. Ten odczyt można wykonać bez uruchamiania automatu. Futures pobiera saldo USDT używane jako depozyt, a Spot sprawdza także stan kupowanego aktywa. Panel wskazuje etap nieudanego odczytu i kod Bybit, gdy API go zwróci. Wynik dla BTCUSDT dotyczy tej pary. Bybit może mieć inne ustawienia trybu pozycji na innych kontraktach. [Portfel Bybit](https://bybit-exchange.github.io/docs/v5/account/wallet-balance) · [Tryby pozycji](https://bybit-exchange.github.io/docs/v5/position/position-mode)

## Znaczenie ustawień

Filtry skanowania znajdują się w **Ustawieniach automatu**. Zapis dotyczy wybranego rynku i środowiska. Obok parametrów pojawiają się objaśnienia oraz propozycja oparta na odczytach z dziennika lub na wartościach referencyjnych. Limity zleceń, kapitału i ochrony ustala użytkownik w tej samej zakładce.

| Ustawienie | Działanie |
| --- | --- |
| Limit zlecenia | Maksymalna wartość planowanego wejścia w USDT przed opłatami. Silnik zaokrągla ilość w dół według reguł pary i uwzględnia koszt, środki oraz dzienny budżet straty. |
| Limit ekspozycji | Próg bieżącej wartości pozycji wybranego automatu. Przy przekroczeniu silnik próbuje zamknąć pozycję. Przy wejściu long silnik zostawia miejsce pod limitem na wzrost ceny i działanie stopu kroczącego. Zlecenie zamknięcia może mieć wyższą wartość od limitu wejścia. |
| Dzienny limit straty | Próg sumy zrealizowanego wyniku netto oraz bieżącej straty otwartej pozycji w dniu UTC. Po osiągnięciu progu silnik próbuje zamknąć pozycję i blokuje nowe wejścia do północy UTC. |
| Maks. poślizg ceny | Liczba punktów bazowych od aktualnego bid lub ask. Jeden punkt to 0,01%. Przy 10 bps limit odchylenia ceny wynosi 0,10%. |
| Stop loss | Początkowy próg ruchu ceny przeciwko pozycji, liczony od średniej ceny wykonania wejścia. |
| Próg uruchomienia stopu kroczącego | Korzystna zmiana ceny w procentach od średniej ceny wejścia. Dotknięcie celu uruchamia śledzenie w górę dla long oraz w dół dla short. |
| Odstęp stopu kroczącego | Odległość od najlepszej zaobserwowanej ceny po aktywacji. Kolejne odczyty mogą zacieśnić ochronę. Po wznowieniu automat odczytuje najlepszą cenę i poziom stopu z lokalnej bazy. |
| Maksymalny czas nowej pozycji | Od 60 do 2880 minut w krokach po 15 minut. Termin zapisuje się przy wejściu i obowiązuje również po aktywacji stopu kroczącego. W Bybit Futures pozycję może wcześniej zamknąć ochrona przed naliczeniem fundingu. |
| Kroczący take profit | Dla Futures powyżej 1×. Wybierz odstęp ceny od 0,3% do 3% albo 0, aby pozostawić standardowy stop kroczący. Próg aktywacji uwzględnia wybrany odstęp i bufor kosztów. Zamknięcie obsługuje uruchomiona aplikacja przy bieżących notowaniach. |

Zlecenia mają typ **Limit IOC**. Giełda może wykonać zlecenie w całości, wykonać część lub anulować je bez transakcji. Limit ceny wyznacza najgorszą dopuszczoną cenę tego zlecenia. Przy luce cenowej albo braku płynności próg straty może zostać przekroczony przed wykonaniem zamknięcia. Futures zamyka pozycje z flagą `reduceOnly`. Dźwignię, tryb pozycji i depozytu silnik odczytuje z giełdy przed wejściem. [Typy zleceń Bybit](https://bybit-exchange.github.io/docs/v5/order/create-order) · [Dane pozycji](https://bybit-exchange.github.io/docs/v5/position)

## Rozliczanie zlecenia

| Tryb | Wejście | Wyjście |
| --- | --- | --- |
| Ręczny Spot Demo na Windows | Limit GTC, kupno lub sprzedaż BTC/USDT | Ręczne anulowanie pozostałej ilości |
| Automat Spot Demo lub Live | Limit IOC, kupno za USDT, bez pożyczki | Sprzedaż ilości należącej do automatu |
| Automat Futures Demo lub Live | Limit IOC, long lub short w trybie One-Way lub Hedge | Przeciwny kierunek, zapisany `positionIdx` i `reduceOnly=true` |

Przed wysłaniem aplikacja zapisuje w SQLite identyfikator zlecenia, konto, parę, stronę, ilość i cenę graniczną. Potwierdzenie przyjęcia przez Bybit rozpoczyna sprawdzanie stanu. Po timeoutcie lub restarcie silnik odczytuje to samo zlecenie. Gdy odpowiedź ma inne parametry albo podaje mniejszą ilość wykonaną niż wcześniej, zapis czeka na zgodne dane.

Panel pokazuje ilość potwierdzoną przez giełdę i ilość zamówioną. **Oczekiwanie na wykonania i prowizje** oznacza, że giełda podała stan końcowy, a do zaksięgowania brakuje zgodnej listy wykonań i opłat. Dopiero po rozliczeniu automat aktualizuje pozycję. Wyszukiwanie historii uwzględnia statusy anulowania i odrzucenia. Dostępność starszych rekordów zależy od środowiska i statusu. [Historia zleceń Bybit](https://bybit-exchange.github.io/docs/v5/order/order-list) · [Historia wykonań](https://bybit-exchange.github.io/docs/v5/order/execution)

Każda instalacja prowadzi własną księgę. Windows i Android nie synchronizują identyfikatorów otwartych pozycji. Równoczesne prowadzenie tej samej pary na tym samym rachunku przez dwa urządzenia może spowodować rozbieżność pozycji.

## Stop kroczący

Startując z ceny 100 USDT, przy celu 4% i odstępie 1% cena 104 uruchamia stop kroczący. Stop long jest na 102,96 USDT. Przy wzroście ceny do 106 stop przesuwa się na 104,94 USDT, więc przekracza wcześniejszy cel przed opłatami. Przy cofnięciu ceny do 105 stop pozostaje na 104,94 USDT. Po dotknięciu stopu automat próbuje zamknąć pozycję, także po niewykonaniu pierwszego zlecenia. W short kierunki są odwrotne. Do ochrony stosuje się stronę notowania potrzebną do zamknięcia, czyli bid dla long i ask dla short.

Progi stopu i odstęp są ustalane dla pozycji przy jej otwarciu. Stop działa w uruchomionym silniku PoloqP. Cenę oraz ostateczny wynik netto potwierdza wykonanie giełdy. Limity ekspozycji i dziennej straty oraz wyjście przed fundingiem mają pierwszeństwo również po aktywacji.

## Panele wyników i skanowanych par

W **Automat Bybit** po wybraniu środowiska **Demo** albo **Live**, a następnie **Spot** albo **Futures**, widoczny jest panel **Wyniki automatu**. Pokazuje sumę rozliczonych wyników zamknięć netto, prowizje rzeczywiście potwierdzonych wykonań (zarówno wejścia, jak i wyjścia), rozliczony funding Futures oraz szacunkowy wynik obecnie otwartej pozycji. **Prowizje są już uwzględnione w P&L netto — nie należy ich odejmować drugi raz.** Brak aktualnej ceny daje znak „—” zamiast fikcyjnego zera. Jeśli funding jest w toku, wynik pozostaje wstępny.

W zakładkach **Bybit Demo** oraz **Live · podgląd** osobne karty pokazują wartość portfela USD i saldo USDT z ostatniego odczytu giełdy, a także P&L odczytanych pozycji Futures. Karty „nasz automat” sumują **lokalne wykonania automatu Spot i Futures** w wybranym środowisku. Odczyt salda i automat mogą używać różnych wpisów API albo subkont — użytkownik musi sprawdzić zgodność kont przed porównaniem danych. Nie są to historyczne zyski, opłaty ani wszystkie transakcje całego konta Bybit; także ręczne zlecenia Demo nie są w tych sumach automatu. Lokalna historia zachowuje najwyżej 300 zleceń na rynek i środowisko, więc może nie obejmować początku handlu.

Panel **Skaner rynku · analizowane pary** pokazuje do 48 ocen w **ostatnim zakończonym skanie** wybranego rynku i środowiska. W tabeli znajdują się para, kierunek long/short, prognoza modelu netto, szacunek kosztów oraz status i powód odrzucenia lub dopuszczenia. Skaner pobiera publiczne dane Bybit, ale wyniki i konfiguracja automatu Demo oraz Live pozostają rozdzielone. Nie pokazuje całej listy instrumentów giełdy, tylko te faktycznie rozpatrzone w danym przebiegu. Tabela służy wyłącznie do obserwacji i nie składa zleceń.

## Stan połączenia i rozliczenia

Historia pokazuje zleconą i wykonaną ilość, średnią cenę, prowizję oraz wynik zamknięcia. Dla Spot prowizja w zakupionym aktywie pomniejsza ilość dostępną do sprzedaży. Rozliczenie Futures po terminie funding może oczekiwać na wpis z giełdy. Jeśli pozostałość Spot jest mniejsza od kroku ilości lub minimum zlecenia, środki zostają na rachunku, a ich koszt jest ujmowany w bilansie automatu. Historia pokazuje tę ilość. Wynik dotyczy działań automatu, a otwarta pozycja ma wycenę szacunkową. [Historia wykonań](https://bybit-exchange.github.io/docs/v5/order/execution) · [Rozliczenia konta](https://bybit-exchange.github.io/docs/v5/account/transaction-log)

**Zatrzymaj** wstrzymuje **nowe wejścia**, ale jeśli aktywny automat ma otwartą pozycję lub nierozliczone zlecenie wejścia, silnik działający w tej samej sesji nadal odczytuje giełdę, utrzymuje stop kroczący i próbuje zamknąć pozycję przy spełnieniu warunków ochrony. Panel pokazuje **Nowe wejścia wstrzymane · ochrona pozycji aktywna**. Przed naciśnięciem Zatrzymaj warto sprawdzić, czy zlecenie oczekujące nie zostało już przyjęte przez giełdę. Zlecenia przyjęte przez giełdę mogą się wykonać także później. **Zamknij pozycję automatu** to osobna, potwierdzana akcja. Jeśli odpowiedź na wysyłkę zniknie, odświeżanie sprawdza zlecenie po tym samym identyfikatorze. Nowe wejście czeka, aż Bybit potwierdzi stan. Gdy stan giełdy różni się od zapisu, sprawdź zlecenie, aktywną pozycję i konto w Bybit. Bybit Demo przechowuje historię zleceń przez siedem dni. [Odczyt zleceń Bybit](https://bybit-exchange.github.io/docs/v5/order/open-order) · [Retencja Demo](https://bybit-exchange.github.io/docs/v5/demo)

Schowanie okna do zasobnika utrzymuje działanie silnika oraz ochronę pozycji, również gdy nowe wejścia są wstrzymane. **To ochrona lokalna, a nie zlecenie stop-loss utrzymywane przez Bybit.** Zamknięcie przez **Zakończ aplikację i silnik**, uśpienie Windows, błąd zapisu lub przerwa w połączeniu przerywa bieżącą ochronę. Gdy aplikacja zostanie ponownie uruchomiona z otwartą pozycją, **nie wysyła automatycznie zleceń ochronnych**; panel wyświetla ostrzeżenie. Po sprawdzeniu stanu rachunku wznowienie ochrony wymaga świadomego uruchomienia automatu lub oddzielnej operacji zamknięcia pozycji. Dopóki nie dodamy zweryfikowanego zabezpieczenia utrzymywanego na giełdzie, pozycja nie jest chroniona podczas awarii programu lub internetu.

W katalogu danych `%APPDATA%\PoloqP Trading AI\trading-state` cztery katalogi `exchange-demo-spot`, `exchange-demo-futures`, `exchange-live-spot` i `exchange-live-futures` zawierają osobne bazy. Dziennik aplikacji zapisuje postoje, skany, zmiany stanu i rozliczenia. Klucze i sekrety przechowuje Menedżer poświadczeń Windows.
