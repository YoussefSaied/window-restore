#!/usr/bin/python3
import os
from pathlib import Path
import subprocess
import tempfile


APP_ID = 'local.WindowRestore'
directory = Path(__file__).resolve().parent


def exec_arg(value):
    # Quote both the Desktop Entry string and its Exec argument.
    quoted = str(value).replace('\\', '\\\\').replace('"', '\\"').replace('`', '\\`').replace('$', '\\$')
    return '"' + quoted.replace('\\', '\\\\').replace('%', '%%') + '"'


def install():
    data = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share')
    destination = data / 'applications'
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as scratch:
        desktop = Path(scratch) / f'{APP_ID}.desktop'
        icon = str(directory / 'icons/restore-symbolic.svg').replace('\\', '\\\\')
        desktop.write_text(f'''[Desktop Entry]
Type=Application
Name=Window Restore
Comment=Browse and restore desktop sessions
Exec=/usr/bin/python3 {exec_arg(directory / "app.py")}
Icon={icon}
Terminal=false
StartupNotify=true
StartupWMClass={APP_ID}
Categories=Utility;
Keywords=window;session;history;restore;
''', encoding='utf-8')
        subprocess.run(['desktop-file-install', '--dir', str(destination), str(desktop)], check=True)


if __name__ == '__main__':
    install()
