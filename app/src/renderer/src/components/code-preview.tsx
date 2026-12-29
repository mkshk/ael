// What the coding agent's approvals show (docs/decisions/0023): the exact command and where it runs, and, in a
// project the task created, every change since the last command the person approved (none of it ran before the
// person saw it); the project a template would create; the commits a push would send.
import { FilePlus2, FileMinus2, FilePen, FolderPlus, GitBranch, Globe, KeyRound, Link2, Play, Server, Terminal, TriangleAlert, Upload } from 'lucide-react';
import type { ChangedFile, CommandPreview, NewProjectPreview, PushPreview } from '../../../shared/views';
import { t, tn } from '../i18n';
import { DiffView } from './diff-view';
import { Badge } from './ui/badge';

const STATUS_ICON = { added: FilePlus2, modified: FilePen, deleted: FileMinus2 } as const;
const STATUS_TONE = { added: 'success', modified: 'info', deleted: 'danger' } as const;

function whereText(where: string): string {
  if (where === 'host') return t('code.where.host');
  return t('code.where.container', { image: where.replace(/^container\s+/, '') });
}

function ChangedFiles({ files }: { files: ChangedFile[] }): React.JSX.Element {
  return (
    <ul className="flex max-h-48 flex-col gap-1 overflow-auto text-sm" data-testid="command-changes-files">
      {files.map((f) => {
        const Icon = STATUS_ICON[f.status];
        return (
          <li key={f.path} className="flex min-w-0 items-center gap-2" data-status={f.status}>
            <Badge tone={STATUS_TONE[f.status]}>
              <Icon aria-hidden="true" />
              {t(`code.status.${f.status}`)}
            </Badge>
            <code className="truncate">{f.path}</code>
            {f.link && (
              <Badge tone="warning">
                <Link2 aria-hidden="true" />
                {t('code.link')}
              </Badge>
            )}
            {!f.shownWhole && <span className="text-xs text-fg-subtle">{t('code.notShown')}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export function CommandRunPreview({ preview }: { preview: CommandPreview }): React.JSX.Element {
  const changes = preview.changes;
  return (
    <div className="flex flex-col gap-3" data-testid="command-preview" data-where={preview.where === 'host' ? 'host' : 'container'}>
      <p className="flex items-center gap-2 font-medium">
        {preview.keepsRunning ? <Server aria-hidden="true" className="size-4 text-fg-muted" /> : <Terminal aria-hidden="true" className="size-4 text-fg-muted" />}
        {t(preview.keepsRunning ? 'code.command.starts' : 'code.command.runs')}
      </p>
      <pre tabIndex={0} className="overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas px-3 py-2 font-mono text-sm" data-testid="command-text">
        {preview.command}
      </pre>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('code.command.folder')}</dt>
        <dd>
          <code>{preview.cwd}</code>
        </dd>
        <dt className="text-fg-muted">{t('code.command.where')}</dt>
        <dd data-testid="command-where">{whereText(preview.where)}</dd>
        {preview.keys.length > 0 && (
          <>
            <dt className="text-fg-muted">{t('code.command.keys')}</dt>
            <dd data-testid="command-keys">
              <ul className="flex flex-col gap-0.5">
                {preview.keys.map((k) => (
                  <li key={k.name} className="flex items-center gap-1.5" data-testid="command-key" data-name={k.name} data-env={k.env}>
                    <KeyRound aria-hidden="true" className="size-3.5 text-warning" />
                    {t('code.command.key', { name: k.name, env: k.env })}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {preview.rule && (
          <>
            <dt className="text-fg-muted">{t('code.command.rule')}</dt>
            <dd>
              <code>{preview.rule}</code>
            </dd>
          </>
        )}
      </dl>
      {preview.keepsRunning && <p className="text-sm text-fg-muted">{t('code.command.keepsRunning')}</p>}
      {changes && (
        <section className="flex flex-col gap-2 rounded-md border border-line bg-panel p-3" data-testid="command-changes" aria-label={tn('code.changes.title', changes.files.length)}>
          <h4 className="text-sm font-semibold">{tn('code.changes.title', changes.files.length)}</h4>
          <p className="text-sm text-fg-muted">{t('code.changes.help', { projects: changes.projects.join(', ') })}</p>
          <ChangedFiles files={changes.files} />
          {changes.diff && <DiffView diff={changes.diff} path={changes.projects.join(', ')} />}
          {changes.truncated && <p className="text-xs text-fg-subtle">{t('code.changes.truncated')}</p>}
          {!changes.complete && (
            <p className="flex items-start gap-2 text-sm text-warning">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {t('code.changes.incomplete')}
            </p>
          )}
        </section>
      )}
    </div>
  );
}

export function NewProjectCard({ preview }: { preview: NewProjectPreview }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2" data-testid="new-project-preview">
      <p className="flex items-center gap-2 font-medium">
        <FolderPlus aria-hidden="true" className="size-4 text-fg-muted" />
        {t('code.newProject.creates', { path: preview.path, template: preview.name })}
      </p>
      <p className="text-sm text-fg-muted">{t('code.newProject.after')}</p>
      {preview.needs && <p className="text-sm">{t('code.newProject.needs', { needs: preview.needs })}</p>}
      {preview.network && (
        <p className="flex items-start gap-2 text-sm text-fg-muted">
          <Globe aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('code.newProject.network')}
        </p>
      )}
      <details className="text-sm">
        <summary className="cursor-pointer text-fg-muted">{tn('code.newProject.files', preview.files.length)}</summary>
        <ul className="mt-1 flex max-h-40 flex-col overflow-auto font-mono text-xs" data-testid="new-project-files">
          {preview.files.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

export function PushCard({ preview }: { preview: PushPreview }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2" data-testid="push-preview">
      <p className="flex items-center gap-2 font-medium">
        <Upload aria-hidden="true" className="size-4 text-fg-muted" />
        {t('code.push.to', { branch: preview.branch, remote: preview.remote })}
      </p>
      <p className="flex items-center gap-2 text-sm text-fg-muted">
        <GitBranch aria-hidden="true" className="size-4" />
        <code className="break-all">{preview.url}</code>
      </p>
      {preview.commits.length > 0 ? (
        <ul className="flex flex-col gap-0.5 font-mono text-xs" data-testid="push-commits">
          {preview.commits.map((c) => (
            <li key={c} className="flex items-center gap-1.5">
              <Play aria-hidden="true" className="size-3 text-fg-subtle" />
              {c}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-fg-muted">{t('code.push.none')}</p>
      )}
    </div>
  );
}

/** The coding preview of an approval, if it has one. */
export function CodePreview({ preview }: { preview: CommandPreview | NewProjectPreview | PushPreview }): React.JSX.Element {
  if (preview.kind === 'command') return <CommandRunPreview preview={preview} />;
  if (preview.kind === 'new_project') return <NewProjectCard preview={preview} />;
  return <PushCard preview={preview} />;
}
