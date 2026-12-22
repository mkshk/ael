// Settings (plan section 7.1): appearance, the engine, models and roles, the policy (read
// only: the policy file is the only place permissions come from), data location, and about
// with credits and the third-party licences.
import { Dialog } from 'radix-ui';
import { CircleCheck, CircleHelp, CircleX, FolderOpen, RefreshCw, ScrollText, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Page } from '../components/page';
import { QueryView } from '../components/states';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Segmented } from '../components/ui/segmented';
import { t } from '../i18n';
import { useAppInfo, useModels, usePolicy } from '../lib/api';
import { densities, themes, useAppearance } from '../lib/appearance';
import { useEngineStore } from '../lib/engine';

function Row({ label, children }: { label: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-4 py-3 last:border-0">
      <span className="w-40 shrink-0 font-medium">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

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

function Policy(): React.JSX.Element {
  const policy = usePolicy();
  return (
    <Card aria-labelledby="settings-policy">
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
            <pre data-testid="policy-describe" className="overflow-auto rounded-md border border-line bg-panel p-3 text-sm whitespace-pre-wrap">
              {data.describe}
            </pre>
            <details>
              <summary className="cursor-default text-sm font-medium text-fg-muted hover:text-fg">{t('settings.policy.contents')}</summary>
              <pre className="mt-2 max-h-80 overflow-auto rounded-md border border-line bg-panel p-3 text-sm">{data.text}</pre>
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

/** Bundled software: shown here; the full licence texts are in the dialog. */
const CREDITS: [string, string][] = [
  ['Electron and Chromium', 'MIT, BSD-3-Clause and others'],
  ['React', 'MIT'],
  ['Radix UI', 'MIT'],
  ['Tailwind CSS', 'MIT'],
  ['Lucide icons', 'ISC'],
  ['cmdk', 'MIT'],
  ['TanStack Query and Router', 'MIT'],
  ['Zustand', 'MIT'],
  ['React Flow (xyflow)', 'MIT'],
  ['Zod', 'MIT'],
  ['Inter', 'OFL-1.1'],
  ['JetBrains Mono', 'OFL-1.1'],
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
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button size="sm">{t('about.licenses')}</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-overlay" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-50 flex max-h-[80vh] w-[min(760px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-line bg-canvas shadow-lg">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <Dialog.Title className="text-md font-semibold">{t('about.licenses')}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon" aria-label={t('action.close')}>
                <X aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="sr-only">{t('about.licenses')}</Dialog.Description>
          <pre className="min-h-0 flex-1 overflow-auto p-4 text-xs whitespace-pre-wrap">{text ?? t('app.loading')}</pre>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function About(): React.JSX.Element {
  const info = useAppInfo();
  return (
    <Card aria-labelledby="settings-about">
      <CardHeader id="settings-about" title={t('settings.about')} actions={<Licences />} />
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
  }, []);
  return (
    <Page title={t('settings.title')}>
      <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6">
        <Appearance />
        <Engine />
        <Models />
        <Policy />
        <DataLocation />
        <About />
      </div>
    </Page>
  );
}

