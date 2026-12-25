// "Data leaves this machine" (plan D8): shown on every screen while a model role may send what it
// reads to a server outside this computer and its private network, or while workflows may search
// the web with a provider (decision 0010). The engine says which roles (GET /v1/models, `remote`)
// and which search provider (GET /v1/policy), however the policy came to say so.
import { Link } from '@tanstack/react-router';
import { CloudUpload } from 'lucide-react';
import { t } from '../i18n';
import { useCloudInfo } from '../lib/cloud';
import { useSearchInfo } from '../lib/search';
import { useIntegrationsInfo } from '../lib/integrations';
import { SEARCH_LABELS } from '../../../shared/search';

export function RemoteBanner(): React.JSX.Element | null {
  const info = useCloudInfo();
  const search = useSearchInfo();
  const remote = info.data?.remote ?? [];
  const provider = search.data?.granted ? search.data.provider : null;
  // MCP servers on other computers that workflows may call: each call's arguments go there (decision 0014).
  const mcp = (useIntegrationsInfo().data?.servers ?? []).filter((s) => s.remote && s.granted).map((s) => s.name);
  if (remote.length === 0 && !provider && mcp.length === 0) return null;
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
      className="flex shrink-0 items-center gap-3 border-b border-line bg-info-subtle px-6 py-2 text-fg"
    >
      <CloudUpload aria-hidden="true" className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium">{t('remote.title')}</span>
        {remote.length > 0 && <> {t('remote.body', { roles: named.join(', ') })}</>}
        {provider && <> {t('remote.search', { provider: provider === 'searxng' ? (search.data?.url ?? SEARCH_LABELS.searxng) : SEARCH_LABELS[provider] })}</>}
        {mcp.length > 0 && <> {t('remote.mcp', { servers: mcp.join(', ') })}</>}
      </p>
      <Link to="/settings" hash={remote.length > 0 ? 'cloud' : provider ? 'search' : 'mcp'} className="shrink-0 text-sm font-medium text-accent-text underline-offset-2 hover:underline">
        {t('remote.change')}
      </Link>
    </div>
  );
}
