@echo off
cd /d %~dp0
wrangler pages dev . --port=8788
