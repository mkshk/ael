// The sign-in IPC handlers. Each answers an IpcResult. Deleting the account needs a presence
// grant (a click or key press in the app just before, docs/decisions/0004), as Reset does: it
// cannot be undone.
import type { AuthView, SitePage } from '../../shared/auth';
import type { IpcResult } from '../../shared/ipc';
import type { InvokeContext } from '../ipc';
import type { PresenceGate } from '../presence';
import { AuthError, type AuthManager } from './manager';

async function authResult<T>(work: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof AuthError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

export interface AuthHandlerDeps {
  auth: AuthManager;
  presence: PresenceGate;
  log: (level: 'info' | 'warn', message: string) => void;
  /** Opens a URL in the person's browser. */
  openExternal: (url: string) => Promise<void>;
}

export function authHandlers({ auth, presence, log, openExternal }: AuthHandlerDeps) {
  return {
    authView: (): Promise<IpcResult<AuthView>> => authResult(() => auth.view()),
    authSendLink: (_: InvokeContext, email: string) => authResult(() => auth.sendLink(email)),
    authVerifyCode: (_: InvokeContext, code: string) => authResult(() => auth.verifyCode(code)),
    authCancel: () => authResult(() => auth.cancel()),
    authCheck: () =>
      authResult(async () => {
        await auth.verify();
        return auth.view();
      }),
    authSignOut: () => authResult(() => auth.signOut()),
    authDeleteAccount: ({ sender }: InvokeContext) =>
      authResult(async () => {
        if (!presence.consume(sender.id)) {
          log('warn', 'refused to delete the account: no click or key press in the app just before');
          throw new AuthError('presence_required', 'Use a click or a key press on the button.');
        }
        log('info', 'account deletion requested in the app');
        return auth.deleteAccount();
      }),
    authOpenSite: (_: InvokeContext, page: SitePage) =>
      authResult(async () => {
        const url = auth.siteUrl(page);
        if (!url) throw new AuthError('no_site', 'This build of AEL has no website.');
        await openExternal(url);
        return null;
      }),
  };
}
