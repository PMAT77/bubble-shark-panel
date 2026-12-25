; 防止历史版本将面板数据误放入安装目录时，被覆盖安装/卸载的 RMDir /r $INSTDIR 物理删除。
; 仅检查 $INSTDIR\panel\bubblesharkpanel.sqlite 与 $INSTDIR\instances\，绝不触碰 $INSTDIR\resources\panel。
!macro customUnInstall
  StrCpy $R5 "0"
  ${If} ${FileExists} "$INSTDIR\panel\bubblesharkpanel.sqlite"
    StrCpy $R5 "1"
  ${EndIf}
  ${If} $R5 == "0"
    FindFirst $R1 $R2 "$INSTDIR\instances\*.*"
    _bsp_check_instances_loop:
      StrCmp $R2 "" _bsp_check_instances_done
      StrCmp $R2 "." _bsp_check_instances_next
      StrCmp $R2 ".." _bsp_check_instances_next
      StrCpy $R5 "1"
      Goto _bsp_check_instances_done
    _bsp_check_instances_next:
      FindNext $R1 $R2
      Goto _bsp_check_instances_loop
    _bsp_check_instances_done:
      FindClose $R1
  ${EndIf}

  ${If} $R5 == "1"
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    StrCpy $R3 "$LOCALAPPDATA\BubbleSharkPanel-Recovered-Data"
    CreateDirectory "$R3"
    ${If} ${FileExists} "$INSTDIR\panel\bubblesharkpanel.sqlite"
      CreateDirectory "$R3\panel"
      CopyFiles /SILENT "$INSTDIR\panel\*.*" "$R3\panel"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\instances\*.*"
      CreateDirectory "$R3\instances"
      CopyFiles /SILENT "$INSTDIR\instances\*.*" "$R3\instances"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\backups\*.*"
      CreateDirectory "$R3\backups"
      CopyFiles /SILENT "$INSTDIR\backups\*.*" "$R3\backups"
    ${EndIf}
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}
!macroend
