// Home (plan section 7.1): pending approvals, recent runs, setup health.
import { Link } from '@tanstack/react-router';
import { ChevronRight, CircleCheck, CircleX, Hand, ListTree, Sparkles, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { EffectBadge } from '../components/effect-badge';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { StatusBadge } from '../components/status-badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { t, tDynamic, tn } from '../i18n';
import { useApprovals, useCapabilities, useModels, usePolicy, useRuns } from '../lib/api';
import { useEngineReady, useEngineStatus } from '../lib/engine';
import { timeAgo } from '../lib/format';
import { useSetupView } from '../lib/setup';

function SetupRow({ label, ok, value }: { label: string; ok: boolean | null; value: ReactNode }): React.JSX.Element {
  const Icon = ok === null ? TriangleAlert : ok ? CircleCheck : CircleX;
  const tone = ok === null ? 'text-warning' : ok ? 'text-success' : 'text-danger';
  return (
    <li className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-0">
      <Icon aria-hidden="true" className={`size-4 shrink-0 ${tone}`} />
      <span className="w-20 shrink-0 font-medium">{label}</span>
      <span className="min-w-0 truncate text-fg-muted">{value}</span>
    </li>
  );
}

function Setup(): React.JSX.Element {
  const engine = useEngineStatus();
  const ready = useEngineReady();
  const models = useModels();
  const policy = usePolicy();
  const setup = useSetupView();
  const roles = models.data?.roles.length ?? 0;
  const view = setup.data;
  const notReady = view && view.status !== 'ready';
  // Models and policy come from the engine; while it is down they wait for it, not load.
  const pending = ready ? t('app.loading') : t('home.setup.needsEngine');
  return (
    <Card aria-labelledby="home-setup">
      <CardHeader
        id="home-setup"
        title={t('home.setup')}
        actions={
          <Button asChild size="sm" variant="ghost">
            <Link to="/settings">{t('home.setup.details')}</Link>
          </Button>
        }
      />
      <ul>
        <SetupRow
          label={t('home.setup.engine')}
          ok={engine?.state === 'ready' ? true : engine?.state === 'failed' ? false : null}
          value={
            engine?.state === 'ready' && engine.version
              ? t('engine.version', { version: engine.version, irVersion: engine.irVersion ?? '' })
              : t(`engine.state.${engine?.state ?? 'starting'}`)
          }
        />
        <SetupRow
          label={t('home.setup.models')}
          ok={models.data ? (roles > 0 ? models.data.roles.every((r) => r.available !== false) : null) : null}
          value={models.data ? (roles > 0 ? tn('home.setup.models.some', roles) : t('home.setup.models.none')) : pending}
        />
        <SetupRow
          label={t('home.setup.policy')}
          ok={policy.data ? !policy.data.problem : null}
          value={policy.data ? (policy.data.problem ? t('home.setup.policy.problem') : t('home.setup.policy.ok')) : pending}
        />
        {view && view.ollama.mode !== 'none' && (
          <SetupRow
            label={t('home.setup.ollama')}
            ok={view.ollama.state === 'running' ? true : view.ollama.state === 'failed' ? false : null}
            value={view.ollama.mode === 'existing' ? t('setup.ollama.existing') : t(`setup.service.${view.ollama.state}`)}
          />
        )}
        {view && view.postgres.state !== 'absent' && (
          <SetupRow
            label={t('home.setup.postgres')}
            ok={view.postgres.state === 'running' ? true : view.postgres.state === 'failed' ? false : null}
            value={`PostgreSQL ${view.postgres.version ?? ''}: ${t(`setup.service.${view.postgres.state}`)}`}
          />
        )}
      </ul>
      {notReady && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3" data-testid="home-setup-prompt">
          <p className="text-sm text-fg-muted">{view.status === 'incomplete' ? t('home.setup.promptIncomplete') : t('home.setup.prompt')}</p>
          <Button asChild size="sm" variant="primary">
            <Link to="/setup">
              <Sparkles aria-hidden="true" />
              {view.status === 'incomplete' ? t('home.setup.finish') : t('home.setup.start')}
            </Link>
          </Button>
        </div>
      )}
    </Card>
  );
}

export function HomeScreen(): React.JSX.Element {
  const approvals = useApprovals();
  const runs = useRuns();
  const capabilities = useCapabilities();
  const workflowOf = new Map((runs.data ?? []).map((r) => [r.id, r.workflow]));
  const displayName = (capability: string): string => {
    const name = capability.split('@')[0] ?? capability;
    return capabilities.data?.find((c) => c.name === name)?.displayName ?? name;
  };
  return (
    <Page title={t('home.title')}>
      <div className="mx-auto grid max-w-6xl gap-4 p-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card aria-labelledby="home-approvals">
            <CardHeader
              id="home-approvals"
              title={t('home.approvals')}
              actions={
                <Button asChild size="sm" variant="ghost">
                  <Link to="/approvals">{t('home.approvals.all')}</Link>
                </Button>
              }
            />
            <QueryView query={approvals}>
              {(items) =>
                items.length === 0 ? (
                  <EmptyState icon={Hand} title={t('home.approvals.empty')} className="py-6" />
                ) : (
                  <ul>
                    {items.slice(0, 3).map((a) => (
                      <li key={`${a.runId}/${a.node}`} className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-0">
                        <EffectBadge effect={a.effect} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium">{displayName(a.capability)}</p>
                          <p className="truncate text-sm text-fg-muted">
                            {t('approvals.where', { node: a.node, workflow: workflowOf.get(a.runId) ?? a.runId })}
                          </p>
                        </div>
                        <Button asChild size="sm" variant="primary">
                          <Link to="/approvals" search={{ run: a.runId, node: a.node }}>
                            {t('home.review')}
                          </Link>
                        </Button>
                      </li>
                    ))}
                  </ul>
                )
              }
            </QueryView>
          </Card>
          <Card aria-labelledby="home-runs">
            <CardHeader
              id="home-runs"
              title={t('home.runs')}
              actions={
                <Button asChild size="sm" variant="ghost">
                  <Link to="/runs">{t('home.runs.all')}</Link>
                </Button>
              }
            />
            <QueryView query={runs}>
              {(items) =>
                items.length === 0 ? (
                  <EmptyState icon={ListTree} title={t('runs.empty')} className="py-6" />
                ) : (
                  <ul>
                    {items.slice(0, 6).map((r) => (
                      <li key={r.id} className="border-b border-line last:border-0">
                        <Link
                          to="/runs/$runId"
                          params={{ runId: r.id }}
                          className="flex items-center gap-3 px-4 py-2.5 hover:bg-hover"
                        >
                          <StatusBadge state={r.status} />
                          <span className="min-w-0 flex-1 truncate font-medium">{r.workflow}</span>
                          <span className="hidden text-sm text-fg-subtle sm:inline">{tDynamic(`mode.${r.mode}`, r.mode)}</span>
                          <span className="w-28 shrink-0 text-right text-sm text-fg-subtle">{timeAgo(r.createdAt)}</span>
                          <ChevronRight aria-hidden="true" className="size-4 text-fg-subtle" />
                        </Link>
                      </li>
                    ))}
                  </ul>
                )
              }
            </QueryView>
          </Card>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Setup />
        </div>
      </div>
    </Page>
  );
}
