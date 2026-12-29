// Approvals (plan section 7.1): one focused view per request. What will happen, the exact
// arguments, why it is asked, and Approve or Deny. The decision goes to the engine only
// with the presence token, which the main process adds only right after a real click or key
// press on these buttons (docs/decisions/0004). "Approve similar" needs engine support and
// is not offered yet.
import { getRouteApi, Link } from '@tanstack/react-router';
import { Check, CircleCheck, CircleX, Inbox, X } from 'lucide-react';
import { useState } from 'react';
import type { Approval, Capability } from '../../../shared/views';
import { ComputerActionPreview, ComputerSessionCard } from '../components/computer-preview';
import { BrowserActionPreview } from '../components/browser-preview';
import { CodePreview } from '../components/code-preview';
import { DiffView } from '../components/diff-view';
import { EventCreatePreview, MailSendPreview } from '../components/mail-preview';
import { ConnectorRequestPreview } from '../components/connector-preview';
import { DocRequestPreview } from '../components/doc-preview';
import { EffectBadge } from '../components/effect-badge';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { ToolIcon } from '../components/tool-icon';
import { ValueTable } from '../components/value-view';
import { Button } from '../components/ui/button';
import { t } from '../i18n';
import { ApiError, useApprovals, useCapabilities, useDecide, useRuns } from '../lib/api';
import { cn } from '../lib/cn';
import { dateTime, timeAgo } from '../lib/format';

const route = getRouteApi('/approvals');

const keyOf = (a: Approval): string => `${a.runId}/${a.node}`;
const nameOf = (capability: string): string => capability.split('@')[0] ?? capability;
/** What a request is called: the capability's name for people; a computer-use session is not a capability. */
const titleOf = (name: string, capability: Capability | undefined): string =>
  name === 'computer.session' ? t('approvals.session.name') : (capability?.displayName ?? name);

function decisionError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'presence_required') return t('approvals.error.presence');
    if (error.code === 'args_changed') return t('approvals.error.changed');
    if (error.code === 'already_decided' || error.code === 'no_approval') return t('approvals.error.decided');
  }
  return error instanceof Error ? error.message : String(error);
}

function Request({ approval, capability, workflow, onDecided }: { approval: Approval; capability: Capability | undefined; workflow: string; onDecided: (text: string, ok: boolean) => void }): React.JSX.Element {
  const decide = useDecide();
  const name = nameOf(approval.capability);
  const send = (decision: 'approve' | 'deny'): void =>
    decide.mutate(
      { runId: approval.runId, node: approval.node, decision, argsHash: approval.argsHash },
      {
        onSuccess: (result) => onDecided(result.decision === 'approved' ? t('approvals.approved') : t('approvals.denied'), true),
        onError: (error) => onDecided(decisionError(error), false),
      },
    );
  return (
    <article aria-labelledby="approval-title" className="flex max-w-3xl flex-col gap-6 p-6" data-testid="approval" data-node={approval.node}>
      <header className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-panel">
            <ToolIcon name={capability?.icon} className="size-5 text-fg-muted" />
          </span>
          <div className="min-w-0">
            <h2 id="approval-title" className="text-xl font-semibold">
              {t('approvals.question', { capability: titleOf(name, capability) })}
            </h2>
            <p className="text-fg-muted">
              {t('approvals.where', { node: approval.node, workflow })} ·{' '}
              <Link to="/runs/$runId" params={{ runId: approval.runId }} search={{ node: approval.node }} className="hover:underline">
                {t('approvals.run', { run: approval.runId })}
              </Link>
            </p>
          </div>
        </div>
      </header>

      <section aria-labelledby="approval-what" className="flex flex-col gap-2">
        <h3 id="approval-what" className="text-sm font-semibold">{t('approvals.what')}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <EffectBadge effect={approval.effect} />
          <span className="text-fg-muted">{t(`effect.${approval.effect}.help`)}</span>
        </div>
        <p>
          {name === 'computer.session' ? t('approvals.session.summary') : (capability?.summary ?? capability?.description ?? name)}{' '}
          <code className="text-sm text-fg-muted">({approval.capability})</code>
        </p>
      </section>

      {approval.preview?.kind === 'diff' && (
        <section aria-labelledby="approval-diff" className="flex flex-col gap-2">
          <h3 id="approval-diff" className="text-sm font-semibold">{t('approvals.diff')}</h3>
          {approval.preview.created && <p className="text-fg-muted">{t('approvals.diff.new', { path: approval.preview.path })}</p>}
          <DiffView diff={approval.preview.diff} path={approval.preview.path} />
          {approval.preview.truncated && <p className="text-xs text-fg-subtle">{t('approvals.diff.truncated')}</p>}
        </section>
      )}

      {approval.preview?.kind === 'computer' && (
        <section aria-labelledby="approval-computer" className="flex flex-col gap-2">
          <h3 id="approval-computer" className="text-sm font-semibold">{t('approvals.computer')}</h3>
          <ComputerActionPreview preview={approval.preview} />
        </section>
      )}

      {approval.preview?.kind === 'browser' && (
        <section aria-labelledby="approval-browser" className="flex flex-col gap-2">
          <h3 id="approval-browser" className="text-sm font-semibold">{t('approvals.browser')}</h3>
          <BrowserActionPreview preview={approval.preview} />
        </section>
      )}

      {approval.preview?.kind === 'mail' && (
        <section aria-labelledby="approval-mail" className="flex flex-col gap-2">
          <h3 id="approval-mail" className="text-sm font-semibold">{t('approvals.mail')}</h3>
          <MailSendPreview preview={approval.preview} />
        </section>
      )}

      {approval.preview?.kind === 'event' && (
        <section aria-labelledby="approval-event" className="flex flex-col gap-2">
          <h3 id="approval-event" className="text-sm font-semibold">{t('approvals.event')}</h3>
          <EventCreatePreview preview={approval.preview} />
        </section>
      )}

      {(approval.preview?.kind === 'command' || approval.preview?.kind === 'new_project' || approval.preview?.kind === 'push') && (
        <section aria-labelledby="approval-code" className="flex flex-col gap-2">
          <h3 id="approval-code" className="text-sm font-semibold">{t('approvals.code')}</h3>
          <CodePreview preview={approval.preview} />
        </section>
      )}

      {approval.preview?.kind === 'connector' && (
        <section aria-labelledby="approval-connector" className="flex flex-col gap-2">
          <h3 id="approval-connector" className="text-sm font-semibold">{t('approvals.connector')}</h3>
          <ConnectorRequestPreview preview={approval.preview} />
        </section>
      )}

      {approval.preview?.kind === 'document' && (
        <section aria-labelledby="approval-document" className="flex flex-col gap-2">
          <h3 id="approval-document" className="text-sm font-semibold">{t('approvals.document')}</h3>
          <DocRequestPreview preview={approval.preview} />
        </section>
      )}

      {approval.preview?.kind === 'computer-session' && (
        <section aria-labelledby="approval-session" className="flex flex-col gap-2">
          <h3 id="approval-session" className="text-sm font-semibold">{t('approvals.session')}</h3>
          <ComputerSessionCard preview={approval.preview} />
        </section>
      )}

      <section aria-labelledby="approval-args" className="flex flex-col gap-2">
        <h3 id="approval-args" className="text-sm font-semibold">{t('approvals.args')}</h3>
        {Object.keys(approval.args).length === 0 ? (
          <p className="text-fg-muted">{t('approvals.noArgs')}</p>
        ) : (
          <div className="rounded-lg border border-line px-3">
            <ValueTable values={approval.args} label={t('approvals.args')} />
          </div>
        )}
        <p className="text-xs text-fg-subtle">
          {t('approvals.fingerprint')}: <code title={approval.argsHash}>{approval.argsHash.slice(0, 16)}</code>
        </p>
      </section>

      <section aria-labelledby="approval-why" className="flex flex-col gap-2">
        <h3 id="approval-why" className="text-sm font-semibold">{t('approvals.why')}</h3>
        <p className="text-fg-muted">{approval.reason ?? t('approvals.why.default', { capability: name })}</p>
        <p className="text-sm text-fg-subtle" title={dateTime(approval.requestedAt)}>
          {t('approvals.requested', { time: timeAgo(approval.requestedAt) })}
        </p>
      </section>

      <div className="flex items-center gap-2 border-t border-line pt-4">
        <Button variant="primary" onClick={() => send('approve')} disabled={decide.isPending}>
          <Check aria-hidden="true" />
          {t('approvals.approve')}
        </Button>
        <Button variant="danger" onClick={() => send('deny')} disabled={decide.isPending}>
          <X aria-hidden="true" />
          {t('approvals.deny')}
        </Button>
      </div>
    </article>
  );
}

export function ApprovalsScreen(): React.JSX.Element {
  const approvals = useApprovals();
  const runs = useRuns();
  const capabilities = useCapabilities();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [outcome, setOutcome] = useState<{ text: string; ok: boolean } | null>(null);
  const workflowOf = new Map((runs.data ?? []).map((r) => [r.id, r.workflow]));
  const capabilityOf = new Map((capabilities.data ?? []).map((c) => [c.name, c]));

  return (
    <Page title={t('approvals.title')} scroll={false}>
      <QueryView query={approvals}>
        {(items) => {
          const outcomeBar = outcome && (
            <p
              role="status"
              data-testid="approval-outcome"
              className={cn('flex items-center gap-2 border-b border-line px-6 py-2.5', outcome.ok ? 'bg-success-subtle text-success' : 'bg-danger-subtle text-danger')}
            >
              {outcome.ok ? <CircleCheck aria-hidden="true" className="size-4" /> : <CircleX aria-hidden="true" className="size-4" />}
              {outcome.text}
            </p>
          );
          if (items.length === 0) {
            return (
              <>
                {outcomeBar}
                <EmptyState icon={Inbox} title={t('approvals.empty.title')}>
                  {t('approvals.empty.body')}
                </EmptyState>
              </>
            );
          }
          const forRun = search.run ? items.filter((a) => a.runId === search.run) : [];
          const selected =
            items.find((a) => a.runId === search.run && a.node === search.node) ?? forRun[0] ?? items[0]!;
          return (
            <div className="flex h-full min-h-0 flex-col">
              {outcomeBar}
              <div className="flex min-h-0 flex-1">
                <nav aria-label={t('approvals.list')} className="w-72 shrink-0 overflow-auto border-r border-line bg-panel p-2 max-[1000px]:w-56">
                  <ul className="flex flex-col gap-1">
                    {items.map((a) => {
                      const active = keyOf(a) === keyOf(selected);
                      return (
                        <li key={keyOf(a)}>
                          <button
                            type="button"
                            aria-current={active ? 'true' : undefined}
                            onClick={() => {
                              setOutcome(null);
                              void navigate({ search: { run: a.runId, node: a.node }, replace: true });
                            }}
                            className={cn(
                              'flex w-full flex-col items-start gap-1 rounded-md border px-3 py-2 text-left',
                              active ? 'border-line-strong bg-canvas shadow-sm' : 'border-transparent hover:bg-hover',
                            )}
                          >
                            <span className="flex w-full items-center gap-2">
                              <span className="min-w-0 flex-1 truncate font-medium">{titleOf(nameOf(a.capability), capabilityOf.get(nameOf(a.capability)))}</span>
                              <EffectBadge effect={a.effect} />
                            </span>
                            <span className="w-full truncate text-sm text-fg-muted">
                              {workflowOf.get(a.runId) ?? a.runId} · {a.node}
                            </span>
                            <span className="text-xs text-fg-subtle">{timeAgo(a.requestedAt)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </nav>
                <div className="min-w-0 flex-1 overflow-auto">
                  <Request
                    key={keyOf(selected)}
                    approval={selected}
                    capability={capabilityOf.get(nameOf(selected.capability))}
                    workflow={workflowOf.get(selected.runId) ?? selected.runId}
                    onDecided={(text, ok) => setOutcome({ text, ok })}
                  />
                </div>
              </div>
            </div>
          );
        }}
      </QueryView>
    </Page>
  );
}
