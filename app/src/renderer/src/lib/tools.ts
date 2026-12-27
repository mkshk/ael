// Saved tools in the renderer: "Save as a tool" on a plan card, and the Tools screen's versions; and the
// engine's compile of a plan, which the plan card shows.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ToolSave } from '../../../shared/assistant';
import type { PlanRef } from '../../../shared/tasks';
import { keys as engineKeys, unwrap } from './api';
import { useEngineReady } from './engine';

export const toolVersionsKey = ['tool-versions'] as const;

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
    mutationFn: (request: { tool: ToolSave; from?: PlanRef }) => unwrap(window.ael.tools.save(request)),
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
