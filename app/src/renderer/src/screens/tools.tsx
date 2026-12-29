// Tools (plan section 7.1): the engine's capabilities by category, with search. A search ranks the tools
// in the engine's tool index (by words, and by meaning when the profile has an embed model; AGENT_PLAN.md
// section 4.4), and shows the best matches first, then any other tool whose name or description holds the
// text. Each card
// shows what it does, its effect, the permissions it needs, and whether it can run here now
// (the engine's readiness: ready, needs setup with the reasons, or not on this computer);
// the details list its inputs, output and the modules it depends on. A saved tool also has its earlier
// versions, which can be looked at and brought back (as a new version). "Try it" is not built yet.
import { getRouteApi } from '@tanstack/react-router';
import { ChevronDown, ChevronRight, CircleAlert, History, RotateCcw, Search, SearchX, X } from 'lucide-react';
import { useId, useState } from 'react';
import type { Capability } from '../../../shared/views';
import { EffectBadge } from '../components/effect-badge';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { ToolIcon } from '../components/tool-icon';
import { Badge, type Tone } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { errorText } from '../components/settings-parts';
import { useRestoreTool, useToolVersion, useToolVersions } from '../lib/tools';
import { dateTime } from '../lib/format';
import { t, tDynamic, tn } from '../i18n';
import { useCapabilities, useToolSearch } from '../lib/api';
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

function VersionsDialog({ name, onClose }: { name: string; onClose(): void }): React.JSX.Element {
  const titleId = useId();
  const versions = useToolVersions(name);
  const [shown, setShown] = useState<string | null>(null);
  const version = useToolVersion(name, shown);
  const restore = useRestoreTool();
  return (
    <Modal open onClose={onClose} labelledBy={titleId} className="flex w-[min(820px,calc(100vw-48px))] flex-col">
      <div className="flex min-h-0 flex-col" data-testid="tool-versions">
        <header className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 id={titleId} className="font-semibold">
            {t('tools.versions.title', { name })}
          </h2>
          <Button variant="ghost" size="icon" aria-label={t('action.close')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1">
          <ul className="w-56 shrink-0 overflow-auto border-r border-line p-2">
            {versions.data?.versions.map((v) => (
              <li key={v.version}>
                <button
                  type="button"
                  onClick={() => setShown(v.version)}
                  aria-current={shown === v.version ? 'true' : undefined}
                  className="flex w-full flex-col rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-hover aria-[current=true]:bg-active"
                  data-testid="tool-version"
                  data-version={v.version}
                >
                  <span className="flex items-center gap-2 font-mono">
                    {v.version}
                    {v.current && <Badge tone="success">{t('tools.versions.current')}</Badge>}
                  </span>
                  {v.updated && <span className="text-xs text-fg-subtle">{dateTime(v.updated)}</span>}
                </button>
              </li>
            ))}
          </ul>
          <div className="flex min-w-0 flex-1 flex-col">
            {shown === null ? (
              <p className="p-5 text-sm text-fg-muted">{t('tools.versions.pick')}</p>
            ) : (
              <>
                <pre tabIndex={0} className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs whitespace-pre" data-testid="tool-version-source">
                  {version.data?.source ?? t('app.loading')}
                </pre>
                {!versions.data?.versions.find((v) => v.version === shown)?.current && (
                  <footer className="flex items-center gap-3 border-t border-line px-4 py-3">
                    <Button size="sm" variant="primary" onClick={() => restore.mutate({ name, version: shown }, { onSuccess: () => setShown(null) })} disabled={restore.isPending} data-testid="tool-version-restore">
                      <RotateCcw aria-hidden="true" />
                      {t('tools.versions.restore', { version: shown })}
                    </Button>
                    <span className="text-sm text-fg-muted">{t('tools.versions.restoreHelp')}</span>
                  </footer>
                )}
              </>
            )}
            {restore.data && (
              <p role="status" className="px-4 py-2 text-sm text-success" data-testid="tool-version-restored">
                {t('tools.versions.restored', { version: restore.data.version })}
              </p>
            )}
            {(errorText(versions.error) ?? errorText(version.error) ?? errorText(restore.error)) && (
              <p role="alert" className="px-4 py-2 text-sm text-danger">
                {errorText(versions.error) ?? errorText(version.error) ?? errorText(restore.error)}
              </p>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

const categoryLabel = (category: string): string =>
  tDynamic(`category.${category}`, category.charAt(0).toUpperCase() + category.slice(1));

function ToolCard({ cap, onVersions }: { cap: Capability; onVersions(): void }): React.JSX.Element {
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
          {cap.tool && (
            <Button size="sm" variant="ghost" className="h-5 px-1.5 text-xs" onClick={onVersions} data-testid="tool-versions-open">
              <History aria-hidden="true" />
              {t('tools.versions')}
            </Button>
          )}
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

/**
 * The connectors category (some 900 operations of online services, decision 0026): one closed group per service,
 * whose cards are drawn only once it is opened, or while a search narrows the list.
 */
function ServiceGroups({ caps, searching, onVersions }: { caps: Capability[]; searching: boolean; onVersions(name: string): void }): React.JSX.Element {
  const services = new Map<string, Capability[]>();
  for (const c of caps) {
    const service = c.name.split('.')[0] ?? c.name;
    services.set(service, [...(services.get(service) ?? []), c]);
  }
  const titled = [...services.entries()].map(([service, list]) => ({ service, title: list[0]!.displayName.split(':')[0]!.trim() || service, list }));
  return (
    <ul className="flex flex-col gap-2" data-testid="tool-services">
      {titled
        .sort((a, b) => a.title.localeCompare(b.title))
        .map((g) => (
          <ServiceGroup key={g.service} service={g.service} title={g.title} caps={g.list} open={searching} onVersions={onVersions} />
        ))}
    </ul>
  );
}

function ServiceGroup({ service, title, caps, open: forced, onVersions }: { service: string; title: string; caps: Capability[]; open: boolean; onVersions(name: string): void }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const shown = forced || open;
  const id = `tool-service-${service}`;
  return (
    <li className="rounded-lg border border-line bg-canvas" data-testid="tool-service" data-service={service} data-open={shown}>
      <button type="button" className="flex w-full items-center gap-2 px-4 py-2.5 text-left hover:bg-hover" aria-expanded={shown} aria-controls={id} onClick={() => setOpen(!open)}>
        <ChevronRight aria-hidden="true" className={`size-4 text-fg-muted transition-transform ${shown ? 'rotate-90' : ''}`} />
        <span className="font-medium">{title}</span>
        <span className="text-sm text-fg-subtle">{tn('tools.service.count', caps.length)}</span>
      </button>
      {shown && (
        <ul id={id} className="grid gap-3 px-4 pb-4 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
          {caps.map((c) => (
            <ToolCard key={c.name} cap={c} onVersions={() => onVersions(c.name)} />
          ))}
        </ul>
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
  const search = useToolSearch(q ?? '');
  // The saved tool whose versions are open. Held here, not in its card: a card moves to "Best matches" when the
  // ranked search answers, React draws it anew there, and a dialog held in the card closed under the person's hand.
  const [versionsOf, setVersionsOf] = useState<string | null>(null);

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
          // With a query and the engine's ranking: one list, best first, then the plain text matches.
          const ranking = query && search.data ? search.data : null;
          const byName = new Map(caps.map((c) => [c.name, c]));
          const ranked = ranking
            ? ranking.results
                .map((r) => byName.get(r.name))
                .filter((c): c is Capability => c !== undefined && (!category || c.category === category))
            : [];
          const best = ranking ? [...ranked, ...shown.filter((c) => !ranked.includes(c))] : [];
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
              {ranking ? (
                best.length === 0 ? (
                  <EmptyState icon={SearchX} title={t('tools.noMatch')} />
                ) : (
                  <section aria-labelledby="best-matches" className="px-6 py-4" data-testid="tool-ranked" data-mode={ranking.mode}>
                    <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <h2 id="best-matches" className="text-sm font-semibold text-fg-muted">
                        {t('tools.ranked.title')}
                      </h2>
                      <p className="text-xs text-fg-subtle" data-testid="tool-ranked-mode">
                        {ranking.mode === 'hybrid' ? t('tools.ranked.hybrid') : t('tools.ranked.keyword')}
                      </p>
                    </div>
                    <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
                      {best.map((c) => (
                        <ToolCard key={c.name} cap={c} onVersions={() => setVersionsOf(c.name)} />
                      ))}
                    </ul>
                  </section>
                )
              ) : groups.length === 0 ? (
                <EmptyState icon={SearchX} title={t('tools.noMatch')} />
              ) : (
                groups.map((cat) => (
                  <section key={cat} aria-labelledby={`cat-${cat}`} className="px-6 py-4">
                    <h2 id={`cat-${cat}`} className="mb-3 text-sm font-semibold text-fg-muted">
                      {categoryLabel(cat)}
                    </h2>
                    {cat === 'connectors' ? (
                      <ServiceGroups caps={shown.filter((c) => c.category === cat)} searching={!!query} onVersions={setVersionsOf} />
                    ) : (
                      <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
                        {shown
                          .filter((c) => c.category === cat)
                          .map((c) => (
                            <ToolCard key={c.name} cap={c} onVersions={() => setVersionsOf(c.name)} />
                          ))}
                      </ul>
                    )}
                  </section>
                ))
              )}
            </div>
          );
        }}
      </QueryView>
      {versionsOf && <VersionsDialog name={versionsOf.replace(/^tool\./, '')} onClose={() => setVersionsOf(null)} />}
    </Page>
  );
}
