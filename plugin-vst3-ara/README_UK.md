# New_Melodyne (BravoUA) — Windows VST3 / ARA2 та Standalone

Ця папка містить готовий C++-проєкт **JUCE 8 + Celemony ARA2 SDK + WebView2**, який загортає веб-редактор у нативний плагін **VST3 (з підтримкою ARA2)** та окремий **Standalone (.exe)** для Windows (і **AU** на macOS).

## Як це працює в REAPER
- REAPER передає аудіо-айтеми напряму в плагін через **ARA2** (`ARAAudioSourceReader`).
- Плагін відкриває знайомий інтерфейс редактора всередині вбудованого **WebView2** (Edge Chromium).
- Після правок натисніть **«Застосувати в DAW»** у верхній панелі — відредагований аудіобуфер миттєво передається в `ARAPlaybackRenderer`, синхронізується з таймлайном REAPER і зберігається всередині `.rpp`-проєкту.

## Вимоги для локальної збірки на Windows
1. **Visual Studio 2022 Community** (безкоштовно) з компонентом **«Desktop development with C++»**
2. **CMake 3.22+** (додати в `PATH`)
3. **Git for Windows**
4. **Node.js LTS** (для збірки інтерфейсу `dist/`)

> Під час першого запуску CMake автоматично завантажить **JUCE 8.0.6**, офіційний **Celemony ARA_SDK (2.2.0)** та пакет **Microsoft.Web.WebView2** — вручну нічого качати не потрібно.

## Кроки збірки
1. Завантажте весь проєкт із AI Studio (або переконайтеся, що папка `plugin-vst3-ara` лежить у корені проєкту поруч із `package.json`).
2. Запустіть **`plugin-vst3-ara\build-windows.bat`** (від імені адміністратора, щоб автоматично скопіювати `.vst3`).
3. Готові файли з’являться у:
   - `plugin-vst3-ara\build\Melodyne5Editor_artefacts\Release\VST3\New_Melodyne.vst3`
   - `plugin-vst3-ara\build\Melodyne5Editor_artefacts\Release\Standalone\New_Melodyne.exe`
4. У **REAPER**: **Options → Preferences → Plug-ins → VST → Re-scan → Re-scan VST paths for new/modified plug-ins**.
5. У браузері плагінів він з’явиться в спільній папці **Developers → BravoUA** як **VST3: New_Melodyne** (для всіх майбутніх плагінів використовуйте ті самі `COMPANY_NAME "BravoUA"` і `PLUGIN_MANUFACTURER_CODE BrUA`, щоб вони групувались разом).

## Збірка в хмарі без Visual Studio (GitHub Actions)
Якщо ви синхронізуєте проєкт із GitHub, у репозиторії вже додано воркфлоу `.github/workflows/build-vst3-windows.yml`. Відкрийте вкладку **Actions → Build Windows VST3/ARA → Run workflow** і завантажте готовий архів з `New_Melodyne.vst3`.

## Примітка щодо форматів
- **VST3 + ARA2 + Standalone (Windows x64)** — підтримується повністю.
- **AU (macOS)** — збирається через той самий `CMakeLists.txt` на Mac із Xcode.
- **AAX (Pro Tools)** — потребує пропрієтарного Avid AAX SDK та цифрового підпису PACE.
