<#
.SYNOPSIS
  Forge Desk "Forge Start" launcher (run by the desktop shortcut that install-shortcuts.ps1
  creates).

.DESCRIPTION
  Opens the Claude desktop app and the installed Forge Desk app, then a Windows Terminal tab in
  -WorkDir running Claude Code with Remote Control on, started with "/work-queue <Hours>"
  ("/work-queue <Hours> shutdown" with -Shutdown: the PC shuts down when the run reaches its time
  limit; off by default).
  Forge Desk is found by its Start-menu AppID (com.forgedesk.app), then by name, then as
  "Forge Desk.exe" in the install folder from the registry or %LOCALAPPDATA%\Programs\Forge Desk.
  Anything that's already running is skipped: the Claude desktop app, Forge Desk, and the
  Claude Code session (skipped when `queue.ts status` says a /work-queue runner is alive).
  -Mode is optional and only kept so old "Forge Workday" / "Forge Weekend" shortcuts still work:
  every mode does the same (Forge #218: one shortcut, the queue always starts).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -Hours 6
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -DryRun
  Prints what it would launch and launches nothing.
#>
param(
  [ValidateSet('Start', 'Workday', 'Weekend')][string]$Mode = 'Start',
  [ValidateRange(1, 16)][double]$Hours = 16,
  [string]$WorkDir = 'E:\Coding',
  [ValidateSet('acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan')]
  [string]$PermissionMode = 'acceptEdits',
  [string]$SessionName = 'Work queue',
  [switch]$Shutdown,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$problems = New-Object System.Collections.Generic.List[string]

function Write-Step([string]$msg) { Write-Host "[forge start] $msg" }

# Test seams (scripts/queue-smoke.ts only): FORGE_DESK_TEST_START_APPS = JSON file with
# [{ Name, AppID }] instead of Get-StartApps; FORGE_DESK_TEST_REG_ROOT = registry path used
# instead of HKCU:\Software (HKLM is skipped then); FORGE_DESK_TEST_IGNORE_RUNNING=1 = treat
# every app as not running.
function Get-StartAppList {
  if ($env:FORGE_DESK_TEST_START_APPS) {
    return @(Get-Content -Raw -LiteralPath $env:FORGE_DESK_TEST_START_APPS | ConvertFrom-Json)
  }
  return @(Get-StartApps)
}

function Find-StartAppId([string]$name, [string]$appId) {
  # Start-menu AppID (works for the Store/MSIX Claude app and the NSIS-installed Forge Desk alike).
  # By AppID first: Windows lists one entry per AppID, and its name can be wrong (Forge #217: a dev
  # run's "Electron" shortcut with the same AppID made Forge Desk show up as "Electron").
  $apps = Get-StartAppList
  if ($appId) {
    $app = $apps | Where-Object { $_.AppID -eq $appId } | Select-Object -First 1
    if ($app) { return $app.AppID }
  }
  $app = $apps | Where-Object { $_.Name -eq $name } | Select-Object -First 1
  if ($app) { return $app.AppID } else { return $null }
}

function Get-RegValue([string]$path, [string]$name) {
  try {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $v = (Get-ItemProperty -LiteralPath $path -ErrorAction Stop).$name
    if ($v) { return [string]$v } else { return $null }
  } catch { return $null }
}

function Find-ForgeDeskExe {
  # Install folders electron-builder records, then the default per-user folder.
  $exeName = 'Forge Desk.exe'
  $roots = if ($env:FORGE_DESK_TEST_REG_ROOT) { @($env:FORGE_DESK_TEST_REG_ROOT) } else { @('HKCU:\Software', 'HKLM:\Software') }
  $dirs = New-Object System.Collections.Generic.List[string]
  foreach ($root in $roots) {
    # Software\<appId> (older electron-builder) ...
    $d = Get-RegValue (Join-Path $root 'com.forgedesk.app') 'InstallLocation'
    if ($d) { $dirs.Add($d) }
    # ... and the uninstall entry (DisplayName "Forge Desk <version>"), whose key name is also the
    # Software\<guid> key holding InstallLocation; else the folder of its UninstallString.
    $uninstall = Join-Path $root 'Microsoft\Windows\CurrentVersion\Uninstall'
    if (Test-Path -LiteralPath $uninstall) {
      foreach ($key in @(Get-ChildItem -LiteralPath $uninstall -ErrorAction SilentlyContinue)) {
        $display = Get-RegValue $key.PSPath 'DisplayName'
        if (-not $display -or $display -notmatch '^Forge Desk( |$)') { continue }
        $d = Get-RegValue (Join-Path $root $key.PSChildName) 'InstallLocation'
        if ($d) { $dirs.Add($d) }
        $d = Get-RegValue $key.PSPath 'InstallLocation'
        if ($d) { $dirs.Add($d) }
        $u = Get-RegValue $key.PSPath 'UninstallString'
        if ($u -and $u -match '^\s*"([^"]+)"') { $dirs.Add((Split-Path -Parent $Matches[1])) }
      }
    }
  }
  if ($env:LOCALAPPDATA) { $dirs.Add((Join-Path $env:LOCALAPPDATA 'Programs\Forge Desk')) }
  foreach ($d in $dirs) {
    $exe = Join-Path $d.Trim('"') $exeName
    if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
  }
  return $null
}

function Start-StartApp([string]$label, [string]$startName, [scriptblock]$isRunning, [string]$appId, [scriptblock]$findExe) {
  if ($env:FORGE_DESK_TEST_IGNORE_RUNNING -ne '1' -and (& $isRunning)) { Write-Step "$label is already running, skipped"; return }
  $id = Find-StartAppId $startName $appId
  if ($id) {
    if ($DryRun) { Write-Step "would start $label (shell:AppsFolder\$id)"; return }
    Start-Process "shell:AppsFolder\$id"
    Write-Step "started $label"
    return
  }
  $exe = if ($findExe) { & $findExe } else { $null }
  if ($exe) {
    if ($DryRun) { Write-Step "would start $label ($exe)"; return }
    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
    Write-Step "started $label ($exe)"
    return
  }
  if ($findExe) {
    $problems.Add("$label isn't installed (no Start menu entry '$startName' or AppID '$appId', and no '$label.exe' in its registered install folder or %LOCALAPPDATA%\Programs\$label).")
  } else {
    $problems.Add("$label isn't installed (no Start menu entry named '$startName').")
  }
}

# The Claude desktop app and the Claude Code CLI are both claude.exe, so tell them apart by path.
$claudeDesktopRunning = {
  [bool](Get-Process -Name claude -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and ($_.Path -like '*\WindowsApps\Claude_*' -or $_.Path -like '*\AnthropicClaude\*') })
}
$forgeDeskRunning = { [bool](Get-Process -Name 'Forge Desk' -ErrorAction SilentlyContinue) }

function Test-QueueAlive {
  try {
    $json = & node (Join-Path $repo 'scripts\queue.ts') status 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $json) { return $false }
    return [bool](($json -join "`n") | ConvertFrom-Json).alive
  } catch { return $false }
}

function Start-WorkQueue {
  if (Test-QueueAlive) { Write-Step 'a /work-queue runner is already alive, Claude Code skipped'; return }
  $claude = Get-Command claude -ErrorAction SilentlyContinue
  $wt = Get-Command wt.exe -ErrorAction SilentlyContinue
  if (-not $claude) { $problems.Add("Claude Code (claude) isn't on PATH."); return }
  if (-not $wt) { $problems.Add("Windows Terminal (wt.exe) isn't installed."); return }
  if (-not (Test-Path -LiteralPath $WorkDir)) { $problems.Add("Work folder '$WorkDir' doesn't exist."); return }
  # wt: -w 0 = add a tab to the most recent Terminal window (or open one). Everything after -d
  # is the command line of the tab: claude --remote-control <name> --permission-mode <m> "<prompt>".
  $hoursText = $Hours.ToString([System.Globalization.CultureInfo]::InvariantCulture)
  if ($Shutdown) { $hoursText += ' shutdown' }
  $wtArgs = @(
    '-w 0 new-tab --title "Forge work queue"',
    "-d `"$WorkDir`"",
    "`"$($claude.Source)`"",
    "--remote-control `"$SessionName`"",
    "--permission-mode $PermissionMode",
    "`"/work-queue $hoursText`""
  ) -join ' '
  if ($DryRun) { Write-Step "would run: wt.exe $wtArgs"; return }
  Start-Process -FilePath $wt.Source -ArgumentList $wtArgs
  Write-Step "started Claude Code /work-queue $hoursText in $WorkDir"
}

try {
  Start-StartApp 'Claude desktop app' 'Claude' $claudeDesktopRunning
  Start-StartApp 'Forge Desk' 'Forge Desk' $forgeDeskRunning 'com.forgedesk.app' { Find-ForgeDeskExe }
  Start-WorkQueue
} catch {
  $problems.Add($_.Exception.Message)
}

if ($problems.Count -gt 0) {
  $text = "Forge Start shortcut:`n`n" + ($problems -join "`n")
  Write-Warning $text
  if (-not $DryRun) {
    # The shortcut runs with a minimized window, so show problems in a message box.
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($text, "Forge Start", 'OK', 'Warning')
  }
  exit 1
}
