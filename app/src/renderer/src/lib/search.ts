// Web search for workflows in the renderer (Settings → Web search, and the banner). The main
// process holds the keys; this side only learns whether one is saved.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { SearchKey, SearchKeyProvider, SearchUse } from '../../../shared/search';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const searchKey = ['search'] as const;

/** Saved keys, the provider the policy names, and whether workflows may use it. Asked again when the engine becomes ready. */
export function useSearchInfo() {
  const ready = useEngineReady();
  return useQuery({
    queryKey: [...searchKey, ready],
    queryFn: () => unwrap(window.ael.search.info()),
    staleTime: 30_000,
    // The policy can also change by hand: look again now and then.
    refetchInterval: 60_000,
  });
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: searchKey });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
  };
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useSearchEvents(): void {
  const refresh = useRefresh();
  useEffect(() => window.ael.search.onChange(() => refresh()), [refresh]);
}

export function useSetSearchKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: SearchKey) => unwrap(window.ael.search.setKey(request)), onSettled: refresh });
}

export function useRemoveSearchKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (provider: SearchKeyProvider) => unwrap(window.ael.search.removeKey(provider)), onSettled: refresh });
}

export function useSearchUse() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: SearchUse) => unwrap(window.ael.search.use(request)), onSettled: refresh });
}
