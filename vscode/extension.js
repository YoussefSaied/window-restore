'use strict';

const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);
const service = 'org.gnome.Shell.Extensions.WindowRestore';
const servicePath = '/org/gnome/Shell/Extensions/WindowRestore';
const maxAge = 120000;

function localUri(uri) {
    return uri && ['file', 'vscode-remote'].includes(uri.scheme);
}

function fileUri(tab) {
    const input = tab.input;
    if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputNotebook)
        return localUri(input.uri) ? input.uri : null;
    return null;
}

function uriName(uri) {
    return uri.path.split('/').filter(Boolean).at(-1) || uri.authority;
}

function projectForWindow() {
    const workspace = vscode.workspace.workspaceFile;
    if (workspace)
        return localUri(workspace) ? { kind: 'workspace', uri: workspace.toString(), name: uriName(workspace) } : null;

    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder && localUri(folder.uri))
        return { kind: 'folder', uri: folder.uri.toString(), name: folder.name };
    return null;
}

function tabState() {
    return vscode.window.tabGroups.all.flatMap(group => group.tabs.flatMap(tab => {
        const uri = fileUri(tab);
        return uri ? [{
            uri: uri.toString(), column: group.viewColumn,
            selected: tab.isActive && group.isActive,
        }] : [];
    }));
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        return null;
    }
}

function writeJson(file, data) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

function requestName(project) {
    return 'restore-' + createHash('sha256').update(project.uri).digest('hex') + '.json';
}

async function openTabs(request, xid) {
    const desired = request.tabs;
    const key = (uri, column) => column + ':' + uri;
    const wanted = new Set(desired.map(tab => key(tab.uri, tab.column)));
    const current = vscode.window.tabGroups.all;
    // Only trim clean file tabs in a window launched for this restore.
    const created = xid && !request.protectedWindows.includes(xid);
    const toClose = created ? current.flatMap(group => group.tabs.filter(tab => {
        const uri = fileUri(tab);
        return uri && !tab.isDirty && !wanted.has(key(uri, group.viewColumn));
    })) : [];

    const failed = new Set();
    const ordered = desired.slice().sort((a, b) => a.column - b.column);
    const open = async (tab, focused) => {
        const uri = vscode.Uri.parse(tab.uri);
        if (!localUri(uri))
            return;
        const column = Math.min(Math.max(tab.column, vscode.ViewColumn.One), vscode.ViewColumn.Nine);
        const existing = vscode.window.tabGroups.all.find(group => group.viewColumn === column)
            ?.tabs.some(candidate => fileUri(candidate)?.toString() === uri.toString());
        if (existing && !focused)
            return;
        try {
            await vscode.commands.executeCommand('vscode.open', uri, {
                viewColumn: column, preview: false, preserveFocus: !focused,
            });
        } catch {
            failed.add(tab.uri);
        }
    };
    // Open first so an empty group can continue to receive its saved file tabs.
    for (const tab of ordered)
        await open(tab, false);
    if (toClose.length && !failed.size)
        await vscode.window.tabGroups.close(toClose, true);

    const selected = desired.find(tab => tab.selected);
    if (selected)
        await open(selected, true);
    return failed.size;
}

function activate(context) {
    const pid = Number(process.env.VSCODE_PID);
    if (!Number.isInteger(pid) || pid <= 0)
        return;
    const runtime = process.env.XDG_RUNTIME_DIR || path.join('/run/user', String(os.userInfo().uid));
    const directory = path.join(runtime, 'window-restore-code');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const output = vscode.window.createOutputChannel('Window Restore');
    context.subscriptions.push(output);

    let xid = '';
    let binding = false;
    let restoring = false;
    let captureTimer;
    let disposed = false;
    let lastRecord = '';
    const deviceFile = () => path.join(directory, pid + '-' + xid + '.json');
    const project = () => projectForWindow();

    function capture() {
        const target = project();
        if (!xid || !target || disposed)
            return;
        const data = { project: target, tabs: tabState() };
        const record = JSON.stringify(data);
        if (record !== lastRecord) {
            writeJson(deviceFile(), data);
            lastRecord = record;
        }
    }

    function scheduleCapture() {
        clearTimeout(captureTimer);
        captureTimer = setTimeout(() => {
            try {
                capture();
            } catch (error) {
                output.appendLine('Could not save the editor state: ' + error.message);
            }
        }, 120);
    }

    async function restoreIfRequested() {
        const target = project();
        if (!target || !xid || restoring || disposed)
            return;
        const file = path.join(directory, requestName(target));
        const request = readJson(file);
        if (!request || request.project.uri !== target.uri || request.project.kind !== target.kind ||
            !/^[0-9a-f-]{36}$/.test(request.token) || Date.now() - request.createdAt > maxAge ||
            (request.windowId && request.windowId !== xid))
            return;

        const claimed = file + '.' + request.token + '.active';
        try {
            fs.renameSync(file, claimed);
        } catch (error) {
            if (error.code === 'ENOENT')
                return;
            throw error;
        }
        restoring = true;
        let failure;
        try {
            const failed = await openTabs(request, xid);
            if (failed)
                failure = failed + ' saved file tab(s) could not be opened.';
            capture();
        } catch (error) {
            failure = error.message;
        } finally {
            writeJson(path.join(directory, 'done-' + request.token + '.json'), { xid, failure });
            fs.rmSync(claimed, { force: true });
            restoring = false;
        }
    }

    async function update() {
        if (disposed || binding)
            return;
        if (!xid && vscode.window.state.focused) {
            binding = true;
            try {
                const { stdout } = await run('gdbus', ['call', '--session', '--dest', service,
                    '--object-path', servicePath, '--method', service + '.GetFocusedCodeWindow', String(pid)],
                { timeout: 3000 });
                const id = /'((?:0x[0-9a-f]+)|(?:[0-9]+))'/.exec(stdout)?.[1];
                if (id && vscode.window.state.focused && !disposed)
                    xid = id;
            } catch {
                // The GNOME extension may be starting or temporarily disabled.
            } finally {
                binding = false;
            }
        }

        try {
            capture();
            await restoreIfRequested();
        } catch (error) {
            output.appendLine('Could not exchange editor state with Window Restore: ' + error.message);
        }
    }

    const watch = fs.watch(directory, (_event, name) => {
        const target = project();
        if (target && name === requestName(target))
            void update();
    });
    const retry = setInterval(() => {
        if (!xid && vscode.window.state.focused)
            void update();
    }, 3000);
    context.subscriptions.push(
        vscode.window.onDidChangeWindowState(() => void update()),
        vscode.window.tabGroups.onDidChangeTabs(scheduleCapture),
        vscode.window.tabGroups.onDidChangeTabGroups(scheduleCapture),
        vscode.workspace.onDidChangeWorkspaceFolders(scheduleCapture),
        { dispose() {
            disposed = true;
            watch.close();
            clearTimeout(captureTimer);
            clearInterval(retry);
            if (xid)
                fs.rmSync(deviceFile(), { force: true });
        }},
    );
    void update();
}

module.exports = { activate };
