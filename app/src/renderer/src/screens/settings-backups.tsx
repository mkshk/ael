// Settings → Backups (main/data/backups.ts; docs/backups.md): the daily backups AEL keeps, Back up now,
// Export, and Restore, which checks the backup, says what it holds and asks before it replaces anything.
import { Archive, Download, FolderOpen, RotateCcw, TriangleAlert, Upload } from 'lucide-react';
import { useState } from 'react';
import { errorText } from '../components/settings-parts';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Modal } from '../components/ui/modal';
import { t, tDynamic, tn } from '../i18n';
import { ApiError } from '../lib/api';
import { useBackupChoose, useBackupExport, useBackupInspect, useBackupNow, useBackupRestore, useBackupsInfo, useBackupsOpenFolder } from '../lib/backups';
import { bytes, dateTime, timeAgo } from '../lib/format';
import type { BackupRef, BackupSummary } from '../../../shared/backups';

function RestoreDialog({ summary, onClose }: { summary: BackupSummary | null; onClose(): void }): React.JSX.Element {
  const restore = useBackupRestore();
  const presence = restore.error instanceof ApiError && restore.error.code === 'presence_required';
  const close = (): void => {
    if (restore.isPending) return;
    restore.reset();
    onClose();
  };
  return (
    <Modal open={!!summary} onClose={close} labelledBy="restore-title" describedBy="restore-body" dismissible={!restore.isPending}>
      {summary && (
        <div className="flex flex-col gap-3 p-5" data-testid="restore-dialog">
          <h2 id="restore-title" className="flex items-center gap-2 text-md font-semibold">
            <TriangleAlert aria-hidden="true" className="size-5 text-warning" />
            {t('backups.confirmTitle')}
          </h2>
          <div id="restore-body" className="flex flex-col gap-2">
            <p className="font-medium" data-testid="restore-summary">
              {t('backups.summary', {
                when: dateTime(summary.created),
                version: summary.aelVersion,
                runs: tn('backups.runs', summary.runs),
                items: tn('backups.items', summary.memoryItems),
                size: bytes(summary.size),
              })}
            </p>
            {!summary.sameProfile && (
              <p className="rounded-md bg-warning-subtle px-3 py-2 text-sm" data-testid="restore-other-profile">
                {t('backups.otherProfile')}
              </p>
            )}
            <p>{t('backups.confirmBody')}</p>
            <p className="text-fg-muted">{t('backups.confirmKeys')}</p>
            {summary.skipped > 0 && <p className="text-sm text-fg-muted">{tn('backups.skipped', summary.skipped)}</p>}
          </div>
          {restore.error && (
            <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-danger" data-testid="restore-error">
              {presence ? t('backups.presence') : restore.error.message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close} disabled={restore.isPending} data-autofocus>
              {t('backups.cancel')}
            </Button>
            <Button variant="danger" disabled={restore.isPending} onClick={() => restore.mutate(summary.ref, { onSuccess: onClose })} data-testid="restore-confirm">
              <RotateCcw aria-hidden="true" />
              {t('backups.confirm')}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Settings → Backups. */
export function Backups(): React.JSX.Element {
  const query = useBackupsInfo();
  const now = useBackupNow();
  const exportTo = useBackupExport();
  const inspect = useBackupInspect();
  const choose = useBackupChoose();
  const openFolder = useBackupsOpenFolder();
  const [summary, setSummary] = useState<BackupSummary | null>(null);
  const data = query.data;
  const busy = !!data?.busy || now.isPending || exportTo.isPending || inspect.isPending || choose.isPending;
  const failure = errorText(query.error ?? now.error ?? exportTo.error ?? inspect.error ?? choose.error ?? openFolder.error) ?? data?.error ?? null;
  const ask = (ref: BackupRef): void => inspect.mutate(ref, { onSuccess: setSummary });
  return (
    <Card aria-labelledby="settings-backups" id="backups-card" data-testid="settings-backups">
      <CardHeader
        id="settings-backups"
        title={t('settings.backups')}
        actions={
          data?.available ? (
            <Button size="sm" onClick={() => now.mutate()} disabled={busy} data-testid="backups-now">
              <Archive aria-hidden="true" />
              {t('backups.now')}
            </Button>
          ) : undefined
        }
      />
      {!data ? (
        <p className="px-4 py-3 text-fg-muted">{t('app.loading')}</p>
      ) : !data.available ? (
        <p className="px-4 py-3 text-fg-muted">{data.reason}</p>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3">
          <p className="text-sm text-fg-muted">{t('backups.intro')}</p>
          <p className="text-sm" data-testid="backups-schedule">
            {t('backups.daily', { keep: data.keep })} {data.lastAutomatic ? t('backups.last', { when: timeAgo(data.lastAutomatic) }) : ''}
          </p>
          {data.busy && (
            <p role="status" className="text-sm font-medium" data-testid="backups-busy" data-busy={data.busy}>
              {data.busy === 'restore' ? t('backups.working.restore', { step: data.step ?? '…' }) : t(`backups.working.${data.busy}`)}
            </p>
          )}
          {data.restored && !data.busy && (
            <p role="status" className="text-sm text-success" data-testid="backups-restored">
              {t('backups.restored', { from: data.restored.from, when: timeAgo(data.restored.at) })}
            </p>
          )}
          {exportTo.data && (
            <p role="status" className="text-sm break-all" data-testid="backups-exported">
              {t('backups.exported', { file: exportTo.data.file, size: bytes(exportTo.data.size) })}
            </p>
          )}
          {failure && (
            <p role="alert" className="text-sm text-danger" data-testid="backups-error">
              {failure}
            </p>
          )}
          {data.backups.length === 0 ? (
            <p className="text-sm text-fg-muted" data-testid="backups-empty">
              {t('backups.none')}
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-line rounded-md border border-line" data-testid="backups-list">
              {data.backups.map((b) => (
                <li key={b.name} className="flex flex-wrap items-center gap-3 px-3 py-2" data-testid="backup-row" data-name={b.name}>
                  <span className="min-w-40 font-medium">{dateTime(b.createdAt)}</span>
                  <Badge>{tDynamic(`backups.kind.${b.kind}`, b.kind)}</Badge>
                  <span className="text-sm text-fg-muted">{bytes(b.size)}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto"
                    disabled={busy}
                    onClick={() => ask(`list:${b.name}` as BackupRef)}
                    aria-label={t('backups.restoreThis', { when: dateTime(b.createdAt) })}
                    data-testid="backup-restore"
                  >
                    <RotateCcw aria-hidden="true" />
                    {t('backups.restore')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => exportTo.mutate()} disabled={busy} data-testid="backups-export">
              <Download aria-hidden="true" />
              {t('backups.export')}
            </Button>
            <Button size="sm" onClick={() => choose.mutate(undefined, { onSuccess: (s) => s && setSummary(s) })} disabled={busy} data-testid="backups-choose">
              <Upload aria-hidden="true" />
              {t('backups.fromFile')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => openFolder.mutate()} data-testid="backups-folder">
              <FolderOpen aria-hidden="true" />
              {t('backups.openFolder')}
            </Button>
          </div>
        </div>
      )}
      <RestoreDialog summary={summary} onClose={() => setSummary(null)} />
    </Card>
  );
}
