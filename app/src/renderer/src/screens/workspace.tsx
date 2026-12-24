// The Workspace screen (docs/desktop-app.md, "Workspace"): a folder open in the code editor,
// with its terminal and git. The editor is a separate page that the main process lays over
// this screen's editor area (main/workspace/view.ts); this screen measures the area and tells
// the main process where it is, or that the editor must be hidden (another screen, a dialog).
import { ArrowLeft, ArrowRight, Bot, Boxes, CircleAlert, Code, ExternalLink, FolderCode, FolderOpen, Globe, LoaderCircle, Plus, RotateCw, ScrollText, Server, SquareCode, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { PreviewAction, PreviewTab, WorkspaceInfo, WorkspaceTab } from '../../../shared/workspace';
import { Page } from '../components/page';
import { EmptyState, ErrorState, LoadingRows } from '../components/states';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { unwrap } from '../lib/api';
import { timeAgo } from '../lib/format';
import { useOverlays, useWorkspaceInfo, workspaceKey } from '../lib/workspace';
import { useQueryClient } from '@tanstack/react-query';
import { AgentPanel } from './workspace-agent';
import { RuntimesDialog, ServersPanel } from './workspace-panels';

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

/** A preview tab's name: its page title, else the address's host and port. */
function previewName(preview: PreviewTab): string {
  if (preview.title.trim()) return preview.title.trim();
  try {
    return new URL(preview.url).host;
  } catch {
    return preview.url;
  }
}

function TabStrip({ info, onSelect, onClose, onNew }: { info: WorkspaceInfo; onSelect(tab: WorkspaceTab): void; onClose(id: string): void; onNew(): void }): React.JSX.Element {
  const tab = (id: WorkspaceTab, name: string, icon: React.ReactNode): React.JSX.Element => {
    const active = info.active === id;
    return (
      <div key={id} className={cn('flex h-full shrink-0 items-center border-r border-line', active ? 'bg-panel text-fg' : 'text-fg-muted hover:bg-hover')}>
        <button
          type="button"
          aria-current={active ? 'true' : undefined}
          data-testid={`workspace-tab-${id}`}
          onClick={() => onSelect(id)}
          className={cn('flex h-full max-w-56 items-center gap-1.5 px-3 text-sm', id === 'editor' ? '' : 'pr-1')}
        >
          {icon}
          <span className="truncate">{name}</span>
        </button>
        {id !== 'editor' && (
          <Button variant="ghost" size="icon" className="mr-1 size-6" aria-label={t('workspace.tab.close', { name })} onClick={() => onClose(id)}>
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
    );
  };
  return (
    <div role="group" aria-label={t('workspace.tabs')} className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-line bg-canvas">
      {tab('editor', t('workspace.tab.editor'), <SquareCode aria-hidden="true" className="size-4" />)}
      {info.previews.map((p) =>
        tab(p.id, previewName(p), p.loading ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : <Globe aria-hidden="true" className="size-4" />),
      )}
      <Button variant="ghost" size="icon" className="m-1 size-7 self-center" aria-label={t('workspace.tab.new')} onClick={onNew}>
        <Plus aria-hidden="true" />
      </Button>
    </div>
  );
}

function PreviewBar({ preview, onAct, onNavigate }: { preview: PreviewTab; onAct(action: PreviewAction): void; onNavigate(address: string): void }): React.JSX.Element {
  const [address, setAddress] = useState(preview.url);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setAddress(preview.url);
  }, [preview.url]);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const next = address.trim();
    if (next) onNavigate(next);
    (document.activeElement as HTMLElement | null)?.blur();
  };
  return (
    <form onSubmit={submit} data-testid="workspace-preview-bar" className="flex h-10 shrink-0 items-center gap-1 border-b border-line bg-canvas px-2">
      <Button type="button" variant="ghost" size="icon" aria-label={t('workspace.preview.back')} disabled={!preview.canGoBack} onClick={() => onAct('back')}>
        <ArrowLeft aria-hidden="true" />
      </Button>
      <Button type="button" variant="ghost" size="icon" aria-label={t('workspace.preview.forward')} disabled={!preview.canGoForward} onClick={() => onAct('forward')}>
        <ArrowRight aria-hidden="true" />
      </Button>
      <Button type="button" variant="ghost" size="icon" aria-label={t('workspace.preview.reload')} onClick={() => onAct('reload')}>
        {preview.loading ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <RotateCw aria-hidden="true" />}
      </Button>
      <Input
        aria-label={t('workspace.preview.address')}
        value={address}
        spellCheck={false}
        className="h-8 font-mono text-sm"
        onFocus={(e) => {
          editing.current = true;
          e.currentTarget.select();
        }}
        onBlur={() => {
          editing.current = false;
          setAddress(preview.url);
        }}
        onChange={(e) => setAddress(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') (e.currentTarget as HTMLInputElement).blur();
        }}
      />
      <Button type="button" variant="ghost" size="icon" aria-label={t('workspace.preview.devtools')} onClick={() => onAct('devtools')}>
        <Code aria-hidden="true" />
      </Button>
      <Button type="button" variant="ghost" size="icon" aria-label={t('workspace.preview.browser')} onClick={() => onAct('browser')}>
        <ExternalLink aria-hidden="true" />
      </Button>
    </form>
  );
}

export function WorkspaceScreen(): React.JSX.Element {
  const query = useWorkspaceInfo();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const [serversOpen, setServersOpen] = useState(false);
  const [focusAddress, setFocusAddress] = useState(0);
  const [runtimesOpen, setRuntimesOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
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
  // Preview calls keep the screen usable while they run (no busy state).
  const quick = async (work: () => Promise<WorkspaceInfo>): Promise<void> => {
    setProblem(null);
    try {
      client.setQueryData(workspaceKey, await work());
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  };
  const ws = window.ael.workspace;
  const activePreview = info?.previews.find((p) => p.id === info.active) ?? null;

  const actions = (
    <>
      {info?.folder && (
        <Button size="sm" variant="ghost" className="aria-pressed:bg-hover" aria-pressed={agentOpen} onClick={() => setAgentOpen((open) => !open)}>
          <Bot aria-hidden="true" />
          {t('workspace.agent')}
        </Button>
      )}
      {info?.folder && (
        <Button size="sm" variant="ghost" className="aria-pressed:bg-hover" aria-pressed={serversOpen} onClick={() => setServersOpen((open) => !open)}>
          <Server aria-hidden="true" />
          {t('workspace.servers')}
        </Button>
      )}
      {info && (
        <Button size="sm" variant="ghost" onClick={() => setRuntimesOpen(true)}>
          <Boxes aria-hidden="true" />
          {t('workspace.runtimes')}
        </Button>
      )}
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
    let inside: React.ReactNode = null;
    if (overlays > 0) inside = <span>{t('workspace.hidden')}</span>;
    else if (activePreview?.error) {
      inside = (
        <div role="alert" className="flex flex-col items-center gap-2 px-6 text-center">
          <CircleAlert aria-hidden="true" className="size-6 text-danger" strokeWidth={1.5} />
          <p className="max-w-lg">{t('workspace.preview.failed', { error: activePreview.error })}</p>
          <Button onClick={() => void quick(() => unwrap(ws.previewAction(activePreview.id, 'reload')))}>
            <RotateCw aria-hidden="true" />
            {t('workspace.preview.retry')}
          </Button>
        </div>
      );
    } else if (!activePreview && (info.state === 'starting' || info.state === 'stopping')) {
      inside = (
        <span role="status" className="flex items-center gap-2">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
          {t(info.state === 'starting' ? 'workspace.starting' : 'workspace.stopping')}
        </span>
      );
    }
    body = (
      <div className="flex h-full min-h-0 flex-col">
        <TabStrip
          info={info}
          onSelect={(tab) => void quick(() => unwrap(ws.select(tab)))}
          onClose={(id) => void quick(() => unwrap(ws.closePreview(id)))}
          onNew={() => {
            setServersOpen(true);
            setFocusAddress((n) => n + 1);
          }}
        />
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            {activePreview && (
              <PreviewBar
                key={activePreview.id}
                preview={activePreview}
                onAct={(action) => void quick(() => unwrap(ws.previewAction(activePreview.id, action)))}
                onNavigate={(address) => void quick(() => unwrap(ws.navigatePreview(activePreview.id, address)))}
              />
            )}
            {/* The editor, or the active preview, is drawn over this area; what is inside shows
                only while neither is (starting, a dialog open, a page that did not load). */}
            <div
              ref={area}
              data-testid="workspace-editor-area"
              data-state={info.state}
              data-active={info.active}
              aria-label={activePreview ? previewName(activePreview) : t('workspace.area', { name: info.name ?? '' })}
              aria-busy={info.state === 'starting'}
              className="relative grid min-h-0 flex-1 place-items-center bg-panel text-fg-muted"
            >
              {inside}
            </div>
          </div>
          {serversOpen && <ServersPanel onClose={() => setServersOpen(false)} onError={setProblem} focusAddress={focusAddress} />}
          {agentOpen && <AgentPanel folder={info.folder} name={info.name ?? info.folder} onClose={() => setAgentOpen(false)} onError={setProblem} />}
        </div>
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
        <div role="alert" className="flex items-center gap-2 border-b border-line bg-danger-subtle py-1 pl-6 pr-2 text-sm text-danger">
          <span className="min-w-0 flex-1">{problem}</span>
          <Button variant="ghost" size="icon" className="size-7 text-danger" aria-label={t('workspace.dismiss')} onClick={() => setProblem(null)}>
            <X aria-hidden="true" />
          </Button>
        </div>
      )}
      {body}
      <RuntimesDialog
        open={runtimesOpen}
        onClose={() => setRuntimesOpen(false)}
        onRestart={() => {
          setRuntimesOpen(false);
          void restart();
        }}
      />
    </Page>
  );
}
