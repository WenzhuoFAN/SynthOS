#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p dist build/.venv/tmp
project_root="$PWD"
export TMPDIR="$project_root/build/.venv/tmp"
export PYINSTALLER_CONFIG_DIR="$project_root/build/.venv/pyinstaller-cache"
export PIP_DISABLE_PIP_VERSION_CHECK=1
export PIP_NO_CACHE_DIR=1

"${PYTHON:-python3}" -m venv build/.venv
venv_python=build/.venv/bin/python
"$venv_python" -c "import tkinter"
"$venv_python" -m pip install PyInstaller
"$venv_python" -m PyInstaller \
  --noconfirm --windowed --onefile --name SynthosAgentSetup \
  --add-data "$project_root/agents.json:." --distpath dist \
  --workpath build/.venv/pyinstaller-work --specpath build/.venv \
  "$project_root/synthos_agent_setup.py"

archive=dist/SynthosAgentSetup-macos.zip
rm -f "$archive"
ditto -c -k --keepParent dist/SynthosAgentSetup.app "$archive"
printf '%s\n' "$archive"
