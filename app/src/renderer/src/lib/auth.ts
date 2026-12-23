// Sign-in in the renderer (docs/desktop-app.md, "Accounts"): the account view through TanStack
// Query, kept current by the main process's pushes. No token ever reaches the renderer.
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { AuthView, SitePage } from '../../../shared/auth';
import { unwrap } from './api';

export const authKeys = { view: ['auth', 'view'] as const };

/** Follows the main process's account pushes. Call once, at startup. */
export function followAuth(client: QueryClient): () => void {
  return window.ael.auth.onChange((view) => client.setQueryData(authKeys.view, view));
}

export function useAuthView() {
  return useQuery({
    queryKey: authKeys.view,
    queryFn: () => unwrap(window.ael.auth.view()),
    staleTime: 60_000,
  });
}

function useAuthMutation<A>(run: (arg: A) => Promise<AuthView>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (view) => client.setQueryData(authKeys.view, view),
    onSettled: () => void client.invalidateQueries({ queryKey: authKeys.view }),
  });
}

export const useSendLink = () => useAuthMutation((email: string) => unwrap(window.ael.auth.sendLink(email)));
export const useVerifyCode = () => useAuthMutation((code: string) => unwrap(window.ael.auth.verifyCode(code)));
export const useCancelSignIn = () => useAuthMutation((_: void) => unwrap(window.ael.auth.cancel()));
export const useCheckAccount = () => useAuthMutation((_: void) => unwrap(window.ael.auth.check()));
export const useSignOut = () => useAuthMutation((_: void) => unwrap(window.ael.auth.signOut()));
export const useDeleteAccount = () => useAuthMutation((_: void) => unwrap(window.ael.auth.deleteAccount()));

export function openSite(page: SitePage): void {
  void window.ael.auth.openSite(page);
}

/** Whole days from now until `iso` (0 when it has passed). */
export function daysUntil(iso: string, now: number = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 86_400_000));
}
