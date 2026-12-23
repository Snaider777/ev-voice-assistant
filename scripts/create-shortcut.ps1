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
$icoPath = @("local\avatar3d.ico", "local\avatar.ico", "avatar.ico") |
    ForEach-Object { Join-Path $root "apps\desktop\assets\$_" } |
    Where-Object { Test-Path $_ } | Select-Object -First 1
if ($icoPath) { $evLnk.IconLocation = "$icoPath,0" }
$evLnk.Arguments = ""
$evLnk.Description = "Iniciar EV - Asistente personal"
$evLnk.Save()

# 2. Brave (EV)
$braveExe = "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
$braveLnk = $wsh.CreateShortcut((Join-Path $desktop "Brave (EV).lnk"))
$braveLnk.TargetPath = (Join-Path $root "Abrir_Brave_Para_EV.bat")
$braveLnk.Arguments = ""
$braveLnk.WorkingDirectory = $root
if (Test-Path $braveExe) { $braveLnk.IconLocation = "$braveExe,0" }
$braveLnk.Description = "Brave con tus cuentas, en modo EV"
$braveLnk.Save()

# 3. Quitar el acceso directo antiguo de Edge
$edgeLnk = Join-Path $desktop "Edge (EV).lnk"
if (Test-Path $edgeLnk) { Remove-Item $edgeLnk -Force }

Write-Host "Accesos directos de EV actualizados en: $desktop"
