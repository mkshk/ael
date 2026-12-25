// Tools (plan section 7.1): the engine's capabilities by category, with search. Each card
// shows what it does, its effect, the permissions it needs, and whether it can run here now
// (the engine's readiness: ready, needs setup with the reasons, or not on this computer);
// the details list its inputs, output and the modules it depends on. "Try it" is not built yet.
import { getRouteApi } from '@tanstack/react-router';
import { ChevronDown, CircleAlert, Search, SearchX } from 'lucide-react';
import { useState } from 'react';
import type { Capability } from '../../../shared/views';
import { EffectBadge } from '../components/effect-badge';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { ToolIcon } from '../components/tool-icon';
import { Badge, type Tone } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { t, tDynamic, tn } from '../i18n';
import { useCapabilities } from '../lib/api';
import { cn } from '../lib/cn';

const route = getRouteApi('/tools');

const STATUS_TONE: Record<Exclude<Capability['status']['state'], 'unknown'>, Tone> = {
  ready: 'success',
  needs_setup: 'warning',
  unsupported: 'neutral',
};

function StatusBadge({ status }: { status: Capability['status'] }): React.JSX.Element | null {
  if (status.state === 'unknown') return null;
  return (
    <Badge tone={STATUS_TONE[status.state]} data-testid="tool-status" data-state={status.state}>
      {t(`tools.status.${status.state}`)}
    </Badge>
  );
}

const categoryLabel = (category: string): string =>
  tDynamic(`category.${category}`, category.charAt(0).toUpperCase() + category.slice(1));

function ToolCard({ cap }: { cap: Capability }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const detailsId = `tool-${cap.name.replace(/[^A-Za-z0-9_-]/g, '-')}-details`;
  return (
    <li className="flex flex-col rounded-lg border border-line bg-canvas" data-testid="tool-card" data-tool={cap.name}>
      <div className="flex flex-1 flex-col gap-2 p-4">
        <div className="flex items-start gap-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-md border border-line bg-panel">
            <ToolIcon name={cap.icon} className="text-fg-muted" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate font-semibold">{cap.displayName}</h3>
            <p className="truncate font-mono text-xs text-fg-subtle">
              {cap.name}@{cap.version}
            </p>
          </div>
          <EffectBadge effect={cap.effect} />
        </div>
        <p className="text-fg-muted">{cap.summary ?? cap.description}</p>
        {cap.status.state !== 'ready' && cap.status.reasons.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm text-fg-muted" data-testid="tool-status-reasons">
            {cap.status.reasons.map((reason) => (
              <li key={reason} className="flex items-start gap-1.5">
                <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span>{reason}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
          <StatusBadge status={cap.status} />
          {cap.tool && <Badge tone="accent">{t('tools.saved')}</Badge>}
          {cap.scopes.map((scope) => (
            <Badge key={scope}>
              <code>{scope}</code>
            </Badge>
          ))}
        </div>
      </div>
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen(!open)}
        className="h-8 justify-between rounded-t-none border-t border-line px-4"
      >
        {open ? t('action.showLess') : t('action.showMore')}
        <ChevronDown aria-hidden="true" className={cn('transition-transform', open && 'rotate-180')} />
      </Button>
      {open && (
        <div id={detailsId} className="flex flex-col gap-3 border-t border-line px-4 py-3 text-sm">
          {cap.summary && cap.description && <p className="text-fg-muted">{cap.description}</p>}
          <div>
            <h4 className="mb-1 font-medium">{t('tools.inputs')}</h4>
            <ul className="flex flex-col gap-1">
              {cap.inputs.map((input) => (
                <li key={input.name}>
                  <code>{input.name}</code>: <code className="text-fg-muted">{input.type}</code>
                  {input.required && <span className="text-fg-subtle"> ({t('tools.required')})</span>}
                  {input.description && <p className="text-fg-muted">{input.description}</p>}
                </li>
              ))}
            </ul>
          </div>
          <p>
            <span className="font-medium">{t('tools.output')}:</span> <code className="text-fg-muted">{cap.output}</code>
          </p>
          <p>
            <span className="font-medium">{t('tools.scopes')}:</span>{' '}
            {cap.scopes.length ? cap.scopes.map((s) => <code key={s} className="mr-2">{s}</code>) : t('tools.noScopes')}
          </p>
          {cap.resources.length > 0 && <p className="text-fg-muted">{t('tools.resources', { resources: cap.resources.join(', ') })}</p>}
          {cap.modules.length > 0 && <p className="text-fg-muted">{t('tools.modules', { modules: cap.modules.join(', ') })}</p>}
        </div>
      )}
    </li>
  );
}

export function ToolsScreen(): React.JSX.Element {
  const capabilities = useCapabilities();
  const { category, q } = route.useSearch();
  const navigate = route.useNavigate();
  const setSearch = (next: { category?: string | undefined; q?: string | undefined }): void =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });
  const query = (q ?? '').trim().toLowerCase();

  return (
    <Page
      title={t('tools.title')}
      description={capabilities.data && tn('tools.count', capabilities.data.length)}
      actions={
        <div className="relative w-64">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-subtle" />
          <Input
            type="search"
            aria-label={t('tools.search')}
            placeholder={t('tools.search')}
            value={q ?? ''}
            onChange={(e) => setSearch({ q: e.target.value || undefined })}
            className="pl-8"
          />
        </div>
      }
    >
      <QueryView query={capabilities}>
        {(caps) => {
          const counts = new Map<string, number>();
          for (const c of caps) counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
          const categories = [...counts.keys()].sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b)));
          const shown = caps
            .filter((c) => !category || c.category === category)
            .filter(
              (c) =>
                !query ||
                [c.name, c.displayName, c.summary ?? '', c.description, c.category].some((s) => s.toLowerCase().includes(query)),
            );
          const groups = categories.filter((cat) => shown.some((c) => c.category === cat));
          return (
            <div className="flex flex-col">
              <div role="group" aria-label={t('tools.category.label')} className="flex flex-wrap gap-1.5 border-b border-line px-6 py-2.5">
                {[undefined, ...categories].map((cat) => (
                  <button
                    key={cat ?? 'all'}
                    type="button"
                    aria-pressed={category === cat}
                    onClick={() => setSearch({ category: cat })}
                    className="h-7 rounded-full border border-line px-3 text-sm text-fg-muted hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-subtle aria-pressed:text-accent-text"
                  >
                    {cat ? categoryLabel(cat) : t('tools.category.all')} <span className="text-fg-subtle">{cat ? counts.get(cat) : caps.length}</span>
                  </button>
                ))}
              </div>
              {groups.length === 0 ? (
                <EmptyState icon={SearchX} title={t('tools.noMatch')} />
              ) : (
                groups.map((cat) => (
                  <section key={cat} aria-labelledby={`cat-${cat}`} className="px-6 py-4">
                    <h2 id={`cat-${cat}`} className="mb-3 text-sm font-semibold text-fg-muted">
                      {categoryLabel(cat)}
                    </h2>
                    <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
                      {shown
                        .filter((c) => c.category === cat)
                        .map((c) => (
                          <ToolCard key={c.name} cap={c} />
                        ))}
                    </ul>
                  </section>
                ))
              )}
            </div>
          );
        }}
      </QueryView>
    </Page>
  );
}
