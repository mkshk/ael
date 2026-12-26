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

; Uninstalling (plan M10; docs/decisions/0018-m10-hardening.md; docs/desktop-app.md, "Uninstalling").
;
; Every uninstall a person starts removes what AEL registered for this user: the "start at login" entry
; (and Windows's on/off switch for it), the ael:// link handler, electron-updater's downloads and the
; cache. electron-builder removes the shortcuts and the uninstall entry. A value or key is removed only if
; it points into this install, so another program's entries are never touched.
;
; The data (%LOCALAPPDATA%\AEL: profiles, run history, backups, models, logs; %APPDATA%\AEL: settings and
; the encrypted keys) stays unless the person says otherwise: a person who starts the uninstall is asked,
; with its size, and No is the default. A silent uninstall (/S) keeps it; --delete-app-data deletes it
; (electron-builder's own switch, which also removes %APPDATA%\AEL). An update runs the old uninstaller
; with --updated: then nothing here runs, so updating keeps everything, the login entry included.
;
; customUnInit runs in un.onInit, before the uninstall section. In a one-click installer un.onInit has
; already made the uninstall silent after its "Are you sure?" box, so the question is asked here, with
; the uninstaller made non-silent for that one box.
;
; electron-builder runs makensis with -WX (warnings are errors): the variable exists only in the
; uninstaller's build, the one place it is used. ${isUpdated} (electron-builder's flag test) uses $R9.
!ifdef BUILD_UNINSTALLER
  Var aelDeleteData
!endif

!macro aelPointsIntoInstall VALUE RESULT
  ; RESULT = 1 if VALUE starts with $INSTDIR\ or "$INSTDIR\ (== ignores case, as Windows paths do).
  ; Uses $R8 and $R9 only.
  StrCpy ${RESULT} 0
  StrLen $R9 "$INSTDIR\"
  StrCpy $R8 ${VALUE} $R9
  ${If} $R8 == "$INSTDIR\"
    StrCpy ${RESULT} 1
  ${EndIf}
  StrCpy $R8 ${VALUE} 1
  ${If} $R8 == "$\""
    StrCpy $R8 ${VALUE} $R9 1
    ${If} $R8 == "$INSTDIR\"
      StrCpy ${RESULT} 1
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInit
  StrCpy $aelDeleteData 0
  ${IfNot} ${isUpdated}
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "--delete-app-data" $R1
    ${IfNot} ${Errors}
      StrCpy $aelDeleteData 1
    ${Else}
      ClearErrors
      ${GetOptions} $R0 "/S" $R1
      ${If} ${Errors}
        ; started by a person (Settings > Apps, or the Start menu): ask, No by default
        StrCpy $R2 0
        ClearErrors
        ${GetSize} "$LOCALAPPDATA\AEL" "/S=0M" $R3 $R4 $R5
        ${IfNot} ${Errors}
          IntOp $R2 $R2 + $R3
        ${EndIf}
        ClearErrors
        ${GetSize} "$APPDATA\AEL" "/S=0M" $R3 $R4 $R5
        ${IfNot} ${Errors}
          IntOp $R2 $R2 + $R3
        ${EndIf}
        ${If} ${FileExists} "$LOCALAPPDATA\AEL\*.*"
        ${OrIf} ${FileExists} "$APPDATA\AEL\*.*"
          !ifdef ONE_CLICK
            SetSilent normal
          !endif
          MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your AEL data?$\r$\n$\r$\nYour profiles, workflows, run history, backups, models, logs and settings ($R2 MB) are in:$\r$\n$LOCALAPPDATA\AEL$\r$\n$APPDATA\AEL$\r$\n$\r$\nChoose No to keep them: installing AEL again finds them." /SD IDNO IDNO aelKeepData
            StrCpy $aelDeleteData 1
          aelKeepData:
          !ifdef ONE_CLICK
            SetSilent silent
          !endif
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; Deletes a folder without following a junction or symbolic link inside it. NSIS's RMDir /r follows them:
; with a models folder moved to another drive through a junction, it deletes what is on that drive (the
; Windows installer check in CI found this). cmd's rd /s removes a link and leaves what it points to. A
; folder that is itself a link loses only the link. GetFileAttributes reads the link, not its target.
; Uses $R4 and $R5.
!macro aelRemoveTree DIR
  System::Call 'kernel32::GetFileAttributes(t "${DIR}")i .R5'
  ${If} $R5 != -1
    IntOp $R4 $R5 & 0x400
    ${If} $R4 != 0
      RMDir "${DIR}"
    ${Else}
      nsExec::Exec '"$SYSDIR\cmd.exe" /d /c rd /s /q "${DIR}"'
      Pop $R4
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    ; start at login (Electron's setLoginItemSettings): a value in Run that starts AEL.exe from this folder,
    ; and Windows's switch for it under StartupApproved, which has the same name
    StrCpy $R6 0
    ${Do}
      ClearErrors
      EnumRegValue $R7 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" $R6
      ${If} ${Errors}
      ${OrIf} $R7 == ""
        ${ExitDo}
      ${EndIf}
      ReadRegStr $R3 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" $R7
      !insertmacro aelPointsIntoInstall $R3 $R5
      ${If} $R5 == 1
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" $R7
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" $R7
      ${Else}
        IntOp $R6 $R6 + 1
      ${EndIf}
    ${Loop}
    ; the ael:// link handler (src/main/auth/registrar.ts), if it opens this install
    ReadRegStr $R3 HKCU "Software\Classes\ael\shell\open\command" ""
    !insertmacro aelPointsIntoInstall $R3 $R5
    ${If} $R5 == 1
      DeleteRegKey HKCU "Software\Classes\ael"
    ${EndIf}
    ; electron-updater's downloaded installers, and the cache (both can always be deleted)
    !insertmacro aelRemoveTree "$LOCALAPPDATA\@aelapp-updater"
    !insertmacro aelRemoveTree "$LOCALAPPDATA\AEL\Cache"
    ; before electron-builder's own RMDir /r of %APPDATA%\AEL for --delete-app-data, which then finds
    ; nothing left to follow
    ${If} $aelDeleteData == 1
      !insertmacro aelRemoveTree "$LOCALAPPDATA\AEL"
      !insertmacro aelRemoveTree "$APPDATA\AEL"
    ${EndIf}
  ${EndIf}
!macroend
