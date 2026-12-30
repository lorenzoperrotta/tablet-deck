@echo off
rem Detiene el servidor del deck y sus helpers.
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*tablet-deck*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Get-Process deckhelper,mediahelper -ErrorAction SilentlyContinue | Stop-Process -Force"
echo Deck detenido.
