<#
.SYNOPSIS
  Creates (or refreshes) the "Forge Start" desktop shortcut and removes the old
  "Forge Workday" / "Forge Weekend" shortcuts it replaces (Forge #218).
  Run with: npm run install:shortcuts            (runs /work-queue 16)
       or:  npm run install:shortcuts -- -Hours 6
       or:  npm run install:shortcuts -- -Shutdown   (runs /work-queue 16 shutdown: the PC shuts
            down when the run reaches its time limit; off by default)
  The shortcut runs tools\shortcuts\launch.ps1 from this checkout with a minimized window.
#>
param(
  [ValidateRange(1, 16)][double]$Hours = 16,
  [string]$WorkDir = 'E:\Coding',
  [string]$Desktop = [Environment]::GetFolderPath('Desktop'),
  [switch]$Shutdown
)
$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'launch.ps1'
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shell = New-Object -ComObject WScript.Shell
$hoursText = $Hours.ToString([System.Globalization.CultureInfo]::InvariantCulture)
$text = "Claude + Forge Desk + Claude Code /work-queue $hoursText$(if ($Shutdown) { ' shutdown' }) (Remote Control)"

$path = Join-Path $Desktop 'Forge Start.lnk'
$lnk = $shell.CreateShortcut($path)
$lnk.TargetPath = $ps
$lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`" -Hours $hoursText -WorkDir `"$WorkDir`"$(if ($Shutdown) { ' -Shutdown' })"
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.IconLocation = "$(Join-Path $PSScriptRoot 'start.ico'),0"
$lnk.WindowStyle = 7 # minimized
$lnk.Description = $text
$lnk.Save()
Write-Host "wrote $path  ($text)"

# The two shortcuts Forge Start replaces. Only these exact files, nothing else on the desktop.
foreach ($old in @('Forge Workday.lnk', 'Forge Weekend.lnk')) {
  $oldPath = Join-Path $Desktop $old
  if (Test-Path -LiteralPath $oldPath -PathType Leaf) {
    Remove-Item -LiteralPath $oldPath -Force
    Write-Host "removed $oldPath"
  }
}
