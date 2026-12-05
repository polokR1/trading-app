# PoloqP Trading AI na Androidzie

Wersja 0.8.1 ma siedem kart handlu. Ekran główny pokazuje stan ochrony pozycji po wstrzymaniu nowych wejść. Na karcie Demo wybierasz zwykłe strategie lub scalping. W Live wybierasz model i limity, a każdą sesję uruchamiasz oraz potwierdzasz na telefonie. Aktualizacja korzysta z jednego APK z dotychczasowym identyfikatorem i podpisem.


W wersji 0.7.2 panel Demo i Live uzgadnia czas podpisu z Bybit. Przy błędzie czasu sprawdź połączenie oraz automatyczną datę i godzinę w ustawieniach urządzenia. Panel rozróżnia zapis klucza od wyniku sprawdzenia połączenia. Po zapisaniu klucza wybierz **Sprawdź połączenie**. Panel pokazuje etap, przyczynę, kod Bybit, gdy został zwrócony, i godzinę sprawdzenia.

Wersja 0.6.0 dodaje **Market Intelligence**: wiadomości, kalendarz makroekonomiczny, niezależny obserwator do pięciu par Spot/Futures i lokalne badanie reakcji. Można go uruchomić bez uruchamiania automatów. Po zatrzymaniu procesu wymaga ręcznego wznowienia. [Instrukcja i ograniczenia](../docs/MARKET-INTELLIGENCE.md).

Wersja 0.4.1 naprawia obsługę jednoliterowych par USDT w treningu i pamięci strategii. Panel strategii pokazuje też błędy zapisu lokalnych danych.

Wersja 0.4.0 dodaje wybór strategii Paper oraz **Trening Poloq** z publicznych transakcji Bybit. Możesz wybrać Spot lub Futures, 1, 3, 7 albo 30 pełnych dni UTC oraz ruch po 15, 30 lub 60 minutach. Wyniki pozostają w SQLite i można przeglądać je według godzin i dni tygodnia UTC.

Panel **Bybit Global Live** ma osobne od Paper limity i klucz handlowy zapisany z użyciem Android Keystore. Wybierz rynek, zapisz limity i ręcznie potwierdź zgodę na Poloq przy rozpoczęciu sesji. Automat po restarcie wymaga ponownego potwierdzenia. Wstrzymanie odcina nowe wejścia. Stop-loss i trailing-stop wymagają działającej aplikacji i połączenia z internetem. [Zasady działania Poloq](../docs/POLOQ-STRATEGY.md)

Wersja testowa uruchamia automaty papierowe Spot i Futures na urządzeniu. Każdy rynek można włączyć i zatrzymać oddzielnie. Powiadomienie zawiera przycisk zatrzymujący wszystkie symulacje. Po uruchomieniu silnika ekran pokazuje ostatnie notowanie, symulowany kapitał, dostępne saldo, zrealizowany wynik oraz liczbę pozycji i transakcji.

Ekran pokazuje zapisany poziom ryzyka, minimalny obrót, maksymalny spread, liczbę par do analizy oraz limit czasu nowych pozycji dla każdego rynku. Spot ma też opcjonalny cel zysku w ciągu 24 godzin. Aby zmienić ustawienia, wystarczy zatrzymać wybrany automat. Poziom ryzyka i parametry mają osobne przyciski zapisu. Obie zmiany są zapisywane lokalnie przez wspólny silnik.

Sekcja **Porównanie Spot Paper** uruchamia dwie próby na osobnych portfelach symulacji. Wariant 240 min blokuje powrót na tę samą parę przez cztery godziny po zamknięciu pozycji przez stop loss. Osobny przycisk zatrzymuje obie próby. Wynik netto, liczba zamkniętych pozycji, maksymalne obsunięcie i liczba świec z blokadą powrotu są widoczne osobno dla każdej próby.

Wersja 0.2.2 dodaje przycisk **Powiadomienia** na głównym ekranie. Możesz osobno włączyć alerty o otwarciu lub zamknięciu symulowanej pozycji i alerty o osiągnięciu limitu obsunięcia. Obie opcje są domyślnie wyłączone, a wybór zapisuje się na urządzeniu. Alerty wymagają zgody Androida i włączonej kategorii powiadomień. Stałe powiadomienie pracującego silnika nadal zapewnia dostęp do przycisku **Zatrzymaj wszystkie**. [Uprawnienia do powiadomień](https://developer.android.com/develop/ui/views/notifications/notification-permission)

Wersja 0.3.0 udostępnia **Wyniki Spot** i **Wyniki Futures**. Każdy widok pokazuje stan z chwili otwarcia, bieżące pozycje i historię do 250 zapisanych zamknięć. Historia obejmuje ceny wejścia i wyjścia, powód wyjścia oraz rozbicie wyniku na wynik brutto, prowizje i funding w Futures. Oczekujące rozliczenia fundingu są oznaczone także przy zamkniętej pozycji.

Android uruchamia wspólny silnik `TradingService` i pobiera publiczne notowania, świece, dane o kontraktach i komunikaty Bybit przez HTTPS. Aplikacja zapisuje stan modeli w prywatnym katalogu SQLite. Po zamknięciu procesu lub restarcie urządzenia można ręcznie wznowić automat z zapisanym stanem. APK zawiera środowisko Node dla `arm64-v8a` i `x86_64`, w wariancie Javet z obsługą Unicode. [Javet dla Androida](https://www.caoccao.com/Javet/tutorial/basic/installation.html#dependencies-android).

Po osiągnięciu limitu obsunięcia Futures Paper nowe wejścia są wstrzymane. Po zamknięciu pozycji i rozliczeniu finansowania przycisk **Nowa sesja ryzyka Futures** pozwala jawnie potwierdzić nową sesję. Bieżące saldo staje się punktem odniesienia dla obsunięcia. Historia i zrealizowany wynik pozostają zapisane.

## Budowanie lokalne

Użyj JDK 17 i Android SDK z platformą API 36. Ustaw `ANDROID_HOME` lub otwórz folder `android` w Android Studio i wskaż lokalizację SDK.

```powershell
Set-Location android
.\gradlew.bat assembleDebug lintDebug
Set-Location ..
node --test android/tests/paper-runtime.test.cjs
```

Kompilacja deweloperska trafia do `android/build/outputs/apk/debug/`. Do aktualizacji telefonu służy jeden plik `PoloqP-Trading-AI-<wersja>.apk` w `dist/android/<wersja>/`.

Uruchom `./scripts/package-android.ps1` z katalogu repozytorium. Skrypt używa stałego klucza aktualizacji w `%USERPROFILE%/.android/poloqp-trading-ai.keystore`. Hasła przekazuje się lokalnie w zmiennych `POLOQP_ANDROID_STORE_PASSWORD` i `POLOQP_ANDROID_KEY_PASSWORD`. Skrypt porównuje podpis APK z certyfikatem aktualizowanej aplikacji przed skopiowaniem pliku. Gotowe, podpisane APK można zweryfikować i zapisać pod nazwą wydania za pomocą parametru `-InputApk`. [Wydania według platformy](../docs/RELEASES.md)

Informacje licencyjne Javet, Node.js i V8 w `src/main/assets/notices/javet` pochodzą z archiwum Javet Android Node i18n w wersji 6.0.4.

## Praca przy wygaszonym ekranie

Automat uruchamia usługę Androida z powiadomieniem i utrzymuje procesor aktywny podczas wybranej sesji. Głębokie uśpienie Doze, ograniczenia producenta, utrata sieci lub zatrzymanie aplikacji przez Androida mogą przerwać dostęp do danych albo pracę silnika. [Ograniczenia Doze i App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby), [usługi pierwszoplanowe](https://developer.android.com/develop/background-work/services/fgs/service-types).
