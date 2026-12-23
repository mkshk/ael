// The Workspace screen (docs/desktop-app.md, "Workspace"): a folder open in the code editor,
// with its terminal and git. The editor is a separate page that the main process lays over
// this screen's editor area (main/workspace/view.ts); this screen measures the area and tells
// the main process where it is, or that the editor must be hidden (another screen, a dialog).
import { CircleAlert, FolderCode, FolderOpen, LoaderCircle, RotateCw, ScrollText, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceInfo } from '../../../shared/workspace';
import { Page } from '../components/page';
import { EmptyState, ErrorState, LoadingRows } from '../components/states';
import { Button } from '../components/ui/button';
import { t } from '../i18n';
import { unwrap } from '../lib/api';
import { timeAgo } from '../lib/format';
import { useOverlays, useWorkspaceInfo, workspaceKey } from '../lib/workspace';
import { useQueryClient } from '@tanstack/react-query';

/** Tells the main process where the editor area is, while `show` holds; hides the editor otherwise. */
function useEditorPlacement(area: React.RefObject<HTMLDivElement | null>, show: boolean): void {
  const overlays = useOverlays((s) => s.open);
  const visible = show && overlays === 0;
  useLayoutEffect(() => {
    if (!visible) {
      void window.ael.workspace.place(null);
      return;
    }
    let last = '';
    const send = (): void => {
      const el = area.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const placement = { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.max(0, Math.round(r.width)), height: Math.max(0, Math.round(r.height)) };
      const key = JSON.stringify(placement);
      if (key === last) return;
      last = key;
      void window.ael.workspace.place(placement);
    };
    send();
    const observer = new ResizeObserver(send);
    if (area.current) observer.observe(area.current);
    window.addEventListener('resize', send);
    // Banners above the screen move the area without resizing it.
    const timer = window.setInterval(send, 400);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', send);
      window.clearInterval(timer);
      void window.ael.workspace.place(null);
    };
  }, [area, visible]);
}

function RecentList({ info, onOpen, onForget, busy }: { info: WorkspaceInfo; onOpen(path: string): void; onForget(path: string): void; busy: boolean }): React.JSX.Element | null {
  if (info.recent.length === 0) return null;
  return (
    <section aria-labelledby="recent-heading" className="mx-auto w-full max-w-xl px-6 pb-10">
      <h2 id="recent-heading" className="mb-2 text-sm font-semibold text-fg-muted">
        {t('workspace.recent')}
      </h2>
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line" data-testid="workspace-recent">
        {info.recent.map((r) => (
          <li key={r.path} className="flex items-center gap-2 px-3 py-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => onOpen(r.path)}
              aria-label={t('workspace.recent.open', { name: r.name })}
              className="flex min-w-0 flex-1 flex-col items-start rounded-md px-1 py-0.5 text-left hover:bg-hover disabled:opacity-50"
            >
              <span className="truncate font-medium">{r.name}</span>
              <span className="w-full truncate text-xs text-fg-muted">{r.path}</span>
            </button>
            <span className="shrink-0 text-xs text-fg-subtle">{timeAgo(new Date(r.openedAt).toISOString())}</span>
            <Button variant="ghost" size="icon" aria-label={t('workspace.recent.forget', { name: r.name })} onClick={() => onForget(r.path)}>
              <X aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function WorkspaceScreen(): React.JSX.Element {
  const query = useWorkspaceInfo();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const info = query.data;
  const showEditor = !!info && info.folder !== null && (info.state === 'starting' || info.state === 'ready');
  useEditorPlacement(area, showEditor);
  const overlays = useOverlays((s) => s.open);

  useEffect(() => {
    if (info?.state === 'ready') setProblem(null);
  }, [info?.state]);

  const act = async (work: () => Promise<WorkspaceInfo | null>): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const next = await work();
      if (next) client.setQueryData(workspaceKey, next);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const openFolder = (): Promise<void> => act(() => unwrap(window.ael.workspace.openFolder()));
  const openRecent = (path: string): Promise<void> => act(() => unwrap(window.ael.workspace.openRecent(path)));
  const forget = (path: string): Promise<void> => act(() => unwrap(window.ael.workspace.forgetRecent(path)));
  const close = (): Promise<void> => act(() => unwrap(window.ael.workspace.close()));
  const restart = (): Promise<void> => act(() => unwrap(window.ael.workspace.restart()));

  const actions = (
    <>
      {info?.folder && (
        <Button size="sm" variant="ghost" onClick={() => void restart()} disabled={busy || info.state === 'starting'}>
          <RotateCw aria-hidden="true" />
          {t('workspace.restart')}
        </Button>
      )}
      {info?.folder && (
        <Button size="sm" variant="ghost" onClick={() => void close()} disabled={busy}>
          <X aria-hidden="true" />
          {t('workspace.close')}
        </Button>
      )}
      <Button size="sm" variant={info?.folder ? 'secondary' : 'primary'} onClick={() => void openFolder()} disabled={busy}>
        <FolderOpen aria-hidden="true" />
        {t('workspace.openFolder')}
      </Button>
    </>
  );

  let body: React.JSX.Element;
  if (query.isPending) body = <LoadingRows />;
  else if (query.error) body = <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  else if (!info || info.folder === null || info.state === 'closed') {
    body = (
      <div className="flex h-full flex-col overflow-auto">
        <EmptyState
          icon={FolderCode}
          title={t('workspace.empty.title')}
          action={
            <Button variant="primary" onClick={() => void openFolder()} disabled={busy}>
              <FolderOpen aria-hidden="true" />
              {t('workspace.openFolder')}
            </Button>
          }
        >
          {t('workspace.empty.body')}
        </EmptyState>
        {info && <RecentList info={info} onOpen={(p) => void openRecent(p)} onForget={(p) => void forget(p)} busy={busy} />}
      </div>
    );
  } else if (info.state === 'failed') {
    body = (
      <div role="alert" className="flex flex-col items-center gap-2 px-6 py-10 text-center">
        <CircleAlert aria-hidden="true" className="mb-1 size-8 text-danger" strokeWidth={1.5} />
        <p className="font-medium">{t('workspace.failed.title')}</p>
        <p className="max-w-lg text-fg-muted">{t('workspace.failed.body', { error: info.error ?? '' })}</p>
        <div className="mt-2 flex gap-2">
          <Button variant="primary" onClick={() => void restart()} disabled={busy}>
            <RotateCw aria-hidden="true" />
            {t('workspace.restart')}
          </Button>
          <Button onClick={() => void window.ael.app.openLogs()}>
            <ScrollText aria-hidden="true" />
            {t('workspace.openLogs')}
          </Button>
        </div>
      </div>
    );
  } else {
    body = (
      <div
        ref={area}
        data-testid="workspace-editor-area"
        data-state={info.state}
        aria-label={t('workspace.area', { name: info.name ?? '' })}
        aria-busy={info.state === 'starting'}
        className="relative grid h-full place-items-center bg-panel text-fg-muted"
      >
        {/* Seen only while the editor is not drawn over this area. */}
        {info.state === 'starting' || info.state === 'stopping' ? (
          <span role="status" className="flex items-center gap-2">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            {t(info.state === 'starting' ? 'workspace.starting' : 'workspace.stopping')}
          </span>
        ) : overlays > 0 ? (
          <span>{t('workspace.hidden')}</span>
        ) : null}
      </div>
    );
  }

  return (
    <Page
      title={info?.name ?? t('workspace.title')}
      description={info?.folder ?? undefined}
      actions={actions}
      scroll={false}
    >
      {problem && (
        <div role="alert" className="border-b border-line bg-danger-subtle px-6 py-2 text-sm text-danger">
          {problem}
        </div>
      )}
      {body}
    </Page>
  );
}
