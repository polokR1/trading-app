# Weryfikacja Windows 0.4.0 · 19 listopada 2026

W pełnym zestawie `npm test` przeszły 62 testy. `npm run check` sprawdził składnię 25 plików JavaScript. `npm audit --audit-level=high` zgłosił zero podatności w pakietach npm.

Testy obejmują osobne bazy obu trybów Paper, bid/ask przy wykonaniu, obliczenie prowizji i wyniku, zachowanie starego rachunku, anulowanie oczekujących żądań, wstrzymanie automatu po restarcie oraz odmowę wykonania przy braku aktualnego kursu. Dwa przypadki znalezione w przeglądzie odtworzono testami, które najpierw nie przeszły. Cofnięcie zegara nie przywraca ważności kursu. Zapis ostrzejszego limitu bez świeżego notowania nie utrwala blokady na podstawie starej wyceny.

`npm run smoke:market` otworzył program w Electronie na Windows i pobrał oba rynki przez publiczne API. W próbie z 23:01:59 czasu warszawskiego program wykonał następujące lokalne transakcje. Otwarcie i zamknięcie używały tej samej próbki arkusza.

| Rynek BTCUSDT | Otwarcie w USDT | Zamknięcie w USDT | Symulowany PnL netto w USDT |
| --- | ---: | ---: | ---: |
| Spot, kupno i sprzedaż | 61 681,90 | 61 681,80 | −2,00161960 |
| Futures USDT, krótka pozycja | 61 655,00 | 61 655,10 | −1,10162282 |

Również gotowy `PoloqP Trading AI.exe` uruchomił się z systemową ścieżką bez Node.js. Pobrał publiczne ceny obu rynków, wykonał lokalne transakcje, zapisał osobne historie i po restarcie wymagał nowych cen oraz jawnego włączenia odświeżania.

Próba instalatora w osobnym katalogu wykonała aktualizację z 0.3.1 do 0.4.0. Potwierdzono jeden wpis programu w Windows, oba skróty, zachowaną konfigurację i transakcję ze starego Paper oraz nową bazę cen rynkowych. Zainstalowana wersja powtórzyła odczyt i symulowane transakcje w obu rynkach, odczytała stan poświadczenia za pomocą dołączonego modułu Windows i zakończyła pracę. Deinstalator usunął kopię testową. Plik instalatora nie ma podpisu Authenticode.

Weryfikacja odczytu Bybit Demo obejmuje podpisywanie i walidację w testach, odrzucenie klucza z prawem zapisu, brak ujawniania sekretów oraz odczyt pustego wpisu w Windows z gotowej aplikacji. Na tym komputerze nie znaleziono skonfigurowanego poświadczenia Demo. Odczyt rzeczywistego salda i pozycji wymaga próby z obsługiwanym kluczem tylko do odczytu. Nie wysłano żadnego zlecenia do giełdy.
