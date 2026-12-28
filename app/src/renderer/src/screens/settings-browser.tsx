// Settings → Browser (docs/decisions/0024): the browser task windows open in, and the sites AEL's browser profile
// keeps sign-ins for. A task uses a site's sign-in only when the site is on its plan. Clearing only takes away.
import { Globe, Trash2 } from 'lucide-react';
import { useId } from 'react';
import type { BrowserChoice } from '../../../shared/browsing';
import { errorText, Row, selectClass } from '../components/settings-parts';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { t } from '../i18n';
import { useBrowserChoice, useBrowsingInfo, useClearAllSites, useClearProfile, useClearSite } from '../lib/browsing';

export function Browser(): React.JSX.Element {
  const info = useBrowsingInfo();
  const choose = useBrowserChoice();
  const clearSite = useClearSite();
  const clearAll = useClearAllSites();
  const clearProfile = useClearProfile();
  const id = useId();
  const data = info.data;
  const error = errorText(info.error) ?? errorText(choose.error) ?? errorText(clearSite.error) ?? errorText(clearAll.error) ?? errorText(clearProfile.error);
  return (
    <Card aria-labelledby="settings-browser" id="browser-card" data-testid="settings-browser">
      <CardHeader id="settings-browser" title={t('settings.browser')} />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('browser.intro')}</p>
      <Row label={t('browser.which')}>
        <div className="flex flex-col gap-1.5">
          <select
            id={id}
            aria-label={t('browser.which')}
            className={selectClass}
            value={data?.browser ?? 'ael'}
            disabled={!data || choose.isPending}
            onChange={(e) => choose.mutate(e.target.value as BrowserChoice)}
            data-testid="browser-choice"
          >
            <option value="ael">{t('browser.ael')}</option>
            {(data?.available ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {t('browser.installed', { name: b.name })}
              </option>
            ))}
          </select>
          <p className="text-sm text-fg-muted">{t((data?.available ?? []).length > 0 ? 'browser.whichHelp' : 'browser.whichNone')}</p>
        </div>
      </Row>
      <Row label={t('browser.sites')}>
        {!data || data.sites.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="browser-sites" data-count={0}>
            {t('browser.noSites')}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <ul className="flex flex-col divide-y divide-line rounded-md border border-line" data-testid="browser-sites" data-count={data.sites.length}>
              {data.sites.map((site) => (
                <li key={site.host} className="flex items-center gap-2 px-3 py-1.5 text-sm" data-testid="browser-site" data-host={site.host}>
                  <Globe aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{site.host}</span>
                  <Button size="sm" variant="ghost" onClick={() => clearSite.mutate(site.host)} disabled={clearSite.isPending} aria-label={t('browser.clearSite', { site: site.host })} data-testid="browser-clear-site">
                    <Trash2 aria-hidden="true" />
                    {t('browser.clear')}
                  </Button>
                </li>
              ))}
            </ul>
            <div>
              <Button size="sm" variant="danger" onClick={() => clearAll.mutate()} disabled={clearAll.isPending} data-testid="browser-clear-all">
                {t('browser.clearAll')}
              </Button>
            </div>
          </div>
        )}
        <p className="mt-1.5 text-sm text-fg-muted">{t('browser.sitesHelp')}</p>
      </Row>
      {data && data.profiles.length > 0 && (
        <Row label={t('browser.profiles')}>
          <ul className="flex flex-col divide-y divide-line rounded-md border border-line" data-testid="browser-profiles">
            {data.profiles.map((profile) => (
              <li key={profile.id} className="flex items-center gap-2 px-3 py-1.5 text-sm" data-testid="browser-profile" data-id={profile.id}>
                <span className="min-w-0 flex-1 truncate">
                  {t('browser.profile', { name: profile.name })}
                  {profile.inUse && <span className="text-fg-muted"> · {t('browser.profileInUse')}</span>}
                </span>
                <Button size="sm" variant="ghost" onClick={() => clearProfile.mutate(profile.id)} disabled={clearProfile.isPending || profile.inUse} aria-label={t('browser.clearProfile', { name: profile.name })} data-testid="browser-clear-profile">
                  <Trash2 aria-hidden="true" />
                  {t('browser.clear')}
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-sm text-fg-muted">{t('browser.profilesHelp')}</p>
        </Row>
      )}
      {error && (
        <p role="alert" className="px-4 pb-3 text-sm text-danger" data-testid="browser-error">
          {error}
        </p>
      )}
    </Card>
  );
}
