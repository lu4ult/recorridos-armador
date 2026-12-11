@echo off
title Recorridos - servidor
cd /d "%~dp0"
echo Abri http://localhost:3800 en el navegador. Para apagarlo, cerra esta ventana.
echo.
node server.js
pause
