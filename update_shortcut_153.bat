@echo off
REM ==== Stock Analyzer task 153 S2+S3 (user authorized 2026-12-29) ====
REM Step 1: retarget desktop shortcut to signed node.exe + desktop_launcher.js
REM Step 2: launch the new entry (equivalent to double-click, triggers SAC check)
REM Old shortcut is backed up at: D:\stock analyzer\stock-analyzer\_backup\153-...\Stock Analyzer.lnk.bak
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$s=New-Object -ComObject WScript.Shell; $d=$s.SpecialFolders('Desktop'); $lnk=Join-Path $d 'Stock Analyzer.lnk'; $sc=$s.CreateShortcut($lnk); $sc.TargetPath='D:\nodejs\node.exe'; $sc.Arguments='\"D:\stock analyzer\stock-analyzer\scripts\desktop_launcher.js\"'; $sc.WorkingDirectory='D:\stock analyzer\stock-analyzer'; $sc.IconLocation='D:\stock analyzer\stock-analyzer\icon.ico,0'; $sc.Description='Stock Analyzer'; $sc.WindowStyle=7; $sc.Save(); Write-Host ('LNK-OK: '+[string]$lnk)"
if errorlevel 1 (
  echo LNK-FAILED: shortcut update did not complete. Do NOT double-click the icon. Take a screenshot and send it to WorkBuddy.
  pause
  exit /b 1
)
echo.
echo Now launching the new entry (server on port 3005 will restart, browser will open)...
start "" "%USERPROFILE%\Desktop\Stock Analyzer.lnk"
echo LAUNCH-SENT: if a Windows security popup appears, take a screenshot and send it to WorkBuddy.
echo.
pause
