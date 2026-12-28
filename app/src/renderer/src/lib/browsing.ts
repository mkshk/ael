// Settings → Browser and the Tasks screen's "Show the window" in the renderer (docs/decisions/0024).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { BrowserChoice, BrowsingInfo } from '../../../shared/browsing';
import { unwrap } from './api';

export const browsingKey = ['browsing'] as const;

export function useBrowsingInfo() {
  return useQuery({ queryKey: browsingKey, queryFn: () => unwrap(window.ael.browsing.info()) });
}

/** Mounted once, in the app shell. */
export function useBrowsingEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.browsing.onChange((info: BrowsingInfo) => client.setQueryData(browsingKey, info)), [client]);
}

function useSet() {
  const client = useQueryClient();
  return (info: BrowsingInfo) => client.setQueryData(browsingKey, info);
}

export function useBrowserChoice() {
  const set = useSet();
  return useMutation({ mutationFn: (choice: BrowserChoice) => unwrap(window.ael.browsing.setChoice(choice)), onSuccess: set });
}

export function useClearSite() {
  const set = useSet();
  return useMutation({ mutationFn: (host: string) => unwrap(window.ael.browsing.clearSite(host)), onSuccess: set });
}

export function useClearAllSites() {
  const set = useSet();
  return useMutation({ mutationFn: () => unwrap(window.ael.browsing.clearAll()), onSuccess: set });
}

export function useClearProfile() {
  const set = useSet();
  return useMutation({ mutationFn: (id: 'chrome' | 'edge') => unwrap(window.ael.browsing.clearProfile(id)), onSuccess: set });
}
