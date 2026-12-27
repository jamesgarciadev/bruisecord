# Kill leftover spike/test Edge browsers by user-data-dir pattern (never touches the user's main Edge).
param([string[]]$Patterns = @('edge-test-profile', 'spike-2client'))
Get-CimInstance Win32_Process -Filter "name='msedge.exe'" |
  Where-Object {
    $cl = $_.CommandLine
    $cl -and ($Patterns | Where-Object { $cl -like "*$_*" })
  } |
  ForEach-Object {
    Write-Output ("killing msedge pid " + $_.ProcessId)
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }