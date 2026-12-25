# Runs cargo on Windows machines that have no MinGW, e.g. `pwsh tools/windows-gnu/cargo.ps1 test`.
# See as.rs for why. Not needed on Linux, or once a full MinGW-w64 is on PATH.
$ErrorActionPreference = 'Stop'
$crate = Resolve-Path "$PSScriptRoot/../.."
$tools = "$crate/target/windows-gnu-tools"

if (-not (Test-Path "$tools/as.exe")) {
    $bundled = "$(rustc --print sysroot)/lib/rustlib/x86_64-pc-windows-gnu/bin/self-contained"
    New-Item -ItemType Directory -Force $tools | Out-Null
    # dlltool only looks for `as` in its own folder, so it needs a copy next to ours.
    Copy-Item "$bundled/dlltool.exe", "$bundled/*.dll" $tools
    rustc --edition 2024 -O -o "$tools/as.exe" "$PSScriptRoot/as.rs"
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}

$env:PATH = "$tools;$env:PATH"
Push-Location $crate
try { cargo @args } finally { Pop-Location }
exit $LASTEXITCODE
