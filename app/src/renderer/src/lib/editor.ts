// The editor's documents in the renderer: the list (TanStack Query) and the actions that
// change it. Files are chosen in native dialogs the main process shows; the page sees ids.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useMemo } from 'react';
import { create } from 'zustand';
import type { DocumentContent, EditorDocument } from '../../../shared/editor';
import { unwrap } from './api';

/** The editor's last message: a save, or a problem with a file. Shown on the editor screen. */
export interface Notice {
  tone: 'success' | 'danger';
  message: string;
}

export const useEditorNotice = create<{ notice: Notice | null; show(notice: Notice | null): void }>((set) => ({
  notice: null,
  show: (notice) => set({ notice }),
}));

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const documentKeys = { list: ['editor', 'documents'] as const };

export function useDocuments() {
  return useQuery({ queryKey: documentKeys.list, queryFn: () => unwrap(window.ael.editor.list()), staleTime: 5_000 });
}

/** Puts a document's latest view into the cached list (or takes it out). */
export function useDocumentCache() {
  const client = useQueryClient();
  return useMemo(
    () => ({
      put(doc: EditorDocument): void {
        client.setQueryData<EditorDocument[]>(documentKeys.list, (list = []) =>
          list.some((d) => d.id === doc.id) ? list.map((d) => (d.id === doc.id ? doc : d)) : [...list, doc],
        );
      },
      remove(id: string): void {
        client.setQueryData<EditorDocument[]>(documentKeys.list, (list = []) => list.filter((d) => d.id !== id));
      },
    }),
    [client],
  );
}

/** New and Open, from anywhere (the editor screen and the command palette). */
export function useOpenDocuments() {
  const cache = useDocumentCache();
  const navigate = useNavigate();
  const show = (content: DocumentContent): void => {
    cache.put(content.document);
    void navigate({ to: '/editor', search: { doc: content.document.id } });
  };
  // A refusal (too many open, not text, too large, unreadable) is shown on the editor screen.
  const attempt = async (work: () => Promise<DocumentContent | null>): Promise<void> => {
    try {
      const content = await work();
      if (content) show(content);
    } catch (error) {
      useEditorNotice.getState().show({ tone: 'danger', message: errorMessage(error) });
      void navigate({ to: '/editor', search: (prev) => ({ doc: 'doc' in prev ? prev.doc : undefined }) });
    }
  };
  return {
    create: () => attempt(() => unwrap(window.ael.editor.create())),
    open: () => attempt(() => unwrap(window.ael.editor.open())),
  };
}
