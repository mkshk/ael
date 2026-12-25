// Where the app's module manifests are (docs/modules.md): resources/modules in an installed app
// (scripts/package.mjs copies the checkout's modules/ there), the checkout's modules/ in development, or
// AEL_MODULES_DIR when the tests set it. The engine is told the same folder (AEL_MODULES_DIR), so the
// plans it makes name files the app checks against this folder. Null when there is no such folder.
import fs from 'node:fs';
import path from 'node:path';

export interface ModulesDirOptions {
  packaged: boolean;
  resourcesPath: string;
  /** app.getAppPath(): the folder holding the app's package.json. */
  appPath: string;
  env: Record<string, string | undefined>;
  exists?: (dir: string) => boolean;
}

export function modulesCatalogDir(options: ModulesDirOptions): string | null {
  const exists = options.exists ?? ((dir: string) => fs.existsSync(dir));
  const override = options.env.AEL_MODULES_DIR?.trim();
  const dir =
    !options.packaged && override && path.isAbsolute(override)
      ? override
      : options.packaged
        ? path.join(options.resourcesPath, 'modules')
        : path.resolve(options.appPath, '..', 'modules');
  return exists(dir) ? dir : null;
}
