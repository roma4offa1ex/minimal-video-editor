@echo off
setlocal

set "APP_DIR=%~dp0"
set "VCVARS=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"

if not exist "%VCVARS%" goto missing_vcvars

call "%VCVARS%" >nul
if errorlevel 1 goto vcvars_failed

set "PATH=%ProgramFiles%\nodejs;%USERPROFILE%\.cargo\bin;%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"
pushd "%APP_DIR%"
npm run tauri -- dev
set "EXIT_CODE=%ERRORLEVEL%"
popd

if not "%EXIT_CODE%"=="0" pause
exit /b %EXIT_CODE%

:missing_vcvars
echo Visual Studio Build Tools were not found at:
echo %VCVARS%
pause
exit /b 1

:vcvars_failed
echo Could not initialize the MSVC build environment.
pause
exit /b 1
