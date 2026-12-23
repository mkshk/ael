// Cloud model providers in the renderer (Settings → Models → "Cloud providers", and the banner).
// The main process holds the keys; this side only learns whether one is saved.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { CloudKey, CloudProvider, CloudUse } from '../../../shared/cloud';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const cloudKey = ['cloud'] as const;

/** Saved keys, the roles, and which roles send data off this machine. Asked again when the engine becomes ready. */
export function useCloudInfo() {
  const ready = useEngineReady();
  return useQuery({
    queryKey: [...cloudKey, ready],
    queryFn: () => unwrap(window.ael.cloud.info()),
    staleTime: 30_000,
    // The policy can also change by hand or through setup: look again now and then.
    refetchInterval: 60_000,
  });
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: cloudKey });
    void client.invalidateQueries({ queryKey: engineKeys.models });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
  };
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useCloudEvents(): void {
  const refresh = useRefresh();
  useEffect(() => window.ael.cloud.onChange(() => refresh()), [refresh]);
}

export function useSetCloudKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: CloudKey) => unwrap(window.ael.cloud.setKey(request)), onSettled: refresh });
}

export function useRemoveCloudKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (provider: CloudProvider) => unwrap(window.ael.cloud.removeKey(provider)), onSettled: refresh });
}

export function useCloudRole() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: CloudUse) => unwrap(window.ael.cloud.useRole(request)), onSettled: refresh });
}
