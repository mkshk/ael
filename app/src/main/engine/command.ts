// Which program the app runs as the engine.
//
// - Packaged app: the engine bundle in resources/engine (docs/engine-bundle.md). Its
//   BUNDLE.json names the entry command, e.g. ["python/bin/python3", "-I", "-B", "-m", "ael"].
// - Development: AEL_ENGINE_COMMAND (a JSON array) if set, else the checkout's .venv.
//   The override is ignored in a packaged app, so a packaged app only ever runs its own engine.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface EngineCommand {
  command: string;
  args: string[];
  source: 'bundle' | 'override' | 'dev-venv';
}

/** A problem the person (or developer) has to fix; the supervisor does not retry it. */
export class EngineSetupError extends Error {
  override name = 'EngineSetupError';
}

const BundleManifest = z.object({
  name: z.string(),
  version: z.string(),
  target: z.string(),
  entry: z.array(z.string().min(1)).min(1),
});

const Override = z.array(z.string().min(1)).min(1);

export interface ResolveOptions {
  packaged: boolean;
  /** process.resourcesPath */
  resourcesPath: string;
  /** app.getAppPath(): the folder holding the app's package.json */
  appPath: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  exists?: (file: string) => boolean;
  readFile?: (file: string) => string;
}

export function resolveEngineCommand(options: ResolveOptions): EngineCommand {
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const readFile = options.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const p = options.platform === 'win32' ? path.win32 : path.posix;

  if (options.packaged) {
    const engineDir = p.join(options.resourcesPath, 'engine');
    const manifestPath = p.join(engineDir, 'BUNDLE.json');
    if (!exists(manifestPath)) {
      throw new EngineSetupError('This installation has no engine (resources/engine is missing). Reinstall AEL.');
    }
    let manifest: z.infer<typeof BundleManifest>;
    try {
      manifest = BundleManifest.parse(JSON.parse(readFile(manifestPath)));
    } catch {
      throw new EngineSetupError('The engine in this installation is damaged (BUNDLE.json is invalid). Reinstall AEL.');
    }
    const [entry, ...args] = manifest.entry as [string, ...string[]];
    const command = p.resolve(engineDir, entry);
    const relative = p.relative(engineDir, command);
    if (p.isAbsolute(entry) || relative.startsWith('..') || p.isAbsolute(relative)) {
      throw new EngineSetupError('The engine in this installation is damaged (its entry leaves resources/engine). Reinstall AEL.');
    }
    return { command, args, source: 'bundle' };
  }

  const override = options.env.AEL_ENGINE_COMMAND?.trim();
  if (override) {
    let parsed: string[];
    try {
      parsed = Override.parse(JSON.parse(override));
    } catch {
      throw new EngineSetupError('AEL_ENGINE_COMMAND must be a JSON array of strings, e.g. ["python", "-m", "ael"].');
    }
    const [command, ...args] = parsed as [string, ...string[]];
    return { command, args, source: 'override' };
  }

  const repo = p.resolve(options.appPath, '..');
  const python =
    options.platform === 'win32'
      ? p.join(repo, '.venv', 'Scripts', 'python.exe')
      : p.join(repo, '.venv', 'bin', 'python');
  if (!exists(python)) {
    throw new EngineSetupError(
      `No engine found for development: ${python} is missing. Run scripts/bootstrap-dev.sh, or set AEL_ENGINE_COMMAND.`,
    );
  }
  return { command: python, args: ['-m', 'ael'], source: 'dev-venv' };
}
