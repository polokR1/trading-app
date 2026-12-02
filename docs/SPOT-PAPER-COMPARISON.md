# Porównanie Spot Paper

Wybierz **Porównanie Spot Paper** na karcie Auto Paper w Windows lub na głównym ekranie Android Paper. Przycisk uruchamia dwie lokalne symulacje. Każda zaczyna od 10 000 wirtualnych USDT, tego samego niskiego ryzyka, prognozy i limitu pozycji 60 minut. Skaner i notowania są wspólne dla obu portfeli. W wariancie 240 min kolejne wejście na tej samej parze jest zablokowane przez cztery godziny od wyjścia typu stop loss. Zwykłe zamknięcie po celu lub czasie pozycji nie aktywuje przerwy.

Stan obu portfeli jest zapisywany w jednej transakcji SQLite w `paper-spot-study/state.sqlite`. Portfele zwykłego Spot Paper i Futures Paper pozostają odrębne. Możesz zatrzymać porównanie i wrócić do tej samej próby. Proces otwiera stan po restarcie i pozostaje zatrzymany do ręcznego wznowienia. Każdy portfel przestrzega własnego limitu obsunięcia 3%. Gdy oba zakończą pracę z powodu limitu, podgląd pokazuje końcowe wyniki.

| Pole | Znaczenie |
| --- | --- |
| Netto | Kapitał według świeżego bid pomniejszony o początkowe 10 000 USDT, z opłatami wejścia i szacowaną opłatą wyjścia. Przy otwartej pozycji bez aktualnej ceny panel pokazuje kreskę. |
| Zamknięcia | Liczba symulowanych zamknięć od początku próby. |
| Maksymalne obsunięcie | Największy zaobserwowany spadek wyceny od wcześniejszego szczytu kapitału. |
| Świece z blokadą | Liczba okresów 15-minutowych, w których przerwa odrzuciła co najmniej jednego kwalifikującego się kandydata przy dostępnym miejscu w portfelu. |

Porównanie pracuje wyłącznie na środkach Paper. Windows i Android zapisują wyniki lokalnie na swoich urządzeniach. Oddzielne uruchomienia należy oceniać względem ich czasu startu, notowań i przerw w działaniu. [Podstawa eksperymentu](PAPER-HORIZON-STUDY.md)
