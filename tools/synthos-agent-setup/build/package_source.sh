#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
python3 -c '
import os
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

archive = Path("dist/synthos-agent-setup-source.zip")
archive.parent.mkdir(exist_ok=True)
files = [Path(name) for name in (".gitignore", "agents.json", "README.md", "synthos_agent_setup.py")]
for directory in ("build", "synthos_setup", "tests"):
    for root, dirs, names in os.walk(directory):
        dirs[:] = [name for name in dirs if not name.startswith(".") and name not in {"__pycache__", "dist"}]
        files.extend(
            Path(root, name) for name in names if Path(name).suffix in {".py", ".sh", ".ps1", ".bat"}
        )
with ZipFile(archive, "w", compression=ZIP_DEFLATED) as package:
    for path in sorted(files):
        if not path.is_symlink():
            package.write(path, path.as_posix())
print(archive)
'
