@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul 2>&1
title NFC Chat - Deploy

echo ============================================================
echo   NFC One-Tap Encrypted Chat
echo   Build and publish your own private chat node
echo ============================================================
echo.

cd /d "%~dp0"
set "DEPLOY_LOG=%TEMP%\nfc-chat-deploy.log"
set "CLAIM_FILE=%~dp0claim-token.txt"

rem ---- 1. locate node --------------------------------------------------
set "NODE_EXE="
if exist "node\node.exe" set "NODE_EXE=%CD%\node\node.exe"
if not defined NODE_EXE for %%P in (node.exe) do if not "%%~$PATH:P"=="" set "NODE_EXE=%%~$PATH:P"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE goto no_node

for %%I in ("%NODE_EXE%") do set "NODEDIR=%%~dpI"
set "PATH=%NODEDIR%;%PATH%"
echo [1/5] Node found
"%NODE_EXE%" --version
echo.

echo [2/5] Installing dependencies
if exist "node_modules\.package-lock.json" (
  echo       already installed - skipping
) else (
  call npm install --no-audit --no-fund
  if errorlevel 1 goto fail_deps
)
echo.

echo [3/5] Preparing the web app
rem Source tree (client\ present): always rebuild, so a stale dist can never
rem be published. Portable bundle (no client\ folder): use the shipped dist.
if exist "client\index.html" (
  echo       source found - building a fresh copy of the app
  call npm run build
  if errorlevel 1 goto fail_build
  if not exist "dist\index.html" goto fail_build
  echo       dist\index.html created
) else if exist "dist\index.html" (
  echo       using the prebuilt app
) else (
  goto fail_build
)
echo.

rem -- Step 4: a one-time claim token. Without it, a freshly deployed node
rem -- could be taken over by whoever happens to open it first. The token is
rem -- generated here, never stored on the server (only its hash is compared),
rem -- and becomes useless once the node is claimed.
echo [4/5] Generating a one-time owner claim token
set "CLAIM_TOKEN="
if exist "%CLAIM_FILE%" (
  for /f "usebackq tokens=*" %%T in ("%CLAIM_FILE%") do set "CLAIM_TOKEN=%%T"
)
if not defined CLAIM_TOKEN (
  rem Run node directly and read the result back from a file. Putting a quoted
  rem program path plus a quoted argument inside for /f makes cmd strip the outer
  rem quotes, which breaks "C:\Program Files\nodejs\node.exe".
  "%NODE_EXE%" -e "process.stdout.write(require('crypto').randomBytes(24).toString('base64url'))" > "%CLAIM_FILE%" 2>nul
  if exist "%CLAIM_FILE%" for /f "usebackq tokens=*" %%T in ("%CLAIM_FILE%") do set "CLAIM_TOKEN=%%T"
)
if not defined CLAIM_TOKEN goto fail_token
> "%CLAIM_FILE%" echo !CLAIM_TOKEN!
echo       token saved to claim-token.txt - one-time use only. After claiming,
echo       download your Owner Backup in Node Admin (or update CLAIM_TOKEN + RESET_OWNER).
echo.

echo [5/5] Publishing to Cloudflare

rem -- Step 5a: make sure we are logged in. Checked explicitly instead of
rem -- guessing from error text, so a cancelled login is always caught.
call npx --yes wrangler whoami > "%DEPLOY_LOG%" 2>&1
findstr /I /C:"You are logged in" "%DEPLOY_LOG%" >nul
if errorlevel 1 (
  echo       Not logged in yet. A browser window will open next -
  echo       sign in to Cloudflare and click "Allow".
  echo.
  call npx --yes wrangler login
  if errorlevel 1 goto fail_login
  echo.
)

rem -- Step 5b: deploy. CI=1 makes wrangler fail with a readable message
rem -- instead of waiting on a prompt we cannot see (first-run subdomain).
set "CI=1"
call npx --yes wrangler deploy --keep-vars --var "CLAIM_TOKEN=!CLAIM_TOKEN!" > "%DEPLOY_LOG%" 2>&1
set "RC=%ERRORLEVEL%"
set "CI="
if not "%RC%"=="0" (
  findstr /I /C:"subdomain" "%DEPLOY_LOG%" >nul
  if not errorlevel 1 goto need_subdomain
  type "%DEPLOY_LOG%"
  goto fail
)

set "LIVE_URL="
for /f "tokens=*" %%L in ('findstr /R /C:"https://.*\.workers\.dev" "%DEPLOY_LOG%"') do (
  set "LINE=%%L"
  for /f "tokens=1 delims= " %%U in ("!LINE!") do set "LIVE_URL=%%U"
)
if not defined LIVE_URL (
  echo       Deployed, but the address could not be read. Open:
  echo       https://dash.cloudflare.com  ^>  Workers and Pages
  type "%DEPLOY_LOG%"
  goto done_nourl
)

set "CLAIM_URL=!LIVE_URL!/#claim=!CLAIM_TOKEN!"
> "deployed-url.txt" echo !LIVE_URL!
> "claim-link.txt" echo !CLAIM_URL!

echo.
echo ============================================================
echo   YOUR NODE IS LIVE
echo.
echo   !LIVE_URL!
echo ============================================================
echo.
echo   STEP 1 - open this link once to make the node yours:
echo.
echo   !CLAIM_URL!
echo.
echo   Until you open it, nobody can claim the node - not even a
echo   stranger who finds the address. After you open it, the token
echo   stops working and only your browser can administer the node.
echo.
echo   STEP 2 - in the app, open Settings and use the admin panel to
echo   set your own name, colour and logo, and to create NFC tags.
echo   Each tag gives you one link that never has to be rewritten:
echo   everyone who taps it on the same day lands in the same room,
echo   and the next day is a fresh room.
echo.
echo   Saved to: deployed-url.txt  and  claim-link.txt
echo   The claim token is used once. After claiming, download your
echo   encrypted Owner backup in Settings - that is your recovery.
echo.
start "" "!CLAIM_URL!"
echo Press any key to close this window.
pause >nul
exit /b 0

:need_subdomain
echo.
echo ============================================================
echo   ONE MORE STEP - one time only, free
echo ============================================================
echo.
echo   Your Cloudflare account has no workers.dev subdomain yet.
echo   Cloudflare must create that address once before anything
echo   can be published to it.
echo.
echo   1. Open  https://dash.cloudflare.com
echo   2. Go to  Workers and Pages
echo   3. Click  "Set up a subdomain" and choose any name
echo   4. Come back and double-click deploy.cmd again
echo.
echo   Full log: %DEPLOY_LOG%
echo.
echo Press any key to close this window.
pause >nul
exit /b 1

:done_nourl
echo.
echo Press any key to close this window.
pause >nul
exit /b 0

:no_node
echo [1/5] Node.js was not found on this computer.
echo.
echo   Node.js is required once, to build and publish the app.
echo   1. Go to  https://nodejs.org  and download the LTS version.
echo   2. Install it with all default options.
echo   3. Close this window and double-click deploy.cmd again.
echo.
echo   No Node.js is needed after deployment - and none is needed
echo   on the phones that tap your tag.
echo.
echo Press any key to close this window.
pause >nul
exit /b 1

:fail_token
echo.
echo The one-time owner token could not be generated, so nothing was
echo published. This is unexpected - please check that Node.js works:
echo.
echo   "%NODE_EXE%" --version
echo.
echo Press any key to close this window.
pause >nul
exit /b 1

:fail_deps
echo.
echo Dependencies could not be installed - the computer is probably
echo offline, or a firewall is blocking npm.
echo.
echo   Log (if created): %DEPLOY_LOG%
echo   Nothing was published. Fix the connection and run deploy.cmd
echo   again.
echo.
echo Press any key to close this window.
pause >nul
exit /b 1

:fail_build
echo.
echo The build step failed, so nothing was published.
echo.
echo   Log: %DEPLOY_LOG%
echo   Run deploy.cmd again after fixing it - nothing is half-written.
echo.
echo Press any key to close this window.
pause >nul
exit /b 1

:fail_login
echo.
echo Cloudflare login did not complete.
echo.
echo   Run deploy.cmd again and click "Allow" in the browser window
echo   that opens. Nothing was published.
echo.
echo Press any key to close this window.
pause >nul
exit /b 1

:fail
echo.
echo Deployment stopped. The reason is printed above.
echo Common causes:
echo   - no internet connection
echo   - Cloudflare login was cancelled
echo   - the chosen account is not allowed to run Workers
echo Run deploy.cmd again after fixing it - nothing is half-written.
echo.
echo Full log: %DEPLOY_LOG%
echo.
echo Press any key to close this window.
pause >nul
exit /b 1
