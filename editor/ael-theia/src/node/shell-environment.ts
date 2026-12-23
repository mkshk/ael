// The PATH of the person's login shell, for terminals, tasks and extensions. Theia resolves it only
// in its Electron app; the editor server runs on plain Node.js, so the same resolution is turned
// on here. Without it, an app started from the macOS Dock or Finder has a bare PATH, and tools
// installed by Homebrew, nvm or pyenv are missing in the editor's terminals.
//
// The app's managed runtimes (AEL_WORKSPACE_PATH_PREFIX, set by the desktop app) stay in front.
import { injectable } from '@theia/core/shared/inversify';
import { ShellEnvironmentServerImpl } from '@theia/core/lib/node/shell-environment';
import { PATH_PREFIX_VARIABLE, withPrefix } from './path-prefix.js';

@injectable()
export class AelShellEnvironmentServer extends ShellEnvironmentServerImpl {
  protected override getSkipReason(): string | undefined {
    if (process.platform === 'win32') return 'the application runs on Windows';
    if (process.env[ShellEnvironmentServerImpl.RESOLVING_VARIABLE]) return 'the backend was started from the login shell that is being resolved';
    return undefined;
  }

  protected override apply(env: Record<string, string | undefined>): void {
    if (!env.PATH) throw new Error('The environment printed by the login shell does not define PATH');
    process.env.PATH = withPrefix(env.PATH, process.env[PATH_PREFIX_VARIABLE]);
  }
}
