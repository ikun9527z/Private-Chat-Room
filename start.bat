@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title MyWeChat Chat

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js 18 or newer.
    echo Download: https://nodejs.org/
    pause
    exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 (
    echo [ERROR] Node.js is too old. Version 18 or newer is required.
    pause
    exit /b 1
)

node -e "const p=require('./package.json');const fs=require('fs');const names=Object.keys(p.dependencies||{}).concat('sherpa-onnx-win-x64');const missing=names.filter((m)=>!fs.existsSync('node_modules/'+m+'/package.json'));process.exit(missing.length?1:0)"
if errorlevel 1 (
    echo [INFO] node_modules is incomplete. Running npm install ...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo [ERROR] npm install failed. Check your network and try again.
        pause
        exit /b 1
    )
    node -e "const p=require('./package.json');const fs=require('fs');const names=Object.keys(p.dependencies||{}).concat('sherpa-onnx-win-x64');const missing=names.filter((m)=>!fs.existsSync('node_modules/'+m+'/package.json'));process.exit(missing.length?1:0)"
    if errorlevel 1 (
        echo [ERROR] Dependencies are still incomplete. Please run npm install manually.
        pause
        exit /b 1
    )
    echo [INFO] Dependencies installed.
)

echo.
echo ==========================================
echo   MyWeChat Chat
echo   Ports come from config.json (PORT / HTTPS_PORT / HTTP_PORT env vars win)
echo   Addresses are printed by the server right below
echo   HTTP port redirects to HTTPS; plain HTTP origin serves cloudflared directly
echo   Trust certs\local-ca.crt on first visit if the browser warns
echo ==========================================
echo.

node server.js
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" (
    echo [INFO] Server exited with code %EXIT_CODE%.
    echo If the port is in use, close the other program or change the ports in config.json and retry.
) else (
    echo Server stopped.
)
pause
exit /b %EXIT_CODE%
