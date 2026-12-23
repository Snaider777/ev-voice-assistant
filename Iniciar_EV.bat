@echo off
title EV - Asistente Personal
chcp 65001 > nul
cd /d "%~dp0"
cls
echo ========================================================
echo   Iniciando EV (Asistente Personal Inteligente)
echo ========================================================
echo.

:: 0. Mantener al dia los accesos directos del Escritorio (ruta e icono), en segundo plano
start "" /b powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "scripts\create-shortcut.ps1" > nul 2>&1

:: 1. Modelo de lenguaje local (Ollama): iniciarlo si no responde
powershell -NoProfile -NonInteractive -Command "try { Invoke-RestMethod http://127.0.0.1:11434/api/tags -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
    where ollama > nul 2>&1
    if not errorlevel 1 (
        echo [EV] Iniciando Ollama - modelo de lenguaje local...
        start "Ollama" /min ollama serve
    ) else (
        echo [EV] Aviso: Ollama no esta instalado o no esta en el PATH. EV funcionara sin LLM local.
    )
)

:: 2. Interfaz de escritorio (Electron instalado en apps\desktop)
if exist "apps\desktop\node_modules\.bin\electron.cmd" (
    echo [EV] Abriendo la interfaz de EV...
    start "" "apps\desktop\node_modules\.bin\electron.cmd" apps\desktop
) else (
    echo [EV] Falta instalar la interfaz. Ejecuta una vez: npm run desktop:install
)

:: 3. Motor de EV (voz Vosk + Whisper, herramientas, LLM)
call npx tsx src/index.ts
set EV_EXIT=%errorlevel%

:: 4. Codigo 3: EV ya estaba abierto. La interfaz es del otro motor, asi que no se cierra
if "%EV_EXIT%"=="3" (
    timeout /t 5 > nul 2>&1
    exit /b 3
)

:: 5. Al cerrar el motor, cerrar tambien la interfaz. Si fallo, dejar el motivo a la vista
taskkill /F /IM electron.exe /FI "WINDOWTITLE eq EV*" > nul 2>&1
if not "%EV_EXIT%"=="0" pause
exit /b %EV_EXIT%
