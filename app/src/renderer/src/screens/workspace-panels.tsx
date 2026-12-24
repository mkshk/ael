// The Workspace's side parts (docs/desktop-app.md, "Workspace"): the Servers panel (the ports that
// programs started in the editor's terminals listen on) and the Runtimes dialog (Node.js, Python
// and uv for the terminals, and whether git is there).
import { useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, CircleStop, Eye, LoaderCircle, SquareTerminal, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { RuntimeInfo, RuntimesView, WorkspaceInfo } from '../../../shared/workspace';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { t } from '../i18n';
import { unwrap } from '../lib/api';
import { bytes } from '../lib/format';
import { runtimesKey, serversKey, useRuntimes, useServers, workspaceKey } from '../lib/workspace';

/** Runs a call that answers WorkspaceInfo, and keeps the cache current. */
function useWorkspaceAction(onError: (message: string) => void) {
  const client = useQueryClient();
  return async (work: () => Promise<WorkspaceInfo>): Promise<void> => {
    try {
      client.setQueryData(workspaceKey, await work());
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
}

/** `focusAddress` changes when the address field should take focus (the tab strip's "+"). */
export function ServersPanel({ onClose, onError, focusAddress }: { onClose(): void; onError(message: string): void; focusAddress: number }): React.JSX.Element {
  const query = useServers(true);
  const addressField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusAddress > 0) addressField.current?.focus();
  }, [focusAddress]);
  const client = useQueryClient();
  const act = useWorkspaceAction(onError);
  const [address, setAddress] = useState('');
  const headingId = useId();
  const servers = query.data ?? [];

  const openAddress = (event: FormEvent): void => {
    event.preventDefault();
    if (!address.trim()) return;
    void act(() => unwrap(window.ael.workspace.openPreview(address.trim()))).then(() => setAddress(''));
  };
  const stop = async (pid: number): Promise<void> => {
    try {
      client.setQueryData(serversKey, await unwrap(window.ael.workspace.stopServer(pid)));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <aside aria-labelledby={headingId} data-testid="workspace-servers" className="flex w-80 shrink-0 flex-col border-l border-line bg-canvas">
      <div className="flex h-9 items-center justify-between border-b border-line pl-3 pr-1">
        <h2 id={headingId} className="text-sm font-semibold">
          {t('workspace.servers')}
        </h2>
        <Button variant="ghost" size="icon" aria-label={t('workspace.servers.close')} onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {servers.length === 0 ? (
          <p className="px-3 py-4 text-sm text-fg-muted">{query.isPending ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : t('workspace.servers.empty')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {servers.map((s) => (
              <li key={s.port} className="flex flex-col gap-1.5 px-3 py-2.5" data-testid="workspace-server">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-mono text-sm font-semibold">{t('workspace.servers.port', { port: String(s.port) })}</span>
                  <span className="truncate text-xs text-fg-muted">{s.name}</span>
                </div>
                <div className="-ml-2 flex flex-wrap gap-0.5">
                  <Button size="sm" variant="ghost" onClick={() => void act(() => unwrap(window.ael.workspace.openPreview(s.url)))}>
                    <Eye aria-hidden="true" />
                    {t('workspace.servers.preview')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void act(() => unwrap(window.ael.workspace.showServerOutput(s.terminalId)))}>
                    <SquareTerminal aria-hidden="true" />
                    {t('workspace.servers.output')}
                  </Button>
                  <Button size="sm" variant="ghost" aria-label={`${t('workspace.servers.stop')} ${t('workspace.servers.port', { port: String(s.port) })}`} onClick={() => void stop(s.pid)}>
                    <CircleStop aria-hidden="true" />
                    {t('workspace.servers.stop')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      <form onSubmit={openAddress} className="flex flex-col gap-1.5 border-t border-line p-3">
        <label htmlFor={`${headingId}-address`} className="text-xs font-medium text-fg-muted">
          {t('workspace.servers.other')}
        </label>
        <div className="flex gap-1.5">
          <Input ref={addressField} id={`${headingId}-address`} value={address} onChange={(e) => setAddress(e.target.value)} placeholder={t('workspace.servers.otherHint')} spellCheck={false} />
          <Button type="submit" disabled={!address.trim()}>
            {t('workspace.servers.open')}
          </Button>
        </div>
      </form>
    </aside>
  );
}

function RuntimeRow({ runtime, onError }: { runtime: RuntimeInfo; onError(message: string): void }): React.JSX.Element {
  const client = useQueryClient();
  const run = async (work: () => Promise<RuntimesView>): Promise<void> => {
    try {
      client.setQueryData(runtimesKey, await work());
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  const ws = window.ael.workspace;
  let status: React.ReactNode;
  let action: React.ReactNode = null;
  switch (runtime.state) {
    case 'installed':
      status = (
        <span className="flex items-center gap-1 text-success">
          <CircleCheck aria-hidden="true" className="size-4" />
          {t('workspace.runtimes.installed')}
        </span>
      );
      action = (
        <Button size="sm" variant="ghost" onClick={() => void run(() => unwrap(ws.removeRuntime(runtime.id)))}>
          {t('workspace.runtimes.remove')}
        </Button>
      );
      break;
    case 'installing':
      status = (
        <span role="status" className="flex items-center gap-1 text-fg-muted">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
          {t('workspace.runtimes.progress', { done: bytes(runtime.doneBytes ?? 0), total: bytes(runtime.sizeBytes) })}
        </span>
      );
      action = (
        <Button size="sm" variant="ghost" onClick={() => void run(() => unwrap(ws.cancelRuntime(runtime.id)))}>
          {t('workspace.runtimes.cancel')}
        </Button>
      );
      break;
    case 'failed':
      status = (
        <span className="flex items-start gap-1 text-danger">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {runtime.error}
        </span>
      );
      action = (
        <Button size="sm" onClick={() => void run(() => unwrap(ws.installRuntime(runtime.id)))}>
          {t('workspace.runtimes.retry')}
        </Button>
      );
      break;
    case 'unavailable':
      status = <span className="text-fg-muted">{t('workspace.runtimes.unavailable')}</span>;
      break;
    default:
      status = <span className="text-fg-muted">{t('workspace.runtimes.meta', { size: bytes(runtime.sizeBytes), licence: runtime.licence })}</span>;
      action = (
        <Button size="sm" onClick={() => void run(() => unwrap(ws.installRuntime(runtime.id)))}>
          {t('workspace.runtimes.install')}
        </Button>
      );
  }
  return (
    <li className="flex items-center gap-3 py-2.5" data-testid={`runtime-${runtime.id}`} data-state={runtime.state}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">
          {runtime.name} <span className="font-normal text-fg-muted">{runtime.version}</span>
        </span>
        <span className="text-sm">{status}</span>
      </div>
      {action}
    </li>
  );
}

export function RuntimesDialog({ open, onClose, onRestart }: { open: boolean; onClose(): void; onRestart(): void }): React.JSX.Element {
  const query = useRuntimes(open);
  const [problem, setProblem] = useState<string | null>(null);
  const titleId = useId();
  const view = query.data;
  return (
    <Modal open={open} onClose={onClose} labelledBy={titleId} className="w-[34rem] max-w-[calc(100vw-2rem)]">
      <div className="flex flex-col gap-3 p-5">
        <h2 id={titleId} className="text-lg font-semibold">
          {t('workspace.runtimes.title')}
        </h2>
        <p className="text-sm text-fg-muted">{t('workspace.runtimes.body')}</p>
        {problem && (
          <p role="alert" className="text-sm text-danger">
            {problem}
          </p>
        )}
        {view ? (
          <>
            <ul className="flex flex-col divide-y divide-line border-y border-line">
              {view.runtimes.map((r) => (
                <RuntimeRow key={r.id} runtime={r} onError={setProblem} />
              ))}
              <li className="flex items-center gap-3 py-2.5" data-testid="runtime-git">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium">{t('workspace.git')}</span>
                  {view.git.found ? (
                    <span className="flex items-center gap-1 text-sm text-success">
                      <CircleCheck aria-hidden="true" className="size-4" />
                      {view.git.version}
                    </span>
                  ) : (
                    <span className="text-sm text-fg-muted">{t(`workspace.git.${view.git.help}`)}</span>
                  )}
                </div>
                {!view.git.found && view.git.help === 'windows' && (
                  <Button size="sm" onClick={() => void window.ael.workspace.getGit()}>
                    {t('workspace.git.windows.get')}
                  </Button>
                )}
              </li>
            </ul>
            {view.restartNeeded && (
              <div className="flex items-center justify-between gap-3 rounded-md bg-warning-subtle px-3 py-2 text-sm">
                <span>{t('workspace.runtimes.restart')}</span>
                <Button size="sm" onClick={onRestart}>
                  {t('workspace.restart')}
                </Button>
              </div>
            )}
          </>
        ) : (
          <LoaderCircle aria-hidden="true" className="size-5 animate-spin text-fg-muted" />
        )}
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose} data-autofocus>
            {t('workspace.runtimes.done')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
