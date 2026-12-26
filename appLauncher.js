'use strict';

const { Gio } = imports.gi;
const Me = imports.misc.extensionUtils.getCurrentExtension();

var openApp = function () {
    const app = Gio.DesktopAppInfo.new('local.WindowRestore.desktop');
    if (app) {
        app.launch([], global.create_app_launch_context(0, -1));
    } else {
        Gio.Subprocess.new(['/usr/bin/python3', Me.dir.get_child('app.py').get_path()],
            Gio.SubprocessFlags.NONE);
    }
};
