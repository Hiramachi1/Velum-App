@echo off
rem Compila audiocap.exe e inputctl.exe com o MSVC (Build Tools). Rodado por
rem "npm run native".
setlocal
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
for /f "usebackq delims=" %%i in (`call "%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS=%%i"
if not defined VS (echo Instale o Visual Studio Build Tools com C++ & exit /b 1)
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
cd /d "%~dp0"
if not exist bin mkdir bin
cl /nologo /O2 /EHsc /MT /std:c++17 /utf-8 audiocap.cpp /Fe:bin\audiocap.exe /Fo:bin\ || exit /b 1
rem A biblioteca do ViGEm vem de fora (vigem\): os avisos dela nao sao nossos.
cl /nologo /O2 /EHsc /MT /std:c++17 /w /I vigem\include /c vigem\src\ViGEmClient.cpp /Fo:bin\ || exit /b 1
cl /nologo /O2 /EHsc /MT /std:c++17 /utf-8 /W3 /wd4828 /I vigem\include inputctl.cpp bin\ViGEmClient.obj /Fe:bin\inputctl.exe /Fo:bin\ || exit /b 1
del bin\*.obj 2>nul
