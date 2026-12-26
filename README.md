# Window Restore

Pick individual windows from a previous GNOME session and put them back on their workspaces. The top panel menu shows the last login. The desktop app also keeps named layouts and the latest 168 hourly snapshots.

<img src="docs/window-restore.png" alt="Two windows selected from a fictional desktop" width="720">

## Build and install

This version targets **GNOME Shell 42**. The desktop app uses Python 3, PyGObject, GTK 4, libadwaita and desktop-file-utils. The optional VS Code companion needs VS Code 1.90 or later.

```sh
python3 build.py
gnome-extensions install dist/window-restore.zip
/usr/bin/python3 "${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/window-restore@local/install-app.py"
```

Log out and back in, then enable Window Restore in Extensions or run `gnome-extensions enable window-restore@local`. The first login may have no previous session to restore. To turn the extension off, run `gnome-extensions disable window-restore@local`.

For project folders and file tabs, install the optional companion with `code --install-extension dist/window-restore-vscode.vsix`. It can restore tabs from snapshots taken after it starts. Unsaved content still depends on the editor’s own recovery.

## Using it

<img src="docs/window-restore-panel.png" width="310" alt="The previous session menu in the top panel">

- Expand an app in the top panel menu, tick the windows you want and choose **Restore selected**.
- In the desktop app, save a layout with **Save Session** or open an hourly snapshot. GNOME may renumber empty dynamic workspaces. Monitor changes and app size limits can affect placement.
- The extension reuses matching windows when possible. Files can reopen folders. Other applications control which documents they reopen. Brave can restore all its windows at once. Its checkboxes control which windows are positioned.
- **This desktop** shows running windows and recent resource use. Force quitting an app can close other windows that share its processes and lose unsaved edits.

## Local state

Window titles, geometry, workspaces and folder URIs stay under `${XDG_STATE_HOME:-~/.local/state}/window-restore/`. The VS Code helper records project and file URIs, not file contents. Keep this state private. Both screenshots use fictional windows.

## License

GPL version 3. The window capture and placement logic and the restore icon adapt [Another Window Session Manager v41](https://extensions.gnome.org/review/43398) by nlpsuge and contributors. This version adds selective restore, a session library, a GTK app and VS Code integration. See [LICENSE](LICENSE).
