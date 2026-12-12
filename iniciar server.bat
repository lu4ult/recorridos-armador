@echo off
title Recorridos - servidor
cd /d "%~dp0"
set URL=http://localhost:3800

rem Abre Chrome con la pagina apenas el servidor responde (espera hasta 60 s, en segundo plano)
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 120; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 $env:URL | Out-Null; break } catch { Start-Sleep -Milliseconds 500 } }; Start-Process chrome $env:URL"

echo Abriendo %URL% en Chrome. Para apagar el servidor, cerra esta ventana.
echo.
node server.js
pause
