# PoloqP · Test horyzontu prognozy i przerwy po stop lossie

## Zakres

Próba obejmuje publiczne świece Bybit od 25 października do 2 grudnia 2026 r. Koniec każdego okresu jest wyłączony. Daty graniczne przypadają o północy UTC. Główny koszyk zawiera BTC, ETH, SOL, XRP, LINK, NEAR, ARB i AVAX w parach USDT. Dane obejmują 64 752 świece 15-minutowe, w tym 399 świec rozgrzewki na parę i rynek, oraz 1 032 rozliczenia fundingu Futures. Test wrażliwości obejmuje osobno VANA oraz koszyk dziewięciu par z VANA. [Świece Bybit](https://bybit-exchange.github.io/docs/v5/market/kline) · [Historia fundingu Bybit](https://bybit-exchange.github.io/docs/v5/market/history-fund-rate)

Każda konfiguracja w każdym okresie zaczyna od 10 000 wirtualnych USDT i niskiego ryzyka. Wszystkie kwoty w tabelach są po prowizjach, przy założonym spreadzie 0,06% lub 0,16% oraz rozliczeniu historycznego fundingu Futures. Wynik netto obejmuje końcową wycenę otwartych pozycji z kosztem wyjścia. Obsunięcie pochodzi z wycen na granicach świec.

Prognoza bazowa obejmuje 60 minut, a limit pozycji wynosi 60 minut. Horyzont prognozy 30 lub 120 minut zmienia etykiety, odstęp między symulowanymi transakcjami walidacji i moment zakończenia pojedynczej próby walidacyjnej. Limit pozycji 120 lub 240 minut zmienia regułę zamknięcia w portfelu. Porównano też ocenę nowych wejść co 15, 30 lub 60 minut, przerwę 60 lub 240 minut po stop lossie, filtr trendu BTC i ETH, próg oczekiwanej przewagi 0,15%, stop loss 1,5% i 2,5%, a w Futures osobno long i short. Posiadane pozycje są wyceniane na każdej świecy również w wariantach z rzadszą oceną wejść.

Kandydat do dalszej próby miał osiągnąć co najmniej sześć zamknięć, dodatni wynik lepszy od bazy i obsunięcie najwyżej takie jak w bazie przy obu spreadach w pierwszym okresie 25.10–15.11. Kryterium wstępnej selekcji służy ograniczeniu liczby wariantów. Dwa późniejsze okresy oddzielono od decyzji o wyborze. Większość dat do 27 listopada była już objęta wcześniejszymi eksperymentami PoloqP. Kolejny niezależny test wymaga danych po ustaleniu konfiguracji. [Ryzyko dopasowania w testach historycznych](https://escholarship.org/uc/item/4w1110bb)

## Wyniki koszyka podstawowego

Żaden z 14 wariantów Spot ani 16 wariantów Futures, licząc warianty bazowe, nie dostarczył konfiguracji spełniającej kryteria wyboru. W Spot wariant bazowy miał zero wejść, a prognoza 120-minutowa generowała transakcje tylko w pierwszym okresie. W Futures prognoza 120-minutowa generowała więcej sygnałów, lecz oba późniejsze okresy zakończyły się stratą przy obu spreadach.

| Futures Paper | Spread | 25.10–15.11 | 15.11–27.11 | 27.11–02.12 |
|---|---:|---:|---:|---:|
| Baza 60 min | 0,06% | +40,75 | +15,91 | −27,73 |
| Baza 60 min | 0,16% | −7,99 | 0,00 | 0,00 |
| Prognoza 120 min | 0,06% | −26,96 | −181,54 | −17,36 |
| Prognoza 120 min | 0,16% | +24,42 | −102,67 | −51,23 |
| Prognoza i czas pozycji 120 min | 0,06% | +39,06 | −247,59 | −64,90 |
| Prognoza i czas pozycji 120 min | 0,16% | +121,19 | −123,21 | −68,56 |

Sama zmiana czasu pozycji na 120 lub 240 minut pogorszyła wynik Futures w obu późniejszych okresach przy spreadzie 0,06%. Przerwa po stop lossie nie zablokowała wejść w koszyku podstawowym. W Futures przetestowano również wyłącznie long i wyłącznie short. Wyniki w pierwszym okresie nie powtórzyły się w najnowszym.

## Przerwa po stop lossie w Spot

Poniższy wynik z 27.11–02.12 był identyczny dla samego VANAUSDT i dla koszyka dziewięciu par. We wszystkich wariantach Spot faktycznie obracano wyłącznie VANAUSDT. Test szerszego koszyka potwierdza zachowanie w tej konfiguracji skanera. Próba nadal obejmuje jeden instrument z wejściami.

| Przerwa | Netto przy 0,06% | Zamknięcia | Obsunięcie | Netto przy 0,16% | Zamknięcia | Obsunięcie |
|---|---:|---:|---:|---:|---:|---:|
| 0 min | +28,97 | 10 | 1,31% | +5,21 | 8 | 0,98% |
| 60 min | +71,42 | 6 | 0,66% | −18,49 | 6 | 1,12% |
| 240 min | +104,69 | 5 | 0,46% | +14,47 | 5 | 0,80% |

Wariant 240 minut jest hipotezą do przyszłej próby Paper równolegle z bazą. Próba powinna porównać wynik po kosztach, obsunięcie, zamknięcia i koncentrację na jednej parze. Pięć zamknięć z jednego instrumentu daje ograniczoną podstawę do oceny strategii. W Futures przerwa nie wpłynęła na wyniki także w koszyku dziewięciu par.

## Ograniczenia i odtworzenie

Próba używa 15-minutowego przybliżenia wykonania, stałych spreadów, aktualnych wymagań instrumentów i założenia ciągłej pracy. Pomija historyczną głębokość arkusza, poślizg z rzeczywistych zleceń, wiadomości, open interest i okresy offline. Prognozowany koszt Futures przy wejściu nadal korzysta z godzinnego założenia, a rozliczony funding zależy od faktycznego symulowanego czasu pozycji. Walidacja modelu obejmuje 80 świec przy wszystkich horyzontach. Przy 30, 60 i 120 minutach mieści się w niej maksymalnie odpowiednio 39, 19 i 9 niepokrywających się prób. Koszyk wybrano z dostępnych instrumentów i wynik dotyczy tych par.

Skrypt przyjmuje folder z zapisami `bybit-v1-*.json` w formacie `paper-backtest-data.js`. Raport JSON przechowuje założenia, skróty SHA-256 źródeł, transakcje i wyceny. Użyj świeżego katalogu wyników, aby zachować wcześniejsze raporty. Opcja `expanded` wymaga danych ośmiu par oraz VANA w folderze wejściowym.

```powershell
node scripts/paper-horizon-study.js .runtime/paper-horizon-20261202/data .runtime/horizon-replay spot
node scripts/paper-horizon-study.js .runtime/paper-horizon-20261202/data .runtime/horizon-replay linear
node scripts/paper-horizon-study.js .runtime/paper-horizon-20261202/vana-data .runtime/horizon-replay spot vana
node scripts/paper-horizon-study.js .runtime/paper-horizon-20261202/vana-data .runtime/horizon-replay linear vana
node scripts/paper-horizon-study.js .runtime/paper-horizon-20261202/expanded-data .runtime/horizon-replay spot expanded
node scripts/paper-horizon-study.js .runtime/paper-horizon-20261202/expanded-data .runtime/horizon-replay linear expanded
```
