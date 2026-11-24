:: Copyright 2022 Google LLC
::
:: Licensed under the Apache License, Version 2.0 (the "License");
:: you may not use this file except in compliance with the License.
:: You may obtain a copy of the License at
::
::     http://www.apache.org/licenses/LICENSE-2.0
::
:: Unless required by applicable law or agreed to in writing, software
:: distributed under the License is distributed on an "AS IS" BASIS,
:: WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
:: See the License for the specific language governing permissions and
:: limitations under the License.

:: Update all WebDrivers.  Runs on every node startup, which covers package
:: installation and the daily restart.
::
:: Takes an optional argument to run only one phase:
::   modules: update the node modules (npm update)
::   drivers: update the WebDrivers (webdriver-installer)
:: With no argument, both phases run.  start-nodes.js runs them separately, so
:: that it can connect to Android devices over adb in between.

:: Dont print every command.
@echo off

set PHASE=%~1
if "%PHASE%"=="" set PHASE=all
if "%PHASE%"=="all" goto modules
if "%PHASE%"=="modules" goto modules
if "%PHASE%"=="drivers" goto drivers
echo Usage: %~nx0 [modules^|drivers] 1>&2
exit /b 1

:modules

:: Change to the script folder.
cd /D "%~dp0"
if %errorlevel% neq 0 exit /b %errorlevel%

:: Copy package.json to the working directory in ProgramData.
copy package.json "C:\ProgramData\shaka-lab-node\"
if %errorlevel% neq 0 exit /b %errorlevel%

:: Go to the working directory.
cd /D "C:\ProgramData\shaka-lab-node"
if %errorlevel% neq 0 exit /b %errorlevel%

:: Update all modules to the latest version allowed by package.json.
call npm update
if %errorlevel% neq 0 exit /b %errorlevel%

if "%PHASE%"=="modules" exit /b 0

:drivers

:: Go to the working directory.
cd /D "C:\ProgramData\shaka-lab-node"
if %errorlevel% neq 0 exit /b %errorlevel%

:: Sometimes, msedgedriver hangs and the old version must be killed to update it.
:: Kill all the common drivers just in case.
C:\Windows\System32\taskkill.exe /IM msedgedriver.exe /F 2>&1
C:\Windows\System32\taskkill.exe /IM chromedriver.exe /F 2>&1
C:\Windows\System32\taskkill.exe /IM chromedriver-android.exe /F 2>&1
C:\Windows\System32\taskkill.exe /IM geckodriver.exe /F 2>&1

:: Update all drivers.
SET PATH=%PATH%;C:\Windows\System32\WindowsPowerShell\v1.0
call node_modules/.bin/webdriver-installer.cmd .
if %errorlevel% neq 0 exit /b %errorlevel%
