// M2a: the app skeleton's only screen, showing the engine's state.
// M2b replaces it with the left rail and the core screens.
import { useEffect, useState } from 'react';
import type { AppInfo, EngineState, EngineStatus } from '../../shared/ipc';
import { t } from './i18n';

export function App(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let pushed = false;
    const off = window.ael.engine.onStatus((next) => {
      pushed = true;
      setStatus(next);
    });
    void window.ael.engine.status().then((first) => {
      if (!pushed) setStatus(first);
    });
    void window.ael.app.info().then(setInfo);
    return off;
  }, []);

  const restart = async (): Promise<void> => {
    setBusy(true);
    try {
      setStatus(await window.ael.engine.restart());
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <header className="topbar">
        <span className="wordmark">AEL</span>
        <span className="tagline">{t('app.tagline')}</span>
      </header>
      <main className="content">
        <section className="panel" aria-labelledby="engine-heading">
          <h1 id="engine-heading">{t('engine.heading')}</h1>
          {status ? <EngineDetails status={status} /> : <p className="muted">{t('app.loading')}</p>}
          <div className="actions">
            <button type="button" onClick={() => void restart()} disabled={busy || status?.state === 'stopping'}>
              {t('action.restart')}
            </button>
            <button type="button" className="secondary" onClick={() => void window.ael.app.openLogs()}>
              {t('action.openLogs')}
            </button>
          </div>
        </section>
      </main>
      {info && (
        <footer className="about">
          <span>
            {t('about.version', { version: info.appVersion })}
            {!info.packaged && ` (${t('about.development')})`}
          </span>
          <span>{t('about.runtime', { electron: info.electronVersion, platform: info.platform, arch: info.arch })}</span>
          <span className="path">{t('about.data', { path: info.dataDir })}</span>
        </footer>
      )}
    </div>
  );
}

function EngineDetails({ status }: { status: EngineStatus }): React.JSX.Element {
  const seconds = useSecondsUntil(status.retryAt);
  return (
    <>
      <p className={`state state-${status.state}`} role="status" aria-live="polite" data-testid="engine-state" data-state={status.state}>
        <StateIcon state={status.state} />
        <span>{t(`engine.state.${status.state}`)}</span>
      </p>
      <ul className="facts">
        {status.version && status.irVersion && (
          <li data-testid="engine-version">{t('engine.version', { version: status.version, irVersion: status.irVersion })}</li>
        )}
        {status.pid !== undefined && <li>{t('engine.pid', { pid: status.pid })}</li>}
        {status.restarts > 0 && <li>{t('engine.restarts', { count: status.restarts })}</li>}
        {seconds !== null && <li>{t('engine.retryIn', { seconds })}</li>}
      </ul>
      {status.state === 'failed' && <p className="help">{t('engine.failedHelp')}</p>}
      {status.lastError && (
        <p className="problem" data-testid="engine-error">
          {t('engine.lastError', { error: status.lastError })}
        </p>
      )}
    </>
  );
}

/** Whole seconds until `at` (ms since the epoch), updated every second; null without a target. */
function useSecondsUntil(at: number | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [at]);
  return at === undefined ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

/** Never colour alone: each state has its own shape, and the label is always shown next to it. */
function StateIcon({ state }: { state: EngineState }): React.JSX.Element {
  const common = { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': true, focusable: false } as const;
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  switch (state) {
    case 'ready':
      return (
        <svg {...common} {...stroke}>
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 3 3 5-6" />
        </svg>
      );
    case 'failed':
      return (
        <svg {...common} {...stroke}>
          <circle cx="12" cy="12" r="9" />
          <path d="m9 9 6 6M15 9l-6 6" />
        </svg>
      );
    case 'stopped':
      return (
        <svg {...common} {...stroke}>
          <circle cx="12" cy="12" r="9" />
          <rect x="9" y="9" width="6" height="6" rx="1" />
        </svg>
      );
    default:
      return (
        <svg {...common} {...stroke} className="spin">
          <path d="M21 12a9 9 0 1 1-6.2-8.6" />
        </svg>
      );
  }
}
