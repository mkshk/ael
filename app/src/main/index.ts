// AEL desktop: the main process (trusted). See docs/desktop-app.md.
//
// It owns the window, the engine process and the engine's tokens. The renderer is
// sandboxed and reaches it only through the typed IPC bridge in ../preload.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
  webContents,
  WebContentsView,
  BaseWindow,
  type NativeImage,
  type Session,
} from 'electron';
import { Events, Invoke } from '../shared/channels';
import type { AppInfo } from '../shared/ipc';
import { findDeepLink, parseDeepLink } from './auth/callback';
import { resolveAuthConfig, type AuthConfig, type RawAuthConfig } from './auth/config';
import { authHandlers } from './auth/handlers';
import { LoopbackServer } from './auth/loopback';
import { AuthManager, DEFAULT_PROFILE } from './auth/manager';
import { protocolRegistrar } from './auth/registrar';
import { AuthStore } from './auth/store';
import { engineHandlers, RunWatches } from './engine/api';
import { EngineClient, EngineRequestError } from './engine/client';
import { EditorDocuments, EditorError, type Dialogs } from './editor/documents';
import { editorHandlers } from './editor/handlers';
import { resolveEngineCommand } from './engine/command';
import { EngineSupervisor } from './engine/supervisor';
import { registerInvokeHandlers, trustedSender, type SenderLike } from './ipc';
import { BackupManager, backupsHandlers } from './data/backups';
import { RotatingLog, secretParts } from './log';
import { buildMenuTemplate } from './menu';
import { resolvePaths } from './paths';
import { PresenceGate } from './presence';
import { APP_ENTRY_URL, APP_ORIGIN, APP_SCHEME, createAppProtocolHandler } from './protocol';
import { contentSecurityPolicy, hardenSession, hardenWebContents } from './security';
import type { EngineStatus } from '../shared/ipc';
import type { Progress } from '../shared/setup';
import { extract } from './setup/archive';
import { runtimeCatalog, targetOf } from './setup/catalog';
import { download, freeBytes, type FetchLike as DownloadFetch } from './setup/download';
import { setupHandlers } from './setup/handlers';
import { SetupManager } from './setup/manager';
import { freePort, OllamaService, type JsonFetch } from './setup/ollama';
import { resolvePgvectorDir } from './setup/pgvector';
import { PostgresService } from './setup/postgres';
import { cleanupAfterExit } from './setup/reset';
import { commandRunner } from './setup/run';
import { safeStorageCipher, SecretStore } from './setup/secrets';
import { PageRenderer } from './browser/renderer';
import { HandsHelper, HelperError, resolveHelperCommand } from './computer/helper';
import { ComputerManager, computerHandlers } from './computer/manager';
import { guardedOpenExternal } from './external';
import { Overlay } from './computer/overlay';
import type { HelperDisplay } from './computer/protocol';
import { ComputerService } from './computer/service';
import { BrowsingManager } from './browsing/manager';
import { browsingHandlers } from './browsing/handlers';
import { BROWSING_PARTITION, type WindowDeps } from './browsing/window';
import { ChromeBrowsers, findBrowsers } from './browsing/chrome';
import { SessionStore } from './computer/sessions';
import { ShotStore, type Frame, type StoredImage } from './computer/shots';
import { childEnv } from './engine/supervisor';
import { modelCatalog } from './setup/catalog';
import { CloudManager, withEngineKeys } from './cloud/cloud';
import { cloudHandlers } from './cloud/handlers';
import { SearchManager, searchHandlers } from './search';
import { AccountsManager, accountsHandlers, withAccountSecrets } from './accounts/manager';
import { IntegrationsManager, integrationsHandlers, withApiKeys } from './integrations/manager';
import { ConnectorsManager, connectorsHandlers, withConnectorSecrets } from './integrations/connectors';
import { AutomationsManager, automationsHandlers } from './automations';
import { LinkedInManager, linkedinHandlers } from './accounts/linkedin';
import { PacksManager, packsHandlers } from './packs/manager';
import { TrustedKeys } from './packs/trusted';
import { builtInPacksDir } from './packs/builtin';
import { ModulesManager, modulesHandlers } from './modules/manager';
import { modulesCatalogDir } from './modules/catalog-dir';
import { detectInstall } from './updates/kind';
import { UpdatesManager, updatesHandlers, type UpdaterLike } from './updates/manager';
import { createUpdater, updateRequestAllowed, UPDATER_PARTITION } from './updates/updater';
import { TasksManager, tasksHandlers } from './tasks';
import { ToolsClient, toolsHandlers } from './tools';
import { DesktopJobs, isPrintContents, PdfPrinter } from './desktop';
import { Background, BACKGROUND_ARG, findOnPath, loginItem, type MenuItemSpec } from './background';
import { COLOR_16, COLOR_32, TEMPLATE_16, TEMPLATE_32 } from './tray-icon';
import { MemoryManager, memoryHandlers } from './memory';
import { DocsManager, DocWatches, docsHandlers } from './docs';
import { SetupStateStore } from './setup/state';
import { resolveEditorBundle } from './workspace/bundle';
import { editorEnv } from './workspace/env';
import { detectGit } from './workspace/git';
import { AgentManager } from './workspace/agent';
import { agentHandlers, workspaceHandlers } from './workspace/handlers';
import { WorkspaceManager, workspaceDir } from './workspace/manager';
import type { OpenTarget } from './workspace/protocol';
import { PreviewManager } from './workspace/previews';
import { RuntimeManager } from './workspace/runtimes';
import { EditorSecrets } from './workspace/secrets';
import { EditorServer } from './workspace/server';
import { probeFor, systemKiller } from './workspace/servers';
import { WorkspaceView } from './workspace/view';

// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.enableSandbox();

const paths = resolvePaths(process.env, process.platform, app.getPath('home'));

/** The full third-party notices of a packaged build (scripts/notices.mjs writes them into resources/notices). */
const noticesFile = path.join(process.resourcesPath, 'notices', 'THIRD_PARTY_NOTICES.txt');

/** The window icon on Linux: the packaged one, or the source rendering in a development build. */
const windowIcon = ((): string | null => {
  if (process.platform !== 'linux') return null;
  const file = app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(app.getAppPath(), 'packaging', 'icon.png');
  return fs.existsSync(file) ? file : null;
})();

/** An http URL on this computer (127.0.0.1, ::1 or localhost), or null: test servers only. */
function loopbackUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The Supabase project this build signs in with (electron.vite.config.ts); see ./auth/config.ts. */
declare const __AEL_AUTH__: RawAuthConfig | undefined;
const bakedAuth: RawAuthConfig | undefined = typeof __AEL_AUTH__ === 'undefined' ? undefined : __AEL_AUTH__;

// Sign-in links (./auth/callback.ts). macOS hands them over with 'open-url', which can fire before
// the app is ready; Windows and Linux put the link on the command line, of this process (a cold
// start) or of a second instance ('second-instance', below). They wait here until sign-in is ready.
const pendingLinks: string[] = [];
let onLink: ((url: string) => void) | null = null;
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (onLink) onLink(url);
  else pendingLinks.push(url);
});
const startLink = findDeepLink(process.argv);
if (startLink) pendingLinks.push(startLink);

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

/** Whether nothing listens on `port` of the loopback addresses (127.0.0.1 and, if there is one, ::1). */
async function portAvailable(port: number): Promise<boolean> {
  const tryListen = (host: string): Promise<'free' | 'taken' | 'none'> =>
    new Promise((resolve) => {
      const server = net.createServer();
      server.unref();
      server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? 'taken' : 'none'));
      server.listen({ host, port, exclusive: true, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => server.close(() => resolve('free')));
    });
  return (await tryListen('127.0.0.1')) === 'free' && (await tryListen('::1')) !== 'taken';
}

/** The models folder dialog for setup, over the window that asked. */
async function chooseModelsFolder(sender: SenderLike, start: string): Promise<string | null> {
  const contents = webContents.fromId(sender.id);
  const win = contents ? BrowserWindow.fromWebContents(contents) : null;
  const options: Electron.OpenDialogOptions = {
    title: 'Folder for AI models',
    buttonLabel: 'Keep models here',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: start,
  };
  const answer = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return answer.canceled ? null : (answer.filePaths[0] ?? null);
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

  const ollamaLog = new RotatingLog(path.join(paths.logsDir, 'ollama.log'));
  const workspaceLog = new RotatingLog(path.join(paths.logsDir, 'workspace.log'));
  // Set below; the supervisor asks it for the run store at every engine start.
  let manager: SetupManager | null = null;
  // The open profile (./auth/manager.ts): the signed-in account's, "default" without sign-in, or
  // null while nobody is signed in (the engine then stays stopped).
  let activeProfile: string | null = null;
  // Set below; the engine gets the saved cloud keys at every start.
  let cloud: CloudManager | null = null;
  let search: SearchManager | null = null;
  let accounts: AccountsManager | null = null;
  let integrations: IntegrationsManager | null = null;
  let connectors: ConnectorsManager | null = null;
  let linkedin: LinkedInManager | null = null;
  let background: Background | null = null;
  /**
   * The engine's environment: the app's, plus where the coding agent's commands find the
   * Workspace runtimes (AEL_RUNTIMES_DIR) and its searches find ripgrep (AEL_RG, the editor's copy),
   * plus the cloud and search keys saved in Settings (AEL_KEY_*, and only those: inherited ones are dropped),
   * AEL_APP_RENDERER: browser.fetch pages render in the app (./browser/renderer.ts, decision 0011),
   * AEL_APP_COMPUTER: computer use acts through the app (./computer/manager.ts, decision 0012),
   * and AEL_APP_ACCOUNTS: Google and Microsoft accounts get their access tokens from the app, plus the
   * account passwords saved in Settings (AEL_ACCOUNT_*, and only those) (./accounts/manager.ts, decision 0013),
   * plus the API keys saved in Settings (AEL_APIKEY_*, and only those), and AEL_NODE, the Node.js the curated
   * local MCP servers run on (./integrations/manager.ts, decision 0014), and AEL_APP_DESKTOP: notifications
   * and PDF printing go through the app (./desktop.ts, decision 0015), and AEL_MODULES_DIR, the module
   * manifests the app ships (./modules/catalog-dir.ts, decision 0016).
   */
  const modulesDir = modulesCatalogDir({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), env: process.env });
  function engineEnv(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      AEL_RUNTIMES_DIR: path.join(paths.dataDir, 'runtimes'),
      ...(modulesDir ? { AEL_MODULES_DIR: modulesDir } : {}),
      AEL_APP_RENDERER: '1',
      AEL_APP_COMPUTER: '1',
      AEL_APP_ACCOUNTS: '1',
      AEL_APP_DESKTOP: '1',
      AEL_APP_BROWSING: '1',
    };
    try {
      const bundle = resolveEditorBundle({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), env: process.env, platform: process.platform });
      const rg = path.join(bundle.root, 'lib', 'backend', 'native', process.platform === 'win32' ? 'rg.exe' : 'rg');
      if (!env.AEL_RG && fs.existsSync(rg)) env.AEL_RG = rg;
      const node = path.isAbsolute(bundle.node) ? bundle.node : findOnPath(bundle.node, process.env.PATH ?? '', process.platform);
      if (node && fs.existsSync(node)) env.AEL_NODE = node;
    } catch {
      // No editor here: the agent's search uses a ripgrep on PATH, or plain text search.
    }
    return withConnectorSecrets(
      withApiKeys(
        withAccountSecrets(withEngineKeys(env, { ...(cloud?.engineKeys() ?? {}), ...(search?.engineKeys() ?? {}) }), accounts?.engineSecrets() ?? {}),
        integrations?.engineKeys() ?? {},
      ),
      connectors?.engineSecrets() ?? {},
    );
  }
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
    launchExtra: () => manager?.engineLaunch() ?? {},
    profile: () => activeProfile,
    env: engineEnv,
  });

  const client = new EngineClient({ endpoint: () => supervisor.endpoint(), fetch: (url, init) => fetch(url, init) });
  const presence = new PresenceGate();
  const watches = new RunWatches(client, log);
  const docWatches = new DocWatches(client, log);
  const pages = new PageRenderer({
    client,
    log,
    fromPartition: (partition) => session.fromPartition(partition),
    createView: (options) => new WebContentsView(options),
  });
  // Each profile has its own editor documents; "default" keeps the folder it had before M4.
  const documentsByProfile = new Map<string, EditorDocuments>();
  const documents = (): EditorDocuments => {
    const profile = activeProfile;
    if (!profile) throw new EditorError('no_profile', 'Sign in first.');
    let docs = documentsByProfile.get(profile);
    if (!docs) {
      const dir = profile === DEFAULT_PROFILE ? path.join(paths.dataDir, 'editor') : path.join(paths.dataDir, 'profiles', profile, 'editor');
      docs = new EditorDocuments(dir, (level, message) => log[level]('editor', message));
      documentsByProfile.set(profile, docs);
    }
    return docs;
  };
  const workdirOf = (id: string): string | undefined => {
    try {
      return documents().workdirFor(id);
    } catch (error) {
      if (error instanceof EditorError) throw new EngineRequestError(error.code, error.message);
      throw error;
    }
  };
  // Every link AEL hands to the OS goes through one check (./external.ts): web links and the two System
  // Settings panes, nothing else.
  const openExternal = guardedOpenExternal((url) => shell.openExternal(url), log);
  const openExternalQuietly = (url: string): void => void openExternal(url).catch(() => undefined);
  // Computer use (./computer/manager.ts, docs/decisions/0012): the helper acts, only within a session the
  // person approved, with the overlay up and the stop key held.
  const computerLog = new RotatingLog(path.join(paths.logsDir, 'computer.log'));
  // Every secret the app keeps (keys, passwords, sign-ins) is masked in every log from the moment it is
  // read or saved: each SecretStore reports what passes through it (SECURITY.md, "Secrets and logs").
  const logs = [log, engineLog, ollamaLog, workspaceLog, computerLog];
  const maskInLogs = (value: string): void => {
    for (const part of secretParts(value)) for (const each of logs) each.addSecret(part);
  };
  const secretStore = (file: string): SecretStore => new SecretStore(file, safeStorageCipher(safeStorage, process.platform), maskInLogs);
  const engineCommand = () =>
    resolveEngineCommand({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), env: process.env, platform: process.platform });
  const hands = new HandsHelper({
    command: () => resolveHelperCommand({ packaged: app.isPackaged, env: process.env, engine: engineCommand }),
    spawn: (command, args, options) => spawn(command, args, options),
    env: () => childEnv(process.env),
    log,
    // AEL's own processes (the app, its renderers, GPU and utility processes): never acted on.
    protectedPids: () => [...new Set([process.pid, ...app.getAppMetrics().map((m) => m.pid)])],
  });
  const sessions = new SessionStore();
  const wrapImage = (image: NativeImage): StoredImage => ({
    width: image.getSize().width,
    height: image.getSize().height,
    crop: (rect) => wrapImage(image.crop(rect)),
    resize: (width, height) => wrapImage(image.resize({ width, height, quality: 'good' })),
    toJPEG: (quality) => image.toJPEG(quality),
  });
  const shots = new ShotStore(path.join(paths.dataDir, 'computer', 'shots'), (file) => {
    const image = nativeImage.createFromPath(file);
    return image.isEmpty() ? null : wrapImage(image);
  });
  /** A display's rectangle in the helper's coordinates: points on macOS, physical pixels on Windows and X11. */
  const helperRect = (d: Electron.Display): Electron.Rectangle => {
    if (process.platform === 'darwin') return d.bounds;
    if (process.platform === 'win32') return screen.dipToScreenRect(null, d.bounds);
    const s = d.scaleFactor;
    return { x: Math.round(d.bounds.x * s), y: Math.round(d.bounds.y * s), width: Math.round(d.bounds.width * s), height: Math.round(d.bounds.height * s) };
  };
  const overlap = (a: Electron.Rectangle, b: Electron.Rectangle): number =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  /** One display, at its full resolution: the Electron display that covers most of the helper's (decision 0024). */
  const grab = async (want: HelperDisplay, all: readonly HelperDisplay[]): Promise<Frame> => {
    const display = screen.getAllDisplays().reduce((best, d) => (overlap(helperRect(d), want) > overlap(helperRect(best), want) ? d : best), screen.getPrimaryDisplay());
    const width = Math.round(display.size.width * display.scaleFactor);
    const height = Math.round(display.size.height * display.scaleFactor);
    let sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
    let source = sources.find((s) => s.display_id === String(display.id));
    let part: Electron.Rectangle | null = null;
    if (!source && sources.length === 1 && all.length > 1) {
      // One capture of the whole desktop (X11 can give no display ids): this display's part of it.
      const x0 = Math.min(...all.map((d) => d.x));
      const y0 = Math.min(...all.map((d) => d.y));
      const union = { width: Math.max(...all.map((d) => d.x + d.width)) - x0, height: Math.max(...all.map((d) => d.y + d.height)) - y0 };
      sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: union });
      source = sources[0];
      const got = source?.thumbnail.getSize();
      if (got && got.width > 0 && got.height > 0) {
        const sx = got.width / union.width;
        const sy = got.height / union.height;
        part = { x: Math.round((want.x - x0) * sx), y: Math.round((want.y - y0) * sy), width: Math.round(want.width * sx), height: Math.round(want.height * sy) };
      }
    }
    source ??= sources.length === 1 || all.length <= 1 ? sources[0] : undefined;
    if (!source || source.thumbnail.isEmpty()) {
      throw new HelperError('permission', process.platform === 'darwin' ? 'AEL may not record the screen: allow it in System Settings → Privacy & Security → Screen Recording' : 'the screen could not be captured');
    }
    return frameOf(part ? source.thumbnail.crop(part) : source.thumbnail);
  };
  const frameOf = (image: NativeImage): Frame => {
    const size = image.getSize();
    return {
      width: size.width,
      height: size.height,
      jpeg: (w, h, quality) => (w === size.width && h === size.height ? image : image.resize({ width: w, height: h, quality: 'good' })).toJPEG(quality),
    };
  };
  /** Wayland: the shared window's picture, which the helper reads from the desktop's stream. */
  const decode = (png: Buffer): Frame | null => {
    const image = nativeImage.createFromBuffer(png);
    return image.isEmpty() ? null : frameOf(image);
  };
  let stopFromDesktop = (): void => {};
  const computerService = new ComputerService({
    client,
    helper: hands,
    sessions,
    grab,
    decode,
    onDesktopStop: () => stopFromDesktop(),
    shots,
    presence,
    log,
    actions: computerLog,
    clipboard,
  });
  const overlay = new Overlay({
    create: (options) => new BrowserWindow(options),
    display: () => screen.getPrimaryDisplay(),
    displays: () => screen.getAllDisplays(),
    bannerUrl: dev ? new URL('overlay.html', dev.url).href : `${APP_ORIGIN}/overlay.html`,
    preload: path.join(__dirname, '../preload/index.js'),
  });
  const computer = new ComputerManager({
    client,
    helper: hands,
    sessions,
    service: computerService,
    shots,
    overlay,
    hotkey: { register: (accelerator, fn) => globalShortcut.register(accelerator, fn), unregister: (accelerator) => globalShortcut.unregister(accelerator) },
    settingsFile: path.join(paths.settingsDir, 'computer.json'),
    broadcast: (info) => broadcast(Events.computerChanged, info),
    log,
    platform: process.platform,
    openExternal: (url) => openExternal(url),
    addRole: (role, ref) => {
      if (!manager) throw new EngineRequestError('no_setup', 'Setup is not ready yet.');
      return manager.addRole(role, ref);
    },
    modelSize: (ref) => modelCatalog.models[ref]?.size_bytes ?? null,
  });
  stopFromDesktop = () => void computer.stop('the desktop');
  const computerIpc = computerHandlers(computer);
  const engine = engineHandlers(client, presence, watches, log, workdirOf, computer);
  const editor = editorHandlers(documents, dialogsFor);

  // The Workspace: the code editor for a folder (./workspace/manager.ts; docs/desktop-app.md).
  let mainWindow: BrowserWindow | null = null;
  /** The app's own windows: not the hidden one a chart's picture is drawn in (./desktop.ts), in the print session. */
  const appWindows = (): BrowserWindow[] =>
    BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed() && !isPrintContents(win.webContents));
  const broadcast = (channel: string, payload: unknown): void => {
    for (const win of appWindows()) win.webContents.send(channel, payload);
  };
  /** The editor's AEL commands: show approvals, or open an .ael file in the app's own editor. */
  const openFromEditor = (target: OpenTarget): void => {
    const show = (): void => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.show();
      mainWindow.webContents.focus();
    };
    if (target.target === 'approvals') {
      broadcast(Events.navigate, { to: 'approvals' });
      show();
      return;
    }
    try {
      const opened = documents().openPath(target.path);
      broadcast(Events.navigate, { to: 'editor', doc: opened.document.id });
      show();
    } catch (error) {
      log.warn('workspace', `could not open a workflow from the editor: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const workspaceView = new WorkspaceView({
    log,
    fromPartition: (partition) => session.fromPartition(partition),
    openExternal: (url) => openExternalQuietly(url),
    devTools: !app.isPackaged,
    platform: process.platform,
    confirmLeave: (win) => {
      const options: Electron.MessageBoxSyncOptions = {
        type: 'question',
        buttons: ['Close without saving', 'Keep editing'],
        defaultId: 1,
        cancelId: 1,
        title: 'Unsaved changes',
        message: 'The editor has unsaved changes.',
        detail: 'Close it anyway? The changes will be lost.',
      };
      return (win && !win.isDestroyed() ? dialog.showMessageBoxSync(win as BrowserWindow, options) : dialog.showMessageBoxSync(options)) === 0;
    },
  });
  let workspace: WorkspaceManager | null = null;
  // Node.js, Python and uv for the Workspace terminals, installed on request (catalog/runtimes.json).
  const workspaceRuntimes = new RuntimeManager({
    dataDir: paths.dataDir,
    target: targetOf(process.platform, process.arch),
    platform: process.platform,
    catalog: runtimeCatalog.workspace,
    download: (request) => download(request, (url: string, init: Parameters<DownloadFetch>[1]) => fetch(url, init) as unknown as ReturnType<DownloadFetch>),
    extract: (archive, format, dest, options) => extract(archive, format, dest, options),
    git: () => detectGit({ platform: process.platform, env: process.env }),
    emit: (view) => broadcast(Events.workspaceRuntimesChanged, view),
    log,
  });
  /** The runtime folders the editor server was last started with. */
  let serverPrefix: string[] = [];
  const previews = new PreviewManager({
    log,
    fromPartition: (partition) => session.fromPartition(partition),
    openExternal: (url) => openExternalQuietly(url),
    changed: () => workspace?.previewsChanged(),
  });
  const editorServer = new EditorServer({
    spawn: (command, args, options) => spawn(command, args, options),
    log,
    serverLog: workspaceLog,
    engine: () => supervisor.editorAccess(),
    secrets: (op) => {
      const profile = activeProfile;
      if (!profile) throw new Error('no profile is open');
      const file = path.join(workspaceDir(paths.dataDir, profile), 'secrets.json');
      return new EditorSecrets(secretStore(file)).handle(op);
    },
    open: openFromEditor,
    onState: (state, error) => {
      if (state === 'ready') workspaceRuntimes.serverStarted(serverPrefix);
      else if (state === 'stopped' || state === 'failed') workspaceRuntimes.serverStopped();
      if (state === 'failed' && error) workspace?.serverFailed(error);
    },
  });
  workspace = new WorkspaceManager({
    server: editorServer,
    view: workspaceView,
    previews,
    probe: probeFor(process.platform),
    killer: systemKiller(process.platform),
    bundle: () =>
      resolveEditorBundle({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), env: process.env, platform: process.platform }),
    env: (bundle, configDir) => {
      serverPrefix = workspaceRuntimes.pathPrefix();
      return editorEnv(process.env, { platform: process.platform, appRoot: bundle.root, configDir, pathPrefix: serverPrefix });
    },
    dataDir: paths.dataDir,
    profile: () => activeProfile,
    window: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    chooseFolder: async (win: BaseWindow | null) => {
      const options: Electron.OpenDialogOptions = { title: 'Open folder', buttonLabel: 'Open', properties: ['openDirectory', 'createDirectory'] };
      const answer = win && !win.isDestroyed() ? await dialog.showOpenDialog(win as BrowserWindow, options) : await dialog.showOpenDialog(options);
      return answer.canceled ? null : (answer.filePaths[0] ?? null);
    },
    portAvailable,
    freePort,
    emit: (info) => broadcast(Events.workspaceChanged, info),
    log,
  });
  const workspaceManager = workspace;
  // The coding agent in the Workspace (./workspace/agent.ts): runs in the engine, under its policy.
  const agent = new AgentManager({
    client,
    folder: () => workspaceManager.info().folder,
    stateDir: () => (activeProfile ? workspaceDir(paths.dataDir, activeProfile) : null),
    log,
    emit: (info) => broadcast(Events.workspaceAgentChanged, info),
  });
  const agentIpc = agentHandlers(agent, presence, log);
  // Cloud model providers with the person's own key (./cloud/cloud.ts).
  cloud = new CloudManager({
    client,
    keys: secretStore(path.join(paths.settingsDir, 'cloud-keys.json')),
    profileDir: () => (activeProfile ? path.join(paths.dataDir, 'profiles', activeProfile) : null),
    restartEngine: () => supervisor.restart(),
    log,
    emit: (info) => broadcast(Events.cloudChanged, info),
  });
  const cloudIpc = cloudHandlers(cloud, presence, log);
  // Web search for workflows with the person's own key or SearXNG (./search.ts).
  search = new SearchManager({
    client,
    keys: secretStore(path.join(paths.settingsDir, 'search-keys.json')),
    restartEngine: () => supervisor.restart(),
    log,
    emit: (info) => broadcast(Events.searchChanged, info),
  });
  const searchIpc = searchHandlers(search, presence, log);
  // Mail, calendars, contacts and notes in the person's accounts (./accounts/manager.ts, decision 0013).
  accounts = new AccountsManager({
    client,
    keys: secretStore(path.join(paths.settingsDir, 'account-secrets.json')),
    restartEngine: () => supervisor.restart(),
    log,
    emit: (info) => broadcast(Events.accountsChanged, info),
    openExternal: (url) => openExternal(url),
    chooseFolder: async (what) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const titles = { calendar: 'Choose a calendar folder or .ics file', contacts: 'Choose a contacts folder or .vcf file', notes: 'Choose your notes folder' };
      const options: Electron.OpenDialogOptions = {
        title: titles[what],
        buttonLabel: 'Choose',
        properties: what === 'notes' ? ['openDirectory'] : ['openDirectory', 'openFile'],
        ...(what === 'notes' ? {} : { filters: [{ name: what === 'calendar' ? 'Calendars' : 'Contacts', extensions: [what === 'calendar' ? 'ics' : 'vcf'] }] }),
      };
      const answer = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return answer.canceled ? null : (answer.filePaths[0] ?? null);
    },
    fetch: (url, init) => fetch(url, init),
    mcpToken: (job) => (integrations ? integrations.tokenAnswer(job) : Promise.resolve({ error: { code: 'failed', message: 'the app is starting' } })),
    linkedinToken: (job) => (linkedin ? linkedin.tokenAnswer(job) : { error: { code: 'failed', message: 'the app is starting' } }),
    connectorToken: (job) => (connectors ? connectors.tokenAnswer(job) : Promise.resolve({ error: { code: 'failed', message: 'the app is starting' } })),
  });
  const accountsIpc = accountsHandlers(accounts, presence, log);
  const chooseIn = async (options: Electron.OpenDialogOptions): Promise<string | null> => {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const answer = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return answer.canceled ? null : (answer.filePaths[0] ?? null);
  };
  // API keys and MCP servers (./integrations/manager.ts, decision 0014).
  integrations = new IntegrationsManager({
    client,
    keys: secretStore(path.join(paths.settingsDir, 'integration-secrets.json')),
    restartEngine: () => supervisor.restart(),
    log,
    emit: (info) => broadcast(Events.integrationsChanged, info),
    openExternal: (url) => openExternal(url),
    chooseFolder: () => chooseIn({ title: 'Choose the folder this MCP server may use', buttonLabel: 'Choose', properties: ['openDirectory'] }),
    fetch: (url, init) => fetch(url, init),
    mcpDir: path.join(paths.dataDir, 'mcp'),
  });
  const integrationsIpc = integrationsHandlers(integrations, presence, log);
  // Connectors: accounts at online services (./integrations/connectors.ts, decision 0026).
  connectors = new ConnectorsManager({
    client,
    keys: secretStore(path.join(paths.settingsDir, 'connector-secrets.json')),
    log,
    emit: (info) => broadcast(Events.connectorsChanged, info),
    openExternal: (url) => openExternal(url),
    fetch: (url, init) => fetch(url, init),
  });
  const connectorsIpc = connectorsHandlers(connectors, presence, log);
  // Automations, and AEL in the background while any is on (./automations.ts, ./background.ts; decision 0014).
  const startedInBackground = process.argv.includes(BACKGROUND_ARG) || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true);
  const startAtLogin = loginItem({ platform: process.platform, app, env: process.env, home: app.getPath('home'), execPath: process.execPath });
  const automations = new AutomationsManager({
    client,
    log,
    emit: (info) => {
      broadcast(Events.automationsChanged, info);
      background?.update(info);
    },
    chooseWorkflow: () => chooseIn({ title: 'Choose the workflow to automate', buttonLabel: 'Choose', properties: ['openFile'], filters: [{ name: 'AEL workflows', extensions: ['ael'] }] }),
    chooseFolder: () => chooseIn({ title: 'Choose the folder to watch', buttonLabel: 'Watch', properties: ['openDirectory'] }),
    loginItem: startAtLogin,
  });
  const automationsIpc = automationsHandlers(automations, presence, log);
  // Settings → LinkedIn: posting to the person's own profile through the Posts API (./accounts/linkedin.ts, decision 0015).
  linkedin = new LinkedInManager({
    keys: secretStore(path.join(paths.settingsDir, 'linkedin-secrets.json')),
    fetch: (url, init) => fetch(url, init),
    openExternal: (url) => openExternal(url),
    forgetInEngine: async () => {
      await client.request('POST', '/v1/accounts/forget', { body: { linkedin: true } });
    },
    log,
    emit: (info) => broadcast(Events.linkedinChanged, info),
  });
  const linkedinIpc = linkedinHandlers(linkedin, presence, log);
  // Packs: import, grants, runs, tests and their tables (./packs/manager.ts, decision 0015).
  const packs = new PacksManager({
    client,
    log,
    emit: (info) => broadcast(Events.packsChanged, info),
    trusted: new TrustedKeys(path.join(paths.settingsDir, 'trusted-publishers.json')),
    builtInDir: builtInPacksDir({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(), env: process.env }),
    chooseImport: async () => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      // A pack is a .aelpack file or a folder; dialogs cannot offer both at once on Windows and Linux.
      const choice = win
        ? await dialog.showMessageBox(win, { type: 'question', message: 'Import a pack', detail: 'Is the pack a .aelpack file or a folder?', buttons: ['A .aelpack file', 'A folder', 'Cancel'], defaultId: 0, cancelId: 2 })
        : await dialog.showMessageBox({ type: 'question', message: 'Import a pack', detail: 'Is the pack a .aelpack file or a folder?', buttons: ['A .aelpack file', 'A folder', 'Cancel'], defaultId: 0, cancelId: 2 });
      if (choice.response === 2) return null;
      return chooseIn(
        choice.response === 0
          ? { title: 'Import a pack', buttonLabel: 'Import', properties: ['openFile'], filters: [{ name: 'AEL packs', extensions: ['aelpack', 'zip'] }] }
          : { title: 'Import a pack folder', buttonLabel: 'Import', properties: ['openDirectory'] },
      );
    },
    choosePath: (kind, title) => chooseIn({ title, buttonLabel: 'Choose', properties: kind === 'folder' ? ['openDirectory', 'createDirectory'] : ['openFile'] }),
    chooseSave: async (defaultName) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const options: Electron.SaveDialogOptions = { title: 'Export the table', defaultPath: path.join(app.getPath('documents'), defaultName), filters: [{ name: 'CSV', extensions: ['csv'] }] };
      const answer = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      return answer.canceled || !answer.filePath ? null : answer.filePath;
    },
  });
  const packsIpc = packsHandlers(packs, presence, log);
  // Modules: optional speech, voice, image, video and OCR modules (./modules/manager.ts, decision 0016).
  const modules = new ModulesManager({
    dataDir: paths.dataDir,
    catalogDir: modulesDir,
    platform: process.platform,
    target: targetOf(process.platform, process.arch),
    runtimes: runtimeCatalog.workspace,
    client,
    download: (request) => download(request, (url: string, init: Parameters<DownloadFetch>[1]) => fetch(url, init) as unknown as ReturnType<DownloadFetch>),
    extract: (archive, format, dest, options) => extract(archive, format, dest, options),
    freeBytes,
    emit: (info) => broadcast(Events.modulesChanged, info),
    log,
  });
  const modulesIpc = modulesHandlers(modules, presence, log, (url) => openExternalQuietly(url));
  // Updates of AEL itself, from GitHub Releases (./updates/manager.ts, decision 0017). Tests of an unpackaged
  // build may point the check at a loopback server (AEL_UPDATES_API); a packaged AEL ignores that variable.
  const updatesApi = !app.isPackaged ? loopbackUrl(process.env.AEL_UPDATES_API) : null;
  let updaterSession: Session | null = null;
  let updater: Promise<UpdaterLike> | null = null;
  const updates = new UpdatesManager({
    version: app.getVersion(),
    kind: detectInstall({
      platform: process.platform,
      packaged: app.isPackaged || updatesApi !== null,
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      env: process.env,
      exists: (file) => fs.existsSync(file),
      readFile: (file) => fs.readFileSync(file, 'utf8'),
    }),
    settingsFile: path.join(paths.settingsDir, 'updates.json'),
    fetch: (url, init) => fetch(url, init),
    ...(updatesApi ? { api: updatesApi } : {}),
    updater: () => {
      // electron-updater's own session reaches only this repository's release files (harden, below).
      updaterSession ??= session.fromPartition(UPDATER_PARTITION, { cache: false });
      updater ??= createUpdater(process.platform, { info: (m) => log.info('updates', m), warn: (m) => log.warn('updates', m) });
      return updater;
    },
    prepareInstall: async () => {
      if (!(await workspaceManager.confirmClose())) return false;
      if (background) background.quitting = true;
      quitting = true;
      await stopEverything();
      engineStopped = true;
      // electron-updater quits AEL once the installer is on its way; if it did not, quit anyway.
      setTimeout(() => app.quit(), 10_000).unref();
      return true;
    },
    emit: (info) => broadcast(Events.updatesChanged, info),
    log,
  });
  const updatesIpc = updatesHandlers(updates, presence, log, (url) => openExternalQuietly(url));
  // The Tasks screen; each profile keeps its own threads (./tasks.ts, decision 0022). The Assistant's history
  // (decision 0015) is moved into them once.
  const profileFile = (folder: string, name: string): string | null => {
    const profile = activeProfile;
    if (!profile) return null;
    return profile === DEFAULT_PROFILE ? path.join(paths.dataDir, folder, name) : path.join(paths.dataDir, 'profiles', profile, folder, name);
  };
  const pickerWindow = (): BrowserWindow | null => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
  const tasks = new TasksManager({
    client,
    log,
    emit: (info) => broadcast(Events.tasksChanged, info),
    file: () => profileFile('tasks', 'threads.json'),
    legacyFile: () => profileFile('assistant', 'history.json'),
    saveCardKey: async (card, grant) => {
      if (!integrations) throw new Error('the app is starting');
      await integrations.saveCardKey(card, grant);
    },
    pickFiles: async (options) => {
      const win = pickerWindow();
      const extensions = (options.extensions ?? []).map((e) => e.replace(/^\./, ''));
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options.multiple ? 'Choose files for the task' : 'Choose a file for the task',
        buttonLabel: 'Choose',
        properties: options.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        ...(extensions.length ? { filters: [{ name: 'Files the task asks for', extensions }] } : {}),
      };
      const answer = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
      return answer.canceled ? [] : answer.filePaths.slice(0, 100);
    },
    pickFolder: () => chooseIn({ title: 'Choose a folder for the task', buttonLabel: 'Choose', properties: ['openDirectory', 'createDirectory'] }),
    openExternal: (url) => openExternal(url),
  });
  const tools = new ToolsClient({ client, log, saved: (from, name) => tasks.markTool(from, name) });
  // AEL's browser (./browsing/manager.ts, decision 0024): a window per task, in AEL's own browser profile.
  const browserWindows: Omit<WindowDeps, 'changed' | 'closed'> = {
    createWindow: (options) => new BaseWindow(options),
    createView: (options) => new WebContentsView(options),
    session: () => session.fromPartition(BROWSING_PARTITION),
    barUrl: dev ? new URL('browser-bar.html', dev.url).href : `${APP_ORIGIN}/browser-bar.html`,
    preload: path.join(__dirname, '../preload/index.js'),
    icon: windowIcon,
    platform: process.platform,
    askPerson: async (win, kind, message, defaultPrompt) => {
      const confirm = kind !== 'alert';
      const answer = await dialog.showMessageBox(win, {
        type: confirm ? 'question' : 'info',
        title: 'The page asks',
        message: message.slice(0, 2000) || 'The page asks you to confirm.',
        buttons: confirm ? ['OK', 'Cancel'] : ['OK'],
        defaultId: 0,
        cancelId: confirm ? 1 : 0,
        noLink: true,
      });
      return { accept: answer.response === 0, ...(kind === 'prompt' ? { text: defaultPrompt } : {}) };
    },
    barCreated: (contents) => {
      const id = contents.id;
      contents.on('input-event', (_event, input) => presence.noteInput(id, input));
      contents.once('destroyed', () => presence.forget(id));
    },
  };
  // Chrome or Edge as installed here, when the person picks one in Settings → Browser: AEL's own profile of it, in
  // Electron's folder (Reset deletes it). An unpackaged build may also open the protocol on a port, for the tests.
  const debugPort = !app.isPackaged && /^\d{4,5}$/.test(process.env.AEL_BROWSER_DEBUG_PORT ?? '') ? Number(process.env.AEL_BROWSER_DEBUG_PORT) : null;
  const chrome = new ChromeBrowsers({
    find: () => findBrowsers(process.platform, process.env, app.getPath('home')),
    profileDir: (id) => path.join(paths.electronDir, 'browser-profiles', id),
    downloadsDir: path.join(paths.electronDir, 'browser-downloads'),
    bar: browserWindows,
    log,
    debugPort,
  });
  const browsing = new BrowsingManager({
    client,
    log,
    session: () => session.fromPartition(BROWSING_PARTITION),
    window: browserWindows,
    chrome,
    labelOf: (runId) => tasks.titleOfRun(runId),
    sendBar: (contents, state) => contents.send(Events.barChanged, state),
    broadcast: (info) => broadcast(Events.browsingChanged, info),
    settingsFile: path.join(paths.settingsDir, 'browsing.json'),
  });
  const browsingIpc = browsingHandlers(browsing, presence);
  // Settings → Backups (./data/backups.ts, docs/backups.md): a daily archive of the profile, Export and Restore.
  const backupWindow = (): BrowserWindow | null => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
  const backups = new BackupManager({
    dataDir: paths.dataDir,
    profile: () => activeProfile,
    engineCommand,
    spawn: (command, args, options) => spawn(command, args, options),
    env: () => childEnv(engineEnv()),
    store: () => manager?.engineLaunch() ?? {},
    engineReady: () => supervisor.status().state === 'ready',
    stopEngine: () => supervisor.stop(),
    startEngine: () => supervisor.start(),
    beforeRestore: async () => {
      await workspaceManager.close().catch((error: unknown) => log.warn('backups', `closing the Workspace: ${String(error)}`));
    },
    afterRestore: (profile) => {
      documentsByProfile.delete(profile);
      tasks.forget();
      // every screen reads the restored profile again
      backupWindow()?.webContents.reload();
    },
    log: {
      info: (area, message) => log.info(area, message),
      warn: (area, message) => log.warn(area, message),
      addSecret: (secret) => {
        log.addSecret(secret);
        engineLog.addSecret(secret);
      },
    },
    emit: (info) => broadcast(Events.backupsChanged, info),
  });
  const backupFilters = [{ name: 'AEL backups', extensions: ['aelbackup'] }];
  const backupsIpc = backupsHandlers(
    backups,
    presence,
    {
      saveAs: async (suggested) => {
        const win = backupWindow();
        const options: Electron.SaveDialogOptions = { title: 'Export a backup', defaultPath: path.join(app.getPath('documents'), suggested), filters: backupFilters };
        const answer = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        return answer.canceled || !answer.filePath ? null : answer.filePath;
      },
      open: async () => {
        const win = backupWindow();
        const options: Electron.OpenDialogOptions = { title: 'Restore a backup', properties: ['openFile'], filters: backupFilters };
        const answer = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return answer.canceled ? null : (answer.filePaths[0] ?? null);
      },
      showFolder: async (folder) => {
        const problem = await shell.openPath(folder);
        if (problem) throw new Error(problem);
      },
    },
    log,
  );
  const tasksIpc = tasksHandlers(tasks, presence);
  const toolsIpc = toolsHandlers(tools);
  // notify.send and PDF export (./desktop.ts, decision 0015).
  const printer = new PdfPrinter({ fromPartition: (partition) => session.fromPartition(partition), createView: (options) => new WebContentsView(options), createWindow: (options) => new BrowserWindow(options) });
  const desktop = new DesktopJobs({
    client,
    log,
    notify: (title, body, onClick) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({ title, body, silent: false });
      note.on('click', onClick);
      note.show();
    },
    showRun: (runId) => {
      if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      broadcast(Events.navigate, { to: 'run', runId });
    },
    printer,
  });
  const toldFile = path.join(paths.settingsDir, 'background.json');
  background = new Background({
    createTray: (onClick) => {
      const mac = process.platform === 'darwin';
      const image = nativeImage.createFromBuffer(Buffer.from(mac ? TEMPLATE_16 : COLOR_16, 'base64'));
      image.addRepresentation({ scaleFactor: 2, buffer: Buffer.from(mac ? TEMPLATE_32 : COLOR_32, 'base64') });
      if (mac) image.setTemplateImage(true);
      const tray = new Tray(image);
      if (!mac) tray.on('click', onClick);
      return {
        setToolTip: (text) => tray.setToolTip(text),
        setMenu: (items: MenuItemSpec[]) =>
          tray.setContextMenu(Menu.buildFromTemplate(items.map((item) => ({ ...item, ...(item.click ? { click: () => item.click?.() } : {}) })))),
        destroy: () => tray.destroy(),
      };
    },
    showWindow: () => {
      if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    },
    notify: (title, body, onClick) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({ title, body, silent: false });
      if (onClick) note.on('click', onClick);
      note.show();
    },
    info: () => automations.info(),
    pause: (paused) => {
      const grant = presence.nativeMenuClick();
      if (!grant) return Promise.reject(new Error('computer use is acting: try again in a moment'));
      return automations.pause(paused, grant);
    },
    quit: () => app.quit(),
    openRun: (runId) => broadcast(Events.navigate, { to: 'run', runId }),
    told: {
      get: () => fs.existsSync(toldFile),
      set: () => {
        try {
          fs.writeFileSync(toldFile, '{"told": true}\n', { mode: 0o600 });
        } catch {
          // told again next time
        }
      },
    },
    log,
    platform: process.platform,
  });
  // The Memory screen (./memory.ts): the engine's memory index and the watched folders.
  const memoryIpc = memoryHandlers(
    new MemoryManager({
      client,
      chooseFolder: async () => {
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options: Electron.OpenDialogOptions = { title: 'Keep a folder in memory', buttonLabel: 'Keep in memory', properties: ['openDirectory'] };
        const answer = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return answer.canceled ? null : (answer.filePaths[0] ?? null);
      },
      chooseExportFile: async (suggestedName) => {
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options: Electron.SaveDialogOptions = {
          title: 'Export memory',
          defaultPath: path.join(app.getPath('documents'), suggestedName),
          filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
        };
        const answer = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        return answer.canceled || !answer.filePath ? null : answer.filePath;
      },
      log,
    }),
    presence,
    log,
  );
  // The Documents screen (./docs.ts): AEL's documents, followed live in the editor.
  const docsIpc = docsHandlers(
    new DocsManager({
      client,
      chooseImportFile: async () => {
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options: Electron.OpenDialogOptions = {
          title: 'Import a document',
          buttonLabel: 'Import',
          properties: ['openFile'],
          filters: [
            { name: 'Documents', extensions: ['docx', 'pdf', 'md', 'markdown', 'txt', 'html', 'htm'] },
            { name: 'All files', extensions: ['*'] },
          ],
        };
        const answer = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return answer.canceled ? null : (answer.filePaths[0] ?? null);
      },
      chooseExportFile: async (suggestedName, format) => {
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const names = { docx: 'Word document', pdf: 'PDF', md: 'Markdown', html: 'Web page' } as const;
        const options: Electron.SaveDialogOptions = {
          title: 'Export document',
          defaultPath: path.join(app.getPath('documents'), suggestedName),
          filters: [{ name: names[format], extensions: [format] }],
        };
        const answer = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        return answer.canceled || !answer.filePath ? null : answer.filePath;
      },
      log,
    }),
    docWatches,
    presence,
    log,
  );
  const workspaceIpc = workspaceHandlers(
    workspaceManager,
    workspaceRuntimes,
    ({ sender }) => webContents.fromId(sender.id)?.getZoomFactor() ?? 1,
    (url) => openExternalQuietly(url),
  );

  // First-run setup (docs/desktop-app.md, "Setup"): the managed Ollama and PostgreSQL.
  const target = targetOf(process.platform, process.arch);
  const ollama = new OllamaService({
    spawn: (command, args, options) => spawn(command, args, options),
    fetch: ((url, init) => fetch(url, init)) as JsonFetch,
    log,
    serverLog: ollamaLog,
    platform: process.platform,
    env: process.env,
  });
  const postgres = new PostgresService({ run: commandRunner(), log, platform: process.platform, env: process.env });
  /** Restarts the engine and waits until it is ready, or fails if it does not come up. */
  const restartEngine = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let off = (): void => {};
      const timer = setTimeout(() => {
        off();
        reject(new Error('the engine did not start within 2 minutes'));
      }, 120_000);
      off = supervisor.onStatus((status: EngineStatus) => {
        if (status.state === 'ready') {
          off();
          clearTimeout(timer);
          resolve();
        } else if (status.state === 'restarting' || status.state === 'failed') {
          off();
          clearTimeout(timer);
          reject(new Error(status.lastError ?? 'the engine did not start'));
        }
      });
      void supervisor.restart();
    });
  manager = new SetupManager({
    paths,
    platform: process.platform,
    arch: process.arch,
    client,
    state: new SetupStateStore(path.join(paths.settingsDir, 'setup.json')),
    secrets: secretStore(path.join(paths.settingsDir, 'secrets.json')),
    ollama,
    postgres,
    download: (request) =>
      download(request, (url: string, init: Parameters<DownloadFetch>[1]) => fetch(url, init) as unknown as ReturnType<DownloadFetch>),
    extract: (archive, format, dest, signal) => extract(archive, format, dest, { signal }),
    freeBytes,
    freePort,
    pgvectorDir: () =>
      resolvePgvectorDir({
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        env: process.env,
        target,
        pgvectorVersion: runtimeCatalog.pgvector.version,
        postgresMajor: runtimeCatalog.postgres.major,
      }),
    restartEngine,
    profile: () => activeProfile,
    log,
    emit: (progress: Progress) => broadcast(Events.setupProgress, progress),
  });
  const setup = manager;

  // Sign-in (./auth/manager.ts; docs/desktop-app.md, "Accounts").
  let authConfig: AuthConfig | null = null;
  try {
    authConfig = resolveAuthConfig(bakedAuth, process.env, app.isPackaged);
  } catch (error) {
    log.error('auth', `sign-in is off: ${error instanceof Error ? error.message : String(error)}`);
  }
  log.info('auth', authConfig ? `sign-in with ${new URL(authConfig.url).host}${authConfig.site ? `, website ${authConfig.site}` : ''}` : 'this build has no sign-in; profile "default"');
  const authLog = (level: 'info' | 'warn' | 'error', message: string): void => log[level]('auth', message);
  // PostgreSQL first (the engine's run store may be in it); set once the window is up.
  let servicesReady: Promise<void> = Promise.resolve();
  let firstProfile = true;
  /** Closes the previous profile and opens the next: the engine restarts on it, and the window reloads. */
  const switchProfile = async (profile: string | null): Promise<void> => {
    const initial = firstProfile;
    firstProfile = false;
    activeProfile = profile;
    log.info('auth', profile === null ? 'no profile is open' : profile === DEFAULT_PROFILE ? 'profile "default" is open' : "the account's profile is open");
    watches.stopAll();
    docWatches.stopAll();
    await workspaceManager.profileChanged();
    await supervisor.stop();
    if (profile) {
      await servicesReady;
      if (activeProfile !== profile) return;
      await setup.prepareProfile(profile);
      supervisor.start();
    }
    // No screen may go on showing the previous profile's runs, documents or approvals.
    if (!initial) for (const win of appWindows()) win.webContents.reload();
  };
  // Created once the app is ready: safeStorage is not usable before.
  let auth: AuthManager | null = null;
  const makeAuth = (): AuthManager =>
    new AuthManager({
      config: authConfig,
      store: new AuthStore(secretStore(path.join(paths.settingsDir, 'auth.json'))),
      fetch: (input, init) => fetch(input, init),
      loopback: (onCallback) => new LoopbackServer({ onCallback, log: (level, message) => log[level]('auth', message) }),
      registrar: protocolRegistrar({
        platform: process.platform,
        packaged: app.isPackaged,
        app,
        execPath: process.execPath,
        // The app's folder (not process.argv[1], which can be a Chromium or Node flag).
        appPath: app.getAppPath(),
        env: process.env,
        home: app.getPath('home'),
        run: (command, args) =>
          new Promise<number>((resolve, reject) => {
            const child = spawn(command, args, { stdio: 'ignore' });
            child.once('error', reject);
            child.once('exit', (code) => resolve(code ?? 1));
          }),
        log: (level, message) => log[level]('auth', message),
      }),
      log: authLog,
      onChange: (view) => broadcast(Events.authChanged, view),
      onProfile: switchProfile,
    });

  // After Reset nothing may write into the data folder again, so IPC closes and so do the logs.
  let closing = false;
  const reset = async () => {
    closing = true;
    try {
      watches.stopAll();
      docWatches.stopAll();
      workspaceRuntimes.stopAll();
      modules.stopAll();
      await workspaceManager.profileChanged();
      await supervisor.stop();
      await auth?.forReset();
      // AEL no longer starts at login: the OS's login item, or the autostart entry on Linux.
      try {
        startAtLogin.set(false);
      } catch (error) {
        log.warn('setup', `reset: could not remove the login item: ${error instanceof Error ? error.message : String(error)}`);
      }
      const result = await setup.reset();
      for (const l of [log, engineLog, ollamaLog, workspaceLog]) l.mute();
      cleanupAfterExit(paths, process.pid, process.platform);
      setTimeout(() => app.quit(), 1_500);
      return result;
    } catch (error) {
      closing = false;
      log.error('setup', `reset failed: ${error instanceof Error ? error.message : String(error)}`);
      supervisor.start();
      throw error;
    }
  };
  const setupIpc = setupHandlers({ manager: setup, presence, log, chooseFolder: chooseModelsFolder, reset });

  /** A sign-in link from the OS (./auth/callback.ts): untrusted, so only the one path is accepted. */
  const handleLink = (url: string): void => {
    const callback = parseDeepLink(url);
    if (!callback) {
      log.warn('auth', 'ignored a link that is not a sign-in link');
      return;
    }
    if (!auth) {
      pendingLinks.push(url);
      return;
    }
    void auth.handleCallback(callback, 'deep-link').catch((error: unknown) => log.warn('auth', `the sign-in link failed: ${String(error)}`));
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  };

  const hardened = new WeakSet<Session>();
  const harden = (s: Session): void => {
    if (hardened.has(s)) return;
    hardened.add(s);
    hardenSession(
      s,
      appOrigins,
      log,
      (url) => workspaceView.allowsRequest(s, url) || previews.allowsRequest(s, url) || (s === updaterSession && updateRequestAllowed(url)),
      (contents) => browsing.allowsDownload(contents),
    );
  };
  app.on('session-created', harden);
  app.on('web-contents-created', (_event, contents) =>
    hardenWebContents(
      contents,
      appOrigins,
      log,
      (url, mainFrame) =>
        workspaceView.allowsNavigation(contents, url) ||
        previews.allowsNavigation(contents, url, mainFrame) ||
        pages.allowsNavigation(contents, url) ||
        browsing.allowsNavigation(contents, url, mainFrame),
    ),
  );
  // Electron offers a site that asks for a client certificate the first one in the store; a rendered page gets none.
  app.on('select-client-certificate', (event, contents, _url, _certificates, callback) => {
    if (!pages.renders(contents) && !browsing.owns(contents)) return;
    event.preventDefault();
    callback();
  });
  app.on('second-instance', (_event, argv) => {
    log.info('app', 'another instance was started; focusing this one');
    const link = findDeepLink(argv);
    if (link) handleLink(link);
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('render-process-gone', (_event, contents, details) =>
    pages.owns(contents)
      ? log.info('browser', `a page's renderer stopped: ${details.reason}`)
      : log.error('app', `renderer process gone: ${details.reason} (exit code ${details.exitCode})`),
  );
  app.on('child-process-gone', (_event, details) => log.warn('app', `${details.type} process gone: ${details.reason}`));

  await app.whenReady();
  pages.start();
  browsing.start();
  accounts.start();
  desktop.start();
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  computer.startCleanup();
  auth = makeAuth();
  const signIn = auth;
  const authIpc = authHandlers({
    auth: signIn,
    presence,
    log: (level, message) => log[level]('auth', message),
    openExternal: (url) => openExternal(url),
  });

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
    notices: fs.existsSync(noticesFile),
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
      // The full third-party notices of this build (scripts/notices.mjs), in the system's text viewer.
      [Invoke.openNotices]: async () => {
        if (!fs.existsSync(noticesFile)) return;
        const problem = await shell.openPath(noticesFile);
        if (problem) log.warn('app', `could not open the third-party notices: ${problem}`);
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
      [Invoke.capabilitiesSearch]: engine.capabilitiesSearch,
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
      [Invoke.setupView]: setupIpc.setupView,
      [Invoke.setupProposal]: setupIpc.setupProposal,
      [Invoke.setupPlan]: setupIpc.setupPlan,
      [Invoke.setupChooseModelsDir]: setupIpc.setupChooseModelsDir,
      [Invoke.setupInstall]: setupIpc.setupInstall,
      [Invoke.setupPause]: setupIpc.setupPause,
      [Invoke.setupResume]: setupIpc.setupResume,
      [Invoke.setupCancel]: setupIpc.setupCancel,
      [Invoke.setupSkip]: setupIpc.setupSkip,
      [Invoke.setupApplyPolicy]: setupIpc.setupApplyPolicy,
      [Invoke.setupReset]: setupIpc.setupReset,
      [Invoke.authView]: authIpc.authView,
      [Invoke.authSendLink]: authIpc.authSendLink,
      [Invoke.authVerifyCode]: authIpc.authVerifyCode,
      [Invoke.authCancel]: authIpc.authCancel,
      [Invoke.authCheck]: authIpc.authCheck,
      [Invoke.authSignOut]: authIpc.authSignOut,
      [Invoke.authDeleteAccount]: authIpc.authDeleteAccount,
      [Invoke.authOpenSite]: authIpc.authOpenSite,
      [Invoke.appSetTheme]: (_context, theme) => {
        // Every page follows it, the Workspace editor's too (its themes follow prefers-color-scheme).
        nativeTheme.themeSource = theme;
      },
      [Invoke.workspaceInfo]: workspaceIpc.workspaceInfo,
      [Invoke.workspaceOpenFolder]: workspaceIpc.workspaceOpenFolder,
      [Invoke.workspaceOpenRecent]: workspaceIpc.workspaceOpenRecent,
      [Invoke.workspaceForgetRecent]: workspaceIpc.workspaceForgetRecent,
      [Invoke.workspaceClose]: workspaceIpc.workspaceClose,
      [Invoke.workspaceRestart]: workspaceIpc.workspaceRestart,
      [Invoke.workspacePlace]: workspaceIpc.workspacePlace,
      [Invoke.workspaceSelect]: workspaceIpc.workspaceSelect,
      [Invoke.workspacePreviewOpen]: workspaceIpc.workspacePreviewOpen,
      [Invoke.workspacePreviewNavigate]: workspaceIpc.workspacePreviewNavigate,
      [Invoke.workspacePreviewAction]: workspaceIpc.workspacePreviewAction,
      [Invoke.workspacePreviewClose]: workspaceIpc.workspacePreviewClose,
      [Invoke.workspaceServers]: workspaceIpc.workspaceServers,
      [Invoke.workspaceStopServer]: workspaceIpc.workspaceStopServer,
      [Invoke.workspaceShowServerOutput]: workspaceIpc.workspaceShowServerOutput,
      [Invoke.workspaceRuntimes]: workspaceIpc.workspaceRuntimes,
      [Invoke.workspaceInstallRuntime]: workspaceIpc.workspaceInstallRuntime,
      [Invoke.workspaceCancelRuntime]: workspaceIpc.workspaceCancelRuntime,
      [Invoke.workspaceRemoveRuntime]: workspaceIpc.workspaceRemoveRuntime,
      [Invoke.workspaceGetGit]: workspaceIpc.workspaceGetGit,
      [Invoke.workspaceAgent]: agentIpc.workspaceAgent,
      [Invoke.workspaceAgentSend]: agentIpc.workspaceAgentSend,
      [Invoke.workspaceAgentStop]: agentIpc.workspaceAgentStop,
      [Invoke.workspaceAgentClear]: agentIpc.workspaceAgentClear,
      [Invoke.workspaceAgentAllowFolder]: agentIpc.workspaceAgentAllowFolder,
      [Invoke.workspaceAgentAllowCommand]: agentIpc.workspaceAgentAllowCommand,
      [Invoke.cloudInfo]: cloudIpc.cloudInfo,
      [Invoke.cloudSetKey]: cloudIpc.cloudSetKey,
      [Invoke.cloudRemoveKey]: cloudIpc.cloudRemoveKey,
      [Invoke.cloudUseRole]: cloudIpc.cloudUseRole,
      [Invoke.searchInfo]: searchIpc.searchInfo,
      [Invoke.searchSetKey]: searchIpc.searchSetKey,
      [Invoke.searchRemoveKey]: searchIpc.searchRemoveKey,
      [Invoke.searchUse]: searchIpc.searchUse,
      [Invoke.memoryView]: memoryIpc.memoryView,
      [Invoke.memoryItems]: memoryIpc.memoryItems,
      [Invoke.memorySearch]: memoryIpc.memorySearch,
      [Invoke.memoryEdit]: memoryIpc.memoryEdit,
      [Invoke.memoryDelete]: memoryIpc.memoryDelete,
      [Invoke.memoryDrop]: memoryIpc.memoryDrop,
      [Invoke.memoryExport]: memoryIpc.memoryExport,
      [Invoke.memoryAddWatch]: memoryIpc.memoryAddWatch,
      [Invoke.memoryRemoveWatch]: memoryIpc.memoryRemoveWatch,
      [Invoke.docsList]: docsIpc.docsList,
      [Invoke.docsCreate]: docsIpc.docsCreate,
      [Invoke.docsRename]: docsIpc.docsRename,
      [Invoke.docsDelete]: docsIpc.docsDelete,
      [Invoke.docsImport]: docsIpc.docsImport,
      [Invoke.docsExport]: docsIpc.docsExport,
      [Invoke.docsHistory]: docsIpc.docsHistory,
      [Invoke.docsUndo]: docsIpc.docsUndo,
      [Invoke.docsUpdate]: docsIpc.docsUpdate,
      [Invoke.docsWatch]: docsIpc.docsWatch,
      [Invoke.docsUnwatch]: docsIpc.docsUnwatch,
      [Invoke.computerInfo]: computerIpc.computerInfo,
      [Invoke.computerStop]: computerIpc.computerStop,
      [Invoke.computerShot]: computerIpc.computerShot,
      [Invoke.computerSetRetention]: computerIpc.computerSetRetention,
      [Invoke.computerSetStopKey]: computerIpc.computerSetStopKey,
      [Invoke.computerOpenPermission]: computerIpc.computerOpenPermission,
      [Invoke.computerAddModel]: computerIpc.computerAddModel,
      [Invoke.browsingInfo]: browsingIpc.browsingInfo,
      [Invoke.browsingSetChoice]: browsingIpc.browsingSetChoice,
      [Invoke.browsingClearSite]: browsingIpc.browsingClearSite,
      [Invoke.browsingClearAll]: browsingIpc.browsingClearAll,
      [Invoke.browsingClearProfile]: browsingIpc.browsingClearProfile,
      [Invoke.browsingShow]: browsingIpc.browsingShow,
      [Invoke.barState]: browsingIpc.barState,
      [Invoke.barTakeOver]: browsingIpc.barTakeOver,
      [Invoke.barHandBack]: browsingIpc.barHandBack,
      [Invoke.barStop]: browsingIpc.barStop,
      [Invoke.barAction]: browsingIpc.barAction,
      [Invoke.accountsInfo]: accountsIpc.accountsInfo,
      [Invoke.accountsSave]: accountsIpc.accountsSave,
      [Invoke.accountsRemove]: accountsIpc.accountsRemove,
      [Invoke.accountsSignIn]: accountsIpc.accountsSignIn,
      [Invoke.accountsCancelSignIn]: accountsIpc.accountsCancelSignIn,
      [Invoke.accountsSignOut]: accountsIpc.accountsSignOut,
      [Invoke.accountsChooseFolder]: accountsIpc.accountsChooseFolder,
      [Invoke.mailSettings]: accountsIpc.mailSettings,
      [Invoke.mailUnsuppress]: accountsIpc.mailUnsuppress,
      [Invoke.integrationsInfo]: integrationsIpc.integrationsInfo,
      [Invoke.apiKeySave]: integrationsIpc.apiKeySave,
      [Invoke.apiKeyRemove]: integrationsIpc.apiKeyRemove,
      [Invoke.mcpSave]: integrationsIpc.mcpSave,
      [Invoke.mcpRemove]: integrationsIpc.mcpRemove,
      [Invoke.mcpEffects]: integrationsIpc.mcpEffects,
      [Invoke.mcpCheck]: integrationsIpc.mcpCheck,
      [Invoke.mcpSync]: integrationsIpc.mcpSync,
      [Invoke.mcpAddFromCatalog]: integrationsIpc.mcpAddFromCatalog,
      [Invoke.mcpChooseFolder]: integrationsIpc.mcpChooseFolder,
      [Invoke.mcpSignIn]: integrationsIpc.mcpSignIn,
      [Invoke.mcpCancelSignIn]: integrationsIpc.mcpCancelSignIn,
      [Invoke.mcpSignOut]: integrationsIpc.mcpSignOut,
      [Invoke.connectorsInfo]: connectorsIpc.connectorsInfo,
      [Invoke.connectorSave]: connectorsIpc.connectorSave,
      [Invoke.connectorRemove]: connectorsIpc.connectorRemove,
      [Invoke.connectorTest]: connectorsIpc.connectorTest,
      [Invoke.connectorSignIn]: connectorsIpc.connectorSignIn,
      [Invoke.connectorCancelSignIn]: connectorsIpc.connectorCancelSignIn,
      [Invoke.connectorOpen]: connectorsIpc.connectorOpen,
      [Invoke.automationsInfo]: automationsIpc.automationsInfo,
      [Invoke.automationsInspect]: automationsIpc.automationsInspect,
      [Invoke.automationsChooseWorkflow]: automationsIpc.automationsChooseWorkflow,
      [Invoke.automationsChooseFolder]: automationsIpc.automationsChooseFolder,
      [Invoke.automationsSave]: automationsIpc.automationsSave,
      [Invoke.automationsRemove]: automationsIpc.automationsRemove,
      [Invoke.automationsUpdate]: automationsIpc.automationsUpdate,
      [Invoke.automationsRunNow]: automationsIpc.automationsRunNow,
      [Invoke.automationsPause]: automationsIpc.automationsPause,
      [Invoke.automationsOpenAtLogin]: automationsIpc.automationsOpenAtLogin,
      [Invoke.appCopy]: (_context, text) => clipboard.writeText(text),
      [Invoke.packsInfo]: packsIpc.packsInfo,
      [Invoke.packsImport]: packsIpc.packsImport,
      [Invoke.packsInspectBuiltIn]: packsIpc.packsInspectBuiltIn,
      [Invoke.packsInspectInstalled]: packsIpc.packsInspectInstalled,
      [Invoke.packsChoose]: packsIpc.packsChoose,
      [Invoke.packsInstall]: packsIpc.packsInstall,
      [Invoke.packsRemove]: packsIpc.packsRemove,
      [Invoke.packsTrustKey]: packsIpc.packsTrustKey,
      [Invoke.packsUntrustKey]: packsIpc.packsUntrustKey,
      [Invoke.packsRun]: packsIpc.packsRun,
      [Invoke.packsTest]: packsIpc.packsTest,
      [Invoke.tablesList]: packsIpc.tablesList,
      [Invoke.tablesPage]: packsIpc.tablesPage,
      [Invoke.tablesSaveRow]: packsIpc.tablesSaveRow,
      [Invoke.tablesDeleteRow]: packsIpc.tablesDeleteRow,
      [Invoke.tablesDrop]: packsIpc.tablesDrop,
      [Invoke.tablesExport]: packsIpc.tablesExport,
      [Invoke.tasksInfo]: tasksIpc.tasksInfo,
      [Invoke.tasksCreate]: tasksIpc.tasksCreate,
      [Invoke.tasksRequest]: tasksIpc.tasksRequest,
      [Invoke.tasksEdit]: tasksIpc.tasksEdit,
      [Invoke.tasksRedraft]: tasksIpc.tasksRedraft,
      [Invoke.tasksStopDraft]: tasksIpc.tasksStopDraft,
      [Invoke.tasksSetCloud]: tasksIpc.tasksSetCloud,
      [Invoke.tasksClarify]: tasksIpc.tasksClarify,
      [Invoke.tasksStart]: tasksIpc.tasksStart,
      [Invoke.tasksMessage]: tasksIpc.tasksMessage,
      [Invoke.tasksAsk]: tasksIpc.tasksAsk,
      [Invoke.tasksAnswer]: tasksIpc.tasksAnswer,
      [Invoke.tasksCredential]: tasksIpc.tasksCredential,
      [Invoke.tasksPause]: tasksIpc.tasksPause,
      [Invoke.tasksContinue]: tasksIpc.tasksContinue,
      [Invoke.tasksStop]: tasksIpc.tasksStop,
      [Invoke.tasksProcesses]: tasksIpc.tasksProcesses,
      [Invoke.tasksProcessOutput]: tasksIpc.tasksProcessOutput,
      [Invoke.tasksProcessStop]: tasksIpc.tasksProcessStop,
      [Invoke.tasksOpenLocal]: tasksIpc.tasksOpenLocal,
      [Invoke.tasksPickFiles]: tasksIpc.tasksPickFiles,
      [Invoke.tasksPickFolder]: tasksIpc.tasksPickFolder,
      [Invoke.tasksOffer]: tasksIpc.tasksOffer,
      [Invoke.tasksRemove]: tasksIpc.tasksRemove,
      [Invoke.tasksClear]: tasksIpc.tasksClear,
      [Invoke.toolsPlan]: toolsIpc.toolsPlan,
      [Invoke.toolsSave]: toolsIpc.toolsSave,
      [Invoke.toolsVersions]: toolsIpc.toolsVersions,
      [Invoke.toolsVersion]: toolsIpc.toolsVersion,
      [Invoke.toolsRestore]: toolsIpc.toolsRestore,
      [Invoke.linkedinInfo]: linkedinIpc.linkedinInfo,
      [Invoke.linkedinSetClient]: linkedinIpc.linkedinSetClient,
      [Invoke.linkedinSignIn]: linkedinIpc.linkedinSignIn,
      [Invoke.linkedinCancelSignIn]: linkedinIpc.linkedinCancelSignIn,
      [Invoke.linkedinSignOut]: linkedinIpc.linkedinSignOut,
      [Invoke.modulesInfo]: modulesIpc.modulesInfo,
      [Invoke.modulesInstall]: modulesIpc.modulesInstall,
      [Invoke.modulesRemove]: modulesIpc.modulesRemove,
      [Invoke.modulesCancel]: modulesIpc.modulesCancel,
      [Invoke.modulesStop]: modulesIpc.modulesStop,
      [Invoke.modulesOpenLicence]: modulesIpc.modulesOpenLicence,
      [Invoke.updatesInfo]: updatesIpc.updatesInfo,
      [Invoke.updatesCheck]: updatesIpc.updatesCheck,
      [Invoke.updatesSetAutomatic]: updatesIpc.updatesSetAutomatic,
      [Invoke.updatesDownload]: updatesIpc.updatesDownload,
      [Invoke.updatesInstall]: updatesIpc.updatesInstall,
      [Invoke.updatesOpenRelease]: updatesIpc.updatesOpenRelease,
      [Invoke.backupsInfo]: backupsIpc.backupsInfo,
      [Invoke.backupsNow]: backupsIpc.backupsNow,
      [Invoke.backupsExport]: backupsIpc.backupsExport,
      [Invoke.backupsInspect]: backupsIpc.backupsInspect,
      [Invoke.backupsChoose]: backupsIpc.backupsChoose,
      [Invoke.backupsRestore]: backupsIpc.backupsRestore,
      [Invoke.backupsOpenFolder]: backupsIpc.backupsOpenFolder,
    },
    trustedSender(appOrigins),
    log,
    () => !closing,
  );
  supervisor.onStatus((status) => {
    broadcast(Events.engineStatus, status);
    // The editor's AEL commands use the engine's URL and editor token, both new at every start.
    if (status.state === 'ready' || status.state === 'stopped' || status.state === 'restarting' || status.state === 'failed') workspaceManager.engineChanged();
    // Computer use follows each engine's jobs; an engine that stops takes its runs' sessions with it.
    if (status.state === 'ready') void computer.engineReady().catch((error: unknown) => log.warn('computer', String(error)));
    else if (status.state === 'stopped' || status.state === 'restarting' || status.state === 'failed') computer.engineStopped();
  });

  const createWindow = (): BrowserWindow => {
    const win = new BrowserWindow({
      title: 'AEL',
      width: 1200,
      height: 780,
      minWidth: 720,
      minHeight: 480,
      show: false,
      // Linux takes the window's icon from here; macOS and Windows from the app bundle.
      ...(windowIcon ? { icon: windowIcon } : {}),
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
    // Started at login for the automations: no window until the person opens one (./background.ts), or
    // until it turns out that no automation is on (below). The engine may still be starting here.
    win.once('ready-to-show', () => {
      if (startedInBackground && !shownOnce) return;
      shownOnce = true;
      win.show();
    });
    // Unsaved work in the Workspace editor: ask before the window (and the editor) closes.
    let editorConfirmed = false;
    win.on('close', (event) => {
      // While automations are on, closing hides the window: they keep running (./background.ts).
      if (background?.hideOnClose()) {
        event.preventDefault();
        win.hide();
        return;
      }
      if (editorConfirmed || !workspaceView.isOpen) return;
      event.preventDefault();
      void workspaceManager.confirmClose().then((ok) => {
        if (!ok || win.isDestroyed()) return;
        editorConfirmed = true;
        win.close();
      });
    });
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null;
    });
    void win.loadURL(dev?.url ?? APP_ENTRY_URL);
    return win;
  };

  let shownOnce = false;
  mainWindow = createWindow();
  background.start();
  updates.start();
  backups.start();
  if (startedInBackground) {
    // Started at login: if no automation is on after all, show the window rather than nothing.
    setTimeout(() => {
      if (!background?.active && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        shownOnce = true;
        mainWindow.show();
      }
    }, 60_000).unref();
  }
  // PostgreSQL first: the engine's run store may be in it. Ollama starts alongside. The engine
  // starts once a profile is open (switchProfile).
  servicesReady = setup.startServices().catch((error: unknown) => log.error('setup', `could not start the services: ${String(error)}`));
  void signIn.start().catch((error: unknown) => log.error('auth', `sign-in did not start: ${String(error)}`));
  onLink = handleLink;
  for (const link of pendingLinks.splice(0)) handleLink(link);

  app.on('activate', () => {
    if (appWindows().length === 0) mainWindow = createWindow();
    // A click on the Dock icon brings back a window that automations kept hidden (./background.ts).
    else if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      shownOnce = true;
      mainWindow.show();
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Quit only once the engine has stopped (it gets a few seconds to cancel runs cleanly).
  let quitting = false;
  let engineStopped = false;
  app.on('before-quit', (event) => {
    if (background) background.quitting = true;
    if (engineStopped) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void workspaceManager.confirmClose().then((ok) => {
      if (!ok) {
        quitting = false;
        log.info('app', 'quit cancelled: the editor has unsaved changes');
        return;
      }
      stopAll();
    });
  });
  const stopAll = (): void => {
    void stopEverything().finally(() => {
      engineStopped = true;
      log.info('app', 'quit');
      app.quit();
    });
  };
  const stopEverything = (): Promise<void> => {
    log.info('app', 'quitting; stopping the editor and the engine, then Ollama and PostgreSQL');
    updates.stop();
    backups.stop();
    watches.stopAll();
    docWatches.stopAll();
    pages.stop();
    browsing.stop();
    desktop.stop();
    tasks.stopAll();
    linkedin?.cancelSignIn();
    accounts?.stop();
    integrations?.stop();
    connectors?.stop();
    background?.stop();
    computer.dispose();
    workspaceRuntimes.stopAll();
    modules.stopAll();
    auth?.stop();
    return workspaceManager
      .profileChanged()
      .then(() => supervisor.stop())
      .then(() => setup.stopServices())
      .catch((error: unknown) => log.warn('app', `while stopping: ${String(error)}`));
  };
}
