// The person's accounts in the renderer (Settings → Accounts and Email). The main process holds the
// passwords and sign-ins; this side only learns whether one is saved.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { AccountSave, FolderChoice, MailSettings } from '../../../shared/accounts';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const accountsKey = ['accounts'] as const;

/** The accounts, their grants, the mail settings and the suppression list. Asked again when the engine becomes ready. */
export function useAccountsInfo() {
  const ready = useEngineReady();
  return useQuery({
    queryKey: [...accountsKey, ready],
    queryFn: () => unwrap(window.ael.accounts.info()),
    // Runs send mail and add to the suppression list: Settings asks again each time it opens, and now and then.
    refetchInterval: 60_000,
  });
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: accountsKey });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
    void client.invalidateQueries({ queryKey: engineKeys.capabilities });
  };
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useAccountsEvents(): void {
  const refresh = useRefresh();
  useEffect(() => window.ael.accounts.onChange(() => refresh()), [refresh]);
}

export function useSaveAccount() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (account: AccountSave) => unwrap(window.ael.accounts.save(account)), onSettled: refresh });
}

export function useRemoveAccount() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.accounts.remove(name)), onSettled: refresh });
}

export function useSignIn() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.accounts.signIn(name)), onSettled: refresh });
}

/** Stops waiting for the browser: the sign-in in progress ends as cancelled. */
export function useCancelSignIn() {
  return useMutation({ mutationFn: () => unwrap(window.ael.accounts.cancelSignIn()) });
}

export function useSignOut() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.accounts.signOut(name)), onSettled: refresh });
}

export function useChooseFolder() {
  return useMutation({ mutationFn: (what: FolderChoice) => unwrap(window.ael.accounts.chooseFolder(what)) });
}

export function useMailSettings() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (settings: MailSettings) => unwrap(window.ael.accounts.setMail(settings)), onSettled: refresh });
}

export function useUnsuppress() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (address: string) => unwrap(window.ael.accounts.unsuppress(address)), onSettled: refresh });
}
