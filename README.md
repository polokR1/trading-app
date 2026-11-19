# PoloQP Trading Demo

Prototyp panelu bota Bybit. Uruchom `index.html` przez dwukrotne kliknięcie w Eksploratorze Windows. Panel otworzy się w przeglądarce i działa offline, bez instalacji, konta i kluczy API.

## Pierwsze uruchomienie

1. Wybierz Spot albo Futures USDT. Każdy rynek startuje z własnym saldem 10 000 wirtualnych USDT.
2. Ustaw ryzyko i wartość pozycji. W Futures możesz wybrać dźwignię.
3. Otwórz pozycję przyciskiem Kup, Long lub Short. Użyj przycisku „Następny krok” albo „Uruchom rynek”, aby zmieniać kurs.
4. Aby przetestować bota, wybierz strategię, zaznacz „Automatyczne zlecenia demo” i uruchom rynek.
5. W historii sprawdzisz zysk lub stratę netto i prowizje każdej zamkniętej pozycji. Bieżąca wartość konta uwzględnia szacowaną prowizję zamknięcia.

Symulator generuje deterministyczny kurs BTC/USDT. Stawki prowizji są przykładowe: 0,10% Spot i 0,055% Futures na każde wykonanie. Stop loss jest ustawiony 2% od ceny wejścia, a take profit 4%. Zlecenia wykonują się po cenie danego kroku, więc skok kursu może zwiększyć stratę ponad kwotę planowaną. Po spadku salda do 95% poziomu początkowego lub niżej moduł ryzyka blokuje nowe pozycje. Dźwignia zmienia rezerwowany depozyt i nie zwiększa wybranej wartości pozycji. Symulator dopuszcza jedną pozycję na rynek. Odświeżenie strony zeruje sesję. Model Futures pomija funding, likwidację oraz wymagania depozytu utrzymania.

## Kod

- `engine.js` zawiera rozliczenia, limity ryzyka i sygnały strategii.
- `index.html`, `style.css` i `app.js` tworzą panel i sterują symulacją.
- Możesz podać własne ceny metodą `advance` przy rozbudowie symulatora.

Pierwszym etapem integracji z giełdą mogą być dane rynkowe i osobny adapter do Bybit Demo Trading. Obecna wersja nie łączy się z żadnym API giełdy.
