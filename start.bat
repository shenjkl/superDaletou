@echo off
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [1/2] Initializing Python 3.12 virtual environment...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-local.ps1"
    if errorlevel 1 (
        echo Setup failed. Please make sure Python 3.12 is installed.
        pause
        exit /b 1
    )
)

echo [2/2] Starting Daletou Workbench (http://127.0.0.1:8766/)...
".venv\Scripts\python.exe" -m dlt.app --db "runtime\dlt.sqlite3" --port 8766 --open
if errorlevel 1 (
    echo Service exited with error.
    pause
    exit /b 1
)
