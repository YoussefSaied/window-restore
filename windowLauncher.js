'use strict';

const { Gio, GLib, Shell } = imports.gi;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const Layout = Me.imports.windowLayout;
const { CodeIntegration, isCode } = Me.imports.codeIntegration;

const FILE_MANAGER = 'org.freedesktop.FileManager1';
const NAUTILUS = 'org.gnome.Nautilus.desktop';
const BRAVE = ['brave-browser.desktop', 'com.brave.Browser.desktop'];
const LAUNCH_TIMEOUT = 30 * GLib.USEC_PER_SEC;

var isBrave = saved => BRAVE.includes(saved.desktop_file_id);

var WindowLauncher = class {
    constructor() {
        this._appSystem = Shell.AppSystem.get_default();
        this._sources = new Map();
        this._stopped = false;
        this._files = null;
        this._cancellable = new Gio.Cancellable();
        this._code = new CodeIntegration();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, FILE_MANAGER, '/org/freedesktop/FileManager1', FILE_MANAGER, this._cancellable,
            (_proxy, result) => {
                try {
                    this._files = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (error) {
                    if (!this._stopped)
                        logError(error, 'Window Restore could not read Files locations');
                }
            });
    }

    getApp(saved) {
        return saved.desktop_file_id ? this._appSystem.lookup_app(saved.desktop_file_id) : null;
    }

    focusedCodeWindow(pid) {
        return this._code.focusedWindow(pid);
    }

    contentFor(window, desktopId) {
        if (isCode(desktopId))
            return { code: this._code.stateFor(window), location: null };
        return { location: this.folderFor(window) };
    }

    folderFor(window) {
        if (window.get_gtk_application_id() !== 'org.gnome.Nautilus')
            return null;

        const path = window.get_gtk_window_object_path();
        const locations = this._files?.get_cached_property('OpenWindowsWithLocations');
        return locations?.deep_unpack()[path]?.[0] ?? null;
    }

    async restore(saved, claimed) {
        const app = this.getApp(saved);
        if (!app || this._stopped)
            return null;

        if (saved.code && isCode(saved.desktop_file_id))
            return this._restoreCode(app, saved, claimed);

        const workspace = Layout.prepareWorkspace(saved.desktop_number);
        const candidates = this._windowsFor(app);
        let window = candidates.find(candidate =>
            !claimed.has(Layout.getWindowId(candidate)) && this._matches(candidate, saved));
        if (!window) {
            const before = new Set(candidates.map(Layout.getWindowId));
            this._launch(app, saved, workspace);
            window = await this._waitForWindow(app, saved, before, claimed);
        }
        if (!window || this._stopped)
            return null;

        Layout.apply(window, saved, workspace);
        return { id: Layout.getWindowId(window) };
    }

    async _restoreCode(app, saved, claimed) {
        const workspace = Layout.prepareWorkspace(saved.desktop_number);
        const candidates = this._windowsFor(app);
        const before = candidates.map(Layout.getWindowId);
        const matching = candidates.find(window => {
            const id = Layout.getWindowId(window);
            const project = this._code.stateFor(window)?.project;
            return !claimed.has(id) && project?.uri === saved.code.project.uri &&
                project?.kind === saved.code.project.kind;
        });
        const request = this._code.request(saved.code, matching ? Layout.getWindowId(matching) : null, before);
        try {
            if (!matching)
                this._code.launch(app, saved.code.project);
            const receipt = await this._poll(elapsed => request.result() ??
                (elapsed >= 2 * LAUNCH_TIMEOUT ? null : undefined));
            if (!receipt || this._stopped)
                return null;
            const window = this._windowsFor(app).find(candidate =>
                Layout.getWindowId(candidate) === receipt.xid && !claimed.has(receipt.xid));
            if (!window)
                return null;
            Layout.apply(window, saved, workspace);
            return { id: receipt.xid, warning: receipt.failure };
        } finally {
            request.cleanup();
        }
    }

    async restoreBrave(saved, claimed) {
        const app = saved.map(row => this.getApp(row)).find(candidate => candidate);
        if (!app)
            return new Map();

        const alreadyOpen = this._braveWindows().length > 0;
        if (!alreadyOpen) {
            const [, argv] = GLib.shell_parse_argv(app.get_app_info().get_commandline());
            const executable = argv[0];
            if (/^brave[-a-z]*$/.test(GLib.path_get_basename(executable)))
                Gio.Subprocess.new([executable, '--restore-last-session'], Gio.SubprocessFlags.NONE);
            else
                app.launch(0, -1, Shell.AppLaunchGpu.DEFAULT);
        }

        let firstWindowAt = null;
        const pairs = await this._poll(elapsed => {
            const windows = this._braveWindows().filter(w => !claimed.has(Layout.getWindowId(w)));
            if (windows.length)
                firstWindowAt ??= elapsed;
            const expired = elapsed >= LAUNCH_TIMEOUT || (alreadyOpen && elapsed >= 5000000) ||
                (firstWindowAt !== null && elapsed - firstWindowAt >= 5000000);
            const matches = this._matchBrave(saved, windows);
            if (expired || (matches.length === saved.length && elapsed >= 1000000))
                return matches;
            return undefined;
        }) ?? [];
        const placed = [];
        for (const [row, window] of pairs) {
            const workspace = Layout.prepareWorkspace(row.desktop_number);
            Layout.apply(window, row, workspace);
            placed.push({ row, workspace, id: Layout.getWindowId(window) });
        }

        if (!placed.length)
            return new Map();

        // Chromium can apply its own maximization state after the X11 window appears.
        // Check again once the browser and Mutter have both finished placing it.
        return await this._poll(elapsed => {
            if (elapsed < 1000000)
                return undefined;
            const windows = new Map(this._braveWindows().map(w => [Layout.getWindowId(w), w]));
            const restored = new Map();
            for (const { row, workspace, id } of placed) {
                const window = windows.get(id);
                if (!window)
                    continue;
                const wanted = row.window_state.meta_maximized;
                if (window.get_maximized() !== wanted || (workspace && window.get_workspace() !== workspace))
                    Layout.apply(window, row, workspace);
                if (window.get_maximized() === wanted && (!workspace || window.get_workspace() === workspace))
                    restored.set(row.window_id, id);
            }
            return restored;
        }) ?? new Map();
    }

    _braveWindows() {
        return Layout.getWindows().filter(w => BRAVE.includes(Layout.getApp(w)?.get_id()));
    }

    _matchBrave(saved, windows) {
        const matches = [];
        let remaining = [...windows];
        for (const row of saved) {
            const sameTitle = remaining.filter(w => this._matches(w, row));
            if (sameTitle.length === 1 &&
                saved.filter(other => other.window_title === row.window_title).length === 1) {
                const window = sameTitle[0];
                matches.push([row, window]);
                remaining = remaining.filter(candidate => candidate !== window);
            }
        }
        return matches;
    }

    _windowsFor(app) {
        return Layout.getWindows().filter(window => Layout.getApp(window)?.get_id() === app.get_id());
    }

    _matches(window, saved) {
        return saved.location ? this.folderFor(window) === saved.location :
            !!saved.window_title && window.get_title() === saved.window_title;
    }

    _launch(app, saved, workspace) {
        const info = app.get_app_info();
        const index = workspace?.index() ?? -1;
        if (saved.desktop_file_id === NAUTILUS && saved.location) {
            Gio.Subprocess.new(['nautilus', '--new-window', '--', saved.location],
                Gio.SubprocessFlags.NONE);
            return;
        }

        const newWindow = info.list_actions().find(action =>
            /^(open)?new(empty)?window$/i.test(action.replace(/[-_]/g, '')));
        if (newWindow) {
            app.launch_action(newWindow, 0, index);
        } else if (app.get_state() === Shell.AppState.STOPPED) {
            app.launch(0, index, Shell.AppLaunchGpu.DEFAULT);
        } else {
            app.open_new_window(index);
        }
    }

    _waitForWindow(app, saved, before, claimed) {
        let firstFound = null;
        return this._poll(elapsed => {
            const candidates = this._windowsFor(app).filter(window => {
                const id = Layout.getWindowId(window);
                return !before.has(id) && !claimed.has(id);
            });
            firstFound = candidates.length ? (firstFound ?? elapsed) : null;
            const settled = firstFound !== null && elapsed - firstFound >= 400000;
            if (!settled && elapsed < LAUNCH_TIMEOUT)
                return undefined;
            return candidates.find(window => this._matches(window, saved)) ?? candidates[0] ?? null;
        });
    }

    _poll(probe) {
        return new Promise(resolve => {
            const start = GLib.get_monotonic_time();
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                try {
                    const result = probe(GLib.get_monotonic_time() - start);
                    if (result === undefined)
                        return GLib.SOURCE_CONTINUE;
                    this._sources.delete(id);
                    resolve(result);
                } catch (error) {
                    this._sources.delete(id);
                    logError(error, 'Window Restore could not find a launched window');
                    resolve(null);
                }
                return GLib.SOURCE_REMOVE;
            });
            this._sources.set(id, resolve);
        });
    }

    destroy() {
        this._stopped = true;
        this._cancellable.cancel();
        for (const [id, resolve] of this._sources) {
            GLib.Source.remove(id);
            resolve(null);
        }
        this._sources.clear();
    }
};
