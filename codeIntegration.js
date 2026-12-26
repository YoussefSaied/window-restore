'use strict';

const { Gio, GLib } = imports.gi;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const Layout = Me.imports.windowLayout;
const { readJson, writeJson } = Me.imports.sessionStore;

const CODE = ['code.desktop', 'com.microsoft.vscode.desktop'];
const FILE_SCHEMES = ['file', 'vscode-remote'];

var isCode = function (desktopId) {
    return CODE.includes(desktopId?.toLowerCase());
};

function validUri(uri) {
    return typeof uri === 'string' && FILE_SCHEMES.includes(GLib.uri_parse_scheme(uri));
}

function validState(state) {
    return state?.project && ['folder', 'workspace'].includes(state.project.kind) &&
        validUri(state.project.uri) && typeof state.project.name === 'string' &&
        Array.isArray(state.tabs) && state.tabs.every(tab =>
            validUri(tab?.uri) && Number.isInteger(tab.column));
}

var CodeIntegration = class {
    constructor() {
        const path = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'window-restore-code']);
        GLib.mkdir_with_parents(path, 0o700);
        this._directory = Gio.File.new_for_path(path);
    }

    focusedWindow(pid) {
        const window = global.display.focus_window;
        return window && window.get_pid() === pid && isCode(Layout.getApp(window)?.get_id()) ?
            Layout.getWindowId(window) : '';
    }

    stateFor(window) {
        const filename = window.get_pid() + '-' + Layout.getWindowId(window) + '.json';
        const state = readJson(this._directory.get_child(filename));
        return validState(state) ? state : null;
    }

    request(state, existingId, protectedWindows) {
        if (!validState(state))
            throw new Error('The saved VS Code project could not be read.');
        const uri = state.project.uri;
        if (GLib.uri_parse_scheme(uri) === 'file' && !Gio.File.new_for_uri(uri).query_exists(null))
            throw new Error('The saved VS Code project no longer exists.');
        const token = GLib.uuid_string_random();
        const checksum = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, uri, -1);
        const request = this._directory.get_child('restore-' + checksum + '.json');
        const result = this._directory.get_child('done-' + token + '.json');
        writeJson(request, { token, createdAt: Date.now(), project: state.project,
            tabs: state.tabs, windowId: existingId ?? '', protectedWindows });
        return {
            result: () => readJson(result),
            cleanup() {
                const files = readJson(request)?.token === token ? [request, result] : [result];
                for (const file of files) {
                    try {
                        file.delete(null);
                    } catch (error) {
                        if (!error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND))
                            logError(error, 'Window Restore could not clean up a VS Code restore request');
                    }
                }
            },
        };
    }

    launch(app, target) {
        const [, command] = GLib.shell_parse_argv(app.get_app_info().get_commandline());
        const args = command.filter(arg => !/^%[fFuUdDnNickvm]$/.test(arg));
        const option = target.kind === 'folder' ? '--folder-uri' : '--file-uri';
        Gio.Subprocess.new([...args, '--new-window', option, target.uri], Gio.SubprocessFlags.NONE);
    }
};
