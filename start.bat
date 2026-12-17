@echo off
setlocal EnableExtensions DisableDelayedExpansion
echo [Workspace Bridge] Checking running instance and build...
cd /d "%~dp0" || exit /b 1

rem ASCII only. A launcher with redirected stdin must never wait for a key.
set "ELECTRON_RUN_AS_NODE="
set "WB_LAUNCH_EXE=%CD%\node_modules\electron\dist\electron.exe"
set "FORCE="
if /i "%~1"=="build" set "FORCE=1"

rem One PowerShell process. Only src is recursive; config files are literal paths.
rem Exit codes: 0 current, 10 build, 20 existing instance, other check error.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "if (Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:WB_LAUNCH_EXE }) { exit 20 };" ^
  "if ($env:FORCE) { exit 10 };" ^
  "$main = 'out\main\index.js';" ^
  "foreach ($file in $main,'out\preload\index.cjs','out\renderer\index.html') { if (-not [IO.File]::Exists($file)) { exit 10 } };" ^
  "$built = [IO.File]::GetLastWriteTimeUtc($main);" ^
  "foreach ($file in 'electron.vite.config.ts','package.json','tsconfig.json') { if ([IO.File]::GetLastWriteTimeUtc($file) -gt $built) { exit 10 } };" ^
  "$dirs = [Collections.Generic.Stack[string]]::new(); $dirs.Push('src');" ^
  "while ($dirs.Count) { foreach ($entry in ([IO.DirectoryInfo]::new($dirs.Pop())).EnumerateFileSystemInfos()) {" ^
  "if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue };" ^
  "if ($entry -is [IO.DirectoryInfo]) { $dirs.Push($entry.FullName) } elseif ($entry.LastWriteTimeUtc -gt $built) { exit 10 }" ^
  "} }; exit 0"
set "CHECK_RESULT=%ERRORLEVEL%"
if "%CHECK_RESULT%"=="20" (
  echo Workspace Bridge is already running. Close its window first.
  exit /b 1
)
if "%CHECK_RESULT%"=="10" set "FORCE=1"
if not "%CHECK_RESULT%"=="0" if not "%CHECK_RESULT%"=="10" (
  echo Startup check failed with code %CHECK_RESULT%.
  exit /b 1
)

rem Dependencies are installed once. If node_modules is there, skip.
if not exist "node_modules\" (
  echo [1/3] Installing dependencies, first run only...
  call npm install
  if errorlevel 1 (
    echo npm install failed. See the errors above.
    exit /b 1
  )
)

rem npm 11 does not run install scripts by default, so electron may be missing.
if not exist "node_modules\electron\dist\electron.exe" (
  echo [2/3] Downloading Electron...
  call node node_modules\electron\install.js
  if errorlevel 1 (
    echo Electron download failed. See the errors above.
    exit /b 1
  )
)

if defined FORCE goto do_build

echo [3/3] Sources unchanged, skipping build.
goto launch

:do_build
echo [3/3] Building...
call npm run build
if errorlevel 1 (
  echo Build failed. See the errors above.
  exit /b 1
)

:launch
echo Starting...
start "" "node_modules\electron\dist\electron.exe" .
