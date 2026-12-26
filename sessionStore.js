'use strict';

const { Gio, GLib } = imports.gi;

var readJson = function (file) {
    try {
        const [, contents] = file.load_contents(null);
        return JSON.parse(imports.byteArray.toString(contents));
    } catch (error) {
        if (!error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND))
            logError(error, 'Window Restore could not read ' + file.get_basename());
        return null;
    }
};

var writeJson = function (file, data) {
    file.replace_contents(imports.byteArray.fromString(JSON.stringify(data)), null, false,
        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
};

var SessionStore = class {
    constructor(loginId) {
        const directory = GLib.build_filenamev([GLib.get_user_state_dir(), 'window-restore']);
        GLib.mkdir_with_parents(directory, 0o700);
        this.directory = Gio.File.new_for_path(directory);
        this.file = this.directory.get_child('session.json');
        const data = readJson(this.file);
        const saved = data?.version === 1 && Array.isArray(data.current) &&
            Array.isArray(data.previous) && Array.isArray(data.restored) ? data : {};
        const sameLogin = saved.loginId === loginId;
        this.current = sameLogin ? saved.current : [];
        this.previous = sameLogin ? saved.previous : (saved.current ?? []);
        this.currentSavedAt = sameLogin ? (saved.currentSavedAt ?? 0) : 0;
        this.previousSavedAt = (sameLogin ? saved.previousSavedAt : saved.currentSavedAt) ?? 0;
        this.restored = new Map(sameLogin ? saved.restored : []);
        this.loginId = loginId;
        this._currentKey = JSON.stringify(this.current);
        this._lastWrite = null;
    }

    updateCurrent(windows, ending) {
        const key = JSON.stringify(windows);
        if (key === this._currentKey && !ending)
            return;
        this._currentKey = key;
        this.current = windows;
        this.currentSavedAt = Date.now();
    }

    save() {
        const snapshot = JSON.stringify({
            version: 1,
            loginId: this.loginId,
            current: this.current,
            previous: this.previous,
            currentSavedAt: this.currentSavedAt,
            previousSavedAt: this.previousSavedAt,
            restored: [...this.restored],
        });
        if (snapshot === this._lastWrite)
            return;

        try {
            this.file.replace_contents(
                imports.byteArray.fromString(snapshot), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            this._lastWrite = snapshot;
        } catch (error) {
            logError(error, 'Window Restore could not save its session');
        }
    }
};
