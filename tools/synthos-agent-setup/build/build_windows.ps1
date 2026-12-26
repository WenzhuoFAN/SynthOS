$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$LocalEnvironment = @{
    TEMP = (Join-Path $ProjectRoot "build/.venv/tmp")
    TMP = (Join-Path $ProjectRoot "build/.venv/tmp")
    PYINSTALLER_CONFIG_DIR = (Join-Path $ProjectRoot "build/.venv/pyinstaller-cache")
    PIP_DISABLE_PIP_VERSION_CHECK = "1"
    PIP_NO_CACHE_DIR = "1"
}
$SavedEnvironment = @{}
Push-Location $ProjectRoot
try {
    New-Item -ItemType Directory -Force "build/.venv/tmp" | Out-Null
    foreach ($Name in $LocalEnvironment.Keys) {
        $SavedEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, "Process")
        [Environment]::SetEnvironmentVariable($Name, $LocalEnvironment[$Name], "Process")
    }
    if (Get-Command py -ErrorAction SilentlyContinue) {
        & py -3 -m venv build/.venv
    } else {
        & python -m venv build/.venv
    }
    if ($LASTEXITCODE -ne 0) { throw "venv creation failed" }
    $VenvPython = Join-Path $ProjectRoot "build/.venv/Scripts/python.exe"

    & $VenvPython -c "import tkinter"
    if ($LASTEXITCODE -ne 0) { throw "tkinter is required" }
    & $VenvPython -m pip install PyInstaller
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller installation failed" }
    $BuildOptions = @(
        "--noconfirm", "--windowed", "--onefile", "--name", "SynthosAgentSetup",
        "--add-data", ((Join-Path $ProjectRoot "agents.json") + ":."), "--distpath", "dist",
        "--workpath", "build/.venv/pyinstaller-work", "--specpath", "build/.venv",
        (Join-Path $ProjectRoot "synthos_agent_setup.py")
    )
    & $VenvPython -m PyInstaller @BuildOptions
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed" }

    Compress-Archive -Path "dist/SynthosAgentSetup.exe" -DestinationPath "dist/SynthosAgentSetup-windows.zip" -Force
    Write-Output "dist/SynthosAgentSetup-windows.zip"
} finally {
    foreach ($Name in $SavedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($Name, $SavedEnvironment[$Name], "Process")
    }
    Pop-Location
}
