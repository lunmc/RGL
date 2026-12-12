; RGL 自定义 portable 引导脚本（覆盖 electron-builder 默认模板）
; 与默认模板的唯一区别：解压目录固定在 %LOCALAPPDATA%\rgl-launcher\portable-runtime，
; 并用 <版本号>.mark 标记，只有版本变化时才重新解压；其余情况直接启动已解压的程序。
; 这样仍然是「单文件 exe」分发，但启动只有第一次慢，之后 1 秒内起来。

!include "common.nsh"
!include "extractAppPackage.nsh"

CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

Function .onInit
  !ifndef SPLASH_IMAGE
    SetSilent silent
  !endif

  !insertmacro check64BitAndSetRegView
FunctionEnd

Function .onGUIInit
  InitPluginsDir

  !ifdef SPLASH_IMAGE
    File /oname=$PLUGINSDIR\splash.bmp "${SPLASH_IMAGE}"
    BgImage::SetBg $PLUGINSDIR\splash.bmp
    BgImage::Redraw
  !endif
FunctionEnd

Section
  !ifdef SPLASH_IMAGE
    HideWindow
  !endif

  ; 解压目录优先放在 exe 同级的 .\rgl-launcher\portable-runtime（跟着启动器一起走）；
  ; 放 exe 旁边写不了（比如放在受保护目录、只读盘）时退回 %LOCALAPPDATA%。
  StrCpy $INSTDIR "$EXEDIR\rgl-launcher\portable-runtime"
  ClearErrors
  CreateDirectory "$INSTDIR"
  FileOpen $1 "$INSTDIR\.writable" w
  IfErrors 0 rgl_dir_ok
  StrCpy $INSTDIR "$LOCALAPPDATA\rgl-launcher\portable-runtime"
  CreateDirectory "$INSTDIR"
  Goto rgl_dir_done
  rgl_dir_ok:
  FileClose $1
  Delete "$INSTDIR\.writable"
  rgl_dir_done:

  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("RGL_RUNTIME_DIR", "$INSTDIR").r0'

  IfFileExists "$INSTDIR\rgl-runtime-${VERSION}.mark" 0 rgl_extract
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 rgl_extract
  Goto rgl_run

  rgl_extract:
  RMDir /r $INSTDIR
  SetOutPath $INSTDIR

  !ifdef APP_DIR_64
    !ifdef APP_DIR_ARM64
      !ifdef APP_DIR_32
        ${if} ${IsNativeARM64}
          File /r "${APP_DIR_ARM64}\*.*"
        ${elseif} ${RunningX64}
          File /r "${APP_DIR_64}\*.*"
        ${else}
          File /r "${APP_DIR_32}\*.*"
        ${endIf}
      !else
        ${if} ${IsNativeARM64}
          File /r "${APP_DIR_ARM64}\*.*"
        ${else}
          File /r "${APP_DIR_64}\*.*"
        ${endIf}
      !endif
    !else
      !ifdef APP_DIR_32
        ${if} ${RunningX64}
          File /r "${APP_DIR_64}\*.*"
        ${else}
          File /r "${APP_DIR_32}\*.*"
        ${endIf}
      !else
        File /r "${APP_DIR_64}\*.*"
      !endif
    !endif
  !else
    !ifdef APP_DIR_32
      File /r "${APP_DIR_32}\*.*"
    !else
      !insertmacro extractEmbeddedAppPackage
    !endif
  !endif

  FileOpen $0 "$INSTDIR\rgl-runtime-${VERSION}.mark" w
  FileClose $0

  rgl_run:
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  ${StdUtils.GetAllParameters} $R0 0

  ; 解压完成后必须把引导窗口藏起来：ExecWait 会一直等到启动器退出。
  ; 不藏的话窗口会从启动图恢复成小尺寸的「RGL Setup: Installing」进度窗，
  ; 关不掉、挡住界面，直到启动器退出才消失。
  HideWindow
  !ifdef SPLASH_IMAGE
    BgImage::Destroy
  !endif

  ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0" $0
  SetErrorLevel $0

  SetOutPath $EXEDIR
SectionEnd
