!macro RefreshShortcutCase OldLink NewLink
  ${If} "${OldLink}" == "${NewLink}"
  ${AndIf} "${OldLink}" S!= "${NewLink}"
  ${AndIf} ${FileExists} "${OldLink}"
    System::Call 'kernel32::MoveFileExW(w "${OldLink}", w "${NewLink}", i 1) i .r0'
  ${EndIf}
!macroend

!macro customInstall
  ; The standard upgrade keeps existing shortcuts and compares paths without case.
  ${If} $keepShortcuts == "true"
    !insertmacro RefreshShortcutCase $oldStartMenuLink $newStartMenuLink
    !insertmacro RefreshShortcutCase $oldDesktopLink $newDesktopLink
  ${EndIf}
!macroend
