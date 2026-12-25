// The Memory screen's data: TanStack Query over window.ael.memory (main/memory.ts).
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MemoryDelete, MemoryEdit, MemoryItemsRequest } from '../../../shared/memory';
import { unwrap } from './api';
import { useEngineReady } from './engine';

export const memoryKeys = {
  view: ['memory'] as const,
  items: (r: MemoryItemsRequest) => ['memory', 'items', r.collection, r.offset, r.source ?? ''] as const,
  search: (collection: string, query: string) => ['memory', 'search', collection, query] as const,
};

/** Watched folders index in the background: the view refreshes while the screen is open. */
export function useMemoryView() {
  const ready = useEngineReady();
  return useQuery({ queryKey: memoryKeys.view, queryFn: () => unwrap(window.ael.memory.view()), enabled: ready, refetchInterval: 3_000 });
}

export function useMemoryItems(request: MemoryItemsRequest | null) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: request ? memoryKeys.items(request) : ['memory', 'items', 'none'],
    queryFn: () => unwrap(window.ael.memory.items(request as MemoryItemsRequest)),
    enabled: ready && request !== null,
    placeholderData: keepPreviousData,
    refetchInterval: 5_000,
  });
}

export function useMemorySearch(collection: string, query: string) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: memoryKeys.search(collection, query),
    queryFn: () => unwrap(window.ael.memory.search({ collection, query })),
    enabled: ready && query.trim() !== '',
    staleTime: 30_000,
    retry: false,
  });
}

function useRefresh() {
  const client = useQueryClient();
  return () => void client.invalidateQueries({ queryKey: memoryKeys.view });
}

export function useMemoryEdit() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: MemoryEdit) => unwrap(window.ael.memory.edit(request)), onSettled: refresh });
}

export function useMemoryDelete() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: MemoryDelete) => unwrap(window.ael.memory.remove(request)), onSettled: refresh });
}

export function useMemoryDrop() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (collection: string) => unwrap(window.ael.memory.drop(collection)), onSettled: refresh });
}

export function useMemoryExport() {
  return useMutation({ mutationFn: (collection: string) => unwrap(window.ael.memory.export(collection)) });
}

export function useAddWatch() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: () => unwrap(window.ael.memory.addWatch()), onSettled: refresh });
}

export function useRemoveWatch() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (key: string) => unwrap(window.ael.memory.removeWatch(key)), onSettled: refresh });
}
