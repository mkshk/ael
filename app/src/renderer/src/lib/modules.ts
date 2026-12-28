// The optional modules in the renderer (the Modules screen). Installing, changing a module's models and
// removing it go through the main process, which needs a click just before; progress arrives as events,
// several a second while a module downloads, and goes straight into the query's data.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { ModuleInfo, ModuleInstall, ModuleLicence, ModulesInfo } from '../../../shared/modules';
import { unwrap } from './api';
import { useEngineReady } from './engine';

export const modulesKey = ['modules'] as const;

export function useModulesInfo() {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...modulesKey, ready], queryFn: () => unwrap(window.ael.modules.info()) });
}

/** Follows the main process's change events. Mounted once, in the app shell. */
export function useModulesEvents(): void {
  const client = useQueryClient();
  useEffect(
    () =>
      window.ael.modules.onChange((info) => {
        for (const [key] of client.getQueriesData<ModulesInfo>({ queryKey: modulesKey })) client.setQueryData(key, info);
      }),
    [client],
  );
}

function useSetInfo() {
  const client = useQueryClient();
  return (info: ModulesInfo) => {
    for (const [key] of client.getQueriesData<ModulesInfo>({ queryKey: modulesKey })) client.setQueryData(key, info);
  };
}

export function useRefreshModules() {
  const set = useSetInfo();
  return useMutation({ mutationFn: () => unwrap(window.ael.modules.info(true)), onSuccess: set });
}

export function useInstallModule() {
  const set = useSetInfo();
  return useMutation({ mutationFn: (request: ModuleInstall) => unwrap(window.ael.modules.install(request)), onSuccess: set });
}

export function useRemoveModule() {
  const set = useSetInfo();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.modules.remove(id)), onSuccess: set });
}

export function useCancelModule() {
  const set = useSetInfo();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.modules.cancel(id)), onSuccess: set });
}

export function useStopModule() {
  const set = useSetInfo();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.modules.stop(id)), onSuccess: set });
}

export function useOpenLicence() {
  return useMutation({ mutationFn: (licence: ModuleLicence) => unwrap(window.ael.modules.openLicence(licence)) });
}

/** The models to show as chosen: those installed, else the default ones that run here. */
export function initialChoice(module: ModuleInfo): string[] {
  if (module.installed) return module.installed.models;
  return module.models.filter((m) => m.default && m.fit.state !== 'unsupported').map((m) => m.id);
}

/** Bytes a choice would download: the packages and the runtimes they need (unless installed), and the chosen models
 * not installed yet. */
export function downloadFor(module: ModuleInfo, chosen: readonly string[]): number {
  const packages = module.installed && !module.update ? 0 : module.downloadBytes + module.runtimeBytes;
  const models = module.models.filter((m) => chosen.includes(m.id) && !m.installed).reduce((n, m) => n + m.downloadBytes, 0);
  return packages + models;
}
