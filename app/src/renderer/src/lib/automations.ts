// Automations in the renderer (the Automations screen). A webhook's token comes back once, from the save.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { TriggerSave } from '../../../shared/automations';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const automationsKey = ['automations'] as const;

/** The automations with when they fired and their last runs. Asked again now and then: they run by themselves. */
export function useAutomationsInfo() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...automationsKey, ready], queryFn: () => unwrap(window.ael.automations.info()), refetchInterval: 15_000 });
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: automationsKey });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
  };
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useAutomationsEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.automations.onChange(() => void client.invalidateQueries({ queryKey: automationsKey })), [client]);
}

export function useInspectWorkflow() {
  return useMutation({ mutationFn: (file: string) => unwrap(window.ael.automations.inspect(file)) });
}

export function useChooseWorkflow() {
  return useMutation({ mutationFn: () => unwrap(window.ael.automations.chooseWorkflow()) });
}

export function useChooseWatchFolder() {
  return useMutation({ mutationFn: () => unwrap(window.ael.automations.chooseFolder()) });
}

export function useSaveAutomation() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: { trigger: TriggerSave; newToken?: boolean }) => unwrap(window.ael.automations.save(request)), onSettled: refresh });
}

export function useRemoveAutomation() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.automations.remove(name)), onSettled: refresh });
}

export function useUpdateAutomation() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: { name: string; on?: boolean; confirm?: boolean }) => unwrap(window.ael.automations.update(request)), onSettled: refresh });
}

export function useRunAutomation() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.automations.runNow(name)), onSettled: refresh });
}

export function usePauseAutomations() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (paused: boolean) => unwrap(window.ael.automations.pause(paused)), onSettled: refresh });
}

export function useOpenAtLogin() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (on: boolean) => unwrap(window.ael.automations.setOpenAtLogin(on)), onSettled: refresh });
}
