$ErrorActionPreference = 'Stop'
# Avoid repainting the legacy PowerShell progress bar on a non-interactive runner.
if ($env:GITHUB_ACTIONS -eq 'true') { $ProgressPreference = 'SilentlyContinue' }

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$Version = '0.172.0'
$Target = 'x86_64-pc-windows-msvc'
$Dest = Join-Path $Root 'resources\codex'
$TargetDir = Join-Path $Dest $Target
$Binary = Join-Path $TargetDir 'bin\codex.exe'
$CodeModeHost = Join-Path $TargetDir 'bin\codex-code-mode-host.exe'
$Ripgrep = Join-Path $TargetDir 'codex-path\rg.exe'
$CommandRunner = Join-Path $TargetDir 'codex-resources\codex-command-runner.exe'
$SandboxSetup = Join-Path $TargetDir 'codex-resources\codex-windows-sandbox-setup.exe'
$PkgJson = Join-Path $TargetDir 'codex-package.json'
$LicensePath = Join-Path $Dest 'LICENSE'
$NoticePath = Join-Path $Dest 'NOTICE'
$IntegrityFile = Join-Path $Dest '.integrity-win32-x64'

# Pinned from npm dist metadata for @openai/codex@0.172.0-win32-x64
$ExpectedSha1 = '01058db3d5c92e26c8593540a7fa2a89fb6fd251'
$ExpectedIntegrity = '48pULjlTwpBZ/TfbOnpnmloHaTQAYELbaiKHEX7qmrtLFIcnPigaNN3omyetPdAuvrRXrmNFRlKfvQme19ZmRA=='
$ExpectedLicenseSha256 = 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc'
$ExpectedNoticeSha256 = '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915'

if (
  (Test-Path -LiteralPath $Binary) -and
  (Test-Path -LiteralPath $CodeModeHost) -and
  (Test-Path -LiteralPath $Ripgrep) -and
  (Test-Path -LiteralPath $CommandRunner) -and
  (Test-Path -LiteralPath $SandboxSetup) -and
  (Test-Path -LiteralPath $PkgJson) -and
  (Test-Path -LiteralPath $LicensePath) -and
  (Test-Path -LiteralPath $NoticePath) -and
  (Test-Path -LiteralPath $IntegrityFile) -and
  ((Get-Content -LiteralPath $IntegrityFile -Raw).Trim() -eq $ExpectedIntegrity)
) {
  Write-Output $Binary
  exit 0
}

$ResourcesDir = Join-Path $Root 'resources'
New-Item -ItemType Directory -Force -Path $ResourcesDir | Out-Null

$StageName = '.codex-fetch-' + [System.Guid]::NewGuid().ToString('N').Substring(0, 8)
$Stage = Join-Path $ResourcesDir $StageName
New-Item -ItemType Directory -Force -Path $Stage | Out-Null

function Invoke-DownloadWithRetry {
  param(
    [string]$Url,
    [string]$OutFile,
    [int]$Retries = 3
  )
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  for ($i = 1; $i -le $Retries; $i++) {
    try {
      Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
      return
    } catch {
      if ($i -eq $Retries) { throw }
      Start-Sleep -Seconds (2 * $i)
    }
  }
}

try {
  $Archive = Join-Path $Stage 'platform.tgz'
  $TarballUrl = "https://registry.npmjs.org/@openai/codex/-/codex-$Version-win32-x64.tgz"
  Invoke-DownloadWithRetry -Url $TarballUrl -OutFile $Archive

  # Verify SHA-1 and SHA-512 integrity
  $ActualSha1 = (Get-FileHash -LiteralPath $Archive -Algorithm SHA1).Hash.ToLowerInvariant()
  if ($ActualSha1 -ne $ExpectedSha1) {
    throw "Codex tarball SHA-1 mismatch: expected $ExpectedSha1, got $ActualSha1"
  }
  $Sha512 = [System.Security.Cryptography.SHA512]::Create()
  try {
    $Stream = [System.IO.File]::OpenRead($Archive)
    try {
      $ActualIntegrity = [System.Convert]::ToBase64String($Sha512.ComputeHash($Stream))
    } finally {
      $Stream.Dispose()
    }
  } finally {
    $Sha512.Dispose()
  }
  if ($ActualIntegrity -ne $ExpectedIntegrity) {
    throw "Codex tarball SHA-512 integrity mismatch: expected $ExpectedIntegrity, got $ActualIntegrity"
  }

  $InstallStage = Join-Path $Stage 'install'
  New-Item -ItemType Directory -Force -Path $InstallStage | Out-Null

  & tar.exe -xzf $Archive -C $InstallStage --strip-components 2 "package/vendor/$Target"
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to extract Codex tarball with tar.exe (exit code $LASTEXITCODE)"
  }

  $LicenseStage = Join-Path $InstallStage 'LICENSE'
  $NoticeStage = Join-Path $InstallStage 'NOTICE'
  Invoke-DownloadWithRetry -Url "https://raw.githubusercontent.com/openai/codex/rust-v$Version/LICENSE" -OutFile $LicenseStage
  Invoke-DownloadWithRetry -Url "https://raw.githubusercontent.com/openai/codex/rust-v$Version/NOTICE" -OutFile $NoticeStage

  $ActualLicenseSha256 = (Get-FileHash -LiteralPath $LicenseStage -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualLicenseSha256 -ne $ExpectedLicenseSha256) {
    throw "LICENSE SHA-256 mismatch: expected $ExpectedLicenseSha256, got $ActualLicenseSha256"
  }
  $ActualNoticeSha256 = (Get-FileHash -LiteralPath $NoticeStage -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualNoticeSha256 -ne $ExpectedNoticeSha256) {
    throw "NOTICE SHA-256 mismatch: expected $ExpectedNoticeSha256, got $ActualNoticeSha256"
  }

  $StageBinary = Join-Path $InstallStage "$Target\bin\codex.exe"
  $VersionOut = (& $StageBinary --version | Out-String).Trim()
  if ($VersionOut -ne "codex-cli $Version") {
    throw "Unexpected codex.exe --version output: '$VersionOut' (expected 'codex-cli $Version')"
  }

  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  if (Test-Path -LiteralPath $TargetDir) {
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
  }
  Move-Item -LiteralPath (Join-Path $InstallStage $Target) -Destination $TargetDir
  Copy-Item -LiteralPath $LicenseStage -Destination $LicensePath -Force
  Copy-Item -LiteralPath $NoticeStage -Destination $NoticePath -Force
  Set-Content -LiteralPath $IntegrityFile -Value $ExpectedIntegrity -NoNewline -Encoding Ascii

  Write-Output $Binary
} finally {
  if (Test-Path -LiteralPath $Stage) {
    Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
