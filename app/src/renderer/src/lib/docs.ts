// The Documents screen's data: TanStack Query over window.ael.docs (main/docs.ts). The open document
// itself is not a query: it is a live Yjs document (../docs/live.ts).
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DocCreate, DocExport, DocRename, DocUndo } from '../../../shared/docs';
import { unwrap } from './api';
import { useEngineReady } from './engine';

export const docsKeys = {
  all: ['docs'] as const,
  list: (query: string) => ['docs', 'list', query] as const,
  history: (id: string) => ['docs', 'history', id] as const,
};

/** Tasks create and change documents while the screen is open, so the list refreshes. */
export function useDocs(query: string) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: docsKeys.list(query),
    queryFn: () => unwrap(window.ael.docs.list(query.trim() ? { query: query.trim() } : {})),
    enabled: ready,
    placeholderData: keepPreviousData,
    refetchInterval: 5_000,
  });
}

export function useDocHistory(id: string, enabled: boolean) {
  const ready = useEngineReady();
  return useQuery({ queryKey: docsKeys.history(id), queryFn: () => unwrap(window.ael.docs.history(id)), enabled: ready && enabled, refetchInterval: 5_000 });
}

function useRefresh() {
  const client = useQueryClient();
  return () => void client.invalidateQueries({ queryKey: docsKeys.all });
}

export function useDocCreate() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: DocCreate) => unwrap(window.ael.docs.create(request)), onSettled: refresh });
}

export function useDocRename() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: DocRename) => unwrap(window.ael.docs.rename(request)), onSettled: refresh });
}

export function useDocDelete() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.docs.remove(id)), onSettled: refresh });
}

export function useDocImport() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: () => unwrap(window.ael.docs.import()), onSettled: refresh });
}

export function useDocExport() {
  return useMutation({ mutationFn: (request: DocExport) => unwrap(window.ael.docs.export(request)) });
}

export function useDocUndo() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: DocUndo) => unwrap(window.ael.docs.undo(request)), onSettled: refresh });
}
