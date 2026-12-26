// The Workspace's Agent panel (docs/desktop-app.md, "Coding agent"): a conversation with the
// coding agent about the open folder. Each request is an engine run of coding_agent.ael; the
// panel follows its events and shows each step. The agent's edits (as diffs), commits and
// commands wait for approval, decided here with Approve or Deny like on the Approvals screen:
// the main process sends the decision only right after a real click or key press.
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Ban, Check, CircleCheck, CircleStop, CircleX, Eraser, Eye, Hand, LoaderCircle, Send, ShieldCheck, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { isPlainCommand, type AgentInfo, type AgentTurn } from '../../../shared/workspace';
import type { Approval, Capability, NodeRow } from '../../../shared/views';
import { ToolIcon } from '../components/tool-icon';
import { DiffView } from '../components/diff-view';
import { ValueTable } from '../components/value-view';
import { Button } from '../components/ui/button';
import { t } from '../i18n';
import { ApiError, unwrap, useCapabilities, useDecide, useRun, keys } from '../lib/api';
import { agentKey, useAgentInfo, workspaceKey } from '../lib/workspace';
import { agentItems, keyArgument, type AgentItem, type AgentStep } from '../run/agent-steps';
import { useRunEvents } from '../run/use-run-events';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const nameOf = (capability: string): string => capability.split('@')[0] ?? capability;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function decisionError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'presence_required') return t('approvals.error.presence');
    if (error.code === 'args_changed') return t('approvals.error.changed');
    if (error.code === 'already_decided' || error.code === 'no_approval') return t('approvals.error.decided');
  }
  return message(error);
}

/** Previews the agent asked for that this window already opened (one tab per request). */
const openedPreviews = new Set<string>();

function InlineApproval({ approval, info, onDecided, onError }: { approval: Approval; info: AgentInfo; onDecided(): void; onError(text: string): void }): React.JSX.Element {
  const decide = useDecide();
  const client = useQueryClient();
  const [ruleAdded, setRuleAdded] = useState(false);
  const name = nameOf(approval.capability);
  const command = typeof approval.args.command === 'string' ? approval.args.command : '';
  const rule = command.trim().split(/[ \t]+/).join(' ');
  const send = (decision: 'approve' | 'deny'): void =>
    decide.mutate({ runId: approval.runId, node: approval.node, decision, argsHash: approval.argsHash }, { onSuccess: onDecided, onError: (e) => onError(decisionError(e)) });
  const alwaysAllow = async (): Promise<void> => {
    try {
      const next = await unwrap(window.ael.workspace.agent.allowCommand(rule));
      client.setQueryData(agentKey(next.folder), next);
      setRuleAdded(true);
    } catch (error) {
      onError(decisionError(error));
    }
  };

  let title: string;
  let body: React.ReactNode;
  if (name === 'workspace.edit') {
    const diff = approval.preview?.kind === 'diff' ? approval.preview : undefined;
    const path = diff?.path ?? String(approval.args.path ?? '');
    title = t(diff?.created ? 'workspace.agent.approve.create' : 'workspace.agent.approve.edit', { path });
    body = diff ? (
      <>
        <DiffView diff={diff.diff} path={path} />
        {diff.truncated && <p className="text-xs text-fg-subtle">{t('workspace.agent.approve.truncated')}</p>}
      </>
    ) : (
      <ValueTable values={approval.args} label={t('approvals.args')} />
    );
  } else if (name === 'terminal.run') {
    title = t('workspace.agent.approve.run');
    body = (
      <>
        <pre tabIndex={0} className="overflow-auto rounded-md border border-line bg-canvas px-2 py-1.5 font-mono text-xs whitespace-pre-wrap">{command}</pre>
        {typeof approval.args.cwd === 'string' && <p className="truncate text-xs text-fg-subtle">{t('workspace.agent.approve.cwd', { cwd: approval.args.cwd })}</p>}
      </>
    );
  } else if (name === 'git.commit') {
    title = t('workspace.agent.approve.commit');
    body = <pre tabIndex={0} className="overflow-auto rounded-md border border-line bg-canvas px-2 py-1.5 font-mono text-xs whitespace-pre-wrap">{String(approval.args.message ?? '')}</pre>;
  } else {
    title = t('workspace.agent.approve.other', { capability: name });
    body = <ValueTable values={approval.args} label={t('approvals.args')} />;
  }
  const canAlwaysAllow = name === 'terminal.run' && !info.rules.includes(rule);
  return (
    <div role="group" aria-label={title} data-testid="agent-approval" data-capability={name} className="mt-1 flex flex-col gap-2 rounded-md border border-warning bg-warning-subtle p-2.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <Hand aria-hidden="true" className="size-4 text-warning" />
        {title}
      </p>
      {body}
      {ruleAdded && (
        <p role="status" className="text-xs text-fg-muted">
          {t('workspace.agent.alwaysAllow.done')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="primary" onClick={() => send('approve')} disabled={decide.isPending}>
          <Check aria-hidden="true" />
          {t('approvals.approve')}
        </Button>
        <Button size="sm" variant="danger" onClick={() => send('deny')} disabled={decide.isPending}>
          <X aria-hidden="true" />
          {t('approvals.deny')}
        </Button>
        {canAlwaysAllow && !ruleAdded && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void alwaysAllow()}
            disabled={!isPlainCommand(rule)}
            title={isPlainCommand(rule) ? undefined : t('workspace.agent.alwaysAllow.why')}
          >
            <ShieldCheck aria-hidden="true" />
            {t('workspace.agent.alwaysAllow')}
          </Button>
        )}
      </div>
    </div>
  );
}

function StateIcon({ step }: { step: AgentStep }): React.JSX.Element | null {
  switch (step.state) {
    case 'running':
      return <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin text-fg-muted" />;
    case 'waiting':
      return <Hand aria-hidden="true" className="size-3.5 text-warning" />;
    case 'done':
      return <Check aria-hidden="true" className="size-3.5 text-success" />;
    case 'failed':
      return <CircleX aria-hidden="true" className="size-3.5 text-danger" />;
    case 'denied':
    case 'cancelled':
      return <Ban aria-hidden="true" className="size-3.5 text-fg-subtle" />;
  }
}

function StepRow({
  step,
  row,
  capability,
  approval,
  info,
  onDecided,
  onError,
  onPreview,
}: {
  step: AgentStep;
  row: NodeRow | undefined;
  capability: Capability | undefined;
  approval: Approval | undefined;
  info: AgentInfo;
  onDecided(): void;
  onError(text: string): void;
  onPreview(url: string): void;
}): React.JSX.Element {
  const key = keyArgument(step.tool, step.args);
  const result = isRecord(row?.result) ? row.result : undefined;
  const command = step.tool === 'terminal.run';
  const output = step.output || (command && typeof result?.output === 'string' ? result.output : '');
  return (
    <li data-testid="agent-step" data-tool={step.tool} data-state={step.state} className="flex flex-col gap-1 py-1.5">
      <div className="flex items-center gap-2 text-sm">
        <ToolIcon name={capability?.icon} className="size-3.5 text-fg-muted" />
        <span className="min-w-0 flex-1 truncate">
          {capability?.displayName ?? step.tool}
          {key && !command && <span className="ml-1.5 font-mono text-xs text-fg-muted">{key}</span>}
        </span>
        <StateIcon step={step} />
      </div>
      {command && key && <code className="block truncate rounded bg-panel px-1.5 py-0.5 font-mono text-xs" title={key}>$ {key}</code>}
      {command && output && (
        <pre tabIndex={0} data-testid="agent-output" className="max-h-48 overflow-auto rounded-md border border-line bg-canvas px-2 py-1 font-mono text-xs whitespace-pre-wrap text-fg-muted">
          {output}
        </pre>
      )}
      {command && result && (
        <p className="text-xs text-fg-subtle">
          {result.timed_out === true ? t('workspace.agent.step.timedOut') : t('workspace.agent.step.exit', { code: String(result.exit_code ?? '?') })}
        </p>
      )}
      {step.state === 'denied' && <p className="text-xs text-fg-subtle">{t('workspace.agent.step.denied')}</p>}
      {step.state === 'failed' && <p className="text-xs text-danger">{t('workspace.agent.step.failed', { error: step.error ?? '' })}</p>}
      {step.preview && (
        <Button size="sm" variant="ghost" className="-ml-2 self-start" onClick={() => onPreview(step.preview!)}>
          <Eye aria-hidden="true" />
          {t('workspace.agent.step.openPreview')}
        </Button>
      )}
      {approval && <InlineApproval approval={approval} info={info} onDecided={onDecided} onError={onError} />}
    </li>
  );
}

function TurnView({ turn, info, onError }: { turn: AgentTurn; info: AgentInfo; onError(text: string): void }): React.JSX.Element {
  const client = useQueryClient();
  const run = useRun(turn.runId);
  const [epoch, setEpoch] = useState(0);
  const { events, state } = useRunEvents(turn.runId, epoch);
  const capabilities = useCapabilities();
  const capabilityOf = useMemo(() => new Map((capabilities.data ?? []).map((c) => [c.name, c])), [capabilities.data]);
  const items: AgentItem[] = useMemo(() => agentItems(events), [events]);
  const detail = run.data;
  const active = detail?.run.active === true;

  // A run resumed after its stream ended (an approval): follow it again from the start.
  const followed = useRef(0);
  useEffect(() => {
    if (state === 'ended' && active && run.dataUpdatedAt !== followed.current) {
      followed.current = run.dataUpdatedAt;
      setEpoch((n) => n + 1);
    }
  }, [state, active, run.dataUpdatedAt]);
  const decided = (): void => {
    // The engine resumes the run once its last approval is decided, which can take a moment.
    for (const ms of [300, 1200, 3000]) setTimeout(() => void client.invalidateQueries({ queryKey: keys.run(turn.runId), exact: true }), ms);
  };

  const openPreview = (url: string): void => {
    void unwrap(window.ael.workspace.openPreview(url))
      .then((next) => client.setQueryData(workspaceKey, next))
      .catch((error: unknown) => onError(message(error)));
  };
  // A preview the agent asks for opens in a tab while the run works; later the step keeps a button.
  useEffect(() => {
    if (!active) return;
    for (const item of items) {
      if (item.kind !== 'call' || !item.preview) continue;
      const id = `${turn.runId}/${item.node}`;
      if (openedPreviews.has(id)) continue;
      openedPreviews.add(id);
      openPreview(item.preview);
    }
    // openPreview uses only stable values.
  }, [items, active, turn.runId]);

  const rowOf = new Map((detail?.nodes ?? []).map((n) => [n.path, n]));
  const pending = new Map((detail?.approvals ?? []).filter((a) => a.status === 'pending').map((a) => [a.node, a]));
  const working = items.some((i) => i.kind === 'call' && (i.state === 'running' || i.state === 'waiting'));
  const status = detail?.run.status;
  const outputs = isRecord(detail?.outputs) ? detail.outputs : undefined;
  const files = Array.isArray(outputs?.files) ? outputs.files.filter((f): f is string => typeof f === 'string') : [];

  let end: React.ReactNode = null;
  if (status === 'running' && !working) {
    end = (
      <p role="status" className="flex items-center gap-2 text-sm text-fg-muted">
        <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
        {t('workspace.agent.thinking')}
      </p>
    );
  } else if (status === 'succeeded') {
    end = (
      <div data-testid="agent-result" className="flex flex-col gap-1.5 rounded-md bg-panel p-2.5">
        <p className="flex items-center gap-1.5 text-sm font-semibold text-success">
          <CircleCheck aria-hidden="true" className="size-4" />
          {t('workspace.agent.done')}
        </p>
        {typeof outputs?.summary === 'string' && <p className="text-sm whitespace-pre-wrap">{outputs.summary}</p>}
        {files.length > 0 && (
          <div className="text-sm">
            <p className="text-xs font-medium text-fg-muted">{t('workspace.agent.files')}</p>
            <ul className="font-mono text-xs">
              {files.map((f) => (
                <li key={f} className="truncate">
                  {f}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  } else if (status === 'failed') {
    const model = detail?.run.error?.type === 'ModelUnavailable';
    end = (
      <p role="alert" data-testid="agent-failed" className="text-sm text-danger">
        {model ? t('workspace.agent.failed.model') : t('workspace.agent.failed', { error: detail?.run.error?.message ?? '' })}
      </p>
    );
  } else if (status === 'cancelled') {
    end = <p className="text-sm text-fg-muted">{t('workspace.agent.cancelled')}</p>;
  } else if (status === 'waiting' && pending.size > 0) {
    end = <p className="text-sm font-medium text-warning">{t('workspace.agent.waiting')}</p>;
  }

  return (
    <li data-testid="agent-turn" data-status={status ?? 'loading'} className="flex flex-col gap-1.5 border-b border-line px-3 py-3 last:border-0">
      <div className="flex flex-col gap-0.5 rounded-md bg-accent-subtle px-2.5 py-1.5">
        <span className="text-xs font-medium text-fg-muted">{t('workspace.agent.you')}</span>
        <p className="text-sm whitespace-pre-wrap">{turn.request}</p>
      </div>
      <ul className="flex flex-col divide-y divide-line">
        {items.map((item) =>
          item.kind === 'call' ? (
            <StepRow
              key={item.node}
              step={item}
              row={rowOf.get(item.node)}
              capability={capabilityOf.get(item.tool)}
              approval={pending.get(item.node)}
              info={info}
              onDecided={decided}
              onError={onError}
              onPreview={openPreview}
            />
          ) : (
            <li key={`note-${item.turn}`} className="py-1.5 text-xs text-fg-subtle">
              {t('workspace.agent.rejected', { problem: item.problem })}
            </li>
          ),
        )}
      </ul>
      {end}
      <Link to="/runs/$runId" params={{ runId: turn.runId }} className="self-start text-xs text-fg-subtle hover:underline">
        {t('workspace.agent.openRun')}
      </Link>
    </li>
  );
}

export function AgentPanel({ folder, name, onClose, onError }: { folder: string; name: string; onClose(): void; onError(text: string): void }): React.JSX.Element {
  const client = useQueryClient();
  const query = useAgentInfo(folder, true);
  const info = query.data;
  const headingId = useId();
  const list = useRef<HTMLDivElement>(null);
  const [request, setRequest] = useState('');
  const [sending, setSending] = useState(false);
  const last = info?.turns.at(-1);
  const lastRun = useRun(last?.runId ?? '', last !== undefined);
  const lastStatus = lastRun.data?.run.status;
  const working = last !== undefined && (lastRun.data === undefined ? lastRun.isPending : lastRun.data.run.active || lastStatus === 'running' || lastStatus === 'waiting');

  const call = async (work: () => Promise<AgentInfo>): Promise<boolean> => {
    try {
      const next = await work();
      client.setQueryData(agentKey(next.folder), next);
      return true;
    } catch (error) {
      onError(decisionError(error));
      return false;
    }
  };
  const agent = window.ael.workspace.agent;
  const send = async (): Promise<void> => {
    const text = request.trim();
    if (!text || working || sending) return;
    setSending(true);
    if (await call(() => unwrap(agent.send(text)))) setRequest('');
    setSending(false);
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void send();
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void send();
    }
  };

  // Keep the newest step in view while the person has not scrolled up.
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    let stick = true;
    const onScroll = (): void => {
      stick = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    };
    const observer = new MutationObserver(() => {
      if (stick) el.scrollTop = el.scrollHeight;
    });
    el.scrollTop = el.scrollHeight;
    el.addEventListener('scroll', onScroll);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, [info?.allowed, folder]);

  let body: React.ReactNode;
  if (!info) {
    body = query.error ? (
      <p role="alert" className="px-3 py-4 text-sm text-danger">
        {message(query.error)}
      </p>
    ) : (
      <p className="px-3 py-4">
        <LoaderCircle aria-hidden="true" className="size-4 animate-spin text-fg-muted" />
      </p>
    );
  } else if (!info.allowed) {
    body = (
      <div data-testid="agent-intro" className="flex flex-col gap-3 px-3 py-4">
        <h3 className="font-semibold">{t('workspace.agent.intro.title')}</h3>
        <p className="text-sm text-fg-muted">{t('workspace.agent.intro.body', { name })}</p>
        {info.problem ? (
          <p role="alert" className="text-sm text-danger">
            {info.problem}
          </p>
        ) : (
          <Button variant="primary" className="self-start" onClick={() => void call(() => unwrap(agent.allowFolder()))}>
            <ShieldCheck aria-hidden="true" />
            {t('workspace.agent.allow')}
          </Button>
        )}
        <p className="text-xs text-fg-subtle">{t('workspace.agent.allow.note')}</p>
      </div>
    );
  } else if (info.turns.length === 0) {
    body = <p className="px-3 py-4 text-sm text-fg-muted">{t('workspace.agent.empty')}</p>;
  } else {
    body = (
      <ul className="flex flex-col">
        {info.turns.map((turn) => (
          <TurnView key={turn.id} turn={turn} info={info} onError={onError} />
        ))}
      </ul>
    );
  }

  return (
    <aside aria-labelledby={headingId} data-testid="workspace-agent" className="flex w-[26rem] shrink-0 flex-col border-l border-line bg-canvas max-[1100px]:w-80">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-line pl-3 pr-1">
        <h2 id={headingId} className="text-sm font-semibold">
          {t('workspace.agent')}
        </h2>
        <div className="flex items-center">
          {info?.allowed && (
            <Button variant="ghost" size="icon" aria-label={t('workspace.agent.clear')} title={t('workspace.agent.clear')} onClick={() => void call(() => unwrap(agent.clear()))} disabled={!info.turns.length || working}>
              <Eraser aria-hidden="true" />
            </Button>
          )}
          <Button variant="ghost" size="icon" aria-label={t('workspace.agent.close')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-auto">
        {body}
      </div>
      {info?.allowed && (
        <form onSubmit={submit} className="flex flex-col gap-1.5 border-t border-line p-3">
          <label htmlFor={`${headingId}-request`} className="text-xs font-medium text-fg-muted">
            {t('workspace.agent.request')}
          </label>
          <textarea
            id={`${headingId}-request`}
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            onKeyDown={keyDown}
            rows={3}
            maxLength={20_000}
            placeholder={t('workspace.agent.requestHint')}
            className="w-full resize-y rounded-md border border-line-strong bg-canvas px-2.5 py-1.5 text-sm placeholder:text-fg-subtle focus-visible:outline-2 focus-visible:outline-accent"
          />
          {working && <p className="text-xs text-fg-muted">{t('workspace.agent.busy')}</p>}
          {info.rules.length > 0 && <p className="truncate text-xs text-fg-subtle" title={info.rules.join('\n')}>{t('workspace.agent.rules', { rules: info.rules.join(', ') })}</p>}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-fg-subtle">{t('workspace.agent.sendKeys')}</span>
            {working && last ? (
              <Button variant="danger" onClick={() => void call(() => unwrap(agent.stop(last.id)))}>
                <CircleStop aria-hidden="true" />
                {t('workspace.agent.stop')}
              </Button>
            ) : (
              <Button type="submit" variant="primary" disabled={!request.trim() || sending}>
                <Send aria-hidden="true" />
                {t('workspace.agent.send')}
              </Button>
            )}
          </div>
        </form>
      )}
    </aside>
  );
}
