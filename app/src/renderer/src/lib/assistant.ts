// The Assistant and saved tools in the renderer. The planner's progress arrives as change events from
// the main process, which keeps the history.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { AssistantInfo, AssistantSave, ToolSave } from '../../../shared/assistant';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const assistantKey = ['assistant'] as const;
export const toolVersionsKey = ['tool-versions'] as const;

export function useAssistantInfo() {
  return useQuery({ queryKey: assistantKey, queryFn: () => unwrap(window.ael.assistant.info()) });
}

/** Puts each change the main process sends into the cache. Mounted once, in the app shell. */
export function useAssistantEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.assistant.onChange((info: AssistantInfo) => client.setQueryData(assistantKey, info)), [client]);
}

export function useSaveObjective() {
  return useMutation({ mutationFn: (request: AssistantSave) => unwrap(window.ael.assistant.save(request)) });
}

export function useDraft() {
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.assistant.draft(id)) });
}

export function useStopDraft() {
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.assistant.stop(id)) });
}

export function useRemoveObjective() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.assistant.remove(id)), onSuccess: (info) => client.setQueryData(assistantKey, info) });
}

export function useClearHistory() {
  const client = useQueryClient();
  return useMutation({ mutationFn: () => unwrap(window.ael.assistant.clear()), onSuccess: (info) => client.setQueryData(assistantKey, info) });
}

/** The engine's compile of a draft: its workflows, inputs and plan steps (the plan card). */
export function useCompiled(source: string | null) {
  const ready = useEngineReady();
  return useQuery({ queryKey: ['compile', source], queryFn: () => unwrap(window.ael.editor.compile(source!)), enabled: ready && !!source, staleTime: 60_000 });
}

export function useToolPlan(save: ToolSave | null) {
  const ready = useEngineReady();
  return useQuery({ queryKey: ['tool-plan', save], queryFn: () => unwrap(window.ael.tools.plan(save!)), enabled: ready && save !== null, staleTime: 5_000 });
}

export function useSaveTool() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (request: { tool: ToolSave; from?: string }) => unwrap(window.ael.tools.save(request)),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: engineKeys.capabilities });
      void client.invalidateQueries({ queryKey: toolVersionsKey });
      void client.invalidateQueries({ queryKey: ['tool-plan'] });
    },
  });
}

export function useToolVersions(name: string | null) {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...toolVersionsKey, name], queryFn: () => unwrap(window.ael.tools.versions(name!)), enabled: ready && name !== null });
}

export function useToolVersion(name: string, version: string | null) {
  const ready = useEngineReady();
  return useQuery({ queryKey: [...toolVersionsKey, name, version], queryFn: () => unwrap(window.ael.tools.version({ name, version: version! })), enabled: ready && version !== null });
}

export function useRestoreTool() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (request: { name: string; version: string }) => unwrap(window.ael.tools.restore(request)),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: engineKeys.capabilities });
      void client.invalidateQueries({ queryKey: toolVersionsKey });
      void client.invalidateQueries({ queryKey: ['tool-plan'] });
    },
  });
}
