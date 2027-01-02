// The Tasks screen in the renderer. Threads come from the main process, which keeps them and pushes each
// change; a run's live state is the engine's (runs.get and runs.watch, as on the run page).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { PickFiles, PlanClarify, PlanCloud, PlanRef, TaskAnswer, TaskAsk, TaskCreate, TaskCredential, TaskEdit, TaskMessage, TaskProcess, TaskRequest, TasksInfo, TaskStart, Thread } from '../../../shared/tasks';
import { keys, unwrap } from './api';

export const tasksKey = ['tasks'] as const;

export function useTasksInfo() {
  return useQuery({ queryKey: tasksKey, queryFn: () => unwrap(window.ael.tasks.info()) });
}

/** Puts each change the main process sends into the cache. Mounted once, in the app shell. */
export function useTasksEvents(): void {
  const client = useQueryClient();
  useEffect(() => window.ael.tasks.onChange((info: TasksInfo) => client.setQueryData(tasksKey, info)), [client]);
}

/** Puts a thread the main process answered with into the cache at once (its change event follows). */
function usePutThread(): (thread: Thread) => void {
  const client = useQueryClient();
  return (thread) =>
    client.setQueryData<TasksInfo>(tasksKey, (info) => (info ? { threads: [thread, ...info.threads.filter((t) => t.id !== thread.id)] } : { threads: [thread] }));
}

export function useCreateTask() {
  const put = usePutThread();
  return useMutation({ mutationFn: (request: TaskCreate) => unwrap(window.ael.tasks.create(request)), onSuccess: put });
}

export function useAddRequest() {
  const put = usePutThread();
  return useMutation({ mutationFn: (request: TaskRequest) => unwrap(window.ael.tasks.request(request)), onSuccess: put });
}

export function useEditRequest() {
  const put = usePutThread();
  return useMutation({ mutationFn: (edit: TaskEdit) => unwrap(window.ael.tasks.edit(edit)), onSuccess: put });
}

export function useRedraft() {
  const put = usePutThread();
  return useMutation({ mutationFn: (ref: PlanRef) => unwrap(window.ael.tasks.redraft(ref)), onSuccess: put });
}

export function useStopDraft() {
  const put = usePutThread();
  return useMutation({ mutationFn: (ref: PlanRef) => unwrap(window.ael.tasks.stopDraft(ref)), onSuccess: put });
}

export function useSetCloud() {
  const put = usePutThread();
  return useMutation({ mutationFn: (choice: PlanCloud) => unwrap(window.ael.tasks.setCloud(choice)), onSuccess: put });
}

export function useClarify() {
  const put = usePutThread();
  return useMutation({ mutationFn: (choice: PlanClarify) => unwrap(window.ael.tasks.clarify(choice)), onSuccess: put });
}

export function useStartTask() {
  const put = usePutThread();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (start: TaskStart) => unwrap(window.ael.tasks.start(start)),
    onSuccess: (thread) => {
      put(thread);
      void client.invalidateQueries({ queryKey: keys.runs, exact: true });
    },
  });
}

export function useSendMessage() {
  const put = usePutThread();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (request: TaskMessage) => unwrap(window.ael.tasks.message(request)),
    onSuccess: (thread, request) => {
      put(thread);
      void client.invalidateQueries({ queryKey: keys.run(request.runId), exact: true });
    },
  });
}

export function useAskFollowup() {
  const put = usePutThread();
  return useMutation({ mutationFn: (request: TaskAsk) => unwrap(window.ael.tasks.ask(request)), onSuccess: put });
}

/** After an answer, the run's data and the lists that count its questions. */
function useRunChanged(): (runId: string) => void {
  const client = useQueryClient();
  return (runId) => {
    void client.invalidateQueries({ queryKey: keys.run(runId), exact: true });
    void client.invalidateQueries({ queryKey: keys.runs, exact: true });
    void client.invalidateQueries({ queryKey: keys.approvals });
  };
}

export function useAnswer() {
  const changed = useRunChanged();
  return useMutation({ mutationFn: (answer: TaskAnswer) => unwrap(window.ael.tasks.answer(answer)), onSuccess: (_, answer) => changed(answer.runId) });
}

export function useCredential() {
  const changed = useRunChanged();
  return useMutation({ mutationFn: (card: TaskCredential) => unwrap(window.ael.tasks.credential(card)), onSuccess: (_, card) => changed(card.runId) });
}

export function useRunControl() {
  const changed = useRunChanged();
  return useMutation({
    mutationFn: async (request: { runId: string; action: 'pause' | 'continue' | 'interrupted' | 'stop' }) => {
      if (request.action === 'pause') return unwrap(window.ael.tasks.pause(request.runId));
      if (request.action === 'stop') return unwrap(window.ael.tasks.stop(request.runId));
      return unwrap(window.ael.tasks.continue({ runId: request.runId, force: request.action === 'interrupted' }));
    },
    onSuccess: (_, request) => changed(request.runId),
  });
}

const processesKey = (runId: string) => ['tasks', 'processes', runId] as const;

/**
 * The processes a run started (process.start): asked for again at each event of the run (`events`, their count)
 * and every few seconds while one of them runs; `enabled` once the run used process tools, so other runs ask
 * nothing.
 */
export function useRunProcesses(runId: string, enabled: boolean, events: number) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: processesKey(runId),
    queryFn: () => unwrap(window.ael.tasks.processes(runId)),
    enabled,
    refetchInterval: (q) => ((q.state.data ?? []).some((p: TaskProcess) => p.status === 'running') ? 3000 : false),
  });
  useEffect(() => {
    if (enabled) void client.invalidateQueries({ queryKey: processesKey(runId), exact: true });
  }, [client, runId, enabled, events]);
  return query;
}

export function useProcessOutput(id: string, open: boolean, running: boolean) {
  return useQuery({
    queryKey: ['tasks', 'process-output', id],
    queryFn: () => unwrap(window.ael.tasks.processOutput(id)),
    enabled: open,
    refetchInterval: open && running ? 2000 : false,
  });
}

export function useStopProcess(runId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => unwrap(window.ael.tasks.stopProcess(id)),
    onSuccess: (stopped) => client.setQueryData<TaskProcess[]>(processesKey(runId), (list) => list?.map((p) => (p.id === stopped.id ? { ...stopped, output: p.output } : p))),
  });
}

export function useOpenLocal() {
  return useMutation({ mutationFn: (url: string) => unwrap(window.ael.tasks.openLocal(url)) });
}

export function usePickFiles() {
  return useMutation({ mutationFn: (options: PickFiles) => unwrap(window.ael.tasks.pickFiles(options)) });
}

export function usePickFolder() {
  return useMutation({ mutationFn: () => unwrap(window.ael.tasks.pickFolder()) });
}

export function useOfferDropped() {
  return useMutation({ mutationFn: (files: File[]) => unwrap(window.ael.tasks.offerDropped(files)) });
}

export function useRemoveThread() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (id: string) => unwrap(window.ael.tasks.remove(id)), onSuccess: (info) => client.setQueryData(tasksKey, info) });
}

export function useClearThreads() {
  const client = useQueryClient();
  return useMutation({ mutationFn: () => unwrap(window.ael.tasks.clear()), onSuccess: (info) => client.setQueryData(tasksKey, info) });
}
