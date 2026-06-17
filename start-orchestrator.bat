@echo off
setlocal EnableExtensions
title tg-codex-orchestrator-keeper

set "ROOT=D:\work\ai\tg-codex-orchestrator"
set "LOG=%ROOT%\data\orchestrator.log"
set "STOP_FILE=%ROOT%\data\orchestrator.stop"
set "RESTART_DELAY_SECONDS=5"
set "ENV_FILE=%ROOT%\.env"
set "ORCHESTRATOR_CONFIG=config/orchestrator.yaml"

rem Usage: start-orchestrator.bat [mixed|team]
rem   default: all roles use Cursor (orchestrator.yaml)
rem   mixed  : pm=codex, frontend=cursor (orchestrator.mixed.yaml)
rem   team   : four bots pm+fullstack+project+ptest (orchestrator.team.yaml)
if /I "%~1"=="mixed" set "ORCHESTRATOR_CONFIG=config/orchestrator.mixed.yaml"
if /I "%~1"=="team" set "ORCHESTRATOR_CONFIG=config/orchestrator.team.yaml"
if /I "%~1"=="--check" goto check

if not exist "%ROOT%\package.json" (
  echo [ERROR] Project not found: %ROOT%
  exit /b 1
)

if not exist "%ENV_FILE%" (
  echo [ERROR] Missing %ENV_FILE%
  echo         Copy config\.env.example to .env and fill required keys.
  exit /b 1
)

if not exist "%ROOT%\data" mkdir "%ROOT%\data"
if exist "%STOP_FILE%" del /f /q "%STOP_FILE%" >nul 2>nul

cd /d "%ROOT%"

echo [orchestrator] keeper started. Log: %LOG%
echo [orchestrator] config: %ORCHESTRATOR_CONFIG%
echo [orchestrator] secrets: %ENV_FILE% (loaded by dotenv via npm run dev)
echo [orchestrator] press Ctrl+C or run stop-orchestrator.bat to stop.

:loop
echo.>> "%LOG%"
echo [%date% %time%] starting tg-codex-orchestrator config=%ORCHESTRATOR_CONFIG%>> "%LOG%"
set "ORCHESTRATOR_CONFIG=%ORCHESTRATOR_CONFIG%"
call npm run dev >> "%LOG%" 2>&1
set "EXIT_CODE=%ERRORLEVEL%"

if exist "%STOP_FILE%" goto stopped

echo [%date% %time%] process exited with code %EXIT_CODE%; restarting in %RESTART_DELAY_SECONDS%s>> "%LOG%"
timeout /t %RESTART_DELAY_SECONDS% /nobreak >nul
goto loop

:stopped
echo [%date% %time%] stop file detected; keeper exiting>> "%LOG%"
del /f /q "%STOP_FILE%" >nul 2>nul
exit /b 0

:check
if not exist "%ROOT%\package.json" (
  echo [ERROR] Project not found: %ROOT%
  exit /b 1
)
if not exist "%ENV_FILE%" (
  echo [ERROR] Missing %ENV_FILE%
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] node not found in PATH
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm not found in PATH
  exit /b 1
)
node -e "require('better-sqlite3'); console.log('sqlite native ok')" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] better-sqlite3 native binding missing. Run: npm install
  exit /b 1
)
echo [OK] start-orchestrator.bat check passed
echo [OK] .env found
echo [OK] default config: %ORCHESTRATOR_CONFIG%
exit /b 0
