// The app's own folders in front of the login shell's PATH (./shell-environment.ts). Free of
// Theia imports, so it can be tested alone.
import path from 'node:path';

/** Set by the desktop app: its managed runtimes, joined with the platform's PATH delimiter. */
export const PATH_PREFIX_VARIABLE = 'AEL_WORKSPACE_PATH_PREFIX';

/** The login shell's PATH with the app's own folders in front, each once. */
export function withPrefix(loginPath: string, prefix: string | undefined, delimiter: string = path.delimiter): string {
  const first = (prefix ?? '').split(delimiter).filter(Boolean);
  const rest = loginPath.split(delimiter).filter((entry) => entry && !first.includes(entry));
  return [...first, ...rest].join(delimiter);
}
