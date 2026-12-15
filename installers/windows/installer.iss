; PixKul Windows Installer
; Built with Inno Setup 6 (https://jrsoftware.org/isdl.php)
; Build with:  & "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" installer.iss
; Run from the folder containing this file and PixKul_src\ alongside it.

#define MyAppName "PixKul"
#define MyAppVersion "1.04"
#define MyAppPublisher "PixKul"
#define MyAppExeName "run_server.bat"

[Setup]
AppId={{B7C2E4A1-6F3D-4A2E-9B1C-3D5E7F9A1B2C}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=installer_output
OutputBaseFilename=PixKulSetup
SetupIconFile=PixKul_src\pixkul.ico
LicenseFile=PixKul_src\LICENSE
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\pixkul.ico

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
; Ships the source tree as-is. Nothing is pre-built here -- the venv,
; node_modules, and the frontend production build are all created on
; the end user's own machine during install (see CurStepChanged
; below), matching how the README's own "run from source" steps work.
; This keeps the installer small and avoids shipping a build that's
; already stale relative to whatever Python/Node the user has.
Source: "PixKul_src\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; \
  Excludes: "venv\*,frontend\node_modules\*,backend\static\*,data\db\*.db,data\repository\*,data\input\*,__pycache__\*,*.pyc"

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\pixkul.ico"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"; IconFilename: "{app}\pixkul.ico"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\pixkul.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Launch PixKul now"; Flags: postinstall nowait skipifsilent shellexec

[Code]
var
  PortPage: TInputQueryWizardPage;
  ChosenPort: String;

// ---------- Custom wizard page: choose the port PixKul serves on ----------
procedure InitializeWizard;
begin
  PortPage := CreateInputQueryPage(wpSelectDir,
    'Choose a Port', 'Which port should PixKul run on?',
    'PixKul will be reachable at http://localhost:<port>. The default ' +
    'works for almost everyone -- only change this if something else ' +
    'on your machine already uses port 8000.');
  PortPage.Add('Port:', False);
  PortPage.Values[0] := '8000';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  PortNum: Integer;
begin
  Result := True;

  // Reinstall reassurance: if the chosen folder already holds a PixKul
  // library, say plainly that installing here never touches it. That is
  // true because [Files] excludes data\db\*.db, data\repository\* and
  // data\input\*, and nothing else in this installer writes to those
  // folders.
  if CurPageID = wpSelectDir then
  begin
    if FileExists(WizardForm.DirEdit.Text + '\data\db\repository.db') then
      MsgBox('An existing PixKul library was found in this folder.' + #13#10 + #13#10 +
        'Installing here updates PixKul itself, but your photos, videos and database ' +
        'are never modified, moved or deleted.', mbInformation, MB_OK);
  end;

  if CurPageID = PortPage.ID then
  begin
    PortNum := StrToIntDef(PortPage.Values[0], -1);
    if (PortNum < 1) or (PortNum > 65535) then
    begin
      MsgBox('Please enter a valid port number between 1 and 65535.', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

// ---------- Dependency detection, all via winget (only installs what's missing) ----------
function IsCommandAvailable(const CommandName: String): Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec('cmd.exe', '/C where ' + CommandName + ' >nul 2>&1', '',
    SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

function WingetAvailable: Boolean;
begin
  Result := IsCommandAvailable('winget');
end;

procedure InstallViaWinget(const PackageId, DisplayName: String);
var
  ResultCode: Integer;
  StatusMsg: String;
begin
  StatusMsg := 'Installing ' + DisplayName + ' (this can take a few minutes)...';
  WizardForm.StatusLabel.Caption := StatusMsg;
  WizardForm.ProgressGauge.Style := npbstMarquee;
  Exec('winget.exe', 'install --id ' + PackageId + ' -e --silent --accept-package-agreements --accept-source-agreements',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure EnsureDependencies;
begin
  if not WingetAvailable then
  begin
    MsgBox('winget was not found on this machine. PixKul needs Python 3.11, ' +
      'Node.js, ExifTool, and FFmpeg -- please install these manually if the ' +
      'automatic setup below fails, then re-run this installer.',
      mbInformation, MB_OK);
    Exit;
  end;

  if not IsCommandAvailable('python') then
    InstallViaWinget('Python.Python.3.11', 'Python 3.11');

  if not IsCommandAvailable('node') then
    InstallViaWinget('OpenJS.NodeJS.LTS', 'Node.js');

  if not IsCommandAvailable('exiftool') then
    InstallViaWinget('OliverBetz.ExifTool', 'ExifTool');

  if not IsCommandAvailable('ffmpeg') then
    InstallViaWinget('Gyan.FFmpeg', 'FFmpeg');
end;

// ---------- venv + dependency install + frontend build, all after files are copied ----------
procedure RunBuildStep(const Description, Executable, Parameters, WorkDir: String; const StepNum, TotalSteps: Integer);
var
  ResultCode: Integer;
begin
  WizardForm.ProgressGauge.Style := npbstNormal;
  WizardForm.ProgressGauge.Max := TotalSteps;
  WizardForm.ProgressGauge.Position := StepNum - 1;
  WizardForm.StatusLabel.Caption := Description + ' (step ' + IntToStr(StepNum) + ' of ' + IntToStr(TotalSteps) + ')';
  if not Exec(ExpandConstant(Executable), Parameters, WorkDir, SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    MsgBox('Step failed to start: ' + Description, mbError, MB_OK)
  else if ResultCode <> 0 then
    MsgBox('This step reported an error and may need to be re-run manually: ' + Description + #13#10 +
      'See the Developer Guide if this keeps happening.', mbError, MB_OK);
  WizardForm.ProgressGauge.Position := StepNum;
end;

procedure GenerateRunServerBat(const AppDir, Port: String);
var
  Lines: TArrayOfString;
begin
  SetArrayLength(Lines, 6);
  Lines[0] := '@echo off';
  Lines[1] := 'cd /d "' + AppDir + '"';
  Lines[2] := 'call venv\Scripts\activate.bat';
  Lines[3] := 'set PIXKUL_PORT=' + Port;
  Lines[4] := 'start "" /B cmd /C "timeout /T 4 >nul & start http://localhost:' + Port + '"';
  Lines[5] := 'python manage.py serve';
  SaveStringsToFile(AppDir + '\run_server.bat', Lines, False);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  AppDir, Port: String;
begin
  if CurStep = ssPostInstall then
  begin
    AppDir := ExpandConstant('{app}');
    Port := PortPage.Values[0];

    EnsureDependencies;

    WizardForm.ProgressGauge.Style := npbstNormal;
    WizardForm.ProgressGauge.Max := 5;
    WizardForm.ProgressGauge.Position := 0;

    RunBuildStep('Creating Python virtual environment...',
      'py.exe', '-3.11 -m venv "' + AppDir + '\venv"', AppDir, 1, 5);

    RunBuildStep('Installing Python dependencies (this is the slowest step)...',
      AppDir + '\venv\Scripts\python.exe', '-m pip install --upgrade pip -r requirements.txt', AppDir, 2, 5);

    RunBuildStep('Installing frontend dependencies...',
      'cmd.exe', '/C npm install', AppDir + '\frontend', 3, 5);

    RunBuildStep('Installing react-window (pinned version)...',
      'cmd.exe', '/C npm install react-window@1.8.10 --legacy-peer-deps', AppDir + '\frontend', 4, 5);

    RunBuildStep('Building the frontend...',
      'cmd.exe', '/C npm run build', AppDir + '\frontend', 5, 5);

    GenerateRunServerBat(AppDir, Port);

    // Data folder skeleton -- matches the fresh-install scaffold described
    // in README.md, so manage.py's own path assumptions hold immediately.
    CreateDir(AppDir + '\data');
    CreateDir(AppDir + '\data\input');
    CreateDir(AppDir + '\data\db');
    CreateDir(AppDir + '\data\repository');
  end;
end;

// ---------- Uninstaller: separate, explicit, defaults to keeping photo data ----------
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDir: String;
  DeleteData: Boolean;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    AppDir := ExpandConstant('{app}');

    DeleteData := (MsgBox(
      'PixKul itself has been removed.' + #13#10 + #13#10 +
      'Do you also want to permanently delete your photo/video library ' +
      '(everything in the data\ folder)?' + #13#10 + #13#10 +
      'Choose No to keep your data -- you can point a future install at ' +
      'this same folder to pick up right where you left off.',
      mbConfirmation, MB_YESNO) = IDYES);

    if DeleteData then
      DelTree(AppDir + '\data', True, True, True);

    DelTree(AppDir + '\venv', True, True, True);
    DelTree(AppDir + '\frontend\node_modules', True, True, True);
    DelTree(AppDir + '\backend\static', True, True, True);
  end;
end;
