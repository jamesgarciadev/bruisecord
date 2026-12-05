@echo off
rem Dev launcher: Brucecord2 web UI (Vite on http://localhost:5173)
set COREPACK_ENABLE_DOWNLOAD_PROMPT=0
set COREPACK_ENABLE_STRICT=0
cd /d "%~dp0src\bruisecord-web"
call pnpm dev
