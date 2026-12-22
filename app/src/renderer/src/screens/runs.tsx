// Runs: every run of this profile, newest first, with a status filter and a text filter.
// The filters live in the URL (?status=&q=), so the command palette and links can set them.
import { getRouteApi, Link } from '@tanstack/react-router';
import { Hand, ListTree, Search } from 'lucide-react';
import { runStatuses, type RunStatus } from '../../../shared/views';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { StatusBadge } from '../components/status-badge';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Segmented } from '../components/ui/segmented';
import { t, tDynamic, tn } from '../i18n';
import { useRuns } from '../lib/api';
import { dateTime, timeAgo } from '../lib/format';

const route = getRouteApi('/runs');

export function RunsScreen(): React.JSX.Element {
  const runs = useRuns();
  const { status, q } = route.useSearch();
  const navigate = route.useNavigate();
  const setSearch = (next: { status?: RunStatus | undefined; q?: string | undefined }): void =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });
  const query = (q ?? '').trim().toLowerCase();

  return (
    <Page
      title={t('runs.title')}
      actions={
        <div className="relative w-64">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-subtle" />
          <Input
            type="search"
            aria-label={t('runs.search')}
            placeholder={t('runs.search')}
            value={q ?? ''}
            onChange={(e) => setSearch({ q: e.target.value || undefined })}
            className="pl-8"
          />
        </div>
      }
    >
      <div className="flex items-center gap-3 border-b border-line px-6 py-2.5">
        <Segmented
          label={t('runs.filter.label')}
          value={status ?? 'all'}
          options={[{ value: 'all', label: t('runs.filter.all') }, ...runStatuses.map((s) => ({ value: s, label: t(`status.${s}`) }))]}
          onChange={(value) => setSearch({ status: value === 'all' ? undefined : (value as RunStatus) })}
        />
      </div>
      <QueryView query={runs}>
        {(items) => {
          if (items.length === 0) return <EmptyState icon={ListTree} title={t('runs.empty')} />;
          const shown = items.filter(
            (r) => (!status || r.status === status) && (!query || r.workflow.toLowerCase().includes(query) || r.id.includes(query)),
          );
          if (shown.length === 0) {
            return (
              <EmptyState
                icon={Search}
                title={t('runs.noMatch')}
                action={<Button onClick={() => setSearch({ status: undefined, q: undefined })}>{t('runs.clear')}</Button>}
              />
            );
          }
          return (
            <table className="w-full border-collapse" data-testid="runs-table">
              <thead className="sticky top-0 bg-canvas text-left text-sm text-fg-muted">
                <tr className="border-b border-line">
                  <th scope="col" className="py-2 pr-3 pl-6 font-medium">{t('runs.col.status')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t('runs.col.workflow')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t('runs.col.mode')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t('runs.col.run')}</th>
                  <th scope="col" className="py-2 pr-6 pl-3 text-right font-medium">{t('runs.col.started')}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id} className="h-row border-b border-line hover:bg-hover">
                    <td className="py-1.5 pr-3 pl-6">
                      <StatusBadge state={r.status} />
                    </td>
                    <td className="px-3 py-1.5">
                      <Link to="/runs/$runId" params={{ runId: r.id }} className="font-medium hover:underline">
                        {r.workflow}
                      </Link>
                      {r.pendingApprovals > 0 && (
                        <Badge tone="warning" className="ml-2">
                          <Hand aria-hidden="true" />
                          {tn('runs.pending', r.pendingApprovals)}
                        </Badge>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-fg-muted">{tDynamic(`mode.${r.mode}`, r.mode)}</td>
                    <td className="px-3 py-1.5 font-mono text-sm text-fg-muted">{r.id}</td>
                    <td className="py-1.5 pr-6 pl-3 text-right text-fg-muted" title={dateTime(r.createdAt)}>
                      {timeAgo(r.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          );
        }}
      </QueryView>
    </Page>
  );
}
