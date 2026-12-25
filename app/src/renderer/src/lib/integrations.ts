// API keys and MCP servers in the renderer (Settings → API keys and MCP servers). The main process holds
// the keys and sign-ins; this side only learns whether one is saved.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { ApiKeySave, CatalogAdd, Effect, McpServerSave } from '../../../shared/integrations';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const integrationsKey = ['integrations'] as const;

/** The keys, the MCP servers with their tools, and AEL's list. Asked again when the engine becomes ready. */
export function useIntegrationsInfo() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...integrationsKey, ready], queryFn: () => unwrap(window.ael.integrations.info()) });
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: integrationsKey });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
    void client.invalidateQueries({ queryKey: engineKeys.capabilities });
  };
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useIntegrationsEvents(): void {
  const refresh = useRefresh();
  useEffect(() => window.ael.integrations.onChange(() => refresh()), [refresh]);
}

export function useSaveKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (save: ApiKeySave) => unwrap(window.ael.integrations.saveKey(save)), onSettled: refresh });
}

export function useRemoveKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.integrations.removeKey(name)), onSettled: refresh });
}

export function useSaveServer() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (save: McpServerSave) => unwrap(window.ael.integrations.saveServer(save)), onSettled: refresh });
}

export function useRemoveServer() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.integrations.removeServer(name)), onSettled: refresh });
}

export function useSetEffects() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: { name: string; effects: Record<string, Effect> }) => unwrap(window.ael.integrations.setEffects(request)), onSettled: refresh });
}

export function useCheckServer() {
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.integrations.check(name)) });
}

export function useSyncServer() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.integrations.sync(name)), onSettled: refresh });
}

export function useAddFromCatalog() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (add: CatalogAdd) => unwrap(window.ael.integrations.addFromCatalog(add)), onSettled: refresh });
}

export function useChooseMcpFolder() {
  return useMutation({ mutationFn: () => unwrap(window.ael.integrations.chooseFolder()) });
}

export function useMcpSignIn() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.integrations.signIn(name)), onSettled: refresh });
}

export function useMcpCancelSignIn() {
  return useMutation({ mutationFn: () => unwrap(window.ael.integrations.cancelSignIn()) });
}

export function useMcpSignOut() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.integrations.signOut(name)), onSettled: refresh });
}
