@echo off
setlocal EnableExtensions

set "ROOT=D:\work\ai\tg-codex-orchestrator"
set "STOP_FILE=%ROOT%\data\orchestrator.stop"

if /I "%~1"=="--check" goto check

if not exist "%ROOT%\data" mkdir "%ROOT%\data"
echo stop requested at %date% %time%> "%STOP_FILE%"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = 'D:\work\ai\tg-codex-orchestrator';" ^
  "$current = $PID;" ^
  "$targets = Get-CimInstance Win32_Process | Where-Object { if ($_.ProcessId -eq $current) { return $false }; $cmd = $_.CommandLine; if (-not $cmd) { return $false }; ($_.Name -eq 'node.exe' -and $cmd -like '*tg-codex-orchestrator*node_modules*tsx*') -or ($_.Name -eq 'cmd.exe' -and ($cmd -like '*tg-codex-orchestrator*start-orchestrator.bat*' -or $cmd -like '*tg-codex-orchestrator*npm*run*dev*')) };" ^
  "$targets | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Host ('Stopped {0} {1}' -f $_.Name, $_.ProcessId) } catch { Write-Host ('Failed to stop {0}: {1}' -f $_.ProcessId, $_.Exception.Message) } }"

echo [orchestrator] stop requested.
exit /b 0

:check
if not exist "%ROOT%\package.json" (
  echo [ERROR] Project not found: %ROOT%
  exit /b 1
)
echo [OK] stop-orchestrator.bat check passed
exit /b 0
