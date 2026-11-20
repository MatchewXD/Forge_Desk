<#
.SYNOPSIS
  Creates (or refreshes) the "Forge Workday" and "Forge Weekend" desktop shortcuts.
  Run with: npm run install:shortcuts            (Workday runs /work-queue 16)
       or:  npm run install:shortcuts -- -Hours 6
       or:  npm run install:shortcuts -- -Shutdown   (Workday runs /work-queue 16 shutdown: the PC
            shuts down when the run reaches its time limit; off by default)
  Both shortcuts run tools\shortcuts\launch.ps1 from this checkout with a minimized window.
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

$defs = @(
  @{ Name = 'Forge Workday'; Icon = 'workday.ico'
     Args = "-Mode Workday -Hours $hoursText -WorkDir `"$WorkDir`"$(if ($Shutdown) { ' -Shutdown' })"
     Text = "Claude + Forge Desk + Claude Code /work-queue $hoursText$(if ($Shutdown) { ' shutdown' }) (Remote Control)" },
  @{ Name = 'Forge Weekend'; Icon = 'weekend.ico'
     Args = '-Mode Weekend'
     Text = 'Claude + Forge Desk only' }
)
foreach ($d in $defs) {
  $path = Join-Path $Desktop "$($d.Name).lnk"
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $ps
  $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`" $($d.Args)"
  $lnk.WorkingDirectory = $PSScriptRoot
  $lnk.IconLocation = "$(Join-Path $PSScriptRoot $d.Icon),0"
  $lnk.WindowStyle = 7 # minimized
  $lnk.Description = $d.Text
  $lnk.Save()
  Write-Host "wrote $path  ($($d.Text))"
}
