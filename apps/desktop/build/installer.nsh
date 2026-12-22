; Added to the Windows installer by electron-builder (§17).
;
; The app registers its links (`agent-rishi://`) for the user each time it starts. Take that back
; when it is uninstalled, unless another copy of the app has them now. An update runs the
; uninstaller too; the app is about to start again there.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $R0 HKCU "Software\Classes\${APP_FILENAME}\shell\open\command" ""
    ${if} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
      DeleteRegKey HKCU "Software\Classes\${APP_FILENAME}"
    ${endif}
  ${endif}
!macroend
