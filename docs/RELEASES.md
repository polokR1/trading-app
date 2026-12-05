# Wersje PoloqP według platformy

Kod źródłowy korzysta ze wspólnej gałęzi `main`, z osobnymi klientami w `desktop/` i `android/`. Obie platformy używają modułów silnika z `backend/`. Windows ma numer z `package.json`. Android ma własne `versionName` i rosnący `versionCode` w `android/build.gradle`.

| Platforma | Lokalizacja paczek | Nazwa pliku | Tag wydania |
| --- | --- | --- | --- |
| Windows 0.15.1 (paczka testowa) | `dist/windows/0.15.1/` | `PoloqP-Trading-AI-Setup-x64-0.15.1.exe` | `windows-v0.15.1` |
| Android 0.8.1 (paczka testowa) | `dist/android/0.8.1/` | `PoloqP-Trading-AI-0.8.1.apk` | `android-v0.8.1` |

Na GitHubie każde wydanie testowe ma jeden wariant platformy i jedno powiązanie ze sprawdzonym commitem. Oba wpisy mogą wskazywać wspólną rewizję silnika. Do wydania Windows dołącz instalator EXE, a do wydania Android Paper plik APK. Sumy SHA-256 i zakres testów wpisuj w opisie odpowiedniego wydania. Starsze paczki zachowują dotychczasowe lokalizacje.

Instalator Windows jest niepodpisany. Aktualizację Androida przygotowuje `scripts/package-android.ps1`, który sprawdza certyfikat i tworzy jeden APK dla danej wersji. Zgodny podpis pozwala aktualizować aplikację z zachowaniem jej danych. [Budowanie Androida](../android/README.md#budowanie-lokalne)
