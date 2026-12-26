; AEL's additions to electron-builder's NSIS installer (scripts/package.mjs, nsis.include).
;
; Install for this user in %LOCALAPPDATA%\Programs\AEL (plan M9). For a per-user one-click installer,
; electron-builder names the folder after package.json's "name" (APP_FILENAME, "@aelapp" for
; "@ael/app"), not after the product. customInit runs after electron-builder has chosen $INSTDIR, so
; this renames only that last folder, and only on a first install: an earlier install's folder (the
; InstallLocation electron-builder keeps in the registry, which updates reuse) and a /D= path are left
; as they are.
!macro customInit
  ${If} $perUserInstallationFolder == ""
    ${GetFileName} $INSTDIR $R0
    ${If} $R0 == "${APP_FILENAME}"
      ${GetParent} $INSTDIR $R1
      StrCpy $INSTDIR "$R1\AEL"
    ${EndIf}
  ${EndIf}
!macroend
