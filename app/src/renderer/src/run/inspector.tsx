// The node inspector: what the selected step is, its arguments as written in the workflow,
// and what happened when it ran (state, attempts, duration, result, error, checks).
import { Link } from '@tanstack/react-router';
import { Hand, MousePointerClick } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Approval, GraphNode, NodeRow } from '../../../shared/views';
import { EffectBadge } from '../components/effect-badge';
import { EmptyState } from '../components/states';
import { StatusBadge } from '../components/status-badge';
import { ValueView } from '../components/value-view';
import { Button } from '../components/ui/button';
import { t, tDynamic, tn } from '../i18n';
import { duration } from '../lib/format';
import type { NodeStatus } from './layout';

function Section({ title, children }: { title: string; children: ReactNode }): React.JSX.Element {
  return (
    <section className="border-b border-line px-4 py-3 last:border-0">
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-fg-subtle uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Facts({ items }: { items: [string, ReactNode][] }): React.JSX.Element {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      {items.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-fg-muted">{label}</dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function RowDetails({ row, many }: { row: NodeRow; many: boolean }): React.JSX.Element {
  const facts: [string, ReactNode][] = [[t('inspector.attempts'), row.attempts]];
  if (row.startedMs !== undefined && row.finishedMs !== undefined) facts.push([t('inspector.duration'), duration(row.finishedMs - row.startedMs)]);
  return (
    <div className="flex flex-col gap-2">
      {many && (
        <div className="flex items-center gap-2">
          <code className="text-sm">{row.path}</code>
          <StatusBadge state={row.state} kind="node" />
        </div>
      )}
      <Facts items={facts} />
      {row.error && (
        <div>
          <p className="mb-1 text-sm font-medium text-danger">{t('inspector.error')}</p>
          <ValueView value={`${row.error.type}: ${row.error.message}`} />
        </div>
      )}
      {row.result !== undefined && (
        <div>
          <p className="mb-1 text-sm font-medium">{t('inspector.result')}</p>
          <ValueView value={row.result} />
        </div>
      )}
    </div>
  );
}

export function Inspector({
  node,
  status,
  approvals,
  runId,
}: {
  node: GraphNode | null;
  status: NodeStatus | undefined;
  approvals: Approval[];
  runId: string;
}): React.JSX.Element {
  if (!node) return <EmptyState icon={MousePointerClick} title={t('inspector.empty')} className="py-16" />;
  const rows = status?.rows ?? [];
  const pending = approvals.filter((a) => a.status === 'pending' && rows.some((r) => r.path === a.node));
  const facts: [string, ReactNode][] = [];
  if (node.call) facts.push([t('inspector.call'), <code key="c" className="break-all">{node.call.version ? `${node.call.name}@${node.call.version}` : node.call.name}</code>]);
  if (node.retryAttempts !== undefined && node.retryAttempts > 1) facts.push([t('inspector.retry'), node.retryAttempts]);
  if (node.timeoutMs !== undefined) facts.push([t('inspector.timeout'), duration(node.timeoutMs)]);
  return (
    <div data-testid="inspector" data-node={node.id}>
      <header className="flex flex-col gap-2 border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-md font-semibold">{node.id}</h2>
          <span className="text-sm text-fg-muted">{tDynamic(`kind.${node.kind}`, node.kind)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge state={status?.state ?? 'pending'} kind="node" />
          {node.effect && node.kind === 'step' && <EffectBadge effect={node.effect} />}
          {rows.length > 1 && <span className="text-sm text-fg-muted">{tn('inspector.iterations', rows.length)}</span>}
        </div>
        {node.description && <p className="text-sm text-fg-muted">{node.description}</p>}
      </header>
      {pending.length > 0 && (
        <div className="flex items-center gap-3 border-b border-line bg-warning-subtle px-4 py-3">
          <Hand aria-hidden="true" className="size-4 shrink-0 text-warning" />
          <p className="flex-1 text-sm">{t('inspector.approval')}</p>
          <Button asChild size="sm" variant="primary">
            <Link to="/approvals" search={{ run: runId, node: pending[0]!.node }}>
              {t('home.review')}
            </Link>
          </Button>
        </div>
      )}
      {facts.length > 0 && (
        <Section title={t('inspector.call')}>
          <Facts items={facts} />
        </Section>
      )}
      {node.expr && (
        <Section
          title={
            node.kind === 'if'
              ? t('inspector.condition')
              : node.kind === 'foreach'
                ? t('inspector.iterates', { var: node.var ?? 'item' })
                : node.kind === 'loop'
                  ? t('inspector.until')
                  : node.kind === 'match'
                    ? t('inspector.matches')
                    : t('inspector.value')
          }
        >
          <code className="block text-sm break-words">{node.expr}</code>
        </Section>
      )}
      {node.args && Object.keys(node.args).length > 0 && (
        <Section title={t('inspector.args')}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
            {Object.entries(node.args).map(([name, expr]) => (
              <div key={name} className="contents">
                <dt className="text-fg-muted">{name}</dt>
                <dd className="min-w-0 font-mono break-words">{expr}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}
      {node.verify && node.verify.length > 0 && (
        <Section title={t('inspector.verify')}>
          <ul className="flex flex-col gap-2 text-sm">
            {node.verify.map((clause, i) => (
              <li key={i}>
                <code className="break-words">{clause.expect}</code>
                {clause.message && <p className="text-fg-muted">{clause.message}</p>}
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title={t('run.tab.steps')}>
        {rows.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('inspector.notRun')}</p>
        ) : (
          <div className="flex flex-col gap-4">
            {rows.slice(0, 50).map((row) => (
              <RowDetails key={row.path} row={row} many={rows.length > 1} />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
