// Where the app's built-in packs are (docs/decisions/0015, item 8): resources/packs in an installed app
// (scripts/package.mjs copies the checkout's packs/ there), the checkout's packs/ in development, or
// AEL_PACKS_DIR when the tests set it. Null when there is no such folder.
import fs from 'node:fs';
import path from 'node:path';

export interface PacksDirOptions {
  packaged: boolean;
  resourcesPath: string;
  /** app.getAppPath(): the folder holding the app's package.json. */
  appPath: string;
  env: Record<string, string | undefined>;
  exists?: (dir: string) => boolean;
}

export function builtInPacksDir(options: PacksDirOptions): string | null {
  const exists = options.exists ?? ((dir: string) => fs.existsSync(dir));
  const override = options.env.AEL_PACKS_DIR?.trim();
  const dir = !options.packaged && override && path.isAbsolute(override) ? override : options.packaged ? path.join(options.resourcesPath, 'packs') : path.resolve(options.appPath, '..', 'packs');
  return exists(dir) ? dir : null;
}
