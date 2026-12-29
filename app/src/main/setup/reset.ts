// Reset: remove what AEL put on this computer (plan, M3: "Reset leaves nothing behind").
//
// Only AEL's own things go:
// - folders setup created, which carry the .ael-owned marker (bin/, pg/, ollama/, downloads/,
//   runtimes/ (the Workspace's), modules/ (the optional modules: speech, voice, images and video, OCR),
//   and models/ unless it existed before AEL used it);
// - folders only AEL makes: profiles/ (the engine's runs, policy and tools), editor/, assistant/ and tasks/
//   (the editor's documents, the Assistant's old history and the task threads without sign-in), computer/ (computer use's
//   screenshots), mcp/ (the MCP servers' state);
// - AEL's own files in the settings folder (SETTINGS_FILES: the setup state, the keys, passwords and
//   sign-ins, and the small settings), and its log files;
// - the cache folder, and electron-updater's downloads.
// Anything else in the data folder stays, and the result lists it. This matters in development,
// where AEL_DATA_DIR is the checkout's .data/ with the dev Ollama's models and backups.
//
// The services must be stopped first. Electron's own profile is in use while the app runs, so
// `cleanupAfterExit` hands it to a small detached process that deletes it once the app is gone.
import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ResetResult } from '../../shared/setup';
import { isOwned } from './fs-util';

export interface ResetTargets {
  dataDir: string;
  settingsDir: string;
  cacheDir: string;
  logsDir: string;
  electronDir: string;
  modelsDir: string;
  updatesCacheDir: string;
}

const OWNED_FOLDERS = ['bin', 'pg', 'ollama', 'downloads', 'runtimes', 'modules'];
const AEL_FOLDERS = ['profiles', 'editor', 'assistant', 'tasks', 'computer', 'mcp'];
// Every file AEL writes in the settings folder (src/main/index.ts). A test checks the list against it.
export const SETTINGS_FILES = [
  'setup.json',
  'secrets.json',
  'auth.json',
  'cloud-keys.json',
  'search-keys.json',
  'account-secrets.json',
  'integration-secrets.json',
  'connector-secrets.json',
  'linkedin-secrets.json',
  'trusted-publishers.json',
  'updates.json',
  'computer.json',
  'background.json',
  'browsing.json',
];
const LOG_FILE = /^(app|engine|ollama|postgres|workspace|computer)\.log(\.\d+)?$/;

function remove(target: string, removed: string[]): void {
  if (!fs.existsSync(target)) return;
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  removed.push(target);
}

function removeIfEmpty(dir: string, removed: string[]): void {
  try {
    if (fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      removed.push(dir);
    }
  } catch {
    // missing or not empty
  }
}

export function resetFiles(t: ResetTargets): ResetResult {
  const removed: string[] = [];
  for (const name of OWNED_FOLDERS) {
    const dir = path.join(t.dataDir, name);
    if (isOwned(dir)) remove(dir, removed);
  }
  if (isOwned(t.modelsDir)) remove(t.modelsDir, removed);
  for (const name of AEL_FOLDERS) remove(path.join(t.dataDir, name), removed);
  for (const name of SETTINGS_FILES) remove(path.join(t.settingsDir, name), removed);
  if (fs.existsSync(t.logsDir)) {
    for (const name of fs.readdirSync(t.logsDir)) if (LOG_FILE.test(name)) remove(path.join(t.logsDir, name), removed);
    removeIfEmpty(t.logsDir, removed);
  }
  remove(t.cacheDir, removed);
  remove(t.updatesCacheDir, removed);
  // Settings and data may be one folder (macOS, AEL_DATA_DIR); the Electron profile is still in use.
  const kept: string[] = [];
  for (const root of new Set([t.dataDir, t.settingsDir])) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      const full = path.join(root, name);
      if (full === t.electronDir || full === t.settingsDir || full === t.dataDir) continue;
      kept.push(full);
    }
  }
  if (fs.existsSync(t.modelsDir) && !kept.includes(t.modelsDir) && !t.modelsDir.startsWith(t.dataDir + path.sep)) kept.push(t.modelsDir);
  return { removed, kept };
}

/**
 * Deletes Electron's profile once this process has exited, then the settings and data folders
 * if nothing else is left in them. Another process does it, since the app cannot delete the
 * profile it is still using.
 *
 * On Windows that process is PowerShell, started by `cmd /c start /b`. A detached child of the
 * app (DETACHED_PROCESS) is not used: PowerShell started that way exits without running its
 * command. A normal child would be ended with the app, because libuv puts it in a job that is
 * killed when the app exits. The job does not reach the children's own children, so the
 * PowerShell that `start` launches outlives the app.
 */
export function cleanupAfterExit(
  t: Pick<ResetTargets, 'electronDir' | 'settingsDir' | 'dataDir'>,
  pid: number,
  platform: NodeJS.Platform,
  run: (command: string, args: string[], options: SpawnOptions) => { unref(): void } = spawn,
): void {
  if (platform === 'win32') {
    const quote = (p: string): string => `'${p.replace(/'/g, "''")}'`;
    // Chromium's helper processes (GPU, crashpad) can keep files in the profile open for a few
    // seconds after the app exits, and Windows refuses to delete open files: retry for a minute.
    // .NET's Directory.Delete removes a junction or symbolic link and does not go through it;
    // Windows PowerShell 5.1's Remove-Item -Recurse follows junctions (PowerShell issue 621).
    const script = [
      `try { Wait-Process -Id ${pid} -Timeout 120 -ErrorAction SilentlyContinue } catch {}`,
      `for ($i = 0; $i -lt 120; $i++) { try { if (Test-Path -LiteralPath ${quote(t.electronDir)}) { [System.IO.Directory]::Delete(${quote(t.electronDir)}, $true) }; break } catch { Start-Sleep -Milliseconds 500 } }`,
      `foreach ($d in @(${quote(t.settingsDir)}, ${quote(t.dataDir)})) { if ((Test-Path -LiteralPath $d) -and -not (Get-ChildItem -LiteralPath $d -Force)) { Remove-Item -LiteralPath $d -Force } }`,
    ].join('; ');
    // Base64 of UTF-16LE: no quoting for cmd or PowerShell to get wrong.
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const args = ['/d', '/c', 'start', '""', '/b', 'powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
    run('cmd.exe', args, { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
    return;
  }
  const options: SpawnOptions = { detached: true, stdio: 'ignore', windowsHide: true };
  const script =
    'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; sleep 0.5; rm -rf -- "$2"; rmdir -- "$3" 2>/dev/null; rmdir -- "$4" 2>/dev/null; exit 0';
  run('/bin/sh', ['-c', script, 'ael-reset', String(pid), t.electronDir, t.settingsDir, t.dataDir], options).unref();
}
