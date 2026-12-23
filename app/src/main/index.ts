// AEL desktop: the main process (trusted). See docs/desktop-app.md.
//
// It owns the window, the engine process and the engine's tokens. The renderer is
// sandboxed and reaches it only through the typed IPC bridge in ../preload.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, session, shell, webContents, type Session } from 'electron';
import { Events, Invoke } from '../shared/channels';
import type { AppInfo } from '../shared/ipc';
import { engineHandlers, RunWatches } from './engine/api';
import { EngineClient, EngineRequestError } from './engine/client';
import { EditorDocuments, EditorError, type Dialogs } from './editor/documents';
import { editorHandlers } from './editor/handlers';
import { resolveEngineCommand } from './engine/command';
import { EngineSupervisor } from './engine/supervisor';
import { registerInvokeHandlers, trustedSender, type SenderLike } from './ipc';
import { RotatingLog } from './log';
import { buildMenuTemplate } from './menu';
import { resolvePaths } from './paths';
import { PresenceGate } from './presence';
import { APP_ENTRY_URL, APP_ORIGIN, APP_SCHEME, createAppProtocolHandler } from './protocol';
import { contentSecurityPolicy, hardenSession, hardenWebContents } from './security';

// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.enableSandbox();

const paths = resolvePaths(process.env, process.platform, app.getPath('home'));

const AEL_FILES = [{ name: 'AEL workflows', extensions: ['ael'] }];

/**
 * The editor's native dialogs, over the window that asked. Only these put a file path into
 * the editor's documents (main/editor/documents.ts): the renderer never names one.
 */
function dialogsFor(sender: SenderLike): Dialogs {
  const contents = webContents.fromId(sender.id);
  const win = contents ? BrowserWindow.fromWebContents(contents) : null;
  const show = <T>(withWindow: (w: BrowserWindow) => Promise<T>, without: () => Promise<T>): Promise<T> =>
    win && !win.isDestroyed() ? withWindow(win) : without();
  return {
    openFile: async () => {
      const options: Electron.OpenDialogOptions = {
        title: 'Open workflow',
        properties: ['openFile'],
        filters: [...AEL_FILES, { name: 'All files', extensions: ['*'] }],
      };
      const answer = await show((w) => dialog.showOpenDialog(w, options), () => dialog.showOpenDialog(options));
      return answer.canceled ? null : (answer.filePaths[0] ?? null);
    },
    saveFile: async (suggestedName, folder) => {
      const options: Electron.SaveDialogOptions = {
        title: 'Save workflow',
        defaultPath: path.join(folder ?? app.getPath('documents'), suggestedName),
        filters: AEL_FILES,
      };
      const answer = await show((w) => dialog.showSaveDialog(w, options), () => dialog.showSaveDialog(options));
      return answer.canceled || !answer.filePath ? null : answer.filePath;
    },
    chooseFolder: async (start) => {
      const options: Electron.OpenDialogOptions = {
        title: 'Working folder for runs',
        buttonLabel: 'Use this folder',
        properties: ['openDirectory', 'createDirectory'],
        ...(start ? { defaultPath: start } : {}),
      };
      const answer = await show((w) => dialog.showOpenDialog(w, options), () => dialog.showOpenDialog(options));
      return answer.canceled ? null : (answer.filePaths[0] ?? null);
    },
  };
}
// Electron's profile and the single-instance lock follow userData, so set it first.
app.setPath('userData', paths.electronDir);

/** electron-vite's dev server, accepted only in an unpackaged app and only on loopback. */
function devServer(): { url: string; origin: string } | undefined {
  const raw = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
  if (!raw) return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('ELECTRON_RENDERER_URL must be an http://localhost URL');
  }
  return { url: url.href, origin: url.origin };
}

if (!app.requestSingleInstanceLock()) {
  // Another AEL is running with this data folder: it gets focus (see 'second-instance').
  app.quit();
} else {
  void main();
}

async function main(): Promise<void> {
  const log = new RotatingLog(path.join(paths.logsDir, 'app.log'));
  const engineLog = new RotatingLog(path.join(paths.logsDir, 'engine.log'));
  process.on('uncaughtException', (error) => log.error('app', `uncaught exception: ${error.stack ?? error.message}`));
  process.on('unhandledRejection', (reason) => log.error('app', `unhandled rejection: ${String(reason)}`));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      log.info('app', `received ${signal}; quitting`);
      app.quit();
    });
  }

  const dev = devServer();
  const mode = dev ? 'development' : 'production';
  const appOrigins = new Set([APP_ORIGIN, ...(dev ? [dev.origin] : [])]);
  const csp = contentSecurityPolicy(mode, dev?.origin);
  log.info(
    'app',
    `starting AEL ${app.getVersion()} (Electron ${process.versions.electron}, ${process.platform}-${process.arch}, ` +
      `${app.isPackaged ? 'packaged' : mode})`,
  );
  log.info('app', `data folder: ${paths.dataDir}`);

  const supervisor = new EngineSupervisor({
    resolveCommand: () =>
      resolveEngineCommand({
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        env: process.env,
        platform: process.platform,
      }),
    spawn: (command, args, options) => spawn(command, args, options),
    fetch: (url, init) => fetch(url, init),
    dataDir: paths.dataDir,
    log,
    engineLog,
  });

  const client = new EngineClient({ endpoint: () => supervisor.endpoint(), fetch: (url, init) => fetch(url, init) });
  const presence = new PresenceGate();
  const watches = new RunWatches(client, log);
  const documents = new EditorDocuments(path.join(paths.dataDir, 'editor'), (level, message) => log[level]('editor', message));
  const workdirOf = (id: string): string | undefined => {
    try {
      return documents.workdirFor(id);
    } catch (error) {
      if (error instanceof EditorError) throw new EngineRequestError(error.code, error.message);
      throw error;
    }
  };
  const engine = engineHandlers(client, presence, watches, log, workdirOf);
  const editor = editorHandlers(documents, dialogsFor);

  let mainWindow: BrowserWindow | null = null;

  const hardened = new WeakSet<Session>();
  const harden = (s: Session): void => {
    if (hardened.has(s)) return;
    hardened.add(s);
    hardenSession(s, appOrigins, log);
  };
  app.on('session-created', harden);
  app.on('web-contents-created', (_event, contents) => hardenWebContents(contents, appOrigins, log));
  app.on('second-instance', () => {
    log.info('app', 'another instance was started; focusing this one');
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('render-process-gone', (_event, _contents, details) =>
    log.error('app', `renderer process gone: ${details.reason} (exit code ${details.exitCode})`),
  );
  app.on('child-process-gone', (_event, details) => log.warn('app', `${details.type} process gone: ${details.reason}`));

  await app.whenReady();
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });

  harden(session.defaultSession);
  if (dev) {
    // Vite's dev server sets no CSP; add the (relaxed) development policy to its responses.
    session.defaultSession.webRequest.onHeadersReceived({ urls: [`${dev.origin}/*`] }, (details, callback) =>
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } }),
    );
  }
  protocol.handle(APP_SCHEME, createAppProtocolHandler(path.join(__dirname, '../renderer'), csp));
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(process.platform, app.isPackaged)));

  const appInfo = (): AppInfo => ({
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    dataDir: paths.dataDir,
    logsDir: paths.logsDir,
  });
  registerInvokeHandlers(
    ipcMain,
    {
      [Invoke.appInfo]: appInfo,
      [Invoke.openLogs]: async () => {
        fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
        const problem = await shell.openPath(paths.logsDir);
        if (problem) log.warn('app', `could not open the log folder: ${problem}`);
      },
      [Invoke.openDataFolder]: async () => {
        const problem = await shell.openPath(paths.dataDir);
        if (problem) log.warn('app', `could not open the data folder: ${problem}`);
      },
      [Invoke.engineStatus]: () => supervisor.status(),
      [Invoke.engineRestart]: () => {
        log.info('app', 'engine restart requested in the app');
        return supervisor.restart();
      },
      [Invoke.runsList]: engine.runsList,
      [Invoke.runsGet]: engine.runsGet,
      [Invoke.runsCancel]: engine.runsCancel,
      [Invoke.runsResume]: engine.runsResume,
      [Invoke.runsReplay]: engine.runsReplay,
      [Invoke.runsWatch]: engine.runsWatch,
      [Invoke.runsUnwatch]: engine.runsUnwatch,
      [Invoke.approvalsList]: engine.approvalsList,
      [Invoke.approvalsDecide]: engine.approvalsDecide,
      [Invoke.capabilitiesList]: engine.capabilitiesList,
      [Invoke.modelsList]: engine.modelsList,
      [Invoke.policyGet]: engine.policyGet,
      [Invoke.runsStart]: engine.runsStart,
      [Invoke.editorCheck]: engine.editorCheck,
      [Invoke.editorCompile]: engine.editorCompile,
      [Invoke.editorList]: editor.editorList,
      [Invoke.editorNew]: editor.editorNew,
      [Invoke.editorOpen]: editor.editorOpen,
      [Invoke.editorRead]: editor.editorRead,
      [Invoke.editorDraft]: editor.editorDraft,
      [Invoke.editorSave]: editor.editorSave,
      [Invoke.editorSaveAs]: editor.editorSaveAs,
      [Invoke.editorClose]: editor.editorClose,
      [Invoke.editorChooseWorkdir]: editor.editorChooseWorkdir,
      [Invoke.editorClearWorkdir]: editor.editorClearWorkdir,
    },
    trustedSender(appOrigins),
    log,
  );
  supervisor.onStatus((status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(Events.engineStatus, status);
    }
  });

  const createWindow = (): BrowserWindow => {
    const win = new BrowserWindow({
      title: 'AEL',
      width: 1200,
      height: 780,
      minWidth: 720,
      minHeight: 480,
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#16161a' : '#ffffff',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        safeDialogs: true,
        devTools: !app.isPackaged,
      },
    });
    // Real clicks and key presses in this window, for approval decisions (./presence.ts).
    const contentsId = win.webContents.id;
    win.webContents.on('input-event', (_event, input) => presence.noteInput(contentsId, input));
    win.webContents.once('destroyed', () => presence.forget(contentsId));
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null;
    });
    void win.loadURL(dev?.url ?? APP_ENTRY_URL);
    return win;
  };

  mainWindow = createWindow();
  supervisor.start();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Quit only once the engine has stopped (it gets a few seconds to cancel runs cleanly).
  let quitting = false;
  let engineStopped = false;
  app.on('before-quit', (event) => {
    if (engineStopped) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    log.info('app', 'quitting; stopping the engine');
    watches.stopAll();
    void supervisor.stop().finally(() => {
      engineStopped = true;
      log.info('app', 'quit');
      app.quit();
    });
  });
}
