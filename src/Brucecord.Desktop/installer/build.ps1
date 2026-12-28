# Builds the installer of the Windows app: Mist-Setup-<version>.exe. Works in Windows PowerShell and PowerShell 7.
# It is not signed yet, so Windows warns when someone opens it.
param([string]$Version, [string]$Output = "$env:LOCALAPPDATA/bruisecord-dev/installer")
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # downloads are very slow with it
$project = Join-Path $PSScriptRoot '../Brucecord.Desktop.csproj'
if (-not $Version) { $Version = ([xml](Get-Content $project)).SelectSingleNode('//Version').InnerText }

function Assert-Worked([string]$What) {
    if ($LASTEXITCODE -ne 0) { throw "$What failed ($LASTEXITCODE)" }
}
function Assert-Signed([string]$File, [string]$By) {
    $s = Get-AuthenticodeSignature $File
    if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notlike "*O=$By*") { throw "$File is not signed by $By" }
}

$work = Join-Path $Output 'work'
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
New-Item -ItemType Directory $work | Out-Null

# Inno Setup, from NuGet, so that nothing has to be installed. The exact file, or none.
$inno = Join-Path $Output 'inno-6.7.3'
if (-not (Test-Path "$inno/tools/ISCC.exe")) {
    $zip = Join-Path $work 'inno.zip'
    Invoke-WebRequest 'https://api.nuget.org/v3-flatcontainer/tools.innosetup/6.7.3/tools.innosetup.6.7.3.nupkg' -OutFile $zip -UseBasicParsing
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne 'F780898E402FF80612CC8D9FCB8C6E02932BD1CB4C900FFDAA31F9341CFB49F4') { throw 'Inno Setup is not the expected file' }
    Expand-Archive $zip $inno -Force
}
Assert-Signed "$inno/tools/ISCC.exe" 'Pyrsys B.V.'

# Installs WebView2 where it is missing. Microsoft changes this file, so its signature is checked instead.
$webView2 = Join-Path $work 'webview2.exe'
Invoke-WebRequest 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $webView2 -UseBasicParsing
Assert-Signed $webView2 'Microsoft Corporation'

# With .NET inside, so that nothing else has to be installed.
dotnet publish $project -c Release -r win-x64 --self-contained "-p:Version=$Version" "-p:DebugType=none" -o "$work/program" -v quiet --nologo
Assert-Worked 'dotnet publish'
& "$inno/tools/ISCC.exe" /Qp "/DAppVersion=$Version" "/DProgram=$work/program" "/DWebView2=$webView2" "/DOutput=$Output" "$PSScriptRoot/Mist.iss"
Assert-Worked 'Inno Setup'
Remove-Item $work -Recurse -Force
Get-Item "$Output/Mist-Setup-$Version.exe"
