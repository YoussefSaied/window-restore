"""Package only extension sources and the VS Code helper. No local state."""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
from vscode.build import build as build_vscode

ROOT = Path(__file__).resolve().parent
FILES = (
    "metadata.json", "LICENSE", "README.md", "stylesheet.css", "icons/restore-symbolic.svg",
    "app.py", "app.css", "install-app.py", "resources.py", "appLauncher.js", "appService.js",
    "sessionArchive.js", "sessionStore.js", "sessionSignals.js", "windowLayout.js",
    "windowLauncher.js", "indicator.js", "codeIntegration.js", "extension.js",
    "vscode/package.json", "vscode/build.py", "vscode/extension.js", "build.py",
    "docs/window-restore.png", "docs/window-restore-panel.png",
)

def build():
    metadata = json.loads((ROOT / "metadata.json").read_text())
    assert metadata["uuid"] == "window-restore@local"
    dist = ROOT / "dist"
    dist.mkdir(exist_ok=True)
    companion = dist / "window-restore-vscode.vsix"
    build_vscode(companion)
    archive = dist / "window-restore.zip"
    with ZipFile(archive, "w", ZIP_DEFLATED) as out:
        for name in FILES:
            out.write(ROOT / name, name)
        out.write(companion, companion.name)
    print(archive.relative_to(ROOT))
    print(companion.relative_to(ROOT))

if __name__ == "__main__":
    build()
