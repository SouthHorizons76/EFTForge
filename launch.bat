@echo off
:: Starts the backend, the frontend server, the Kitbash! viewer and its render service with no
:: console windows, and opens their output in a browser tab at http://127.0.0.1:5599
:: (scripts/dev_console.py), which links to the site and the API docs. Running this again only reopens that tab.
::
:: Opens Chrome. For another browser, uncomment this line and point it at that browser:
:: set "BROWSER=C:\Program Files\Mozilla Firefox\firefox.exe"
::
:: The Kitbash! 3D viewer runs on 8765 (config.js VIEWER_URL in local dev) from KITBASH_REPO
:: or a Kitbash folder beside this repo, and is skipped when there is no viewer there. Its 3D
:: render service (the backend's KITBASH_RENDER_URL) runs on 8770 from the same folder, and is
:: skipped without Node.js or the service.

start "" "%~dp0backend\venv\Scripts\pythonw.exe" "%~dp0scripts\dev_console.py"
