// How this copy of AEL updates (docs/decisions/0017): it depends on how it was installed.
//
// - Windows: the setup program puts "Uninstall AEL.exe" next to AEL.exe, and electron-updater can run a
//   newer setup program in its place. The portable zip has no uninstaller: it points to the release page.
// - macOS: the update replaces the app bundle, and macOS allows that only for an app signed with a
//   Developer ID (Squirrel.Mac checks that the new app has the same designated requirement). The unsigned
//   beta is signed ad hoc, so it points to the release page. resources/build.json says how it was signed.
// - Linux: the AppImage replaces its own file ($APPIMAGE). The .deb (resources/package-type) leaves that to
//   the package manager, which needs administrator rights, and the .tar.gz has no installer: both point
//   to the release page.
// - A development build never checks.
import path from 'node:path';
import { z } from 'zod';
import type { UpdateMode, UpdateWhy } from '../../shared/updates';

export interface InstallKind {
  mode: UpdateMode;
  why: UpdateWhy;
}

/** resources/build.json, written by scripts/package.mjs. */
const BuildInfoSchema = z.object({
  schema: z.literal('ael-build/1'),
  version: z.string(),
  target: z.string(),
  commit: z.string().nullable().optional(),
  signing: z.object({ mac: z.string().nullable(), notarized: z.boolean(), win: z.string().nullable() }),
});
export type BuildInfo = z.infer<typeof BuildInfoSchema>;

/** The path rules of the platform the facts describe, not of the machine the code runs on (the tests). */
function paths(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function readBuildInfo(resourcesPath: string, readFile: (file: string) => string, platform: NodeJS.Platform = process.platform): BuildInfo | null {
  try {
    const parsed = BuildInfoSchema.safeParse(JSON.parse(readFile(paths(platform).join(resourcesPath, 'build.json'))));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface InstallFacts {
  platform: NodeJS.Platform;
  packaged: boolean;
  execPath: string;
  resourcesPath: string;
  env: NodeJS.ProcessEnv;
  exists(file: string): boolean;
  readFile(file: string): string;
}

export function detectInstall(facts: InstallFacts): InstallKind {
  if (!facts.packaged) return { mode: 'off', why: 'development' };
  const p = paths(facts.platform);
  if (facts.platform === 'win32') {
    const installed = facts.exists(p.join(p.dirname(facts.execPath), 'Uninstall AEL.exe'));
    return installed ? { mode: 'auto', why: 'installer' } : { mode: 'notify', why: 'portable' };
  }
  if (facts.platform === 'darwin') {
    const build = readBuildInfo(facts.resourcesPath, facts.readFile, facts.platform);
    return build?.signing.mac === 'developer-id' && build.signing.notarized ? { mode: 'auto', why: 'signed-mac' } : { mode: 'notify', why: 'unsigned-mac' };
  }
  if (facts.env.APPIMAGE) return { mode: 'auto', why: 'appimage' };
  if (facts.exists(p.join(facts.resourcesPath, 'package-type'))) return { mode: 'notify', why: 'deb' };
  return { mode: 'notify', why: 'archive' };
}
