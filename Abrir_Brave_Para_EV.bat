@echo off
chcp 65001 > nul
cd /d "%~dp0"
echo ========================================================
echo   Abriendo Brave en modo EV (tus cuentas y pestanas)
echo ========================================================
echo.

:: 1. Si Brave ya esta en modo EV (puerto local 9222), no hacer nada
powershell -NoProfile -NonInteractive -Command "try { Invoke-RestMethod http://127.0.0.1:9222/json/version -TimeoutSec 1 | Out-Null; exit 0 } catch { exit 1 }"
if not errorlevel 1 (
    echo [EV] Brave ya esta en modo EV.
    exit /b 0
)

:: 2. Si Brave esta abierto sin el modo EV, cerrarlo de forma ORDENADA (como la X: restaura pestanas)
tasklist /FI "IMAGENAME eq brave.exe" 2>nul | find /I "brave.exe" > nul
if not errorlevel 1 (
    echo [EV] Cerrando Brave para reabrirlo en modo EV. Tus pestanas se restauran...
    taskkill /IM brave.exe > nul 2>&1
    timeout /t 4 /nobreak > nul
    tasklist /FI "IMAGENAME eq brave.exe" 2>nul | find /I "brave.exe" > nul
    if not errorlevel 1 taskkill /F /T /IM brave.exe > nul 2>&1
    timeout /t 1 /nobreak > nul
)

:: 3. Abrir Brave con el puerto de control SOLO local (sin --remote-allow-origins por seguridad)
set "BRAVE=C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
if not exist "%BRAVE%" set "BRAVE=%LOCALAPPDATA%\BraveSoftware\Brave-Browser\Application\brave.exe"
if not exist "%BRAVE%" (
    echo [EV] No encontre Brave instalado.
    exit /b 1
)
echo [EV] Abriendo Brave con tus cuentas activas...
start "" "%BRAVE%" --remote-debugging-port=9222 --restore-last-session
exit /b 0
