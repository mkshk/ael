// Computer use in the renderer (Settings → Computer use, the approval card). The main process holds the
// helper, the sessions and the screenshots; this side reads what it shows and asks for Stop.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { Retention, ShotRequest, StopKey } from '../../../shared/computer';
import { unwrap } from './api';
import { useEngineReady } from './engine';

export const computerKey = ['computer'] as const;

export function useComputerInfo() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...computerKey, ready], queryFn: () => unwrap(window.ael.computer.info()), staleTime: 10_000 });
}

/** Follows the main process's change events (sessions begin and end). Mounted once, in the app shell. */
export function useComputerEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.computer.onChange(() => void client.invalidateQueries({ queryKey: computerKey })), [client]);
}

/** The part of a saved screenshot an approval targets; null when it has been deleted. */
export function useShot(request: ShotRequest | null) {
  return useQuery({
    queryKey: ['computer-shot', request?.id, ...(request?.box ?? [])],
    queryFn: () => unwrap(window.ael.computer.shot(request as ShotRequest)),
    enabled: request !== null,
    staleTime: Infinity,
  });
}

export function useComputerStop() {
  const client = useQueryClient();
  return useMutation({ mutationFn: () => unwrap(window.ael.computer.stop()), onSettled: () => void client.invalidateQueries({ queryKey: computerKey }) });
}

export function useRetention() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (days: Retention) => unwrap(window.ael.computer.setRetention(days)), onSettled: () => void client.invalidateQueries({ queryKey: computerKey }) });
}

export function useStopKey() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (key: StopKey) => unwrap(window.ael.computer.setStopKey(key)), onSettled: () => void client.invalidateQueries({ queryKey: computerKey }) });
}

export function useAddComputerModel() {
  return useMutation({ mutationFn: () => unwrap(window.ael.computer.addModel()) });
}
