#!/usr/bin/python3
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
import json
from pathlib import Path

import gi

gi.require_version('Adw', '1')
gi.require_version('Gtk', '4.0')
from gi.repository import Adw, Gdk, Gio, GLib, Gtk, Pango

from resources import AVERAGE_SECONDS, ResourceSampler


APP_ID = 'local.WindowRestore'
BUS_NAME = 'org.gnome.Shell.Extensions.WindowRestore'
BUS_PATH = '/org/gnome/Shell/Extensions/WindowRestore'


def stamp(milliseconds):
    if not milliseconds:
        return ''
    when = datetime.fromtimestamp(milliseconds / 1000).astimezone()
    today = datetime.now().date()
    if when.date() == today:
        return when.strftime('Today, %H:%M')
    if when.date() == today - timedelta(days=1):
        return when.strftime('Yesterday, %H:%M')
    return when.strftime('%d %b %Y, %H:%M')


def count_text(count, noun):
    return f'{count} {noun}' if count == 1 else f'{count} {noun}s'


def label(text='', css=None):
    widget = Gtk.Label(label=text, xalign=0)
    if css:
        widget.add_css_class(css)
    return widget


def app_key(window):
    return 'brave' if window['brave'] else window['desktopId'] or window['app']


def format_ram(kib):
    return GLib.format_size(round(kib * 1024))


class Window(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title='Window Restore', default_width=1040, default_height=690)
        self.set_size_request(730, 500)
        self.proxy = None
        self.library = []
        self.session = None
        self.session_id = 'current'
        self.checked = set()
        self.expanded = {}
        self.restoring = False
        self.connected = False
        self._building_nav = False
        self._library_request = 0
        self._session_request = 0
        self._usage_sampler = ResourceSampler()
        self._usage_worker = ThreadPoolExecutor(max_workers=1)
        self._usage_pending = False
        self._usage = {}
        self._usage_labels = {}
        self._usage_size_group = Gtk.SizeGroup(mode=Gtk.SizeGroupMode.HORIZONTAL)
        self._open_apps_ram = None
        self._system_used_ram = None
        self._closed = False
        self._build_ui()

        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
                                 None, BUS_NAME, BUS_PATH, BUS_NAME, None, self._proxy_ready)
        self._timer = GLib.timeout_add_seconds(4, self._refresh_current)
        self.connect('close-request', self._close)

    def _build_ui(self):
        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        header = Adw.HeaderBar()
        header.set_title_widget(Adw.WindowTitle(title='Window Restore'))
        self.save_button = Gtk.Button(label='Save Session…', sensitive=False)
        self.save_button.connect('clicked', lambda *_: self.save_dialog())
        header.pack_end(self.save_button)
        root.append(header)

        columns = Gtk.Box(vexpand=True)
        root.append(columns)
        sidebar = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, width_request=264)
        sidebar.add_css_class('sessions-sidebar')
        columns.append(sidebar)
        columns.append(Gtk.Separator(orientation=Gtk.Orientation.VERTICAL))

        self.search = Gtk.SearchEntry(placeholder_text='Find a session')
        self.search.set_margin_top(15)
        self.search.set_margin_bottom(12)
        self.search.set_margin_start(14)
        self.search.set_margin_end(14)
        self.search.connect('search-changed', lambda *_: self._render_nav())
        sidebar.append(self.search)
        self.nav = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE, activate_on_single_click=True)
        self.nav.add_css_class('navigation-sidebar')
        self.nav.connect('row-selected', self._nav_selected)
        sidebar.append(Gtk.ScrolledWindow(child=self.nav, vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER))

        pane = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, hexpand=True)
        columns.append(pane)
        center = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18)
        center.set_margin_top(26)
        center.set_margin_bottom(24)
        center.set_margin_start(28)
        center.set_margin_end(28)
        pane.append(Gtk.ScrolledWindow(child=center, vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER))

        introduction = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.heading = label('This desktop', 'title-1')
        self.heading.set_ellipsize(Pango.EllipsizeMode.END)
        self.subtitle = label('', 'dim-label')
        self.ram_summary = label('', 'dim-label')
        self.ram_summary.set_wrap(True)
        self.ram_summary.set_visible(False)
        self.ram_summary.set_tooltip_text(
            f'Open apps averages the RAM of window processes and helpers over {AVERAGE_SECONDS} seconds. '
            'Shared processes are counted once. System RAM is total minus available, '
            'as shown in GNOME System Monitor.')
        introduction.append(self.heading)
        introduction.append(self.subtitle)
        introduction.append(self.ram_summary)
        center.append(introduction)

        self.windows = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        self.windows.add_css_class('boxed-list')
        center.append(self.windows)
        self.empty = label('Connecting to Window Restore…', 'dim-label')
        self.empty.set_wrap(True)
        center.append(self.empty)

        self.footer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.footer.append(Gtk.Separator())
        actions = Gtk.Box(spacing=9)
        actions.add_css_class('restore-actions')
        self.selection_status = label('0 selected', 'dim-label')
        self.selection_status.set_hexpand(True)
        self.spinner = Gtk.Spinner()
        self.restore_all = Gtk.Button(label='Restore all')
        self.restore_selected = Gtk.Button(label='Restore selected', css_classes=['suggested-action'])
        self.restore_all.connect('clicked', lambda *_: self._restore(all_windows=True))
        self.restore_selected.connect('clicked', lambda *_: self._restore(all_windows=False))
        for widget in (self.spinner, self.selection_status, self.restore_all, self.restore_selected):
            actions.append(widget)
        self.footer.append(actions)
        pane.append(self.footer)
        self.footer.set_visible(False)
        self.toast = Adw.ToastOverlay(child=root)
        self.set_content(self.toast)

    def _proxy_ready(self, _source, result):
        try:
            self.proxy = Gio.DBusProxy.new_for_bus_finish(result)
        except GLib.Error:
            self.empty.set_label('Window Restore couldn’t connect to GNOME.')
            return
        self.proxy.connect('notify::g-name-owner', self._connection_changed)
        self.proxy.connect('g-signal', self._service_signal)
        self._connection_changed()

    def _connection_changed(self, *_):
        self.connected = bool(self.proxy.get_name_owner())
        if self.connected:
            self.refresh_library()
        else:
            self.library = []
            self.session = None
            self.checked.clear()
            self._render_nav()
            self._render_session()
            self.empty.set_label('Enable the Window Restore extension in GNOME Extensions to see your sessions.')

    def _service_signal(self, _proxy, _sender, name, _parameters):
        if name == 'SessionsChanged':
            self.refresh_library()

    def _call(self, method, parameters, receive, error=None, timeout=4000):
        def finish(proxy, result):
            try:
                (value,) = proxy.call_finish(result).unpack()
            except GLib.Error as failure:
                Gio.DBusError.strip_remote_error(failure)
                (error or self._message)(failure.message)
                return
            receive(value)
        self.proxy.call(method, parameters, Gio.DBusCallFlags.NO_AUTO_START, timeout, None, finish)

    def refresh_library(self, select=None):
        if not self.connected:
            return
        self._library_request += 1
        token = self._library_request

        def receive(value):
            if token != self._library_request:
                return
            self.library = json.loads(value)
            target = select or self.session_id
            if not any(summary['id'] == target for summary in self.library):
                target = 'current'
            if select:
                self.search.set_text('')
            self._load_session(target)
            self._render_nav()
        self._call('ListSessions', None, receive)

    def _refresh_current(self):
        if self.connected and self.session_id == 'current' and self.get_visible():
            self._load_session('current', quiet=True)
        return GLib.SOURCE_CONTINUE

    def _load_session(self, session_id, quiet=False):
        if not self.connected:
            return
        self._session_request += 1
        token = self._session_request
        if session_id != self.session_id:
            self.session_id = session_id
            self.session = None
            self.checked.clear()
            self._render_session()

        def receive(value):
            if token != self._session_request:
                return
            snapshot = json.loads(value)
            changed = snapshot != self.session
            if session_id == 'current' and self.session:
                # Every live read gets a new timestamp, even if the rows are unchanged.
                changed = snapshot['windows'] != self.session['windows']
            self.session = snapshot
            if changed:
                self.checked.intersection_update(self._restorable())
                self._render_session()
            if session_id == 'current' and not self._closed:
                self._sample_usage(snapshot['windows'])
        quiet_error = (lambda _: None) if quiet else None
        self._call('GetSession', GLib.Variant('(s)', (session_id,)), receive, quiet_error)

    def _sample_usage(self, windows):
        if self._usage_pending or not self.get_visible():
            return
        roots = {}
        for window in windows:
            pid = window.get('live', {}).get('pid')
            if pid:
                roots.setdefault(app_key(window), set()).add(pid)
        self._usage_pending = True
        future = self._usage_worker.submit(self._usage_sampler.sample, roots)
        future.add_done_callback(lambda result: GLib.idle_add(self._usage_ready, result))

    def _usage_ready(self, future):
        self._usage_pending = False
        if self._closed:
            return GLib.SOURCE_REMOVE
        try:
            self._usage, self._open_apps_ram, self._system_used_ram = future.result()
        except OSError:
            self._usage = {}
            self._open_apps_ram = self._system_used_ram = None
        for key, widget in self._usage_labels.items():
            self._set_usage_text(widget, key)
        self._update_ram_summary()
        return GLib.SOURCE_REMOVE

    def _update_ram_summary(self):
        if not self.session or self.session['kind'] != 'current':
            self.ram_summary.set_visible(False)
            return
        parts = []
        apps_ram = self._open_apps_ram if self.session['windows'] else 0
        if apps_ram is not None:
            parts.append(f'Open apps {format_ram(apps_ram)} avg')
        if self._system_used_ram is not None:
            parts.append(f'System {format_ram(self._system_used_ram)} used')
        self.ram_summary.set_visible(bool(parts))
        if parts:
            self.ram_summary.set_text('RAM · ' + ' · '.join(parts))

    def _set_usage_text(self, widget, key):
        cpu, ram = self._usage.get(key, (None, None))
        cpu_text = f'{cpu:.1f}%' if cpu is not None else '—'
        ram_text = format_ram(ram) if ram is not None else '—'
        widget.set_text(f'Avg CPU {cpu_text}\nAvg RAM {ram_text}')

    def _nav_selected(self, _list, row):
        if row and not self._building_nav:
            self._load_session(row.session_id)

    def _render_nav(self):
        self._building_nav = True
        while (child := self.nav.get_first_child()) is not None:
            self.nav.remove(child)
        query = self.search.get_text().strip().casefold()
        groups = (
            ('', ('current', 'previous')),
            ('Saved sessions', ('saved',)),
            ('Automatic history', ('automatic',)),
        )
        for title, kinds in groups:
            entries = []
            for entry in self.library:
                if entry['kind'] not in kinds:
                    continue
                timestamp = stamp(entry['createdAt'])
                name = entry['name'] or timestamp
                if title and query and query not in (name + ' ' + timestamp).casefold():
                    continue
                entries.append((entry, name, timestamp))
            if title and (entries or (not query and self.connected)):
                heading = label(title, 'sidebar-heading')
                self.nav.append(Gtk.ListBoxRow(child=heading, selectable=False, activatable=False))
            if title and not entries and not query and self.connected:
                empty = label('No saved sessions' if title == 'Saved sessions' else 'No snapshots yet', 'dim-label')
                empty.add_css_class('sidebar-empty')
                self.nav.append(Gtk.ListBoxRow(child=empty, selectable=False, activatable=False))
            for entry, name, timestamp in entries:
                self._add_nav_item(entry, name, timestamp)
        self._building_nav = False

    def _add_nav_item(self, entry, title, when):
        kind = entry['kind']
        icons = {'current': 'computer-symbolic', 'previous': 'go-previous-symbolic',
                 'saved': 'bookmark-new-symbolic', 'automatic': 'document-open-recent-symbolic'}
        box = Gtk.Box(spacing=10)
        box.add_css_class('session-nav-item')
        box.append(Gtk.Image.new_from_icon_name(icons[kind]))
        names = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2, hexpand=True)
        names.append(label(title))
        names.get_first_child().set_ellipsize(Pango.EllipsizeMode.END)
        amount = count_text(entry['count'], 'window')
        subtitle = amount if kind in ('automatic', 'previous') else f'{when} · {amount}' if kind == 'saved' else 'Live windows'
        names.append(label(subtitle, 'dim-label'))
        box.append(names)
        row = Gtk.ListBoxRow(child=box)
        row.session_id = entry['id']
        self.nav.append(row)
        if self.session_id == row.session_id:
            self.nav.select_row(row)

    def _render_session(self):
        self._update_ram_summary()
        for widget in self._usage_labels.values():
            self._usage_size_group.remove_widget(widget)
        self._usage_labels.clear()
        while (row := self.windows.get_first_child()) is not None:
            self.windows.remove(row)
        self.empty.set_visible(True)
        self.windows.set_visible(False)
        self.save_button.set_sensitive(False)
        self.footer.set_visible(False)
        if not self.session:
            self.subtitle.set_text('')
            self.empty.set_label('Loading session…')
            return
        session = self.session
        rows = session['windows']
        self.heading.set_text(session['name'] or stamp(session['createdAt']))
        self.save_button.set_label('Save Session…' if session['kind'] == 'current' else 'Save a Copy…')
        self.save_button.set_sensitive(self.connected and bool(rows))
        workspaces = len({row['workspace'] for row in rows if not row['sticky']})
        parts = [count_text(len(rows), 'window'), count_text(workspaces, 'workspace')] if rows else []
        if session['kind'] == 'automatic':
            parts.insert(0, 'Automatic snapshot')
        elif session['kind'] != 'current' and session['createdAt']:
            parts.append(stamp(session['createdAt']))
        self.subtitle.set_text(' · '.join(parts))
        self.subtitle.set_visible(bool(parts))
        if not rows:
            text = 'Your previous login will appear here after you log out and back in.'
            self.empty.set_label(text if session['kind'] == 'previous' else 'No application windows are open.')
            return

        self.empty.set_visible(False)
        self.windows.set_visible(True)
        groups = {}
        for row in rows:
            groups.setdefault(app_key(row), []).append(row)
        for key, items in groups.items():
            self.windows.append(self._app_row(key, items))
        self.footer.set_visible(session['kind'] != 'current')
        self._update_buttons()

    def _restorable(self):
        if not self.session or self.session['kind'] == 'current':
            return set()
        return {row['id'] for row in self.session['windows'] if row['available'] and not row['restored']}

    def _window_detail(self, window):
        workspace = 'All workspaces' if window['sticky'] else f'Workspace {window["workspace"]}'
        details = [workspace]
        if window['maximized']:
            details.append('Maximized')
        if window.get('vscode'):
            tabs = window['codeTabs']
            details.append(count_text(tabs, 'file tab') if tabs is not None else 'Project and tabs unavailable')
        if window['restored']:
            details.append('Restored')
        elif not window['available'] and self.session_id != 'current':
            details.append('Launcher unavailable')
        return ' · '.join(details)

    def _app_row(self, key, rows):
        first = rows[0]
        name = 'Brave' if first['brave'] else first['app']
        app = Gio.DesktopAppInfo.new(first['desktopId']) if first['desktopId'] else None
        icon = app.get_icon() if app else None
        image = Gtk.Image.new_from_gicon(icon) if icon else Gtk.Image.new_from_icon_name('window-symbolic')
        image.set_pixel_size(24)
        actions = self._app_actions(key, name, rows)
        selectable = self._restorable()
        if len(rows) == 1:
            row = self._window_row(first, selectable, self._update_buttons, name, actions)
            row.add_prefix(image)
            return row

        expansion_id = (self.session_id, key)
        group = Adw.ExpanderRow(title=GLib.markup_escape_text(name))
        group.add_css_class('resource-app-group')
        group.add_prefix(image)
        if actions:
            group.add_action(actions)
        subtitle = count_text(len(rows), 'window')
        if first['brave'] and self.session_id != 'current':
            subtitle += ' · Brave may reopen all its windows and tabs'
        group.set_subtitle(subtitle)
        group.set_expanded(self.expanded.get(expansion_id, self.session_id == 'current'))
        group.connect('notify::expanded',
                      lambda row, _: self.expanded.__setitem__(expansion_id, row.get_expanded()))

        eligible = {row['id'] for row in rows} & selectable
        parent = Gtk.CheckButton(valign=Gtk.Align.CENTER) if eligible else None
        children = []
        changing = False

        def sync():
            nonlocal changing
            if not parent or changing:
                self._update_buttons()
                return
            changing = True
            checked = len(self.checked & eligible)
            parent.set_active(checked == len(eligible))
            parent.set_inconsistent(0 < checked < len(eligible))
            changing = False
            self._update_buttons()

        if parent:
            parent.set_tooltip_text(f'Select all {name} windows')
            group.add_prefix(parent)

            def check_all(_widget):
                nonlocal changing
                if changing:
                    return
                choose = not eligible <= self.checked
                changing = True
                for child in children:
                    child.set_active(choose)
                changing = False
                sync()
            parent.connect('toggled', check_all)

        for item in rows:
            row = self._window_row(item, selectable, sync)
            if row.checkbox:
                children.append(row.checkbox)
            group.add_row(row)
        sync()
        return group

    def _app_actions(self, key, name, rows):
        targets = [(row['id'], row['live']['sequence']) for row in rows if row.get('live', {}).get('pid')]
        if not targets:
            return None
        actions = Gtk.Box(spacing=8, valign=Gtk.Align.CENTER)
        usage = Gtk.Label(xalign=0, css_classes=['dim-label', 'resource-average'])
        self._usage_size_group.add_widget(usage)
        usage.set_tooltip_text(
            f'Average over the last {AVERAGE_SECONDS} seconds. 100% CPU is one core. '
            'RAM includes each process’s share of shared memory.')
        self._usage_labels[key] = usage
        self._set_usage_text(usage, key)
        actions.append(usage)
        stop = Gtk.Button(icon_name='process-stop-symbolic', tooltip_text=f'Force quit {name}',
                          css_classes=['flat', 'circular', 'force-quit'], valign=Gtk.Align.CENTER)
        stop.update_property([Gtk.AccessibleProperty.LABEL], [f'Force quit {name}'])
        stop.connect('clicked', lambda *_: self._confirm_kill(name, targets, rows))
        actions.append(stop)
        return actions

    def _window_row(self, window, selectable, changed, app_name=None, actions=None):
        title = window['title'] or window['app']
        detail = self._window_detail(window)
        if app_name and title != app_name:
            detail = f'{app_name} · {detail}'
        if app_name and window['brave'] and self.session_id != 'current':
            detail += ' · Brave may reopen all its windows and tabs'
        row = Adw.ActionRow(title=GLib.markup_escape_text(title),
                            subtitle=GLib.markup_escape_text(detail), title_lines=1, subtitle_lines=2)
        if actions:
            row.add_suffix(actions)
        live = window.get('live', {})
        if live.get('canClose'):
            close = Gtk.Button(icon_name='window-close-symbolic', tooltip_text='Close window',
                               css_classes=['flat', 'circular'], valign=Gtk.Align.CENTER)
            close.update_property([Gtk.AccessibleProperty.LABEL], [f'Close {title}'])
            close.connect('clicked', lambda button: self._window_action(
                'CloseWindow', GLib.Variant('(su)', (window['id'], live['sequence'])), button))
            row.add_suffix(close)
        row.checkbox = None
        if window['id'] in selectable:
            checkbox = Gtk.CheckButton(active=window['id'] in self.checked, valign=Gtk.Align.CENTER)
            checkbox.set_tooltip_text(f'Select {title}')
            row.add_prefix(checkbox)
            row.set_activatable_widget(checkbox)
            row.checkbox = checkbox

            def choose(widget):
                if widget.get_active():
                    self.checked.add(window['id'])
                else:
                    self.checked.discard(window['id'])
                changed()
            checkbox.connect('toggled', choose)
        return row

    def _confirm_kill(self, name, targets, rows):
        pids = {row.get('live', {}).get('pid') for row in rows} - {None, 0}
        affected = sum(row.get('live', {}).get('pid') in pids for row in self.session['windows'])
        dialog = Gtk.MessageDialog(transient_for=self, modal=True, text=f'Force quit {name}?',
                                   secondary_text=f'This will close {count_text(affected, "listed window")} '
                                                  'and any other windows sharing their processes. '
                                                  'Unsaved changes will be lost.')
        dialog.add_button('Cancel', Gtk.ResponseType.CANCEL)
        force = dialog.add_button('Force Quit', Gtk.ResponseType.OK)
        force.add_css_class('destructive-action')
        dialog.set_default_response(Gtk.ResponseType.CANCEL)

        def respond(_dialog, choice):
            dialog.destroy()
            if choice == Gtk.ResponseType.OK and self.connected and self.session_id == 'current':
                self._window_action('KillApp', GLib.Variant('(a(su))', (targets,)))
        dialog.connect('response', respond)
        dialog.present()

    def _window_action(self, method, parameters, button=None):
        if button:
            button.set_sensitive(False)

        def refresh():
            if button:
                button.set_sensitive(True)
            if not self._closed and self.session_id == 'current':
                self._load_session('current', quiet=True)
            return GLib.SOURCE_REMOVE

        def received(requested):
            if not requested:
                self._message('The target is already closed.')
            GLib.timeout_add(300, refresh)

        def failed(message):
            if button:
                button.set_sensitive(True)
            self._message(message)

        self._call(method, parameters, received, failed)

    def _update_buttons(self):
        self.restore_selected.set_sensitive(bool(self.checked) and self.connected and not self.restoring)
        self.restore_all.set_sensitive(bool(self._restorable()) and self.connected and not self.restoring)
        self.selection_status.set_text('Restoring windows…' if self.restoring else f'{len(self.checked)} selected')
        self.spinner.set_visible(self.restoring)
        self.spinner.set_spinning(self.restoring)

    def _restore(self, all_windows):
        source = self.session_id
        ids = [] if all_windows else sorted(self.checked)
        self.restoring = True
        self._update_buttons()

        def failed(text):
            self.restoring = False
            self._update_buttons()
            self._message(text)

        def received(value):
            self.restoring = False
            result = json.loads(value)
            success, failure = len(result['restored']), len(result['failed'])
            if self.session_id == source:
                self.checked.difference_update(result['restored'])
                if self.session_id == 'previous':
                    self._load_session(source)
                self._render_session()
            self._update_buttons()
            message = f'Restored {count_text(success, "window")}.' if success else 'No windows restored.'
            if failure:
                message += f' {count_text(failure, "window")} couldn’t be restored.'
            if result.get('warnings'):
                message += ' ' + ' '.join(result['warnings'])
            self._message(message)
        self._call('Restore', GLib.Variant('(sas)', (source, ids)), received, failed, timeout=600000)

    def save_dialog(self):
        if not self.save_button.get_sensitive():
            return
        source = self.session_id
        dialog = Gtk.Dialog(title=self.save_button.get_label().rstrip('…'), transient_for=self,
                            modal=True, use_header_bar=True, default_width=420)
        dialog.add_button('Cancel', Gtk.ResponseType.CANCEL)
        save = dialog.add_button('Save', Gtk.ResponseType.OK)
        save.add_css_class('suggested-action')
        dialog.set_default_response(Gtk.ResponseType.OK)
        form = dialog.get_content_area()
        form.set_spacing(8)
        for edge in ('top', 'bottom', 'start', 'end'):
            getattr(form, 'set_margin_' + edge)(18)
        field = Gtk.Entry(placeholder_text='Session name', activates_default=True, max_length=100)
        field.set_text(datetime.now().strftime('Desktop · %d %b, %H:%M') if source == 'current' else self.heading.get_text())
        form.append(label('Session name'))
        form.append(field)
        field.connect('changed', lambda widget: save.set_sensitive(bool(widget.get_text().strip())))

        def response(_dialog, choice):
            if choice == Gtk.ResponseType.OK:
                name = field.get_text().strip()
                if not name:
                    return
                self._call('SaveSession', GLib.Variant('(ss)', (source, name)),
                           lambda session_id: self._saved(session_id, name))
            dialog.destroy()
        dialog.connect('response', response)
        dialog.present()
        field.grab_focus()
        field.select_region(0, -1)

    def _saved(self, session_id, name):
        self._message(f'Saved “{name}”.')
        self.refresh_library(select=session_id)

    def _message(self, text):
        self.toast.add_toast(Adw.Toast(title=GLib.markup_escape_text(text)))

    def _close(self, *_):
        self._closed = True
        self._usage_worker.shutdown(wait=False)
        if self._timer:
            GLib.source_remove(self._timer)
            self._timer = 0
        return False


class Application(Adw.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID)

    def do_startup(self):
        Adw.Application.do_startup(self)
        provider = Gtk.CssProvider()
        provider.load_from_path(str(Path(__file__).with_name('app.css')))
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider,
                                                   Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        action = Gio.SimpleAction.new('save-session', None)
        action.connect('activate', lambda *_: self.get_active_window().save_dialog())
        self.add_action(action)
        self.set_accels_for_action('app.save-session', ['<Control>s'])

    def do_activate(self):
        window = self.get_active_window() or Window(self)
        window.present()


if __name__ == '__main__':
    GLib.set_prgname(APP_ID)
    Application().run()
