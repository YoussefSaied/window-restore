'use strict';

const { GObject, Gio, St } = imports.gi;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const CheckBox = imports.ui.checkBox;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const { isBrave } = Me.imports.windowLauncher;
const { openApp } = Me.imports.appLauncher;
const { isCode } = Me.imports.codeIntegration;

var Indicator = GObject.registerClass(
class WindowRestoreIndicator extends PanelMenu.Button {
    _init(store, launcher, restore) {
        super._init(0.5, 'Window Restore');
        this._store = store;
        this._launcher = launcher;
        this._restore = restore;
        this._selected = new Set();
        this._expanded = new Set();
        this._busy = false;
        this._feedback = '';

        const icon = new Gio.FileIcon({ file: Me.dir.get_child('icons').get_child('restore-symbolic.svg') });
        this.add_child(new St.Icon({ gicon: icon, style_class: 'system-status-icon' }));

        const open = new PopupMenu.PopupMenuItem('Open Window Restore');
        open.connect('activate', () => openApp());
        this.menu.addMenuItem(open);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._heading = new PopupMenu.PopupMenuItem('Previous session', { reactive: false });
        this._heading.label.add_style_class_name('window-restore-heading');
        this.menu.addMenuItem(this._heading);

        const section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(section);
        this._scroll = new St.ScrollView({
            style_class: 'window-restore-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._list = new St.BoxLayout({ vertical: true, style_class: 'window-restore-list' });
        this._scroll.add_actor(this._list);
        section.box.add_child(this._scroll);

        this._status = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._status.label.add_style_class_name('window-restore-status');
        this.menu.addMenuItem(this._status);

        this._separator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._separator);
        this._restoreSelected = new PopupMenu.PopupMenuItem('Restore selected');
        this._restoreAll = new PopupMenu.PopupMenuItem('Restore all');
        this.menu.addMenuItem(this._restoreSelected);
        this.menu.addMenuItem(this._restoreAll);
        this._restoreSelected.connect('activate', () =>
            this._onRestore(this._available.filter(saved => this._selected.has(saved.window_id))));
        this._restoreAll.connect('activate', () => this._onRestore(this._available));
        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._render();
        });
    }

    _render() {
        this._list.destroy_all_children();
        const remaining = this._store.previous.filter(saved => !this._store.restored.has(saved.window_id));
        const groups = new Map();
        this._available = [];

        for (const saved of remaining) {
            const key = isBrave(saved) ? 'brave-browser.desktop' : saved.desktop_file_id || saved.app_name;
            if (!groups.has(key))
                groups.set(key, []);
            groups.get(key).push(saved);
        }
        for (const [key, rows] of groups) {
            const available = rows.some(row => this._launcher.getApp(row));
            if (available)
                this._available.push(...rows);
            if (rows.length > 1) {
                this._addGroup(key, rows, available);
            } else {
                this._list.add_child(this._windowCheckbox(rows[0], available));
            }
        }

        this._scroll.visible = remaining.length > 0;
        const status = this._busy ? 'Restoring windows…' : this._feedback ||
            (remaining.length ? '' : this._store.previous.length
                ? 'All saved windows restored.' : 'No windows saved from a previous login yet.');
        this._status.label.text = status;
        this._status.actor.visible = !!status;
        this._separator.actor.visible = this._available.length > 0;
        this._restoreAll.actor.visible = this._available.length > 0;
        this._restoreSelected.actor.visible = this._available.length > 0;
        this._updateActions();
    }

    _checkbox(label, available) {
        const checkbox = new CheckBox.CheckBox(label);
        checkbox.add_style_class_name('window-restore-checkbox');
        checkbox.x_expand = true;
        checkbox.reactive = available && !this._busy;
        checkbox.can_focus = checkbox.reactive;
        return checkbox;
    }

    _windowCheckbox(saved, available, groupChanged = null) {
        const browser = isBrave(saved);
        let title = saved.window_title || saved.app_name;
        if (!groupChanged && !browser && title !== saved.app_name)
            title += ' · ' + saved.app_name;
        let detail = saved.window_state.is_sticky
            ? 'All workspaces' : 'Workspace ' + (saved.desktop_number + 1);
        if (!available)
            detail = 'Launcher unavailable';
        else if (!groupChanged && browser)
            detail += ' · Brave may reopen all windows';
        else if (isCode(saved.desktop_file_id))
            detail += saved.code ? ' · ' + saved.code.tabs.length + ' file tabs' : ' · Project and tabs unavailable';
        const checkbox = this._checkbox(title + '\n' + detail, available);
        checkbox.checked = this._selected.has(saved.window_id);
        checkbox.connect('notify::checked', () => {
            if (checkbox.checked)
                this._selected.add(saved.window_id);
            else
                this._selected.delete(saved.window_id);
            this._updateActions();
            groupChanged?.();
        });
        return checkbox;
    }

    _addGroup(key, rows, available) {
        const browser = isBrave(rows[0]);
        const name = browser ? 'Brave' : rows[0].app_name;
        const header = new St.BoxLayout();
        const children = new St.BoxLayout({
            vertical: true, visible: this._expanded.has(key), style_class: 'window-restore-children',
        });
        const arrow = new St.Icon({ icon_size: 14 });
        const toggle = new St.Button({
            child: arrow, can_focus: true, style_class: 'window-restore-expand',
        });
        const updateArrow = () => {
            arrow.icon_name = children.visible ? 'pan-down-symbolic' : 'pan-end-symbolic';
            toggle.accessible_name = (children.visible ? 'Collapse ' : 'Expand ') + name + ' windows';
        };
        toggle.connect('clicked', () => {
            children.visible = !children.visible;
            if (children.visible)
                this._expanded.add(key);
            else
                this._expanded.delete(key);
            updateArrow();
        });
        const parent = this._checkbox('', available);
        parent.toggle_mode = false;
        const updateParent = () => {
            const count = rows.filter(saved => this._selected.has(saved.window_id)).length;
            parent.checked = count === rows.length;
            const total = count > 0 && count < rows.length
                ? count + ' of ' + rows.length + ' selected' : rows.length + ' windows';
            const detail = !available ? '\nLauncher unavailable' :
                browser ? '\nBrave can reopen the full session' : '';
            parent.setLabel(name + ' · ' + total + detail);
        };
        const checkboxes = rows.map(saved => {
            const checkbox = this._windowCheckbox(saved, available, updateParent);
            children.add_child(checkbox);
            return checkbox;
        });
        parent.connect('clicked', () => {
            const checked = !rows.every(saved => this._selected.has(saved.window_id));
            for (const checkbox of checkboxes)
                checkbox.checked = checked;
            updateParent();
        });
        updateArrow();
        updateParent();
        header.add_child(toggle);
        header.add_child(parent);
        this._list.add_child(header);
        this._list.add_child(children);
    }

    _updateActions() {
        this._restoreSelected.setSensitive(!this._busy &&
            this._available.some(saved => this._selected.has(saved.window_id)));
        this._restoreAll.setSensitive(!this._busy && this._available.length > 0);
    }

    _onRestore(windows) {
        if (this._busy || !windows.length)
            return;
        this._busy = true;
        this._feedback = '';
        this._updateActions();
        this._restore(windows).then(result => this.finished(result.failed, result.warnings)).catch(error => {
            this._busy = false;
            this._feedback = error.message;
            if (this.menu.isOpen)
                this._render();
        });
    }

    finished(failed, warnings) {
        this._busy = false;
        this._selected = new Set(failed.map(saved => saved.window_id));
        this._feedback = failed.length ?
            (failed.length === 1 ? 'One window couldn’t be restored.' :
                failed.length + ' windows couldn’t be restored.') : (warnings[0] ?? '');
        if (this.menu.isOpen)
            this._render();
    }
});
