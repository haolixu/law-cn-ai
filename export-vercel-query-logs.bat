@echo off
setlocal
chcp 65001 >nul

set "TEAM=haolixus-projects"
set "PROJECT=law-cn-ai"
set "DEPLOYMENT=dpl_Eus8yucaDmBuwcQK5YYSozB4p2sT"
if not "%~1"=="" set "DEPLOYMENT=%~1"

set "OUTDIR=%USERPROFILE%\Downloads\law-cn-ai-vercel-logs"
if not exist "%OUTDIR%" mkdir "%OUTDIR%"
for /f "delims=" %%T in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%T"

set "NODE=%APPDATA%\tokeny\runtimes\node\node.exe"
if not exist "%NODE%" (
  where node >nul 2>nul
  if errorlevel 1 set "NODE="
)
set "VC="
for /d %%D in ("%LOCALAPPDATA%\npm-cache\_npx\*") do (
  if exist "%%~fD\node_modules\vercel\dist\vc.js" set "VC=%%~fD\node_modules\vercel\dist\vc.js"
)
if not defined NODE set "VC="

if not defined VC (
  where vercel >nul 2>nul
  if errorlevel 1 (
    echo Vercel CLI was not found. Install it or sign in, then run this script again.
    pause
    exit /b 1
  )
)

set "BUILD_LOG=%OUTDIR%\build-%STAMP%.log"
set "RUNTIME_LOG=%OUTDIR%\runtime-%STAMP%.jsonl"

echo Exporting logs for %DEPLOYMENT%...
call :run inspect "%DEPLOYMENT%" --scope "%TEAM%" --logs > "%BUILD_LOG%" 2>&1
set "BUILD_EXIT=%ERRORLEVEL%"

call :run logs runtime --scope "%TEAM%" --project "%PROJECT%" --deployment "%DEPLOYMENT%" --environment production --since 30m --query "requestPath:*vector-search* AND requestMethod:POST" --json --limit 100 > "%RUNTIME_LOG%" 2>&1
set "RUNTIME_EXIT=%ERRORLEVEL%"

echo.
echo Build logs:   %BUILD_LOG%  [exit %BUILD_EXIT%]
echo Runtime logs: %RUNTIME_LOG%  [exit %RUNTIME_EXIT%]
if not "%BUILD_EXIT%"=="0" echo Check Vercel login, network access, and deployment ID.
if not "%RUNTIME_EXIT%"=="0" echo Runtime log query may be outside the plan retention window.
pause

if not "%BUILD_EXIT%"=="0" exit /b 1
if not "%RUNTIME_EXIT%"=="0" exit /b 1
exit /b 0

:run
if defined VC (
  "%NODE%" "%VC%" %*
) else (
  vercel %*
)
exit /b %ERRORLEVEL%
