@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Download it from https://nodejs.org and run this again. & pause & exit /b 1)
if not exist node_modules (echo Installing packages, please wait... & call npm install || (pause & exit /b 1))
if not exist data\database.json if "%password123%"=="" (
  set /p ADMIN_PASSWORD=admin123^(at least 6 characters^): 
)
echo.
echo Resident website: http://localhost:3000   Admin website: http://localhost:3000/admin  (close this window to stop it)
start "" http://localhost:3000
node server.js
pause
