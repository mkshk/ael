// "Data leaves this machine" (plan D8): shown on every screen while a model role may send what it
// reads to a server outside this computer and its private network. The engine says which roles
// (GET /v1/models, `remote`), however the policy came to say so: Settings or a hand edit.
import { Link } from '@tanstack/react-router';
import { CloudUpload } from 'lucide-react';
import { t } from '../i18n';
import { useCloudInfo } from '../lib/cloud';

export function RemoteBanner(): React.JSX.Element | null {
  const info = useCloudInfo();
  const remote = info.data?.remote ?? [];
  if (remote.length === 0) return null;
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
      className="flex shrink-0 items-center gap-3 border-b border-line bg-info-subtle px-6 py-2 text-fg"
    >
      <CloudUpload aria-hidden="true" className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium">{t('remote.title')}</span> {t('remote.body', { roles: named.join(', ') })}
      </p>
      <Link to="/settings" hash="cloud" className="shrink-0 text-sm font-medium text-accent-text underline-offset-2 hover:underline">
        {t('remote.change')}
      </Link>
    </div>
  );
}
