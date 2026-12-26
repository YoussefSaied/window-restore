'use strict';

const { Gio, GLib } = imports.gi;
const Main = imports.ui.main;
const Me = imports.misc.extensionUtils.getCurrentExtension();

const Layout = Me.imports.windowLayout;
const { WindowLauncher, isBrave } = Me.imports.windowLauncher;
const { SessionStore } = Me.imports.sessionStore;
const { SessionArchive } = Me.imports.sessionArchive;
const { SessionSignals, getLoginId } = Me.imports.sessionSignals;
const { AppService } = Me.imports.appService;
const { Indicator } = Me.imports.indicator;
const { isCode } = Me.imports.codeIntegration;
const SHELL_PID = new Gio.Credentials().get_unix_pid();

function appPid(window) {
    const pid = window.is_remote() ? 0 : window.get_pid();
    return pid > 1 && pid !== SHELL_PID ? pid : 0;
}

class WindowRestore {
    enable() {
        this._active = true;
        this._frozen = false;
        this._restoring = false;
        this._archiveReadyAt = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
        this._store = new SessionStore(getLoginId());
        this._archive = new SessionArchive(this._store.directory);
        this._launcher = new WindowLauncher();
        this._indicator = new Indicator(this._store, this._launcher, windows => this._restore(windows, true));
        Main.panel.addToStatusArea(Me.uuid, this._indicator);

        this._appService = new AppService({
            list: () => this._listSessions(),
            get: id => this._getSession(id),
            close: (id, sequence) => this._closeWindow(id, sequence),
            kill: windows => this._killApp(windows),
            save: (id, name) => this._saveSession(id, name),
            restore: (id, ids) => this._restoreSession(id, ids),
            focusedCodeWindow: pid => this._launcher.focusedCodeWindow(pid),
        });
        this._signals = new SessionSignals(
            () => {
                if (!this._frozen)
                    this._snapshot(true);
                this._frozen = true;
            }, () => {
                this._frozen = false;
                this._snapshot();
            });
        this._snapshot();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._snapshot();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _snapshot(ending = false) {
        if (this._frozen)
            return;
        try {
            const windows = Layout.capture((window, desktopId) => this._launcher.contentFor(window, desktopId));
            this._store.updateCurrent(windows, ending);
            this._store.save();
            if (GLib.get_monotonic_time() >= this._archiveReadyAt && this._archive.captureHourly(windows))
                this._appService.changed();
        } catch (error) {
            logError(error, 'Window Restore could not capture its windows');
        }
    }

    _source(id) {
        if (id === 'current') {
            this._snapshot();
            return { id, kind: id, name: 'This desktop',
                createdAt: this._store.currentSavedAt, windows: this._store.current };
        }
        if (id === 'previous') {
            return { id, kind: id, name: 'Previous login',
                createdAt: this._store.previousSavedAt, windows: this._store.previous };
        }
        const session = this._archive.get(id);
        if (!session)
            throw new Error('This session is no longer in the history.');
        return session;
    }

    _summary(session) {
        const { id, kind, name, createdAt, windows } = session;
        return { id, kind, name, createdAt, count: windows.length };
    }

    _listSessions() {
        return [this._source('current'), this._source('previous'), ...this._archive.list()]
            .map(session => this._summary(session));
    }

    _getSession(id) {
        const session = this._source(id);
        const live = id === 'current' ? new Map(Layout.getWindows().map(window =>
            [Layout.getWindowId(window), {
                pid: appPid(window),
                sequence: window.get_stable_sequence(),
                canClose: window.can_close(),
            }])) : null;
        return {
            ...this._summary(session),
            windows: session.windows.map(window => ({
                id: window.window_id,
                app: window.app_name,
                desktopId: window.desktop_file_id,
                title: window.window_title,
                workspace: window.desktop_number + 1,
                sticky: window.window_state.is_sticky,
                maximized: !!window.window_state.meta_maximized,
                available: !!this._launcher.getApp(window),
                restored: id === 'previous' && this._store.restored.has(window.window_id),
                brave: isBrave(window),
                vscode: isCode(window.desktop_file_id),
                codeTabs: window.code?.tabs.length ?? null,
                ...(live?.has(window.window_id) ? { live: live.get(window.window_id) } : {}),
            })),
        };
    }

    _closeWindow(id, sequence) {
        if (this._frozen)
            throw new Error('The desktop is logging out.');
        const window = Layout.getWindows().find(candidate =>
            Layout.getWindowId(candidate) === id && candidate.get_stable_sequence() === sequence);
        if (!window)
            return false;
        if (!window.can_close())
            throw new Error('This window cannot be closed.');
        window.delete(global.get_current_time());
        return true;
    }

    _killApp(targets) {
        if (this._frozen)
            throw new Error('The desktop is logging out.');
        const requested = new Map(targets);
        const killed = new Set();
        for (const window of Layout.getWindows()) {
            if (requested.get(Layout.getWindowId(window)) !== window.get_stable_sequence())
                continue;
            const pid = appPid(window);
            if (pid && !killed.has(pid)) {
                window.kill();
                killed.add(pid);
            }
        }
        return killed.size > 0;
    }

    _saveSession(id, name) {
        const session = this._archive.save(name, this._source(id).windows);
        this._appService.changed();
        return session.id;
    }

    _restoreSession(id, ids) {
        if (id === 'current')
            throw new Error('These windows are already open.');
        const requested = new Set(ids);
        const windows = this._source(id).windows.filter(window =>
            (!requested.size || requested.has(window.window_id)) &&
            (id !== 'previous' || !this._store.restored.has(window.window_id)) &&
            this._launcher.getApp(window));
        return this._restore(windows, id === 'previous');
    }

    async _restore(windows, trackPrevious) {
        if (this._restoring)
            throw new Error('A restore is already in progress.');
        if (this._frozen)
            throw new Error('The desktop is logging out.');
        if (!windows.length)
            throw new Error('There are no selected windows to restore.');
        this._restoring = true;
        const claimed = new Set(trackPrevious ? this._store.restored.values() : []);
        const restored = new Map();
        const failed = [];
        const warnings = [];
        const record = (row, result) => {
            if (!result?.id) {
                failed.push(row);
                return;
            }
            const { id, warning } = result;
            if (warning)
                warnings.push(warning);
            claimed.add(id);
            restored.set(row.window_id, id);
            if (trackPrevious) {
                this._store.restored.set(row.window_id, id);
                this._store.save();
            }
        };

        try {
            const brave = windows.filter(isBrave);
            const browserRestore = brave.length ? this._launcher.restoreBrave(brave, claimed).catch(error => {
                logError(error, 'Window Restore could not restore Brave');
                return new Map();
            }) : null;

            for (const row of windows.filter(window => !isBrave(window))) {
                let result = null;
                try {
                    result = await this._launcher.restore(row, claimed);
                } catch (error) {
                    logError(error, 'Window Restore could not reopen ' + row.app_name);
                }
                if (!this._active)
                    throw new Error('The Window Restore extension was reloaded.');
                record(row, result);
            }
            if (browserRestore) {
                const matches = await browserRestore;
                if (!this._active)
                    throw new Error('The Window Restore extension was reloaded.');
                for (const row of brave)
                    record(row, { id: matches.get(row.window_id) });
            }
            this._snapshot();
            if (trackPrevious)
                this._appService.changed();
            const first = windows[0];
            if (windows.length === 1 && first.code && isCode(first.desktop_file_id)) {
                const restoredId = restored.get(first.window_id);
                const window = Layout.getWindows().find(candidate => Layout.getWindowId(candidate) === restoredId);
                if (window)
                    Main.activateWindow(window);
            }
            return { restored: [...restored.keys()], failed, warnings };
        } finally {
            this._restoring = false;
        }
    }

    disable() {
        this._active = false;
        if (this._timer)
            GLib.Source.remove(this._timer);
        this._timer = 0;
        this._snapshot();
        this._signals?.destroy();
        this._appService?.destroy();
        this._launcher?.destroy();
        this._indicator?.destroy();
    }
}

function init() {
    let controller;
    return {
        enable() {
            controller = new WindowRestore();
            controller.enable();
        },
        disable() {
            controller?.disable();
            controller = null;
        },
    };
}
