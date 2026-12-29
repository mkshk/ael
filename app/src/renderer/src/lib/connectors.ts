// Settings → Connectors in the renderer. The main process holds the secrets and sign-ins; this side only learns
// whether each is saved.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { ConnectorSave } from '../../../shared/connectors';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const connectorsKey = ['connectors'] as const;

/** The services and the connected accounts. Asked again when the engine becomes ready. */
export function useConnectorsInfo() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...connectorsKey, ready], queryFn: () => unwrap(window.ael.connectors.info()), enabled: ready });
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: connectorsKey });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
    void client.invalidateQueries({ queryKey: engineKeys.capabilities });
  };
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useConnectorsEvents(): void {
  const refresh = useRefresh();
  useEffect(() => window.ael.connectors.onChange(() => refresh()), [refresh]);
}

export function useSaveConnector() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (save: ConnectorSave) => unwrap(window.ael.connectors.save(save)), onSettled: refresh });
}

export function useRemoveConnector() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.connectors.remove(name)), onSettled: refresh });
}

export function useTestConnector() {
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.connectors.test(name)) });
}

export function useConnectorSignIn() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (name: string) => unwrap(window.ael.connectors.signIn(name)), onSettled: refresh });
}

export function useConnectorCancelSignIn() {
  return useMutation({ mutationFn: () => unwrap(window.ael.connectors.cancelSignIn()) });
}

export function useOpenConnectorPage() {
  return useMutation({ mutationFn: ({ service, page }: { service: string; page: 'docs' | 'register' }) => unwrap(window.ael.connectors.open(service, page)) });
}
