// "Data leaves this machine" (plan D8): shown on every screen while a model role may send what it
// reads to a server outside this computer and its private network, or while workflows may search
// the web with a provider (decision 0010). The engine says which roles (GET /v1/models, `remote`)
// and which search provider (GET /v1/policy), however the policy came to say so. A task the person chose to run
// on their cloud model (the Tasks screen's plan card, decision 0022) shows it too, while it runs.
import { Link } from '@tanstack/react-router';
import { CloudUpload } from 'lucide-react';
import { t } from '../i18n';
import { useCloudInfo } from '../lib/cloud';
import { useSearchInfo } from '../lib/search';
import { useIntegrationsInfo } from '../lib/integrations';
import { SEARCH_LABELS } from '../../../shared/search';
import { ANTHROPIC_MODELS } from '../../../shared/cloud';
import { useRuns } from '../lib/api';
import { useTasksInfo } from '../lib/tasks';

/** The cloud models of task runs that are running now. */
function useCloudTasks(): string[] {
  const threads = useTasksInfo().data?.threads ?? [];
  const cloudRuns = new Map<string, string>();
  for (const thread of threads) for (const e of thread.entries) if (e.kind === 'run' && e.cloud) cloudRuns.set(e.runId, e.cloud);
  const runs = useRuns().data ?? [];
  if (cloudRuns.size === 0) return [];
  const models = runs.filter((r) => r.status === 'running' && cloudRuns.has(r.id)).map((r) => cloudRuns.get(r.id)!);
  return [...new Set(models)].map((m) => ANTHROPIC_MODELS.find((x) => x.id === m)?.label ?? m);
}

export function RemoteBanner(): React.JSX.Element | null {
  const info = useCloudInfo();
  const search = useSearchInfo();
  const remote = info.data?.remote ?? [];
  const provider = search.data?.granted ? search.data.provider : null;
  // MCP servers on other computers that workflows may call: each call's arguments go there (decision 0014).
  const mcp = (useIntegrationsInfo().data?.servers ?? []).filter((s) => s.remote && s.granted).map((s) => s.name);
  const tasks = useCloudTasks();
  if (remote.length === 0 && !provider && mcp.length === 0 && tasks.length === 0) return null;
  const roles = info.data?.roles ?? [];
  const named = remote.map((name) => {
    const role = roles.find((r) => r.name === name);
    return role?.model ? `${name} (${role.model})` : name;
  });
  return (
    <div
      role="status"
      data-testid="remote-banner"
      data-roles={remote.join(' ')}
      data-search={provider ?? ''}
      data-mcp={mcp.join(' ')}
      data-tasks={tasks.join(' ')}
      className="flex shrink-0 items-center gap-3 border-b border-line bg-info-subtle px-6 py-2 text-fg"
    >
      <CloudUpload aria-hidden="true" className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium">{t('remote.title')}</span>
        {remote.length > 0 && <> {t('remote.body', { roles: named.join(', ') })}</>}
        {provider && <> {t('remote.search', { provider: provider === 'searxng' ? (search.data?.url ?? SEARCH_LABELS.searxng) : SEARCH_LABELS[provider] })}</>}
        {mcp.length > 0 && <> {t('remote.mcp', { servers: mcp.join(', ') })}</>}
        {tasks.length > 0 && <> {t('remote.tasks', { models: tasks.join(', ') })}</>}
      </p>
      <Link to="/settings" hash={remote.length > 0 ? 'cloud' : provider ? 'search' : 'mcp'} className="shrink-0 text-sm font-medium text-accent-text underline underline-offset-2">
        {t('remote.change')}
      </Link>
    </div>
  );
}
