'use strict';

const { Gio, GLib } = imports.gi;

const SESSION_MANAGER = 'org.gnome.SessionManager';
const SESSION_PATH = '/org/gnome/SessionManager';
const CLIENT_INTERFACE = SESSION_MANAGER + '.ClientPrivate';
const LOGIND = 'org.freedesktop.login1';
const LOGIND_PATH = '/org/freedesktop/login1';
const SESSION_BUS = Gio.DBus.session;
const DBUS = 'org.freedesktop.DBus';
const CALL_FLAGS = Gio.DBusCallFlags.NO_AUTO_START;

function busString(method, parameters) {
    return SESSION_BUS.call_sync(DBUS, '/org/freedesktop/DBus', DBUS, method,
        parameters, new GLib.VariantType('(s)'), CALL_FLAGS, 1000, null).deep_unpack()[0];
}

var getLoginId = function () {
    // Pop!_OS starts GNOME Shell from a user service without XDG_SESSION_ID.
    // The session manager's bus name survives Shell restarts and changes at login.
    const busId = busString('GetId', null);
    try {
        const owner = busString('GetNameOwner', new GLib.Variant('(s)', [SESSION_MANAGER]));
        return busId + ':' + owner;
    } catch (error) {
        if (!error.matches(Gio.dbus_error_quark(), Gio.DBusError.NAME_HAS_NO_OWNER))
            throw error;
        return busId + ':' + (GLib.getenv('XDG_SESSION_ID') ?? '');
    }
};

function callSession(object, iface, method, parameters, callback = null) {
    const finish = callback ?? ((bus, result) => {
        try {
            bus.call_finish(result);
        } catch (error) {
            log('Window Restore: ' + method + ' did not complete: ' + error.message);
        }
    });
    SESSION_BUS.call(SESSION_MANAGER, object, iface, method, parameters,
        null, CALL_FLAGS, 2500, null, finish);
}

function unregister(path) {
    callSession(SESSION_PATH, SESSION_MANAGER, 'UnregisterClient',
        new GLib.Variant('(o)', [path]));
}

var SessionSignals = class {
    constructor(freeze, thaw) {
        this._freeze = freeze;
        this._thaw = thaw;
        this._active = true;
        this._sessionEnding = false;
        this._systemEnding = false;
        this._client = null;
        this._clientSignal = 0;
        this._shutdownSignal = Gio.DBus.system.signal_subscribe(
            LOGIND, LOGIND + '.Manager', 'PrepareForShutdown', LOGIND_PATH, null,
            Gio.DBusSignalFlags.NONE, (_bus, _sender, _path, _iface, _signal, parameters) => {
                this._systemEnding = parameters.deep_unpack()[0];
                this._update();
            });

        callSession(SESSION_PATH, SESSION_MANAGER, 'RegisterClient',
            new GLib.Variant('(ss)', ['window-restore', '']), (bus, result) => {
                let path;
                try {
                    [path] = bus.call_finish(result).deep_unpack();
                } catch (error) {
                    if (this._active)
                        logError(error, 'Window Restore could not register for GNOME logout');
                    return;
                }
                if (!this._active) {
                    unregister(path);
                    return;
                }

                this._client = path;
                this._clientSignal = SESSION_BUS.signal_subscribe(SESSION_MANAGER,
                    CLIENT_INTERFACE, null, path, null, Gio.DBusSignalFlags.NONE,
                    (_bus, _sender, _path, _iface, signal) => this._onSessionSignal(signal));
            });
    }

    _onSessionSignal(signal) {
        if (signal === 'CancelEndSession') {
            this._sessionEnding = false;
            this._update();
        } else if (signal === 'QueryEndSession' || signal === 'EndSession') {
            this._sessionEnding = true;
            try {
                this._update();
            } finally {
                callSession(this._client, CLIENT_INTERFACE, 'EndSessionResponse',
                    new GLib.Variant('(bs)', [true, '']));
            }
        }
    }

    _update() {
        if (this._sessionEnding || this._systemEnding)
            this._freeze();
        else
            this._thaw();
    }

    destroy() {
        this._active = false;
        Gio.DBus.system.signal_unsubscribe(this._shutdownSignal);
        if (this._clientSignal)
            SESSION_BUS.signal_unsubscribe(this._clientSignal);
        if (this._client)
            unregister(this._client);
    }
};
