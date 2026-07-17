@echo off
echo 正在启动项目...

:: 等待 5 秒让服务器有时间启动
start /b cmd /c "npm start"
timeout /t 5 /nobreak
start http://localhost:8080

echo 项目启动完成！
