# Wersje PoloqP według platformy

Kod źródłowy korzysta ze wspólnej gałęzi `main`, z osobnymi klientami w `desktop/` i `android/`. Obie platformy używają modułów silnika z `backend/`. Windows ma numer z `package.json`. Android ma własne `versionName` i rosnący `versionCode` w `android/build.gradle`.

| Platforma | Lokalizacja paczek | Nazwa pliku | Tag wydania |
| --- | --- | --- | --- |
| Windows 0.14.2 (paczka testowa) | `dist/windows/0.14.2/` | `PoloqP-Trading-AI-Setup-x64-0.14.2.exe` | `windows-v0.14.2` |
| Android 0.7.2 (paczka testowa) | `dist/android/0.7.2/` | `PoloqP-Trading-AI-0.7.2.apk` | `android-v0.7.2` |
| Windows 0.14.1 (paczka testowa) | `dist/windows/0.14.1/` | `PoloqP-Trading-AI-Setup-x64-0.14.1.exe` | `windows-v0.14.1` |
| Windows 0.11.2 (paczka testowa) | `dist/windows/0.11.2/` | `PoloqP-Trading-AI-Setup-x64-0.11.2.exe` | — |
| Android 0.7.0 (paczka testowa) | `dist/android/0.7.0/` | `PoloqP-Trading-AI-0.7.0.apk` | — |
| Android 0.7.1 (paczka testowa) | `dist/android/0.7.1/` | `PoloqP-Trading-AI-0.7.1.apk` | `android-v0.7.1` |
| Android 0.4.1 (paczka testowa) | `dist/android/0.4.1/` | `PoloqP-Trading-AI-0.4.1-debug.apk` | — |
| Windows 0.11.1 (paczka testowa) | `dist/windows/0.11.1/` | `PoloqP-Trading-AI-Setup-x64-0.11.1.exe` | — |
| Android 0.4.0 (paczka testowa) | `dist/android/0.4.0/` | `PoloqP-Trading-AI-0.4.0-debug.apk` | — |
| Windows 0.11.0 (paczka testowa) | `dist/windows/0.11.0/` | `PoloqP-Trading-AI-Setup-x64-0.11.0.exe` | — |
| Windows 0.10.8 | `dist/windows/0.10.8/` | `PoloqP-Trading-AI-Setup-x64-0.10.8.exe` | `windows-v0.10.8` |
| Android Paper 0.3.0 | `dist/android-paper/0.3.0/` | `PoloqP-Trading-AI-Paper-0.3.0-debug.apk` | `android-paper-v0.3.0` |

Na GitHubie każde wydanie testowe ma jeden wariant platformy i jedno powiązanie ze sprawdzonym commitem. Oba wpisy mogą wskazywać wspólną rewizję silnika. Do wydania Windows dołącz instalator EXE, a do wydania Android Paper plik APK. Sumy SHA-256 i zakres testów wpisuj w opisie odpowiedniego wydania. Starsze paczki zachowują dotychczasowe lokalizacje.

Instalator Windows jest niepodpisany. Aktualizację Androida przygotowuje `scripts/package-android.ps1`, który sprawdza certyfikat i tworzy jeden APK dla danej wersji. Zgodny podpis pozwala aktualizować aplikację z zachowaniem jej danych. [Budowanie Androida](../android/README.md#budowanie-lokalne)
