// Settings → LinkedIn in the renderer. The token stays in the main process.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { LinkedInInfo } from '../../../shared/linkedin';
import { unwrap } from './api';

export const linkedinKey = ['linkedin'] as const;

export function useLinkedInInfo() {
  return useQuery({ queryKey: linkedinKey, queryFn: () => unwrap(window.ael.linkedin.info()) });
}

/** Mounted once, in the app shell. */
export function useLinkedInEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.linkedin.onChange((info: LinkedInInfo) => client.setQueryData(linkedinKey, info)), [client]);
}

function useSet() {
  const client = useQueryClient();
  return (info: LinkedInInfo) => client.setQueryData(linkedinKey, info);
}

export function useLinkedInClientId() {
  const set = useSet();
  return useMutation({ mutationFn: (id: string | null) => unwrap(window.ael.linkedin.setClientId(id)), onSuccess: set });
}

export function useLinkedInSignIn() {
  const set = useSet();
  return useMutation({ mutationFn: () => unwrap(window.ael.linkedin.signIn()), onSuccess: set });
}

export function useLinkedInCancel() {
  return useMutation({ mutationFn: () => unwrap(window.ael.linkedin.cancelSignIn()) });
}

export function useLinkedInSignOut() {
  const set = useSet();
  return useMutation({ mutationFn: () => unwrap(window.ael.linkedin.signOut()), onSuccess: set });
}
