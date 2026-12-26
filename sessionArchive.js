'use strict';

const { Gio, GLib } = imports.gi;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const { readJson, writeJson } = Me.imports.sessionStore;

const HOUR = 60 * 60 * 1000;
const HISTORY_LIMIT = 168;
const SNAPSHOT_FILE = /^[0-9a-f-]{36}\.json$/;

var SessionArchive = class {
    constructor(directory) {
        this._directory = directory.get_child('snapshots');
        GLib.mkdir_with_parents(this._directory.get_path(), 0o700);
        this._sessions = new Map();
        const files = this._directory.enumerate_children('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        try {
            let info;
            while ((info = files.next_file(null))) {
                const filename = info.get_name();
                if (info.get_file_type() !== Gio.FileType.REGULAR || !SNAPSHOT_FILE.test(filename))
                    continue;
                const session = readJson(this._directory.get_child(filename));
                const id = filename.slice(0, -5);
                if (session?.version === 1 && session.id === id && Array.isArray(session.windows) &&
                    Number.isFinite(session.createdAt) && ['saved', 'automatic'].includes(session.kind))
                    this._sessions.set(id, session);
            }
        } finally {
            files.close(null);
        }
        const latest = this.list().find(session => session.kind === 'automatic');
        this._lastAutomatic = latest?.createdAt ?? 0;
        this._hasCodeSnapshot = this.list().some(session =>
            session.kind === 'automatic' && session.windows.some(window => window.code));
    }

    list() {
        return [...this._sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
    }

    get(id) {
        return this._sessions.get(id);
    }

    save(name, windows) {
        const title = name.trim();
        if (!title || title.length > 100)
            throw new Error('Enter a session name between 1 and 100 characters.');
        if (!windows.length)
            throw new Error('There are no windows to save in this session.');
        return this._write('saved', title, windows, Date.now());
    }

    captureHourly(windows, now = Date.now()) {
        const firstCodeSnapshot = !this._hasCodeSnapshot && windows.some(window => window.code);
        if (!windows.length || (!firstCodeSnapshot && now - this._lastAutomatic < HOUR))
            return false;
        const next = this._write('automatic', '', windows, now);
        this._hasCodeSnapshot ||= firstCodeSnapshot;
        this._lastAutomatic = next.createdAt;
        for (const session of this.list().filter(item => item.kind === 'automatic').slice(HISTORY_LIMIT)) {
            try {
                this._directory.get_child(session.id + '.json').delete(null);
                this._sessions.delete(session.id);
            } catch (error) {
                logError(error, 'Window Restore could not prune an old snapshot');
            }
        }
        return true;
    }

    _write(kind, name, windows, createdAt) {
        const id = GLib.uuid_string_random();
        const session = { version: 1, id, kind, name, createdAt, windows };
        writeJson(this._directory.get_child(id + '.json'), session);
        this._sessions.set(id, session);
        return session;
    }
};
