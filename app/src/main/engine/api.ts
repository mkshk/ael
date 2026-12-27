// The engine-backed IPC handlers: each one calls the engine through EngineClient, reshapes
// the answer into a view model (./views.ts) and returns it as an IpcResult.
import { Events } from '../../shared/channels';
import type { IpcResult } from '../../shared/ipc';
import type { StartRun } from '../../shared/editor';
import { RunStreamMessageSchema, type Decision, type RunStreamMessage, type ToolSearchQuery } from '../../shared/views';
import type { InvokeContext, SenderLike } from '../ipc';
import type { RotatingLog } from '../log';
import type { PresenceGate } from '../presence';
import { EngineRequestError, type EngineClient } from './client';
import { RunStream, type RunStreamOptions } from './sse';
import * as views from './views';

/** Runs `work`, turning an EngineRequestError into a failed result. */
export async function result<T>(work: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof EngineRequestError) {
      const out: IpcResult<T> = { ok: false, error: { code: error.code, message: error.message } };
      if (error.status !== undefined) out.error.status = error.status;
      return out;
    }
    throw error;
  }
}

const run = (id: string): string => `/v1/runs/${encodeURIComponent(id)}`;

/** Where a real run of an editor document works (main/editor/documents.ts); undefined for none. */
export type WorkdirOf = (documentId: string) => string | undefined;

/**
 * Computer use's sessions (main/computer/manager.ts): approving a run's `computer.session` request
 * begins its session before the decision goes to the engine; the returned function takes it back if
 * the engine does not record an approval.
 */
export interface SessionHook {
  beginFromApproval(runId: string, node: string, decision: 'approve' | 'deny'): Promise<(approved: boolean) => void>;
}

export function engineHandlers(
  client: EngineClient,
  presence: PresenceGate,
  watches: RunWatches,
  log: RotatingLog,
  workdirOf: WorkdirOf = () => undefined,
  sessions?: SessionHook,
) {
  return {
    runsList: () => result(async () => views.toRunList(await client.request('GET', '/v1/runs', { query: { limit: '200' } }))),
    runsGet: (_: InvokeContext, id: string) =>
      result(async () => views.toRunDetail(await client.request('GET', run(id), { query: { ir: '1' } }))),
    runsCancel: (_: InvokeContext, id: string) =>
      result(async () => {
        log.info('runs', `cancel ${id} requested in the app`);
        return views.toCancelled(await client.request('POST', `${run(id)}/cancel`));
      }),
    runsResume: (_: InvokeContext, id: string) =>
      result(async () => {
        log.info('runs', `resume ${id} requested in the app`);
        return views.toResumed(await client.request('POST', `${run(id)}/resume`), id);
      }),
    runsReplay: (_: InvokeContext, id: string) =>
      result(async () => {
        log.info('runs', `replay ${id} requested in the app`);
        return views.toReplayReport(await client.request('POST', `${run(id)}/replay`, { timeoutMs: 120_000 }));
      }),
    runsWatch: ({ sender }: InvokeContext, id: string) => result(async () => ({ watchId: watches.watch(sender, id) })),
    runsUnwatch: ({ sender }: InvokeContext, watchId: string) => watches.unwatch(sender, watchId),
    approvalsList: () => result(async () => views.toApprovals(await client.request('GET', '/v1/approvals'))),
    approvalsDecide: ({ sender }: InvokeContext, decision: Decision) =>
      result(async () => {
        const grant = presence.consume(sender.id);
        const target = `${decision.runId}/${decision.node}`;
        if (!grant) {
          log.warn('approvals', `refused to ${decision.decision} ${target}: no click or key press in the app just before`);
          throw new EngineRequestError('presence_required', 'Decide with a click or a key press on Approve or Deny.');
        }
        log.info('approvals', `${decision.decision} ${target}, decided in the app`);
        const settle = sessions ? await sessions.beginFromApproval(decision.runId, decision.node, decision.decision) : () => {};
        let result: ReturnType<typeof views.toDecision>;
        try {
          const answer = await client.request('POST', `${run(decision.runId)}/approvals/${encodeURIComponent(decision.node)}`, {
            body: { decision: decision.decision, args_hash: decision.argsHash, resume: true },
            presence: grant,
          });
          result = views.toDecision(answer);
        } catch (error) {
          settle(false);
          throw error;
        }
        settle(result.decision === 'approved');
        return result;
      }),
    capabilitiesList: () => result(async () => views.toCapabilities(await client.request('GET', '/v1/capabilities'))),
    capabilitiesSearch: (_: InvokeContext, search: ToolSearchQuery) =>
      result(async () =>
        views.toToolSearch(
          await client.request('GET', '/v1/capabilities/search', { query: { q: search.query, limit: String(search.limit ?? 50) } }),
        ),
      ),
    modelsList: () =>
      // check=1 asks each model server for its list, which can take a while.
      result(async () => views.toModels(await client.request('GET', '/v1/models', { query: { check: '1' }, timeoutMs: 30_000 }))),
    policyGet: () => result(async () => views.toPolicy(await client.request('GET', '/v1/policy'))),
    runsStart: (_: InvokeContext, request: StartRun) =>
      result(async () => {
        const body: Record<string, unknown> = {
          source: request.source,
          workflow: request.workflow,
          inputs: request.inputs,
          mode: request.mode,
        };
        // Only a real run has a working folder; dry runs touch nothing.
        if (request.mode === 'run' && request.documentId) {
          const workdir = workdirOf(request.documentId);
          if (workdir) body.workdir = workdir;
        }
        const started = views.toStartedRun(await client.request('POST', '/v1/runs', { body }));
        log.info('runs', `${request.mode === 'run' ? 'run' : 'dry run'} ${started.runId} of ${started.workflow} started in the editor`);
        return started;
      }),
    editorCheck: (_: InvokeContext, source: string) =>
      result(async () => views.toCheckResult(await client.request('POST', '/v1/check', { body: { source } }))),
    editorCompile: (_: InvokeContext, source: string) =>
      result(async () => {
        try {
          return views.toCompileResult(await client.request('POST', '/v1/compile', { body: { source } }));
        } catch (error) {
          // Errors in the source are an answer, not a failure: the editor shows them.
          if (error instanceof EngineRequestError && error.code === 'invalid_source') return views.toCompileErrors(error.details);
          throw error;
        }
      }),
  };
}

/**
 * The run event streams the renderer follows. Each belongs to the WebContents that opened it
 * and stops when that page asks, navigates its renderer away (destroyed), or opens too many.
 */
export class RunWatches {
  private next = 1;
  private readonly streams = new Map<string, { stream: RunStream; senderId: number }>();
  private readonly watchedSenders = new Set<number>();

  constructor(
    private readonly client: EngineClient,
    private readonly log: RotatingLog,
    private readonly options: RunStreamOptions & { maxPerSender?: number } = {},
  ) {}

  watch(sender: SenderLike, runId: string): string {
    const watchId = `w${this.next++}`;
    const owned = [...this.streams.entries()].filter(([, s]) => s.senderId === sender.id);
    const max = this.options.maxPerSender ?? 8;
    for (const [id] of owned.slice(0, Math.max(0, owned.length - max + 1))) this.stop(id);
    if (!this.watchedSenders.has(sender.id)) {
      this.watchedSenders.add(sender.id);
      const id = sender.id;
      sender.once('destroyed', () => {
        this.watchedSenders.delete(id);
        for (const [wid, s] of this.streams) if (s.senderId === id) this.stop(wid);
      });
    }
    const emit = (message: RunStreamMessage): void => {
      if (sender.isDestroyed()) return this.stop(watchId);
      sender.send(Events.runStream, RunStreamMessageSchema.parse(message));
      if (message.kind === 'end') this.streams.delete(watchId);
    };
    const stream = new RunStream(this.client, runId, watchId, emit, this.options);
    this.streams.set(watchId, { stream, senderId: sender.id });
    stream.done.catch((error: unknown) => this.log.warn('runs', `event stream for ${runId} failed: ${String(error)}`));
    return watchId;
  }

  unwatch(sender: SenderLike, watchId: string): void {
    const entry = this.streams.get(watchId);
    if (entry && entry.senderId === sender.id) this.stop(watchId);
  }

  stopAll(): void {
    for (const id of [...this.streams.keys()]) this.stop(id);
  }

  get size(): number {
    return this.streams.size;
  }

  private stop(watchId: string): void {
    this.streams.get(watchId)?.stream.stop();
    this.streams.delete(watchId);
  }
}
