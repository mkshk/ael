// Settings → Backups in the renderer (main/data/backups.ts does the work; docs/backups.md).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { BackupRef, BackupsInfo } from '../../../shared/backups';
import { unwrap } from './api';

export const backupsKey = ['backups'] as const;

export function useBackupsInfo() {
  return useQuery({ queryKey: backupsKey, queryFn: () => unwrap(window.ael.backups.info()) });
}

/** Mounted once, in the app shell: the daily backup and a restore's steps report here. */
export function useBackupsEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.backups.onChange((info: BackupsInfo) => client.setQueryData(backupsKey, info)), [client]);
}

export function useBackupNow() {
  const client = useQueryClient();
  return useMutation({ mutationFn: () => unwrap(window.ael.backups.now()), onSuccess: (info) => client.setQueryData(backupsKey, info) });
}

export function useBackupExport() {
  return useMutation({ mutationFn: () => unwrap(window.ael.backups.export()) });
}

export function useBackupInspect() {
  return useMutation({ mutationFn: (ref: BackupRef) => unwrap(window.ael.backups.inspect(ref)) });
}

export function useBackupChoose() {
  return useMutation({ mutationFn: () => unwrap(window.ael.backups.choose()) });
}

export function useBackupRestore() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (ref: BackupRef) => unwrap(window.ael.backups.restore(ref)), onSuccess: (info) => client.setQueryData(backupsKey, info) });
}

export function useBackupsOpenFolder() {
  return useMutation({ mutationFn: () => unwrap(window.ael.backups.openFolder()) });
}
