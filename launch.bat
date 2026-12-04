@echo off

:: Open Chrome tabs
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --new-window "http://127.0.0.1:8000/docs" "http://127.0.0.1:5500"

:: Launch backend in its own window
start "EFTForge Backend" cmd /k "cd /d "%~dp0backend" && call venv\Scripts\activate && python reset.py"

:: Launch frontend in its own window
start "EFTForge Frontend" cmd /k "cd /d "%~dp0frontend" && "%~dp0backend\venv\Scripts\python.exe" "%~dp0scripts\serve_frontend.py" 5500"

:: Launch the Kitbash! 3D viewer on 8765 (config.js VIEWER_URL in local dev), from KITBASH_REPO
:: or a Kitbash folder beside this repo. Skipped when there is no viewer there.
if not defined KITBASH_REPO set "KITBASH_REPO=%~dp0..\Kitbash"
if exist "%KITBASH_REPO%\viewer\frame.html" (
    start "Kitbash! Viewer" cmd /k "cd /d "%KITBASH_REPO%" && "%~dp0backend\venv\Scripts\python.exe" -m http.server 8765"
)