# scripts/launch-brave.ps1  (npm run brave)
# Abre Brave en modo EV con tus cuentas. Toda la lógica vive en Abrir_Brave_Para_EV.bat
# (cierre ordenado de Brave si está abierto sin el modo EV, puerto 9222 solo local).
$root = Split-Path -Parent $PSScriptRoot
& (Join-Path $root "Abrir_Brave_Para_EV.bat")
