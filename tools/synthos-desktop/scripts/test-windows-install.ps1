# Only install into a disposable GitHub-hosted Windows VM. The UI suite already
# covers menu Quit. This test sends a real OS close to the installed executable.
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'This NSIS test requires a disposable GitHub-hosted Windows runner.'
}
if (Get-Process -Name SynthOS -ErrorAction SilentlyContinue) { throw 'Unexpected existing SynthOS instance.' }
$pkg = Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json
if ($Installer -ne "SynthOS-$($pkg.version)-win-x64.exe") { throw 'Unexpected installer name.' }
$target = Join-Path $env:RUNNER_TEMP ("SynthOS-" + [guid]::NewGuid().ToString('N'))
$exe = Join-Path $target 'SynthOS.exe'
$setup = (Resolve-Path -LiteralPath (Join-Path 'dist' $Installer)).Path
function Confirm-InstalledVersion([string]$Expected) {
  # PE metadata may carry electron-builder's fourth, numeric build component.
  $actual = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($actual -notmatch ('^' + [regex]::Escape($Expected) + '(\.\d+)?$')) {
    throw "Unexpected Windows binary version $actual (expected $Expected)"
  }
}
function Wait-AppWindow([System.Diagnostics.Process]$Process, [bool]$Visible) {
  $until = [DateTime]::UtcNow.AddSeconds(25)
  do {
    $Process.Refresh()
    if ($Process.HasExited) { throw 'Installed app unexpectedly exited.' }
    if (($Process.MainWindowHandle -ne [IntPtr]::Zero) -eq $Visible) { return }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $until)
  throw "Installed window did not reach visible=$Visible"
}

try {
  if ($env:PREVIOUS_VERSION) {
    if ($env:PREVIOUS_VERSION -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid previous version.' }
    $oldSetup = Join-Path $env:RUNNER_TEMP "previous-installer\SynthOS-$env:PREVIOUS_VERSION-win-x64.exe"
    $prior = Start-Process -FilePath $oldSetup -ArgumentList "/S /currentuser /D=$target" -PassThru
    if (-not $prior.WaitForExit(90000) -or $prior.ExitCode -ne 0) { throw 'Prior version setup failed.' }
    Confirm-InstalledVersion $env:PREVIOUS_VERSION
  }
  $install = Start-Process -FilePath $setup -ArgumentList "/S /currentuser /D=$target" -PassThru
  if (-not $install.WaitForExit(90000) -or $install.ExitCode -ne 0) { throw 'NSIS installation failed.' }
  foreach ($relative in @('SynthOS.exe', 'resources\app.asar', 'resources\icon.ico', 'Uninstall SynthOS.exe',
      'resources\codex\x86_64-pc-windows-msvc\bin\codex.exe',
      'resources\codex\x86_64-pc-windows-msvc\codex-resources\codex-command-runner.exe')) {
    if ((Get-Item -LiteralPath (Join-Path $target $relative)).Length -le 0) { throw "Missing $relative" }
  }
  $version = $pkg.version
  Confirm-InstalledVersion $version
  if ($env:PREVIOUS_VERSION) { Write-Output "NSIS upgrade verified from $env:PREVIOUS_VERSION to $version" }
  $cli = Join-Path $target 'resources\codex\x86_64-pc-windows-msvc\bin\codex.exe'
  $pin = & $cli --version
  if ($LASTEXITCODE -ne 0 -or $pin -notmatch '0\.172\.0\b') { throw 'Installed CLI version mismatch.' }
  Write-Output "Installed SynthOS $version and $pin, icon and resources OK"
  $main = Start-Process -FilePath $exe -PassThru
  Wait-AppWindow $main $true
  Start-Sleep -Milliseconds 1500
  if (-not $main.CloseMainWindow()) { throw 'Native close message was not accepted.' }
  Wait-AppWindow $main $false
  Start-Sleep -Milliseconds 800
  $second = Start-Process -FilePath $exe -PassThru
  if (-not $second.WaitForExit(20000)) { throw 'Second launch did not yield to the first instance.' }
  Wait-AppWindow $main $true
  Write-Output 'Installed client launch, native close to tray and same-process reopen OK'
} finally {
  # No pre-existing process is touched. The runner and its profile are discarded.
  Get-Process -Name SynthOS -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $exe } | Stop-Process -Force -ErrorAction SilentlyContinue
  $uninstall = Join-Path $target 'Uninstall SynthOS.exe'
  if (Test-Path -LiteralPath $uninstall) {
    $remove = Start-Process -FilePath $uninstall -ArgumentList '/S /currentuser' -PassThru
    if (-not $remove.WaitForExit(60000) -or $remove.ExitCode -ne 0) { throw 'NSIS uninstall failed.' }
    for ($i = 0; $i -lt 80 -and (Test-Path -LiteralPath $exe); $i++) { Start-Sleep -Milliseconds 250 }
    if (Test-Path -LiteralPath $exe) { throw 'Executable still present after uninstall.' }
    Write-Output 'NSIS uninstall OK'
  }
}
