; 安装/卸载时自动放行 Windows 防火墙（NSIS 自定义片段）
;
; 内置服务监听 0.0.0.0:8788，Windows 默认会拦掉局域网的入站连接。
; 安装包以管理员身份运行，这里直接把规则写好，用户不用再手工点弹窗。

!macro customInstall
  DetailPrint "放行 Windows 防火墙（TCP 8788）..."
  ExecWait 'netsh advfirewall firewall delete rule name="PhoneTouch (TCP 8788)"'
  ExecWait 'netsh advfirewall firewall add rule name="PhoneTouch (TCP 8788)" dir=in action=allow protocol=TCP localport=8788 profile=any enable=yes'
  DetailPrint "放行应用进程入站..."
  ExecWait 'netsh advfirewall firewall delete rule name="PhoneTouch (程序)"'
  ExecWait 'netsh advfirewall firewall add rule name="PhoneTouch (程序)" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" profile=any enable=yes'

  ; 重建快捷方式，让「起始位置」指向安装目录。
  ;
  ; NSIS 的 CreateShortCut 没有工作目录参数，快捷方式的「起始位置」取的是
  ; 执行 CreateShortCut 时的 $OUTDIR。electron-builder 的模板在 addDesktopLink
  ; 之前做过 SetOutPath（安装目录），但为了保险这里显式再设一次。
  ; 不修的话 Windows 会把资源管理器的当前目录（常常是桌面）当进程 cwd，
  ; Chromium 的相对路径 debug.log 就会落到用户桌面上。
  DetailPrint "修正快捷方式的工作目录..."
  SetOutPath "$INSTDIR"
  ${if} ${FileExists} "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${endIf}
  ${if} ${FileExists} "$newStartMenuLink"
    SetOutPath "$INSTDIR"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${endIf}
!macroend

!macro customUnInstall
  DetailPrint "移除 Windows 防火墙规则..."
  ExecWait 'netsh advfirewall firewall delete rule name="PhoneTouch (TCP 8788)"'
  ExecWait 'netsh advfirewall firewall delete rule name="PhoneTouch (程序)"'
!macroend
