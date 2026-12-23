// Shown while the engine is not running (plan section 7.3): what happened, that nothing is
// lost, and what to do. The supervisor restarts the engine by itself; views reconnect.
import { PlugZap, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { t } from '../i18n';
import { useEngineStore } from '../lib/engine';
import { Button } from './ui/button';

function useSecondsUntil(at: number | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [at]);
  return at === undefined ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

export function EngineBanner(): React.JSX.Element | null {
  const status = useEngineStore((s) => s.status);
  const wasReady = useEngineStore((s) => s.wasReady);
  const [busy, setBusy] = useState(false);
  const seconds = useSecondsUntil(status?.retryAt);
  if (!status || status.state === 'ready' || status.state === 'stopping') return null;
  // The first start is shown in the rail only; the banner is for trouble.
  if (status.state === 'starting' && !wasReady) return null;

  const failed = status.state === 'failed';
  const title =
    status.state === 'restarting'
      ? wasReady
        ? t('banner.restarting')
        : t('banner.notStarted')
      : failed
        ? t('banner.failed')
        : status.state === 'stopped'
          ? t('banner.stopped')
          : t('banner.reconnecting');
  const restart = async (): Promise<void> => {
    setBusy(true);
    try {
      useEngineStore.getState().set(await window.ael.engine.restart());
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      role={failed ? 'alert' : 'status'}
      data-testid="engine-banner"
      className="flex shrink-0 items-start gap-3 border-b border-line bg-warning-subtle px-6 py-3 text-fg"
    >
      <PlugZap aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-warning" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {title} {!failed && t('banner.kept')}
        </p>
        {failed && <p className="text-fg-muted">{t('engine.failedHelp')}</p>}
        {status.lastError && (
          <p data-testid="engine-error" className="text-sm break-words text-fg-muted">
            {t('engine.lastError', { error: status.lastError })}
          </p>
        )}
        {seconds !== null && status.state === 'restarting' && (
          <p className="text-sm text-fg-muted">{t('engine.retryIn', { seconds })}</p>
        )}
      </div>
      <div className="flex shrink-0 gap-2">
        <Button size="sm" onClick={() => void window.ael.app.openLogs()}>
          {t('action.openLogs')}
        </Button>
        <Button size="sm" variant="primary" onClick={() => void restart()} disabled={busy}>
          <RefreshCw aria-hidden="true" />
          {t('action.restart')}
        </Button>
      </div>
    </div>
  );
}
