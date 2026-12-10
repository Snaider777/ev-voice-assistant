# scripts/create-shortcut.ps1
# Crea (o actualiza) los accesos directos de EV en el Escritorio:
#   - "Iniciar EV"  -> Iniciar_EV.bat (motor + interfaz + Ollama)
#   - "Brave (EV)"  -> Abrir_Brave_Para_EV.bat (Brave con tus cuentas, en modo EV)
# Edge ya no se usa (Edge 136+ bloquea el control del perfil personal); se elimina su acceso directo si existe.

$root = Split-Path -Parent $PSScriptRoot
# GetFolderPath ya resuelve el Escritorio redirigido a OneDrive
$desktop = [Environment]::GetFolderPath("Desktop")
$wsh = New-Object -ComObject WScript.Shell

# 1. Iniciar EV
$evLnk = $wsh.CreateShortcut((Join-Path $desktop "Iniciar EV.lnk"))
$evLnk.TargetPath = (Join-Path $root "Iniciar_EV.bat")
$evLnk.WorkingDirectory = $root
$icoPath = Join-Path $root "apps\desktop\assets\local\avatar.ico"
if (-not (Test-Path $icoPath)) { $icoPath = Join-Path $root "apps\desktop\assets\avatar.ico" }
if (Test-Path $icoPath) { $evLnk.IconLocation = $icoPath }
$evLnk.Description = "Iniciar EV - Asistente personal"
$evLnk.Save()

# 2. Brave (EV)
$braveExe = "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
$braveLnk = $wsh.CreateShortcut((Join-Path $desktop "Brave (EV).lnk"))
$braveLnk.TargetPath = (Join-Path $root "Abrir_Brave_Para_EV.bat")
$braveLnk.WorkingDirectory = $root
if (Test-Path $braveExe) { $braveLnk.IconLocation = "$braveExe,0" }
$braveLnk.Description = "Brave con tus cuentas, en modo EV"
$braveLnk.Save()

# 3. Quitar el acceso directo antiguo de Edge
$edgeLnk = Join-Path $desktop "Edge (EV).lnk"
if (Test-Path $edgeLnk) { Remove-Item $edgeLnk -Force }

Write-Host "Accesos directos de EV actualizados en: $desktop"
