// Setup's data in the renderer: the view and proposal through TanStack Query, and the install
// progress the main process pushes, in a small store (docs/desktop-app.md, "Setup").
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import type { InstallRequest, Progress } from '../../../shared/setup';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const setupKeys = {
  view: ['setup', 'view'] as const,
  proposal: ['setup', 'proposal'] as const,
  plan: (request: InstallRequest) => ['setup', 'plan', request] as const,
};

interface ProgressStore {
  progress: Progress | null;
  set(progress: Progress): void;
}

export const useProgressStore = create<ProgressStore>((set) => ({ progress: null, set: (progress) => set({ progress }) }));

export const isActive = (progress: Progress | null | undefined): boolean =>
  progress?.status === 'running' || progress?.status === 'pausing';

/** Follows install progress; refreshes the view when a run ends. Call once, at startup. */
export function followSetupProgress(onSettled: () => void): () => void {
  let last: string | undefined;
  return window.ael.setup.onProgress((progress) => {
    useProgressStore.getState().set(progress);
    if (progress.status !== last && !isActive(progress)) onSettled();
    last = progress.status;
  });
}

export function useSetupView() {
  return useQuery({
    queryKey: setupKeys.view,
    queryFn: () => unwrap(window.ael.setup.view()),
    refetchInterval: (query) => (isActive(query.state.data?.progress) ? 2_000 : 10_000),
  });
}

/** The machine scan and the plans for it: needs the engine (its doctor). */
export function useProposal(enabled = true) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: setupKeys.proposal,
    queryFn: () => unwrap(window.ael.setup.proposal()),
    enabled: ready && enabled,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
}

/** Forgets the last scan and its plans, so the next look at this computer starts fresh. */
export function useForgetScan(): () => void {
  const client = useQueryClient();
  return () => {
    client.removeQueries({ queryKey: setupKeys.proposal });
    client.removeQueries({ queryKey: ['setup', 'plan'] });
  };
}

export function usePlan(request: InstallRequest | null) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: request ? setupKeys.plan(request) : ['setup', 'plan', null],
    queryFn: () => unwrap(window.ael.setup.plan(request as InstallRequest)),
    enabled: ready && request !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    placeholderData: (previous) => previous,
  });
}

function useRefreshSetup() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: ['setup'] });
    void client.invalidateQueries({ queryKey: engineKeys.models });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
  };
}

export function useInstall() {
  const refresh = useRefreshSetup();
  return useMutation({
    mutationFn: (request: InstallRequest) => unwrap(window.ael.setup.install(request)),
    onSuccess: (progress) => useProgressStore.getState().set(progress),
    onSettled: refresh,
  });
}

export function useControl() {
  const refresh = useRefreshSetup();
  return useMutation({
    mutationFn: (action: 'pause' | 'resume' | 'cancel') => unwrap(window.ael.setup[action]()),
    onSuccess: (progress) => useProgressStore.getState().set(progress),
    onSettled: refresh,
  });
}

export function useApplyPolicy() {
  const refresh = useRefreshSetup();
  return useMutation({ mutationFn: () => unwrap(window.ael.setup.applyPolicy()), onSettled: refresh });
}

export function useSkipSetup() {
  const refresh = useRefreshSetup();
  return useMutation({ mutationFn: () => unwrap(window.ael.setup.skip()), onSettled: refresh });
}

export function useChooseModelsDir() {
  const refresh = useRefreshSetup();
  return useMutation({ mutationFn: () => unwrap(window.ael.setup.chooseModelsDir()), onSettled: refresh });
}

export function useReset() {
  return useMutation({ mutationFn: () => unwrap(window.ael.setup.reset()) });
}
