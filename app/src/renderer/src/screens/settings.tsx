// Settings (plan section 7.1): appearance, the engine, models and roles, the policy (read
// only: the policy file is the only place permissions come from), data location, updates of AEL
// itself, and about with credits and the third-party licences.
import { Link, useNavigate } from '@tanstack/react-router';
import { CircleCheck, CircleHelp, CircleX, FolderOpen, LogOut, RefreshCw, ScrollText, Sparkles, Trash2, TriangleAlert, UserRound, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Page } from '../components/page';
import { errorText, Row, selectClass } from '../components/settings-parts';
import { Accounts, Email } from './settings-accounts';
import { ApiKeys, McpServers } from './settings-integrations';
import { LinkedIn } from './settings-linkedin';
import { Connectors } from './settings-connectors';
import { Browser } from './settings-browser';
import { Backups } from './settings-backups';
import { QueryView } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { Segmented } from '../components/ui/segmented';
import { t, tn } from '../i18n';
import { ApiError, useAppInfo, useModels, usePolicy } from '../lib/api';
import { useCloudInfo, useCloudRole, useRemoveCloudKey, useSetCloudKey } from '../lib/cloud';
import { densities, themes, useAppearance } from '../lib/appearance';
import { useEngineStore } from '../lib/engine';
import { useAuthView, useCheckAccount, useDeleteAccount, useSignOut } from '../lib/auth';
import { bytes, dateTime, timeAgo } from '../lib/format';
import { useReset, useSetupView } from '../lib/setup';
import type { ResetResult, ServiceState } from '../../../shared/setup';
import { ANTHROPIC_MODELS, type CloudRole, type CloudUse } from '../../../shared/cloud';
import { SEARCH_LABELS, type SearchKeyProvider, type SearchProvider } from '../../../shared/search';
import { useRemoveSearchKey, useSearchInfo, useSearchUse, useSetSearchKey } from '../lib/search';
import { useAddComputerModel, useComputerInfo, useComputerStop, useRetention, useStopKey } from '../lib/computer';
import { useUpdatesAutomatic, useUpdatesCheck, useUpdatesDownload, useUpdatesInfo, useUpdatesInstall, useUpdatesOpenRelease } from '../lib/updates';
import type { UpdatesInfo } from '../../../shared/updates';
import { STOP_KEYS, type ComputerInfo, type Retention, type StopKey } from '../../../shared/computer';

function Appearance(): React.JSX.Element {
  const { theme, density, setTheme, setDensity } = useAppearance();
  return (
    <Card aria-labelledby="settings-appearance">
      <CardHeader id="settings-appearance" title={t('settings.appearance')} />
      <Row label={t('settings.theme')}>
        <Segmented label={t('settings.theme')} value={theme} options={themes.map((v) => ({ value: v, label: t(`theme.${v}`) }))} onChange={setTheme} />
      </Row>
      <Row label={t('settings.density')}>
        <Segmented
          label={t('settings.density')}
          value={density}
          options={densities.map((v) => ({ value: v, label: t(`density.${v}`) }))}
          onChange={setDensity}
        />
      </Row>
    </Card>
  );
}

function Engine(): React.JSX.Element {
  const status = useEngineStore((s) => s.status);
  const [busy, setBusy] = useState(false);
  const restart = async (): Promise<void> => {
    setBusy(true);
    try {
      useEngineStore.getState().set(await window.ael.engine.restart());
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card aria-labelledby="engine" id="engine-card">
      <CardHeader
        id="engine"
        title={t('settings.engine')}
        actions={
          <>
            <Button size="sm" onClick={() => void window.ael.app.openLogs()}>
              <ScrollText aria-hidden="true" />
              {t('action.openLogs')}
            </Button>
            <Button size="sm" onClick={() => void restart()} disabled={busy || status?.state === 'stopping'}>
              <RefreshCw aria-hidden="true" />
              {t('action.restart')}
            </Button>
          </>
        }
      />
      <Row label={t('settings.engine.state')}>
        <span data-testid="settings-engine-state" data-state={status?.state}>
          {t(`engine.state.${status?.state ?? 'starting'}`)}
        </span>
      </Row>
      {status?.version && (
        <Row label={t('settings.engine.version')}>
          <span data-testid="engine-version">{t('engine.version', { version: status.version, irVersion: status.irVersion ?? '' })}</span>
          {status.pid !== undefined && <span className="ml-3 text-fg-muted">{t('engine.pid', { pid: status.pid })}</span>}
        </Row>
      )}
      <Row label={t('settings.engine.restarts')}>
        <span>{status?.restarts ?? 0}</span>
      </Row>
    </Card>
  );
}

function Models(): React.JSX.Element {
  const models = useModels();
  return (
    <Card aria-labelledby="settings-models">
      <CardHeader id="settings-models" title={t('settings.models')} />
      <QueryView query={models}>
        {(data) =>
          data.roles.length === 0 ? (
            <p className="px-4 py-4 text-fg-muted">{t('settings.models.empty')}</p>
          ) : (
            <>
              <table className="w-full border-collapse text-left">
                <thead className="text-sm text-fg-muted">
                  <tr className="border-b border-line">
                    <th scope="col" className="py-2 pr-3 pl-4 font-medium">{t('settings.models.role')}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{t('settings.models.model')}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{t('settings.models.server')}</th>
                    <th scope="col" className="py-2 pr-4 pl-3 font-medium">{t('settings.models.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.roles.map((role) => (
                    <tr key={role.name} className="border-b border-line align-top last:border-0">
                      <td className="py-2 pr-3 pl-4 font-medium">{role.name}</td>
                      <td className="px-3 py-2 font-mono text-sm">{role.model}</td>
                      <td className="px-3 py-2 text-sm text-fg-muted">
                        {role.provider}
                        {role.url && <span className="block font-mono break-all">{role.url}</span>}
                      </td>
                      <td className="py-2 pr-4 pl-3 text-sm">
                        {role.available === true ? (
                          <span className="inline-flex items-center gap-1.5 text-success">
                            <CircleCheck aria-hidden="true" className="size-4" />
                            {t('settings.models.available')}
                          </span>
                        ) : role.available === false ? (
                          <span className="inline-flex items-center gap-1.5 text-danger">
                            <CircleX aria-hidden="true" className="size-4" />
                            {role.problem ?? t('settings.models.missing')}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-fg-muted">
                            <CircleHelp aria-hidden="true" className="size-4" />
                            {t('settings.models.unchecked')}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="border-t border-line px-4 py-2.5 text-sm text-fg-muted">
                {data.allowRemote ? t('settings.models.remote') : t('settings.models.local')}
              </p>
            </>
          )
        }
      </QueryView>
    </Card>
  );
}

/** The stop key as people read it on this platform (Electron accelerator syntax in). */
export function keyLabel(accelerator: string, platform: string): string {
  const mac = platform === 'darwin';
  const names: Record<string, string> = mac ? { Control: '⌃', Alt: '⌥', Shift: '⇧', Escape: 'Esc' } : { Control: 'Ctrl', Escape: 'Esc' };
  return accelerator
    .split('+')
    .map((k) => names[k] ?? k)
    .join(mac ? '' : '+');
}

function computerStatus(info: ComputerInfo): { text: string; ok: boolean } {
  if (info.problem) return { text: info.problem, ok: false };
  if (!info.backend) return { text: t('settings.computer.unknown'), ok: false };
  if (info.backend === 'wayland') {
    // Wayland: the tree is how AEL knows the shared window is in front (ael.hands.wayland)
    if (!info.accessibility) return { text: t('settings.computer.waylandNoTree', { note: info.accessibilityNote ?? '' }), ok: false };
    return { text: `${t('settings.computer.ready', { backend: 'Wayland' })} ${t('settings.computer.wayland')}`, ok: true };
  }
  if (info.accessibility) return { text: t('settings.computer.ready', { backend: info.backend }), ok: true };
  return { text: t('settings.computer.readyNoTree', { backend: info.backend, note: info.accessibilityNote ?? '' }), ok: true };
}

/** Settings → Computer use (docs/decisions/0012): status, sessions and Stop, the model, screenshots. */
function ComputerUse(): React.JSX.Element {
  const info = useComputerInfo();
  const stop = useComputerStop();
  const retention = useRetention();
  const stopKey = useStopKey();
  const addModel = useAddComputerModel();
  const navigate = useNavigate();
  const data = info.data;
  const status = data ? computerStatus(data) : null;
  const error = errorText(stop.error ?? retention.error ?? stopKey.error ?? addModel.error);
  return (
    <Card aria-labelledby="settings-computer" id="computer-card" data-testid="settings-computer">
      <CardHeader id="settings-computer" title={t('settings.computer')} />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.computer.intro')}</p>
      {data && status && (
        <>
          <Row label={t('settings.computer.status')}>
            <p className={`text-sm ${status.ok ? 'text-fg-muted' : 'text-warning'}`} data-testid="computer-status" data-backend={data.backend ?? ''}>
              {status.text}
            </p>
          </Row>
          {data.platform === 'darwin' && (
            <Row label={t('settings.computer.permissions')}>
              <div className="flex flex-col gap-2">
                {(['accessibility', 'screen'] as const).map((pane) => {
                  const granted = data.permissions?.[pane === 'screen' ? 'screen_recording' : 'accessibility'];
                  return (
                    <div key={pane} className="flex flex-wrap items-center gap-2 text-sm">
                      {granted ? <CircleCheck aria-hidden="true" className="size-4 text-success" /> : <CircleX aria-hidden="true" className="size-4 text-warning" />}
                      <span>{t(pane === 'screen' ? 'settings.computer.screen' : 'settings.computer.accessibility')}</span>
                      {!granted && (
                        <Button size="sm" variant="ghost" onClick={() => void window.ael.computer.openPermission(pane)}>
                          {t('settings.computer.openSettings')}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </Row>
          )}
          <Row label={t('settings.computer.sessions')}>
            {data.sessions.length === 0 ? (
              <p className="text-sm text-fg-muted" data-testid="computer-sessions" data-count={0}>
                {t('settings.computer.noSessions')}
              </p>
            ) : (
              <div className="flex flex-wrap items-center gap-3" data-testid="computer-sessions" data-count={data.sessions.length}>
                <ul className="text-sm">
                  {data.sessions.map((s) => (
                    <li key={s.runId}>
                      {t('settings.computer.session', { run: s.runId.slice(0, 8), apps: s.apps.includes('*') ? t('settings.computer.anyApp') : s.apps.join(', '), time: timeAgo(new Date(s.endsAt).toISOString()) })}
                    </li>
                  ))}
                </ul>
                <Button variant="danger" onClick={() => stop.mutate()} disabled={stop.isPending}>
                  {t('settings.computer.stop')}
                </Button>
              </div>
            )}
          </Row>
          <Row label={t('settings.computer.hotkey')}>
            <div className="flex flex-col gap-1.5">
              <select
                aria-label={t('settings.computer.hotkey')}
                className={selectClass}
                value={data.hotkey}
                disabled={stopKey.isPending}
                onChange={(e) => stopKey.mutate(e.target.value as StopKey)}
                data-testid="computer-stop-key"
              >
                {STOP_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {keyLabel(key, data.platform)}
                  </option>
                ))}
              </select>
              <p className="text-sm text-fg-muted">{data.hotkeyRegistered ? t('settings.computer.hotkeyHelp') : t('settings.computer.hotkeyTaken')}</p>
            </div>
          </Row>
          <Row label={t('settings.computer.model')}>
            <div className="flex flex-col gap-2 text-sm">
              <p className={data.model ? '' : 'text-warning'} data-testid="computer-model">
                {data.model ? t(data.model.role === 'computer' ? 'settings.computer.modelComputer' : 'settings.computer.modelVision', { model: data.model.model }) : t('settings.computer.modelNone')}
              </p>
              {data.offer && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-fg-muted">{t('settings.computer.offer', { model: data.offer.model, size: bytes(data.offer.sizeBytes) })}</span>
                  <Button size="sm" onClick={() => addModel.mutate(undefined, { onSuccess: () => void navigate({ to: '/setup' }) })} disabled={addModel.isPending} data-testid="computer-add-model">
                    {t('settings.computer.download')}
                  </Button>
                </div>
              )}
            </div>
          </Row>
          <Row label={t('settings.computer.every')}>
            <p className="text-sm text-fg-muted">{t('settings.computer.everyHelp')}</p>
          </Row>
          <Row label={t('settings.computer.shots')}>
            <div className="flex flex-col gap-1">
              <Segmented
                label={t('settings.computer.shots')}
                value={String(data.retentionDays)}
                options={(['1', '7', '30'] as const).map((v) => ({ value: v, label: tn('settings.computer.days', Number(v)) }))}
                onChange={(v) => retention.mutate(Number(v) as Retention)}
              />
              <p className="text-xs text-fg-subtle">{t('settings.computer.shotsHelp')}</p>
            </div>
          </Row>
        </>
      )}
      {error && (
        <p role="alert" className="px-4 pb-3 text-sm text-danger">
          {error}
        </p>
      )}
    </Card>
  );
}

/** Settings → Models → "Cloud providers (optional)" (plan D8): the person's own key, role by role. */
function CloudProviders(): React.JSX.Element {
  const info = useCloudInfo();
  const setKey = useSetCloudKey();
  const removeKey = useRemoveCloudKey();
  const [key, setKeyText] = useState('');
  const saved = info.data?.keys.anthropic ?? false;
  const save = (): void => {
    if (!key.trim()) return;
    setKey.mutate({ provider: 'anthropic', key }, { onSuccess: () => setKeyText('') });
  };
  const keyError = errorText(setKey.error) ?? errorText(removeKey.error);
  return (
    <Card aria-labelledby="settings-cloud" id="cloud-card" data-testid="settings-cloud">
      <CardHeader id="settings-cloud" title={t('settings.cloud')} />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.cloud.intro')}</p>
      <Row label={t('settings.cloud.anthropic')}>
        <div className="flex flex-col gap-2">
          <span className="inline-flex items-center gap-1.5 text-sm" data-testid="cloud-key-status" data-saved={saved}>
            {saved ? (
              <>
                <CircleCheck aria-hidden="true" className="size-4 text-success" />
                {info.data?.keysProtected === false ? t('settings.cloud.keySavedFile') : t('settings.cloud.keySaved')}
              </>
            ) : (
              <span className="text-fg-muted">{t('settings.cloud.noKey')}</span>
            )}
          </span>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="w-72"
              aria-label={t('settings.cloud.keyLabel')}
              placeholder={saved ? t('settings.cloud.replacePlaceholder') : 'sk-ant-…'}
              value={key}
              onChange={(event) => setKeyText(event.target.value)}
              data-testid="cloud-key-input"
            />
            <Button type="submit" size="sm" variant="primary" disabled={!key.trim() || setKey.isPending} data-testid="cloud-key-save">
              {saved ? t('settings.cloud.replace') : t('settings.cloud.save')}
            </Button>
            {saved && (
              <Button type="button" size="sm" onClick={() => removeKey.mutate('anthropic')} disabled={removeKey.isPending} data-testid="cloud-key-remove">
                <Trash2 aria-hidden="true" />
                {t('settings.cloud.remove')}
              </Button>
            )}
          </form>
          <p className="text-sm text-fg-muted">{t('settings.cloud.keyHelp')}</p>
          {info.data && !info.data.keysProtected && (
            <p className="inline-flex items-start gap-1.5 text-sm text-warning" data-testid="cloud-key-unprotected">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {t('settings.cloud.unprotected')}
            </p>
          )}
          {keyError && (
            <p role="alert" className="text-sm text-danger" data-testid="cloud-key-error">
              {keyError}
            </p>
          )}
        </div>
      </Row>
      {info.data && info.data.roles.length > 0 && (
        <div className="flex flex-col">
          {info.data.roles.map((role) => (
            <CloudRoleRow key={role.name} role={role} hasKey={saved} />
          ))}
        </div>
      )}
      {info.data?.problem && info.data.roles.length === 0 && <p className="px-4 py-3 text-sm text-fg-muted">{t('settings.cloud.noRoles')}</p>}
    </Card>
  );
}

/** Settings → "Web search (optional)" (decision 0010): the provider web.search uses, with the person's own key or SearXNG. */
function WebSearch(): React.JSX.Element {
  const info = useSearchInfo();
  const use = useSearchUse();
  const current: SearchProvider | 'none' = info.data?.provider ?? 'none';
  const [choice, setChoice] = useState<SearchProvider | 'none'>(current);
  const [url, setUrl] = useState(info.data?.url ?? '');
  useEffect(() => setChoice(current), [current]);
  useEffect(() => setUrl(info.data?.url ?? ''), [info.data?.url]);
  const data = info.data;
  const unchanged = choice === current && (choice !== 'searxng' || url.trim() === (data?.url ?? ''));
  const ready = choice === 'none' ? true : choice === 'searxng' ? url.trim() !== '' : (data?.keys[choice] ?? false);
  const apply = (): void => use.mutate(choice === 'searxng' ? { provider: 'searxng', url: url.trim() } : { provider: choice });
  let state: string;
  if (!data?.provider) state = t('settings.search.stateOff');
  else if (!data.granted) state = t('settings.search.notGranted', { provider: SEARCH_LABELS[data.provider], endpoint: data.endpoint ?? '' });
  else if (data.provider === 'searxng') state = t('settings.search.stateSearxng', { url: data.url ?? '' });
  else state = t('settings.search.stateOn', { provider: SEARCH_LABELS[data.provider], endpoint: data.endpoint ?? '' });
  const error = errorText(use.error);
  return (
    <Card aria-labelledby="settings-search" id="search-card" data-testid="settings-search">
      <CardHeader id="settings-search" title={t('settings.search')} />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.search.intro')}</p>
      <Row label={t('settings.search.with')}>
        <div className="flex flex-col gap-2">
          <p
            className={`text-sm ${data?.provider && !data.granted ? 'text-warning' : 'text-fg-muted'}`}
            data-testid="search-state"
            data-provider={data?.provider ?? 'none'}
            data-granted={data?.granted ?? false}
          >
            {state}
          </p>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!unchanged && ready) apply();
            }}
          >
            <select
              aria-label={t('settings.search.with')}
              className={selectClass}
              value={choice}
              onChange={(event) => setChoice(event.target.value as SearchProvider | 'none')}
              data-testid="search-provider-select"
            >
              <option value="none">{t('settings.search.off')}</option>
              <option value="brave" disabled={!data?.keys.brave}>
                {SEARCH_LABELS.brave}
              </option>
              <option value="mojeek" disabled={!data?.keys.mojeek}>
                {SEARCH_LABELS.mojeek}
              </option>
              <option value="searxng">{t('settings.search.searxng')}</option>
            </select>
            {choice === 'searxng' && (
              <Input
                type="url"
                spellCheck={false}
                className="w-72"
                aria-label={t('settings.search.urlLabel')}
                placeholder="https://search.example.org"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                data-testid="search-url-input"
              />
            )}
            <Button type="submit" size="sm" variant="primary" disabled={unchanged || !ready || use.isPending} data-testid="search-use">
              {t('settings.search.use')}
            </Button>
          </form>
          {choice === 'searxng' && <p className="text-sm text-fg-muted">{t('settings.search.urlHelp')}</p>}
          {error && (
            <p role="alert" className="text-sm text-danger" data-testid="search-error">
              {error}
            </p>
          )}
        </div>
      </Row>
      <SearchKeyRow provider="brave" saved={data?.keys.brave ?? false} protectedKeys={data?.keysProtected ?? true} current={data?.provider ?? null} />
      <SearchKeyRow provider="mojeek" saved={data?.keys.mojeek ?? false} protectedKeys={data?.keysProtected ?? true} current={data?.provider ?? null} />
      {data && !data.keysProtected && (
        <p className="inline-flex items-start gap-1.5 px-4 py-3 text-sm text-warning" data-testid="search-key-unprotected">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('settings.cloud.unprotected')}
        </p>
      )}
    </Card>
  );
}

function SearchKeyRow({
  provider,
  saved,
  protectedKeys,
  current,
}: {
  provider: SearchKeyProvider;
  saved: boolean;
  protectedKeys: boolean;
  current: SearchProvider | null;
}): React.JSX.Element {
  const setKey = useSetSearchKey();
  const removeKey = useRemoveSearchKey();
  const [key, setKeyText] = useState('');
  // An error about the provider in use (a key that cannot go yet) is stale once the provider changes.
  const resetRemove = removeKey.reset;
  useEffect(() => resetRemove(), [current, resetRemove]);
  const label = SEARCH_LABELS[provider];
  const error = errorText(setKey.error) ?? errorText(removeKey.error);
  return (
    <Row label={label}>
      <div className="flex flex-col gap-2" data-testid="search-key" data-provider={provider}>
        <span className="inline-flex items-center gap-1.5 text-sm" data-testid="search-key-status" data-saved={saved}>
          {saved ? (
            <>
              <CircleCheck aria-hidden="true" className="size-4 text-success" />
              {protectedKeys ? t('settings.cloud.keySaved') : t('settings.cloud.keySavedFile')}
            </>
          ) : (
            <span className="text-fg-muted">{t('settings.cloud.noKey')}</span>
          )}
        </span>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (key.trim()) setKey.mutate({ provider, key }, { onSuccess: () => setKeyText('') });
          }}
        >
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            className="w-72"
            aria-label={t('settings.search.keyLabel', { provider: label })}
            placeholder={saved ? t('settings.cloud.replacePlaceholder') : ''}
            value={key}
            onChange={(event) => setKeyText(event.target.value)}
            data-testid="search-key-input"
          />
          <Button type="submit" size="sm" disabled={!key.trim() || setKey.isPending} data-testid="search-key-save">
            {saved ? t('settings.cloud.replace') : t('settings.cloud.save')}
          </Button>
          {saved && (
            <Button type="button" size="sm" onClick={() => removeKey.mutate(provider)} disabled={removeKey.isPending} data-testid="search-key-remove">
              <Trash2 aria-hidden="true" />
              {t('settings.cloud.remove')}
            </Button>
          )}
        </form>
        <p className="text-sm text-fg-muted">{t(provider === 'brave' ? 'settings.search.braveHelp' : 'settings.search.mojeekHelp')}</p>
        {error && (
          <p role="alert" className="text-sm text-danger" data-testid="search-key-error">
            {error}
          </p>
        )}
      </div>
    </Row>
  );
}

function CloudRoleRow({ role, hasKey }: { role: CloudRole; hasKey: boolean }): React.JSX.Element {
  const switchRole = useCloudRole();
  const current: CloudUse['use'] = role.cloud && ANTHROPIC_MODELS.some((m) => m.id === role.model) ? (role.model as CloudUse['use']) : 'local';
  const [choice, setChoice] = useState<CloudUse['use']>(current);
  useEffect(() => setChoice(current), [current]);
  const id = `cloud-role-${role.name}`;
  const where = role.cloud
    ? t('settings.cloud.onAnthropic', { model: ANTHROPIC_MODELS.find((m) => m.id === role.model)?.label ?? role.model })
    : role.present
      ? t('settings.cloud.onComputer', { model: role.model })
      : t('settings.cloud.notSetUp');
  const error = errorText(switchRole.error);
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line px-4 py-3" data-testid="cloud-role" data-role={role.name} data-cloud={role.cloud}>
      <label htmlFor={id} className="w-40 shrink-0 font-medium">
        {t('settings.cloud.role', { role: role.name })}
      </label>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          <span data-testid="cloud-role-where">{where}</span>
          {role.remote && (
            <Badge tone="info" data-testid="cloud-role-remote">
              {t('settings.cloud.leaves')}
            </Badge>
          )}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <select id={id} className={selectClass} value={choice} onChange={(event) => setChoice(event.target.value as CloudUse['use'])} data-testid="cloud-role-select">
            <option value="local">{t('settings.cloud.thisComputer')}</option>
            {ANTHROPIC_MODELS.map((m) => (
              <option key={m.id} value={m.id} disabled={!hasKey}>
                {t('settings.cloud.anthropicModel', { model: m.label })}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={choice === current || switchRole.isPending}
            onClick={() => switchRole.mutate({ role: role.name, use: choice })}
            data-testid="cloud-role-switch"
          >
            {t('settings.cloud.switch')}
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger" data-testid="cloud-role-error">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

function ServiceText({ state, version, error }: { state: ServiceState; version: string | null; error: string | null }): React.JSX.Element {
  const tone = state === 'running' ? 'text-success' : state === 'failed' ? 'text-danger' : 'text-fg-muted';
  return (
    <span className={tone} data-state={state}>
      {t(`setup.service.${state}`)}
      {version && state !== 'absent' && <span className="text-fg-muted"> · {version}</span>}
      {error && state === 'failed' && <span className="block text-sm">{error}</span>}
    </span>
  );
}

function ResetDialog({ open, onClose }: { open: boolean; onClose(): void }): React.JSX.Element {
  const reset = useReset();
  const [result, setResult] = useState<ResetResult | null>(null);
  const presence = reset.error instanceof ApiError && reset.error.code === 'presence_required';
  return (
    <Modal open={open} onClose={() => !reset.isPending && !result && onClose()} labelledBy="reset-title" describedBy="reset-body" dismissible={!reset.isPending && !result}>
      <div className="flex flex-col gap-3 p-5" data-testid="reset-dialog">
        <h2 id="reset-title" className="flex items-center gap-2 text-md font-semibold">
          <TriangleAlert aria-hidden="true" className="size-5 text-danger" />
          {t('reset.title')}
        </h2>
        {result ? (
          <div role="status" className="flex flex-col gap-2" data-testid="reset-done">
            <p className="font-medium">{t('reset.done')}</p>
            {result.kept.length > 0 && (
              <>
                <p className="text-sm text-fg-muted">{t('reset.keptList')}</p>
                <ul className="max-h-40 overflow-auto font-mono text-xs">
                  {result.kept.map((k) => (
                    <li key={k} className="break-all">
                      {k}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ) : (
          <>
            <div id="reset-body" className="flex flex-col gap-2">
              <p>{t('reset.body')}</p>
              <p className="text-fg-muted">{t('reset.items')}</p>
              <p className="text-fg-muted">{t('reset.kept')}</p>
            </div>
            {reset.error && (
              <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-danger">
                {presence ? t('setup.error.presence') : reset.error.message}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose} disabled={reset.isPending} data-autofocus>
                {t('reset.cancel')}
              </Button>
              <Button variant="danger" disabled={reset.isPending} onClick={() => reset.mutate(undefined, { onSuccess: setResult })}>
                {reset.isPending ? t('reset.working') : t('reset.confirm')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function SignOutDialog({ open, onClose }: { open: boolean; onClose(): void }): React.JSX.Element {
  const signOut = useSignOut();
  return (
    <Modal open={open} onClose={() => !signOut.isPending && onClose()} labelledBy="sign-out-title" describedBy="sign-out-body" dismissible={!signOut.isPending}>
      <div className="flex flex-col gap-3 p-5" data-testid="sign-out-dialog">
        <h2 id="sign-out-title" className="text-md font-semibold">
          {t('account.signOut.title')}
        </h2>
        <p id="sign-out-body">{t('account.signOut.body')}</p>
        {signOut.error && (
          <p role="alert" className="text-sm text-danger">
            {signOut.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={signOut.isPending} data-autofocus>
            {t('account.signOut.cancel')}
          </Button>
          <Button variant="primary" disabled={signOut.isPending} onClick={() => signOut.mutate()} data-testid="sign-out-confirm">
            {t('account.signOut.confirm')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function DeleteAccountDialog({ open, email, onClose }: { open: boolean; email: string; onClose(): void }): React.JSX.Element {
  const remove = useDeleteAccount();
  const [typed, setTyped] = useState('');
  const presence = remove.error instanceof ApiError && remove.error.code === 'presence_required';
  const matches = typed.trim().toLowerCase() === email.toLowerCase();
  return (
    <Modal open={open} onClose={() => !remove.isPending && onClose()} labelledBy="delete-account-title" describedBy="delete-account-body" dismissible={!remove.isPending}>
      <div className="flex flex-col gap-3 p-5" data-testid="delete-account-dialog">
        <h2 id="delete-account-title" className="flex items-center gap-2 text-md font-semibold">
          <Trash2 aria-hidden="true" className="size-4 text-danger" />
          {t('account.delete.title')}
        </h2>
        <div id="delete-account-body" className="flex flex-col gap-2">
          <p>{t('account.delete.body')}</p>
          <p className="text-fg-muted">{t('account.delete.kept')}</p>
        </div>
        <label htmlFor="delete-account-email" className="text-sm font-medium">
          {t('account.delete.confirmLabel')}
        </label>
        <Input
          id="delete-account-email"
          type="email"
          autoComplete="off"
          spellCheck={false}
          value={typed}
          placeholder={email}
          onChange={(e) => setTyped(e.target.value)}
          data-testid="delete-account-email"
        />
        {remove.error && (
          <p role="alert" className="text-sm text-danger" data-testid="delete-account-error">
            {presence ? t('setup.error.presence') : remove.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={remove.isPending} data-autofocus>
            {t('account.delete.cancel')}
          </Button>
          <Button variant="danger" disabled={!matches || remove.isPending} onClick={() => remove.mutate()} data-testid="delete-account-confirm">
            {remove.isPending ? t('account.delete.working') : t('account.delete.confirm')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** The signed-in account (docs/desktop-app.md, "Accounts"); only in a build with sign-in. */
function Account(): React.JSX.Element | null {
  const auth = useAuthView();
  const check = useCheckAccount();
  const [dialog, setDialog] = useState<'sign-out' | 'delete' | null>(null);
  const view = auth.data;
  if (!view?.configured || !view.account) return null;
  const account = view.account;
  const status =
    account.connection === 'checking'
      ? t('settings.account.checking')
      : account.connection === 'online'
        ? t('settings.account.online', { time: timeAgo(account.lastVerifiedAt) })
        : t('settings.account.offline', { time: timeAgo(account.lastVerifiedAt) });
  return (
    <Card aria-labelledby="settings-account" id="account-card" data-testid="settings-account" data-connection={account.connection}>
      <CardHeader
        id="settings-account"
        title={t('settings.account')}
        actions={
          <>
            <Button size="sm" onClick={() => setDialog('sign-out')} data-testid="sign-out">
              <LogOut aria-hidden="true" />
              {t('settings.account.signOut')}
            </Button>
            <Button size="sm" variant="danger" onClick={() => setDialog('delete')} data-testid="delete-account">
              {t('settings.account.delete')}
            </Button>
          </>
        }
      />
      <Row label={t('settings.account.email')}>
        <span className="flex items-center gap-2" data-testid="account-email">
          <UserRound aria-hidden="true" className="size-4 text-fg-subtle" />
          {account.email}
        </span>
      </Row>
      <Row label={t('settings.account.status')}>
        <div className="flex flex-wrap items-center gap-3">
          <span data-testid="account-status">{status}</span>
          <Button size="sm" variant="ghost" disabled={check.isPending || account.connection === 'checking'} onClick={() => check.mutate()}>
            <RefreshCw aria-hidden="true" />
            {t('settings.account.check')}
          </Button>
        </div>
        <p className="mt-1 text-sm text-fg-muted">{t('settings.account.grace', { date: dateTime(account.graceEndsAt) })}</p>
      </Row>
      <Row label={t('settings.account.profile')}>
        <span className="text-fg-muted">{t('settings.account.profileHelp')}</span>
      </Row>
      {!view.keychain && (
        <p className="flex gap-2 border-t border-line px-4 py-2.5 text-sm text-warning">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('settings.account.noKeychain')}
        </p>
      )}
      <SignOutDialog open={dialog === 'sign-out'} onClose={() => setDialog(null)} />
      <DeleteAccountDialog open={dialog === 'delete'} email={account.email} onClose={() => setDialog(null)} />
    </Card>
  );
}

function SetupCard(): React.JSX.Element {
  const view = useSetupView();
  const [resetting, setResetting] = useState(false);
  const data = view.data;
  const waiting = data?.policy && !data.policy.applied && data.models.length > 0;
  return (
    <Card aria-labelledby="settings-setup" id="setup-card" data-testid="settings-setup" data-status={data?.status}>
      <CardHeader
        id="settings-setup"
        title={t('settings.setup')}
        actions={
          <>
            <Button asChild size="sm" variant={data?.status === 'ready' ? 'secondary' : 'primary'}>
              <Link to="/setup">
                <Sparkles aria-hidden="true" />
                {waiting ? t('settings.setup.apply') : data?.status === 'ready' ? t('settings.setup.runAgain') : t('settings.setup.run')}
              </Link>
            </Button>
            <Button size="sm" variant="danger" onClick={() => setResetting(true)}>
              {t('settings.reset')}
            </Button>
          </>
        }
      />
      {data ? (
        <>
          <Row label={t('settings.setup.status')}>
            <span data-testid="setup-status">{t(`setup.status.${data.status}`)}</span>
            {data.tier && <span className="ml-3 text-fg-muted">{t('setup.machine.tier', { tier: data.tier })}</span>}
          </Row>
          <Row label={t('settings.setup.ollama')}>
            {data.ollama.mode === 'existing' ? (
              <span>
                {t('setup.ollama.existing')} <code className="text-sm">{data.ollama.url}</code>
              </span>
            ) : (
              <ServiceText state={data.ollama.mode === 'none' ? 'absent' : data.ollama.state} version={data.ollama.version} error={data.ollama.error} />
            )}
          </Row>
          <Row label={t('settings.setup.postgres')}>
            <ServiceText state={data.postgres.state} version={data.postgres.version} error={data.postgres.error} />
          </Row>
          <Row label={t('settings.setup.store')}>
            <span data-testid="setup-store">{t(`setup.store.${data.store}`)}</span>
          </Row>
          <Row label={t('settings.setup.models')}>
            {data.models.length === 0 ? (
              <span className="text-fg-muted">{t('settings.setup.noModels')}</span>
            ) : (
              <ul className="flex flex-col gap-0.5" data-testid="setup-models">
                {data.models.map((m) => (
                  <li key={m.name} className="flex justify-between gap-3">
                    <code className="text-sm">{m.name}</code>
                    <span className="text-sm text-fg-muted">{bytes(m.sizeBytes)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Row>
          <Row label={t('settings.setup.modelsDir')}>
            <code className="text-sm break-all">{data.modelsDir}</code>
          </Row>
          {!data.secretsProtected && data.postgres.state !== 'absent' && (
            <p className="flex gap-2 border-t border-line px-4 py-2.5 text-sm text-warning">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {t('settings.setup.secrets')}
            </p>
          )}
        </>
      ) : (
        <QueryViewLite error={view.error} />
      )}
      <ResetDialog open={resetting} onClose={() => setResetting(false)} />
    </Card>
  );
}

/** Setup's view does not need the engine, so it gets a plain loading or error line. */
function QueryViewLite({ error }: { error: unknown }): React.JSX.Element {
  return <p className="px-4 py-3 text-fg-muted">{error instanceof Error ? error.message : t('app.loading')}</p>;
}

function Policy(): React.JSX.Element {
  const policy = usePolicy();
  return (
    <Card aria-labelledby="settings-policy" id="policy-card">
      <CardHeader id="settings-policy" title={t('settings.policy')} />
      <QueryView query={policy}>
        {(data) => (
          <div className="flex flex-col gap-3 px-4 py-3">
            <p className="text-fg-muted">{t('settings.policy.help')}</p>
            <p className="text-sm">
              <span className="font-medium">{t('settings.policy.file')}:</span> <code className="break-all">{data.path}</code>
            </p>
            {data.problem && (
              <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-danger">
                {t('settings.policy.problem', { problem: data.problem })}
              </p>
            )}
            <pre tabIndex={0} data-testid="policy-describe" className="overflow-auto rounded-md border border-line bg-panel p-3 text-sm whitespace-pre-wrap">
              {data.describe}
            </pre>
            <details>
              <summary className="cursor-default text-sm font-medium text-fg-muted hover:text-fg">{t('settings.policy.contents')}</summary>
              <pre tabIndex={0} className="mt-2 max-h-80 overflow-auto rounded-md border border-line bg-panel p-3 text-sm">{data.text}</pre>
            </details>
          </div>
        )}
      </QueryView>
    </Card>
  );
}

function DataLocation(): React.JSX.Element {
  const info = useAppInfo();
  return (
    <Card aria-labelledby="settings-data">
      <CardHeader
        id="settings-data"
        title={t('settings.data')}
        actions={
          <Button size="sm" onClick={() => void window.ael.app.openDataFolder()}>
            <FolderOpen aria-hidden="true" />
            {t('action.openData')}
          </Button>
        }
      />
      <Row label={t('settings.data.folder')}>
        <code className="text-sm break-all" data-testid="data-folder">{info.data?.dataDir ?? '…'}</code>
      </Row>
      <Row label={t('settings.data.logs')}>
        <code className="text-sm break-all">{info.data?.logsDir ?? '…'}</code>
      </Row>
    </Card>
  );
}

function updateStatus(data: UpdatesInfo): string {
  const version = data.latest?.version ?? '';
  switch (data.state) {
    case 'checking':
      return t('updates.checking');
    case 'available':
      return t('updates.available', { version });
    case 'downloading':
      return t('updates.downloading', { version, percent: Math.floor(data.progress ?? 0) });
    case 'ready':
      return t('updates.ready', { version });
    case 'error':
      return data.error ?? '';
    default:
      return data.checkedAt ? `${t('updates.current')} ${t('updates.checked', { when: timeAgo(data.checkedAt) })}` : t('updates.notChecked');
  }
}

/** Settings → Updates: AEL's own new versions, from GitHub Releases (main/updates/manager.ts). */
function Updates(): React.JSX.Element {
  const query = useUpdatesInfo();
  const check = useUpdatesCheck();
  const automatic = useUpdatesAutomatic();
  const download = useUpdatesDownload();
  const install = useUpdatesInstall();
  const openRelease = useUpdatesOpenRelease();
  const data = query.data;
  const failure = errorText(query.error ?? check.error ?? automatic.error ?? download.error ?? install.error ?? openRelease.error);
  const busy = data?.state === 'checking' || data?.state === 'downloading';
  return (
    <Card aria-labelledby="settings-updates" id="updates-card" data-testid="settings-updates">
      <CardHeader
        id="settings-updates"
        title={t('settings.updates')}
        actions={
          data && data.mode !== 'off' ? (
            <Button size="sm" onClick={() => check.mutate()} disabled={busy || data.state === 'ready' || check.isPending} data-testid="updates-check">
              <RefreshCw aria-hidden="true" />
              {t('updates.check')}
            </Button>
          ) : undefined
        }
      />
      {!data ? (
        <p className="px-4 py-3 text-fg-muted">{t('app.loading')}</p>
      ) : (
        <>
          <div className="flex flex-col gap-2 px-4 py-3" data-testid="updates-state" data-state={data.state} data-mode={data.mode} data-why={data.why}>
            <p className="font-medium">{t('about.version', { version: data.version })}</p>
            {data.mode !== 'off' && (
              <p role={data.state === 'error' ? 'alert' : 'status'} className={`text-sm ${data.state === 'error' ? 'text-danger' : data.latest ? 'text-fg' : 'text-fg-muted'}`} data-testid="updates-status">
                {updateStatus(data)}
                {data.state === 'available' && data.latest?.publishedAt && <span className="text-fg-muted"> {t('updates.published', { date: dateTime(data.latest.publishedAt) })}</span>}
              </p>
            )}
            {data.state === 'downloading' && (
              <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(data.progress ?? 0)} aria-label={t('updates.download', { version: data.latest?.version ?? '' })} className="h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-line">
                <div className="h-full bg-accent transition-[width]" style={{ width: `${data.progress ?? 0}%` }} />
              </div>
            )}
            <p className="text-sm text-fg-muted" data-testid="updates-why">
              {t(`updates.why.${data.why}`)}
            </p>
            {data.latest && (
              <div className="flex flex-wrap items-center gap-2">
                {data.mode === 'auto' && (data.state === 'available' || data.state === 'error') && (
                  <Button size="sm" variant="primary" onClick={() => download.mutate()} disabled={download.isPending} data-testid="updates-download">
                    {t('updates.download', { version: data.latest.version })}
                  </Button>
                )}
                {data.state === 'ready' && (
                  <Button size="sm" variant="primary" onClick={() => install.mutate()} disabled={install.isPending} data-testid="updates-install">
                    {t('updates.install')}
                  </Button>
                )}
                {data.mode === 'notify' && (
                  <Button size="sm" variant="primary" onClick={() => openRelease.mutate()} disabled={openRelease.isPending} data-testid="updates-open-release">
                    {t('updates.openRelease')}
                  </Button>
                )}
              </div>
            )}
            {data.latest && data.latest.notes && (
              <details className="text-sm" data-testid="updates-notes">
                <summary className="cursor-pointer text-fg-muted hover:text-fg">{t('updates.notes')}</summary>
                {/* Plain text from GitHub: never rendered as HTML or Markdown. */}
                <pre tabIndex={0} className="mt-2 max-h-60 overflow-auto rounded-md border border-line bg-canvas p-3 font-sans text-sm whitespace-pre-wrap">{data.latest.notes}</pre>
              </details>
            )}
            {failure && (
              <p role="alert" className="text-sm text-danger" data-testid="updates-error">
                {failure}
              </p>
            )}
          </div>
          {data.mode !== 'off' && (
            <label className="flex items-start gap-3 border-t border-line px-4 py-3">
              <input
                type="checkbox"
                className="mt-1 accent-accent"
                checked={data.automatic}
                disabled={automatic.isPending}
                onChange={(event) => automatic.mutate(event.target.checked)}
                data-testid="updates-automatic"
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">{t('updates.automatic')}</span>
                <span className="text-sm text-fg-muted">{t('updates.automaticHint')}</span>
              </span>
            </label>
          )}
        </>
      )}
    </Card>
  );
}

/** Bundled software: shown here; the full licence texts are in the dialog. */
const CREDITS: [string, string][] = [
  ['Electron and Chromium', 'MIT, BSD-3-Clause and others'],
  ['React', 'MIT'],
  ['Radix UI', 'MIT'],
  ['Tailwind CSS', 'MIT'],
  ['Lucide icons', 'ISC'],
  ['cmdk', 'MIT'],
  ['CodeMirror', 'MIT'],
  ['TanStack Query and Router', 'MIT'],
  ['Zustand', 'MIT'],
  ['React Flow (xyflow)', 'MIT'],
  ['Zod', 'MIT'],
  ['Inter', 'OFL-1.1'],
  ['JetBrains Mono', 'OFL-1.1'],
  ['electron-updater', 'MIT'],
  ['AEL engine and its Python packages', 'MIT and others (engine THIRD_PARTY_NOTICES.md)'],
];

function Licences(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!open || text !== null) return;
    fetch('third-party-licenses.md')
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(setText, () => setText(t('about.licenses.error')));
  }, [open, text]);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        {t('about.licenses')}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} labelledBy="licences-title" className="w-[min(760px,calc(100vw-48px))]">
        <div className="flex max-h-[80vh] flex-col">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 id="licences-title" className="text-md font-semibold">
              {t('about.licenses')}
            </h2>
            <Button variant="ghost" size="icon" aria-label={t('action.close')} onClick={() => setOpen(false)}>
              <X aria-hidden="true" />
            </Button>
          </div>
          <pre tabIndex={0} className="min-h-0 flex-1 overflow-auto p-4 text-xs whitespace-pre-wrap">{text ?? t('app.loading')}</pre>
        </div>
      </Modal>
    </>
  );
}

function About(): React.JSX.Element {
  const info = useAppInfo();
  return (
    <Card aria-labelledby="settings-about">
      <CardHeader
        id="settings-about"
        title={t('settings.about')}
        actions={
          <div className="flex flex-wrap gap-2">
            {info.data?.notices && (
              <Button size="sm" onClick={() => void window.ael.app.openNotices()} data-testid="about-notices">
                <ScrollText aria-hidden="true" />
                {t('about.notices')}
              </Button>
            )}
            <Licences />
          </div>
        }
      />
      {info.data && (
        <div className="flex flex-col gap-1 px-4 py-3">
          <p className="font-medium">
            {t('about.version', { version: info.data.appVersion })}
            {!info.data.packaged && <span className="text-fg-muted"> ({t('about.development')})</span>}
          </p>
          <p className="text-sm text-fg-muted">
            {t('about.runtime', {
              electron: info.data.electronVersion,
              chrome: info.data.chromeVersion,
              platform: info.data.platform,
              arch: info.data.arch,
            })}
          </p>
        </div>
      )}
      <div className="border-t border-line px-4 py-3">
        <h3 className="mb-2 text-sm font-semibold">{t('about.credits')}</h3>
        <ul className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {CREDITS.map(([name, licence]) => (
            <li key={name} className="flex justify-between gap-3">
              <span>{name}</span>
              <span className="text-fg-subtle">{licence}</span>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}

export function SettingsScreen(): React.JSX.Element {
  // Links to /settings#engine (the rail's engine status) scroll to that card.
  useEffect(() => {
    if (window.location.hash.endsWith('#engine')) document.getElementById('engine-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#setup')) document.getElementById('setup-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#account')) document.getElementById('account-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#cloud')) document.getElementById('cloud-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#search')) document.getElementById('search-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#accounts')) document.getElementById('accounts-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#email')) document.getElementById('email-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#browser')) document.getElementById('browser-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#computer')) document.getElementById('computer-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#keys')) document.getElementById('keys-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#mcp')) document.getElementById('mcp-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#linkedin')) document.getElementById('linkedin-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#policy')) document.getElementById('policy-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#updates')) document.getElementById('updates-card')?.scrollIntoView();
    if (window.location.hash.endsWith('#backups')) document.getElementById('backups-card')?.scrollIntoView();
  }, []);
  return (
    <Page title={t('settings.title')}>
      <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6">
        <Account />
        <Appearance />
        <Engine />
        <SetupCard />
        <Models />
        <CloudProviders />
        <WebSearch />
        <Accounts />
        <Email />
        <LinkedIn />
        <Connectors />
        <ApiKeys />
        <McpServers />
        <Browser />
        <ComputerUse />
        <Policy />
        <DataLocation />
        <Backups />
        <Updates />
        <About />
      </div>
    </Page>
  );
}

