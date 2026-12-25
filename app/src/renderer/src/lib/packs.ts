// Packs and their tables in the renderer (the Packs screen). Installing, granting, removing, trusting a
// key and emptying a table go through the main process, which needs a click just before.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { WorkflowInput } from '../../../shared/editor';
import { inputKindOfText } from '../../../shared/inputs';
import type { PackGrant, PackInput, PackRun, RowSave, TrustKey } from '../../../shared/packs';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const packsKey = ['packs'] as const;
export const tablesKey = ['tables'] as const;

export function usePacksInfo() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...packsKey, 'info', ready], queryFn: () => unwrap(window.ael.packs.info()) });
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function usePacksEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.packs.onChange(() => void client.invalidateQueries({ queryKey: packsKey })), [client]);
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: packsKey });
    void client.invalidateQueries({ queryKey: engineKeys.policy });
  };
}

export function useImportPack() {
  return useMutation({ mutationFn: () => unwrap(window.ael.packs.import()) });
}

export function useInspectBuiltIn() {
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.packs.inspectBuiltIn(id)) });
}

export function useInspectInstalled() {
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.packs.inspectInstalled(id)) });
}

/** An installed pack's workflows with their inputs, for the run form. */
export function useInstalledPack(id: string | null) {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...packsKey, 'installed', id], queryFn: () => unwrap(window.ael.packs.inspectInstalled(id!)), enabled: ready && id !== null, staleTime: 30_000 });
}

export function useChooseForGrant() {
  return useMutation({ mutationFn: (request: { inspection: string; scope: string }) => unwrap(window.ael.packs.choose(request)) });
}

export function useInstallPack() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: PackGrant) => unwrap(window.ael.packs.install(request)), onSettled: refresh });
}

export function useRemovePack() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.packs.remove(id)), onSettled: refresh });
}

export function useTrustKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (request: TrustKey) => unwrap(window.ael.packs.trustKey(request)), onSettled: refresh });
}

export function useUntrustKey() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (keyId: string) => unwrap(window.ael.packs.untrustKey(keyId)), onSettled: refresh });
}

export function usePackRun() {
  return useMutation({ mutationFn: (request: PackRun) => unwrap(window.ael.packs.run(request)) });
}

export function usePackTest() {
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.packs.test(id)) });
}

/** A pack's input as the run form's: the type the engine printed, read into a control. */
export function packInput(input: PackInput): WorkflowInput {
  const { kind, optional } = inputKindOfText(input.type);
  return { name: input.name, type: input.type, kind, optional, required: input.required };
}

// ---------------------------------------------------------------- tables

export function useTables() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...tablesKey, 'list'], queryFn: () => unwrap(window.ael.tables.list()), enabled: ready });
}

export function useTablePage(table: string | null, offset: number) {
  const ready = useEngineReady();
  return useQuery({
    queryKey: [...tablesKey, 'page', table, offset],
    queryFn: () => unwrap(window.ael.tables.page({ table: table!, offset })),
    enabled: ready && table !== null,
    placeholderData: keepPreviousData,
  });
}

function useTablesRefresh() {
  const client = useQueryClient();
  return () => void client.invalidateQueries({ queryKey: tablesKey });
}

export function useSaveRow() {
  const refresh = useTablesRefresh();
  return useMutation({ mutationFn: (request: RowSave) => unwrap(window.ael.tables.saveRow(request)), onSettled: refresh });
}

export function useDeleteRow() {
  const refresh = useTablesRefresh();
  return useMutation({ mutationFn: (request: { table: string; key: string }) => unwrap(window.ael.tables.deleteRow(request)), onSettled: refresh });
}

export function useDropTable() {
  const refresh = useTablesRefresh();
  return useMutation({ mutationFn: (table: string) => unwrap(window.ael.tables.drop(table)), onSettled: refresh });
}

export function useExportTable() {
  return useMutation({ mutationFn: (table: string) => unwrap(window.ael.tables.export(table)) });
}
