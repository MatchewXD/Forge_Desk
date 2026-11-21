<#
.SYNOPSIS
  Forge Desk "Workday" / "Weekend" launcher (run by the desktop shortcuts that
  install-shortcuts.ps1 creates).

.DESCRIPTION
  Weekend: opens the Claude desktop app and the installed Forge Desk app.
  Workday: the same, plus a Windows Terminal tab in -WorkDir running Claude Code with
           Remote Control on, started with "/work-queue <Hours>" ("/work-queue <Hours> shutdown"
           with -Shutdown: the PC shuts down when the run reaches its time limit; off by default).
  Anything that's already running is skipped: the Claude desktop app, Forge Desk, and the
  Claude Code session (skipped when `queue.ts status` says a /work-queue runner is alive).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -Mode Workday -Hours 6
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -Mode Workday -DryRun
  Prints what it would launch and launches nothing.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('Workday', 'Weekend')][string]$Mode,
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

function Write-Step([string]$msg) { Write-Host "[forge $Mode] $msg" }

function Find-StartAppId([string]$name) {
  # Start-menu AppID (works for the Store/MSIX Claude app and the NSIS-installed Forge Desk alike).
  $app = Get-StartApps | Where-Object { $_.Name -eq $name } | Select-Object -First 1
  if ($app) { return $app.AppID } else { return $null }
}

function Start-StartApp([string]$label, [string]$startName, [scriptblock]$isRunning) {
  if (& $isRunning) { Write-Step "$label is already running, skipped"; return }
  $id = Find-StartAppId $startName
  if (-not $id) { $problems.Add("$label isn't installed (no Start menu entry named '$startName')."); return }
  if ($DryRun) { Write-Step "would start $label (shell:AppsFolder\$id)"; return }
  Start-Process "shell:AppsFolder\$id"
  Write-Step "started $label"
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
  Start-StartApp 'Forge Desk' 'Forge Desk' $forgeDeskRunning
  if ($Mode -eq 'Workday') { Start-WorkQueue }
} catch {
  $problems.Add($_.Exception.Message)
}

if ($problems.Count -gt 0) {
  $text = "Forge $Mode shortcut:`n`n" + ($problems -join "`n")
  Write-Warning $text
  if (-not $DryRun) {
    # The shortcut runs with a minimized window, so show problems in a message box.
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($text, "Forge $Mode", 'OK', 'Warning')
  }
  exit 1
}
