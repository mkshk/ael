// The renderer's data layer: TanStack Query over window.ael. Engine-backed calls answer an
// IpcResult; unwrap() turns a failure into an ApiError that keeps the code, so views can
// say what happened and what to do next.
import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { IpcError, IpcResult } from '../../../shared/ipc';
import type { Decision } from '../../../shared/views';
import { useEngineReady } from './engine';

export class ApiError extends Error {
  override name = 'ApiError';
  readonly code: string;
  readonly status?: number;
  constructor(error: IpcError) {
    super(error.message);
    this.code = error.code;
    if (error.status !== undefined) this.status = error.status;
  }
}

export async function unwrap<T>(pending: Promise<IpcResult<T>>): Promise<T> {
  const result = await pending;
  if (!result.ok) throw new ApiError(result.error);
  return result.value;
}

/** Errors worth retrying by themselves: the engine was busy, restarting or unreachable. */
const TRANSIENT = new Set(['engine_unavailable', 'timeout', 'network']);

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 2_000,
        retry: (count, error) => count < 2 && error instanceof ApiError && TRANSIENT.has(error.code),
        refetchOnWindowFocus: true,
      },
    },
  });
}

export const keys = {
  runs: ['runs'] as const,
  run: (id: string) => ['runs', id] as const,
  approvals: ['approvals'] as const,
  capabilities: ['capabilities'] as const,
  models: ['models'] as const,
  policy: ['policy'] as const,
  appInfo: ['app-info'] as const,
};

/** How often lists that change by themselves are refreshed (the engine is local, so it is cheap). */
const POLL_MS = 5_000;

export function useRuns() {
  const ready = useEngineReady();
  return useQuery({ queryKey: keys.runs, queryFn: () => unwrap(window.ael.runs.list()), enabled: ready, refetchInterval: POLL_MS });
}

export function useRun(id: string, enabled = true) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: keys.run(id),
    queryFn: () => unwrap(window.ael.runs.get(id)),
    enabled: ready && enabled && id !== '',
    // The event stream triggers refreshes; this is the fallback while the run executes.
    refetchInterval: (query) => (query.state.data?.run.active ? 2_000 : false),
  });
}

export function useApprovals() {
  const ready = useEngineReady();
  return useQuery({
    queryKey: keys.approvals,
    queryFn: () => unwrap(window.ael.approvals.list()),
    enabled: ready,
    refetchInterval: POLL_MS,
  });
}

export function useCapabilities() {
  const ready = useEngineReady();
  return useQuery({
    queryKey: keys.capabilities,
    queryFn: () => unwrap(window.ael.capabilities.list()),
    enabled: ready,
    staleTime: 60_000,
  });
}

/** How long the Tools screen waits after a key press before it asks the engine to rank the tools. */
export const TOOL_SEARCH_DEBOUNCE_MS = 200;

/** The tools that fit `query`, best first (GET /v1/capabilities/search), once the person stops typing. */
export function useToolSearch(query: string) {
  const ready = useEngineReady();
  const [settled, setSettled] = useState(query.trim());
  useEffect(() => {
    const id = setTimeout(() => setSettled(query.trim()), TOOL_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [query]);
  return useQuery({
    queryKey: [...keys.capabilities, 'search', settled] as const,
    queryFn: () => unwrap(window.ael.capabilities.search({ query: settled, limit: 20 })),
    enabled: ready && settled.length > 0,
    staleTime: 30_000,
  });
}

export function useModels() {
  const ready = useEngineReady();
  return useQuery({ queryKey: keys.models, queryFn: () => unwrap(window.ael.models.list()), enabled: ready, staleTime: 60_000 });
}

export function usePolicy() {
  const ready = useEngineReady();
  return useQuery({ queryKey: keys.policy, queryFn: () => unwrap(window.ael.policy.get()), enabled: ready, staleTime: 10_000 });
}

export function useAppInfo() {
  return useQuery({ queryKey: keys.appInfo, queryFn: () => window.ael.app.info(), staleTime: Infinity });
}

function useRefreshRun() {
  const client = useQueryClient();
  return (id: string) => {
    void client.invalidateQueries({ queryKey: keys.runs });
    void client.invalidateQueries({ queryKey: keys.approvals });
    void client.invalidateQueries({ queryKey: keys.run(id) });
  };
}

export function useDecide() {
  const refresh = useRefreshRun();
  return useMutation({
    mutationFn: (decision: Decision) => unwrap(window.ael.approvals.decide(decision)),
    onSettled: (_data, _error, decision) => refresh(decision.runId),
  });
}

export function useCancelRun() {
  const refresh = useRefreshRun();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.runs.cancel(id)), onSettled: (_d, _e, id) => refresh(id) });
}

export function useResumeRun() {
  const refresh = useRefreshRun();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.runs.resume(id)), onSettled: (_d, _e, id) => refresh(id) });
}

export function useReplayRun() {
  const refresh = useRefreshRun();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.runs.replay(id)), onSettled: (_d, _e, id) => refresh(id) });
}
