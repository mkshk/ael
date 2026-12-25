// Settings → Updates in the renderer (main/updates/manager.ts does the work).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { UpdatesInfo } from '../../../shared/updates';
import { unwrap } from './api';

export const updatesKey = ['updates'] as const;

export function useUpdatesInfo() {
  return useQuery({ queryKey: updatesKey, queryFn: () => unwrap(window.ael.updates.info()) });
}

/** Mounted once, in the app shell: checks and downloads report here. */
export function useUpdatesEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.updates.onChange((info: UpdatesInfo) => client.setQueryData(updatesKey, info)), [client]);
}

function useSet() {
  const client = useQueryClient();
  return (info: UpdatesInfo) => client.setQueryData(updatesKey, info);
}

export function useUpdatesCheck() {
  const set = useSet();
  return useMutation({ mutationFn: () => unwrap(window.ael.updates.check()), onSuccess: set });
}

export function useUpdatesAutomatic() {
  const set = useSet();
  return useMutation({ mutationFn: (on: boolean) => unwrap(window.ael.updates.setAutomatic(on)), onSuccess: set });
}

export function useUpdatesDownload() {
  const set = useSet();
  return useMutation({ mutationFn: () => unwrap(window.ael.updates.download()), onSuccess: set });
}

export function useUpdatesInstall() {
  const set = useSet();
  return useMutation({ mutationFn: () => unwrap(window.ael.updates.install()), onSuccess: set });
}

export function useUpdatesOpenRelease() {
  return useMutation({ mutationFn: () => unwrap(window.ael.updates.openRelease()) });
}
