@echo off
setlocal
chcp 65001 >nul 2>&1
title FolderForge - Mission Control ^& MCP Server (No Docker Needed)

cd /d "%~dp0"

where node >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo ====================================================================
    echo  [FolderForge] Chua tim thay Node.js tren may Windows cua ban!
    echo  FolderForge KHONG can Docker, chi can cai Node.js 22 LTS ^(1 lan duy nhat^).
    echo.
    echo  Cach 1: Tai bo cai .msi tai https://nodejs.org/ ^(chon ban LTS^)
    echo  Cach 2: Mo PowerShell chay: winget install OpenJS.NodeJS.LTS
    echo ====================================================================
    start "" "https://nodejs.org/"
    pause
    exit /b 1
)

node "%~dp0scripts\quickstart.mjs" %*
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [FolderForge] Ung dung dung voi ma loi %ERRORLEVEL%.
    pause
    exit /b %ERRORLEVEL%
)
