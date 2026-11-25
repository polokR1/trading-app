# Weryfikacja Windows 0.5.0 · 19 listopada 2026

`npm test` uruchomił 82 testy. Przeszły wszystkie. Obejmują dobór par, wycenę po bid/ask, obie prowizje, próg obsunięcia, brak sygnału po kosztach, opóźnione i niepełne notowania oraz przywrócenie pozycji i historii po restarcie. Testy modelu obejmują rozdzielenie danych treningowych i walidacyjnych oraz świecę, która dotyka jednocześnie progu zysku i straty. `npm run check` sprawdził składnię 32 plików JavaScript. `npm audit --audit-level=high` zgłosił zero podatności.

`npm run smoke:auto` przetestował Auto Paper w oknie Windows z wykorzystaniem publicznych notowań, świec i komunikatów Bybit. O 23:43:33 czasu warszawskiego skaner odczytał 388 aktywnych par USDT Spot. Filtr obrotu i spreadu przepuścił 71 par, a model ocenił osiem z nich. Aplikacja pokazała 18 komunikatów i nie otworzyła pozycji. Kolejne notowanie odebrała po schowaniu okna do zasobnika, o 23:43:41. Automatyczne kupno, sprzedaż, prowizje i rachunkowość potwierdzono osobno na ustalonych danych testowych.

`npm run smoke:market -- --auto` zweryfikował też wcześniejszą zakładkę z rynkowymi cenami BTCUSDT. Próba odczytała rzeczywiste ceny Spot i Futures oraz wykonała lokalne otwarcia i zamknięcia po odpowiednich cenach. Zlecenia giełdowe z Bybit Demo i Live zostały odrzucone.

Gotowy program Windows 0.5.0 otwarto z tymczasowym profilem wcześniej zapisanym w wersji 0.4.0. Odzyskał ustawienia i transakcję Paper. Odczytał też aktualne publiczne dane w Auto Paper, zapisał profil ryzyka i po zakończeniu podczas aktywnego skanowania uruchomił się z zatrzymanym automatem. Test uruchomił gotowy program z systemową ścieżką bez Node.js. Ze względu na istniejące skróty Windows wykonano test zgodności danych z użyciem rozpakowanego programu. Przełączenie skrótów przez instalator 0.5.0 pozostaje do osobnego sprawdzenia.

Ta próba sprawdza działanie programu oraz jego połączenie z publicznym API. Do oceny rentowności potrzebna jest dłuższa próba, uwzględniająca m.in. zmienność rynku i model wykonania z głębokością arkusza.
