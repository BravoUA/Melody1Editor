@echo off
setlocal enabledelayedexpansion

echo ============================================================
echo   Melodyne 5 Editor - Windows VST3 / ARA2 / Standalone Build
echo ============================================================
echo.

cd /d "%~dp0"

where cmake >nul 2>&1
if errorlevel 1 (
    echo [ERROR] CMake not found. Install CMake 3.22+ and reopen terminal.
    pause
    exit /b 1
)

where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Git not found. Install Git for Windows and reopen terminal.
    pause
    exit /b 1
)

if not exist "Resources" mkdir "Resources"

if exist "..\package.json" (
    where npm >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] Node.js / npm not found. Install Node.js LTS from https://nodejs.org
        pause
        exit /b 1
    )
    echo [1/4] Building React UI frontend...
    pushd ..
    if not exist "node_modules" call npm install
    call npm run build
    if errorlevel 1 (
        popd
        echo [ERROR] Frontend build failed.
        pause
        exit /b 1
    )
    popd

    echo [2/4] Packing dist/ into Resources\webui.zip...
    if exist "Resources\webui.zip" del /f /q "Resources\webui.zip"
    pushd "..\dist"
    cmake -E tar cf "..\plugin-vst3-ara\Resources\webui.zip" --format=zip .
    popd
) else if exist "dist\index.html" (
    echo [2/4] Packing local dist/ into Resources\webui.zip...
    if exist "Resources\webui.zip" del /f /q "Resources\webui.zip"
    pushd "dist"
    cmake -E tar cf "..\Resources\webui.zip" --format=zip .
    popd
) else if not exist "Resources\webui.zip" (
    echo [ERROR] Could not find ..\package.json, dist\index.html, or Resources\webui.zip.
    echo Place this plugin-vst3-ara folder inside the exported project root ^(next to package.json^).
    pause
    exit /b 1
)

echo [3/4] Configuring CMake ^(downloads JUCE 8, ARA2 SDK, WebView2^)...
cmake -B build -G "Visual Studio 17 2022" -A x64
if errorlevel 1 (
    echo [ERROR] CMake configure failed. Ensure Visual Studio 2022 with "Desktop development with C++" is installed.
    pause
    exit /b 1
)

echo [4/4] Compiling VST3 ^(with ARA2^) and Standalone ^(Release x64^)...
cmake --build build --config Release --target Melodyne5Editor_VST3 Melodyne5Editor_Standalone -- /m
if errorlevel 1 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
)

set "VST3_OUT=%~dp0build\Melodyne5Editor_artefacts\Release\VST3\Melodyne 5 Editor.vst3"
set "EXE_OUT=%~dp0build\Melodyne5Editor_artefacts\Release\Standalone\Melodyne 5 Editor.exe"

echo.
echo Build succeeded!
echo   VST3 (ARA2): %VST3_OUT%
echo   Standalone : %EXE_OUT%
echo.

if exist "%VST3_OUT%" (
    echo Copying VST3 to C:\Program Files\Common Files\VST3\ ...
    if not exist "C:\Program Files\Common Files\VST3" mkdir "C:\Program Files\Common Files\VST3" 2>nul
    xcopy /E /I /Y /Q "%VST3_OUT%" "C:\Program Files\Common Files\VST3\Melodyne 5 Editor.vst3\" >nul 2>&1
    if errorlevel 1 (
        echo [NOTE] Run this script as Administrator to copy automatically, or copy manually:
        echo        "%VST3_OUT%"  -^>  "C:\Program Files\Common Files\VST3\"
    ) else (
        echo Installed into C:\Program Files\Common Files\VST3\Melodyne 5 Editor.vst3
    )
)

echo.
echo Open REAPER -^> Options -^> Preferences -^> Plug-ins -^> VST -^> Re-scan.
pause
