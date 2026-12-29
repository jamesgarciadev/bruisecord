; The installer of the Windows app. Build it with build.ps1. Rules: docs/phase5-clients-design.md.
#ifndef AppVersion
  #error Use build.ps1
#endif

[Setup]
AppId={{6B0E3C1F-7D0B-4C0E-9B57-1C1D0A4E52F3}
AppName=Mist
AppVersion={#AppVersion}
AppVerName=Mist {#AppVersion}
VersionInfoVersion={#AppVersion}
; For this user only, so no administrator rights. Not {localappdata}\Mist: that has the login, which updates must leave alone.
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\Mist
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; Mist closes itself (QuitMist), which ends a call properly.
CloseApplications=no
WizardStyle=modern
SetupIconFile=..\mist.ico
UninstallDisplayIcon={app}\Mist.exe
OutputDir={#Output}
OutputBaseFilename=Mist-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes

[Tasks]
Name: desktopicon; Description: "Put an icon on the desktop"; Flags: unchecked

[Files]
Source: "{#Program}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs
Source: "{#WebView2}"; DestDir: "{tmp}"; DestName: "webview2.exe"; Flags: deleteafterinstall; Check: WebView2Missing

[Icons]
Name: "{userprograms}\Mist"; Filename: "{app}\Mist.exe"
Name: "{userdesktop}\Mist"; Filename: "{app}\Mist.exe"; Tasks: desktopicon

[Registry]
; Only the app turns this on (StartWithWindows.cs); uninstalling turns it off.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "Mist"; Flags: uninsdeletevalue dontcreatekey

[Run]
Filename: "{tmp}\webview2.exe"; Parameters: "/silent /install"; StatusMsg: "Installing Microsoft WebView2, which shows Mist's pages..."; Check: WebView2Missing
Filename: "{app}\Mist.exe"; Description: "Open Mist"; Flags: nowait postinstall skipifsilent

[Code]
const
  StillRunningCode = 20; { Program.cs }
  StillRunning = 'Mist is still running. Leave your call, quit Mist from its icon near the clock, and try again.';

function HasVersion(Root: Integer; Key: String): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(Root, Key, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0');
end;

{ https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution }
function WebView2Missing: Boolean;
begin
  Result := not HasVersion(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')
    and not HasVersion(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}');
end;

function SetEnvironmentVariable(Name, Value: String): Boolean;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

{ Asks a running Mist to quit, and waits. It asks the user first if there is a call.
  Any other failure means that Mist is damaged and can't start, so it must not stand in the way of repairing or removing it. }
function QuitMist: Boolean;
var
  Code: Integer;
  Program_: String;
begin
  Program_ := ExpandConstant('{app}\Mist.exe');
  SetEnvironmentVariable('DOTNET_DISABLE_GUI_ERRORS', '1'); { or a damaged Mist shows a message about .NET, and waits }
  Result := not (FileExists(Program_) and Exec(Program_, '--quit', '', SW_SHOWNORMAL, ewWaitUntilTerminated, Code)
    and (Code = StillRunningCode));
  SetEnvironmentVariable('DOTNET_DISABLE_GUI_ERRORS', '0');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not QuitMist then
    Result := StillRunning;
end;

function InitializeUninstall: Boolean;
begin
  Result := QuitMist;
  if not Result then
    SuppressibleMsgBox(StillRunning, mbError, MB_OK, IDOK);
end;

function Asked(Parameter: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Parameter) = 0 then
      Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data, Left: String;
  I: Integer;
begin
  Data := ExpandConstant('{localappdata}\Mist');
  if (CurUninstallStep <> usPostUninstall) or not DirExists(Data) then
    Exit;
  if not Asked('/DELETELOGIN') then
    if SuppressibleMsgBox('Mist is removed.' + #13#10#13#10 + 'Also delete your saved login on this PC? You would then need a new code to use Mist here again.' + #13#10#13#10 +
      'If you are the Owner and this is your only device, you would need a new setup code from the server itself. A code from a friend is not enough.',
      mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) <> IDYES then
      Exit;
  { WebView2 lets go of its files a little later. }
  for I := 1 to 40 do
  begin
    if DelTree(Data, True, True, True) or not DirExists(Data) then
      Exit;
    Sleep(250);
  end;
  Left := 'Mist is removed, but your saved login is still on this PC, because something is using its files.' + #13#10#13#10 +
    'Restart the PC, then delete this folder:' + #13#10 + Data + #13#10#13#10 +
    'The Owner can also remove this device in Mist, under People & devices. The saved login is then useless, even if the folder stays.';
  Log(Left);
  SuppressibleMsgBox(Left, mbError, MB_OK, IDOK);
end;
