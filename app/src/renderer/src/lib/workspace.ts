// The Workspace in the renderer: the main process's view of it (TanStack Query, kept current by
// its change events), and the overlays that must hide the editor.
//
// The editor is a separate page laid over this window (main/workspace/view.ts), so nothing of
// this page can be drawn above it: while a dialog or the command palette is open, the
// Workspace screen takes the editor out of view.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { create } from 'zustand';
import type { WorkspaceInfo } from '../../../shared/workspace';
import { unwrap } from './api';

export const workspaceKey = ['workspace'] as const;

export function useWorkspaceInfo() {
  return useQuery({ queryKey: workspaceKey, queryFn: () => unwrap(window.ael.workspace.info()), staleTime: 30_000 });
}

/** Keeps the cached info current from the main process's events, and follows the editor's
 * requests for a screen (its AEL commands). Mounted once, in the app shell. */
export function useWorkspaceEvents(): void {
  const client = useQueryClient();
  const navigate = useNavigate();
  useEffect(() => {
    const offChange = window.ael.workspace.onChange((info: WorkspaceInfo) => client.setQueryData(workspaceKey, info));
    const offNavigate = window.ael.app.onNavigate((target) => {
      if (target.to === 'approvals') void navigate({ to: '/approvals' });
      else {
        void client.invalidateQueries({ queryKey: ['editor', 'documents'] });
        void navigate({ to: '/editor', search: { doc: target.doc } });
      }
    });
    return () => {
      offChange();
      offNavigate();
    };
  }, [client, navigate]);
}

/** Open dialogs and palettes: the editor is hidden while there is one. */
export const useOverlays = create<{ open: number; add(): void; remove(): void }>((set) => ({
  open: 0,
  add: () => set((s) => ({ open: s.open + 1 })),
  remove: () => set((s) => ({ open: Math.max(0, s.open - 1) })),
}));

/** Counts this overlay as open while `open` is true. */
export function useOverlay(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    useOverlays.getState().add();
    return () => useOverlays.getState().remove();
  }, [open]);
}
