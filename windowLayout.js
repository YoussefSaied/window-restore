'use strict';

// Adapted from Another Window Session Manager v41, saveSession.js and moveSession.js.
// Copyright the upstream contributors. Distributed under GPL-3.0; see LICENSE.
const { Meta, Shell } = imports.gi;
const Main = imports.ui.main;

const apps = Shell.AppSystem.get_default();
const tracker = Shell.WindowTracker.get_default();

var getWindows = function () {
    return global.get_window_actors().map(actor => actor.meta_window).filter(window =>
        window && window.get_workspace() && !window.skip_taskbar &&
        window.get_gtk_application_id() !== 'local.WindowRestore' &&
        window.get_wm_class() !== 'local.WindowRestore' &&
        !window.is_override_redirect() && window.get_window_type() === Meta.WindowType.NORMAL);
};

var getApp = function (window) {
    const app = tracker.get_window_app(window);
    if (app?.get_app_info())
        return app;
    const wmClass = window.get_wm_class();
    return (wmClass && (apps.lookup_startup_wmclass(wmClass) ||
        apps.lookup_desktop_wmclass(wmClass))) || app;
};

var getWindowId = function (window) {
    // X11 XIDs also survive reloading GNOME Shell within the same login.
    return /^0x[0-9a-f]+/i.exec(window.get_description())?.[0] ??
        String(window.get_stable_sequence());
};

var capture = function (contentForWindow) {
    return getWindows().map(window => {
        const app = getApp(window);
        const rect = window.get_frame_rect();
        return {
            window_id: getWindowId(window),
            window_title: window.get_title() || '',
            app_name: app?.get_name() || window.get_wm_class() || 'Window',
            desktop_file_id: app?.get_app_info() ? app.get_id() : '',
            desktop_number: window.get_workspace().index(),
            monitor_number: window.get_monitor(),
            is_on_primary_monitor: window.is_on_primary_monitor(),
            window_position: {
                x_offset: rect.x, y_offset: rect.y, width: rect.width, height: rect.height,
            },
            window_state: {
                is_above: window.is_above(),
                is_sticky: window.is_on_all_workspaces(),
                meta_maximized: window.get_maximized(),
            },
            fullscreen: window.is_fullscreen(),
            minimized: window.minimized,
            ...contentForWindow(window, app?.get_id()),
        };
    }).sort((a, b) => a.desktop_number - b.desktop_number ||
        a.app_name.localeCompare(b.app_name) || a.window_title.localeCompare(b.window_title) ||
        a.window_id.localeCompare(b.window_id));
};

var prepareWorkspace = function (index) {
    const manager = global.workspace_manager;
    while (manager.n_workspaces <= index) {
        const workspace = manager.append_new_workspace(false, global.get_current_time());
        if (!workspace)
            break;
        Main.wm.keepWorkspaceAlive(workspace, 30000);
    }
    return manager.get_workspace_by_index(index);
};

var apply = function (window, saved, workspace) {
    const display = global.display;
    const primary = display.get_primary_monitor();
    const monitor = saved.is_on_primary_monitor || saved.monitor_number < 0 ||
        saved.monitor_number >= display.get_n_monitors() ? primary : saved.monitor_number;
    if (!saved.window_state.is_sticky && window.is_on_all_workspaces())
        window.unstick();
    if (workspace)
        window.change_workspace(workspace);

    if (window.is_fullscreen() && !saved.fullscreen)
        window.unmake_fullscreen();
    if (window.get_monitor() !== monitor)
        window.move_to_monitor(monitor);

    const wantedMaximized = saved.window_state.meta_maximized;
    if (!window.is_fullscreen() && wantedMaximized !== Meta.MaximizeFlags.BOTH) {
        const maximized = window.get_maximized();
        if (maximized)
            window.unmaximize(maximized);
        moveResize(window, saved.window_position, monitor);
    }

    if (wantedMaximized && window.get_maximized() !== wantedMaximized)
        window.maximize(wantedMaximized);
    if (saved.window_state.is_sticky)
        window.stick();
    if (saved.window_state.is_above)
        window.make_above();
    if (saved.fullscreen && !window.is_fullscreen())
        window.make_fullscreen();
    if (saved.minimized)
        window.minimize();
};

function moveResize(window, rect, monitor) {
    const area = window.get_work_area_for_monitor(monitor);
    const width = Math.min(rect.width, area.width);
    const height = Math.min(rect.height, area.height);
    // Keep the title bar reachable after a monitor change.
    const visibleWidth = Math.min(96, width);
    const x = Math.max(area.x + visibleWidth - width,
        Math.min(rect.x_offset, area.x + area.width - visibleWidth));
    const y = Math.max(area.y, Math.min(rect.y_offset, area.y + area.height - 32));
    window.move_frame(true, x, y);
    window.move_resize_frame(true, x, y, width, height);
}
