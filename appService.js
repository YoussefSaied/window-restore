'use strict';

const { Gio, GLib } = imports.gi;

const NAME = 'org.gnome.Shell.Extensions.WindowRestore';
const PATH = '/org/gnome/Shell/Extensions/WindowRestore';
const XML = `<node>
    <interface name="${NAME}">
        <method name="ListSessions"><arg type="s" direction="out"/></method>
        <method name="GetSession"><arg type="s" direction="in"/><arg type="s" direction="out"/></method>
        <method name="CloseWindow">
            <arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="b" direction="out"/>
        </method>
        <method name="KillApp"><arg type="a(su)" direction="in"/><arg type="b" direction="out"/></method>
        <method name="GetFocusedCodeWindow"><arg type="u" direction="in"/><arg type="s" direction="out"/></method>
        <method name="SaveSession">
            <arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="out"/>
        </method>
        <method name="Restore">
            <arg type="s" direction="in"/><arg type="as" direction="in"/><arg type="s" direction="out"/>
        </method>
        <signal name="SessionsChanged"/>
    </interface>
</node>`;

var AppService = class {
    constructor(actions) {
        this._object = Gio.DBusExportedObject.wrapJSObject(XML, {
            ListSessions: () => JSON.stringify(actions.list()),
            GetSession: id => JSON.stringify(actions.get(id)),
            CloseWindow: (id, sequence) => actions.close(id, sequence),
            KillApp: windows => actions.kill(windows),
            GetFocusedCodeWindow: pid => actions.focusedCodeWindow(pid),
            SaveSession: (source, name) => actions.save(source, name),
            RestoreAsync: async ([source, ids], invocation) => {
                try {
                    const result = await actions.restore(source, ids);
                    invocation.return_value(new GLib.Variant('(s)', [JSON.stringify(result)]));
                } catch (error) {
                    invocation.return_dbus_error(NAME + '.RestoreError', error.message);
                }
            },
        });
        this._object.export(Gio.DBus.session, PATH);
        this._owner = Gio.bus_own_name_on_connection(Gio.DBus.session, NAME,
            Gio.BusNameOwnerFlags.NONE, null, null);
    }

    changed() {
        this._object.emit_signal('SessionsChanged', null);
    }

    destroy() {
        Gio.bus_unown_name(this._owner);
        this._object.unexport();
    }
};
