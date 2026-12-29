// The cards a running task shows in its thread (engine docs/PERSON.md, decision 0022): its questions, one card
// per kind, and its approvals. A question's words come from the workflow or its agent, so they are shown as the
// task's, set apart from the app's own. Answers go to the engine only after a click or a key press on the card's
// button (the presence token); files and folders only as picked in the system's own dialog.
import { AppWindow, Check, FileUp, FolderOpen, Hand, KeyRound, ShieldQuestion, X } from 'lucide-react';
import { useId, useState } from 'react';
import type { Approval, Question } from '../../../../shared/views';
import { t, type MessageKey } from '../../i18n';
import { ApiError, useDecide } from '../../lib/api';
import { useAnswer, useCredential, useOfferDropped, usePickFiles, usePickFolder } from '../../lib/tasks';
import { cn } from '../../lib/cn';
import { needText } from '../../lib/scopes';
import { fieldsOf, formAnswer } from '../../run/task-answers';
import { CodePreview } from '../code-preview';
import { BrowserActionPreview } from '../browser-preview';
import { ComputerActionPreview, ComputerSessionCard } from '../computer-preview';
import { DiffView } from '../diff-view';
import { EffectBadge } from '../effect-badge';
import { EventCreatePreview, MailSendPreview } from '../mail-preview';
import { ConnectorRequestPreview } from '../connector-preview';
import { errorText } from '../settings-parts';
import { ValueTable } from '../value-view';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

function answerError(error: unknown): string | null {
  if (!error) return null;
  if (error instanceof ApiError && error.code === 'presence_required') return t('tasks.q.error.presence');
  if (error instanceof ApiError && error.code === 'not_offered') return t('tasks.q.error.notOffered');
  if (error instanceof ApiError && (error.code === 'already_answered' || error.code === 'no_question')) return t('tasks.q.error.answered');
  if (error instanceof ApiError && error.code === 'args_changed') return t('tasks.q.error.changed');
  return errorText(error);
}

/** The task's own words: the question and its details, quoted. */
function Asked({ id, text, details }: { id: string; text: string; details?: string }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium tracking-wide text-fg-subtle uppercase">{t('tasks.q.asks')}</p>
      <blockquote id={id} className="border-l-2 border-accent pl-3 text-base font-medium whitespace-pre-wrap">
        {text}
      </blockquote>
      {details && <p className="pl-3 text-sm whitespace-pre-wrap text-fg-muted">{details}</p>}
    </div>
  );
}

function Decline({ question, disabled }: { question: Question; disabled: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const answer = useAnswer();
  const id = useId();
  if (!open)
    return (
      <Button variant="ghost" onClick={() => setOpen(true)} disabled={disabled} data-testid="question-decline">
        {t('tasks.q.decline')}
      </Button>
    );
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label htmlFor={id} className="flex flex-col gap-1 text-sm">
        {t('tasks.q.declineNote')}
        <Input id={id} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} className="w-72" />
      </label>
      <Button
        variant="danger"
        disabled={answer.isPending}
        onClick={() => answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, decline: { note } })}
        data-testid="question-decline-yes"
      >
        {t('tasks.q.declineYes')}
      </Button>
      <Button variant="ghost" onClick={() => setOpen(false)}>
        {t('action.cancel')}
      </Button>
      {answerError(answer.error) && (
        <p role="alert" className="w-full text-sm text-danger">
          {answerError(answer.error)}
        </p>
      )}
    </div>
  );
}

/** A card that takes files or a folder dropped on it: offered to the main process, as a pick is (decision 0022). */
interface Drop {
  onDrop(files: File[]): void;
}

function Shell({ question, icon: Icon, labelledBy, children, drop }: { question: Question; icon: typeof Check; labelledBy: string; children: React.ReactNode; drop?: Drop }): React.JSX.Element {
  const [over, setOver] = useState(false);
  return (
    <section
      aria-labelledby={labelledBy}
      className={cn('flex flex-col gap-3 rounded-lg border border-accent bg-accent-subtle p-4', over && 'outline-2 outline-focus')}
      data-testid="question-card"
      data-kind={question.capability.replace('human.', '')}
      data-node={question.node}
      onDragOver={
        drop &&
        ((event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.stopPropagation();
          setOver(true);
        })
      }
      onDragLeave={drop && (() => setOver(false))}
      onDrop={
        drop &&
        ((event) => {
          event.preventDefault();
          event.stopPropagation(); // the composer takes drops for new requests, not this one
          setOver(false);
          const files = [...event.dataTransfer.files];
          if (files.length) drop.onDrop(files);
        })
      }
    >
      <div className="flex items-start gap-3">
        <Icon aria-hidden="true" className="mt-1 size-5 shrink-0 text-accent-text" />
        <div className="flex min-w-0 flex-1 flex-col gap-3">{children}</div>
      </div>
    </section>
  );
}

function SendRow({ question, onSend, disabled, label = 'tasks.q.send', error }: { question: Question; onSend(): void; disabled: boolean; label?: MessageKey; error: unknown }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={onSend} disabled={disabled} data-testid="question-send">
          <Check aria-hidden="true" />
          {t(label)}
        </Button>
        <Decline question={question} disabled={disabled} />
      </div>
      {answerError(error) && (
        <p role="alert" className="text-sm text-danger" data-testid="question-error">
          {answerError(error)}
        </p>
      )}
    </div>
  );
}

function AskCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const [text, setText] = useState('');
  const answer = useAnswer();
  const multiline = question.request.multiline === true;
  const send = (): void => {
    if (text.trim()) answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, answer: text });
  };
  return (
    <Shell question={question} icon={ShieldQuestion} labelledBy={`${id}-q`}>
      <Asked id={`${id}-q`} text={str(question.request.question)} details={str(question.request.details) || undefined} />
      {multiline ? (
        <textarea
          aria-labelledby={`${id}-q`}
          value={text}
          rows={4}
          maxLength={20_000}
          onChange={(e) => setText(e.target.value)}
          className="w-full rounded-md border border-control-line bg-canvas p-2 focus-visible:border-focus focus-visible:outline-1"
          data-testid="question-text"
        />
      ) : (
        <Input aria-labelledby={`${id}-q`} value={text} maxLength={20_000} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} data-testid="question-text" />
      )}
      <SendRow question={question} onSend={send} disabled={answer.isPending || !text.trim()} error={answer.error} />
    </Shell>
  );
}

function ChooseCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const options = strings(question.request.options);
  const [picked, setPicked] = useState<string | null>(null);
  const answer = useAnswer();
  return (
    <Shell question={question} icon={ShieldQuestion} labelledBy={`${id}-q`}>
      <fieldset className="flex flex-col gap-2">
        <legend className="contents">
          <Asked id={`${id}-q`} text={str(question.request.question)} details={str(question.request.details) || undefined} />
        </legend>
        {options.map((option) => (
          <label key={option} className="flex items-center gap-2">
            <input type="radio" name={`${id}-choice`} value={option} checked={picked === option} onChange={() => setPicked(option)} className="size-4 accent-accent" data-testid="question-option" />
            {option}
          </label>
        ))}
      </fieldset>
      <SendRow question={question} onSend={() => picked !== null && answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, answer: picked })} disabled={answer.isPending || picked === null} error={answer.error} />
    </Shell>
  );
}

function FormCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const fields = fieldsOf(question.request.fields);
  const [values, setValues] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<string[]>([]);
  const answer = useAnswer();
  const set = (name: string, value: string): void => setValues((v) => ({ ...v, [name]: value }));
  const send = (): void => {
    const out = formAnswer(fields, values);
    setProblems(out.problems);
    if (out.problems.length === 0) answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, answer: out.answer });
  };
  return (
    <Shell question={question} icon={ShieldQuestion} labelledBy={`${id}-q`}>
      <Asked id={`${id}-q`} text={str(question.request.question)} />
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((f) => {
          const fid = `${id}-${f.name}`;
          const label = (
            <span>
              {f.label}
              {!f.required && <span className="text-fg-muted"> · {t('tasks.q.optional')}</span>}
            </span>
          );
          if (f.kind === 'yes_no')
            return (
              <fieldset key={f.name} className="flex flex-col gap-1 text-sm">
                <legend className="mb-1">{label}</legend>
                <div className="flex gap-4">
                  {(['yes', 'no'] as const).map((v) => (
                    <label key={v} className="flex items-center gap-1.5">
                      <input type="radio" name={fid} checked={values[f.name] === v} onChange={() => set(f.name, v)} className="size-4 accent-accent" />
                      {t(v === 'yes' ? 'tasks.q.yes' : 'tasks.q.no')}
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          return (
            <label key={f.name} htmlFor={fid} className={f.kind === 'long_text' ? 'flex flex-col gap-1 text-sm sm:col-span-2' : 'flex flex-col gap-1 text-sm'}>
              {label}
              {f.kind === 'choice' ? (
                <select id={fid} value={values[f.name] ?? ''} onChange={(e) => set(f.name, e.target.value)} className="h-control rounded-md border border-control-line bg-canvas px-2">
                  <option value="">{t('tasks.q.pick')}</option>
                  {f.choices.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              ) : f.kind === 'long_text' ? (
                <textarea id={fid} rows={3} value={values[f.name] ?? ''} onChange={(e) => set(f.name, e.target.value)} className="rounded-md border border-control-line bg-canvas p-2 focus-visible:border-focus focus-visible:outline-1" />
              ) : (
                <Input id={fid} type={f.kind === 'number' ? 'number' : f.kind === 'date' ? 'date' : 'text'} value={values[f.name] ?? ''} onChange={(e) => set(f.name, e.target.value)} data-testid="question-field" data-field={f.name} />
              )}
            </label>
          );
        })}
      </div>
      {problems.length > 0 && (
        <p role="alert" className="text-sm text-danger">
          {t('tasks.q.formProblems', { fields: problems.join(', ') })}
        </p>
      )}
      <SendRow question={question} onSend={send} disabled={answer.isPending} error={answer.error} />
    </Shell>
  );
}

function FilesCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const extensions = strings(question.request.extensions);
  const max = typeof question.request.max_files === 'number' ? question.request.max_files : 20;
  const [files, setFiles] = useState<string[]>([]);
  const pick = usePickFiles();
  const offer = useOfferDropped();
  const answer = useAnswer();
  const wanted = extensions.map((e) => e.replace(/^\./, '').toLowerCase());
  const fits = (f: string): boolean => wanted.length === 0 || wanted.some((e) => f.toLowerCase().endsWith(`.${e}`));
  const drop: Drop = { onDrop: (dropped) => offer.mutate(dropped, { onSuccess: (got) => got.files.some(fits) && setFiles(got.files.filter(fits).slice(0, max)) }) };
  return (
    <Shell question={question} icon={FileUp} labelledBy={`${id}-q`} drop={drop}>
      <Asked id={`${id}-q`} text={str(question.request.purpose)} />
      <p className="text-sm text-fg-muted">
        {extensions.length ? t('tasks.q.files.types', { types: extensions.join(', ') }) : t('tasks.q.files.any')} · {t('tasks.q.files.max', { max })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => pick.mutate({ multiple: max > 1, ...(extensions.length ? { extensions } : {}) }, { onSuccess: (picked) => picked.length && setFiles(picked.slice(0, max)) })} disabled={pick.isPending} data-testid="question-pick-files">
          <FileUp aria-hidden="true" />
          {t(files.length ? 'tasks.q.files.again' : 'tasks.q.files.choose')}
        </Button>
        {files.length > 0 && (
          <ul aria-label={t('tasks.q.files.chosen')} className="flex flex-wrap gap-1.5 text-sm" data-testid="question-files">
            {files.map((f) => (
              <li key={f} title={f} className="rounded border border-line bg-panel px-2 py-0.5">
                {baseName(f)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="text-sm text-fg-muted">{t('tasks.q.files.grant')} {t('tasks.q.files.drop')}</p>
      <SendRow question={question} onSend={() => answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, answer: files })} disabled={answer.isPending || files.length === 0} label="tasks.q.give" error={answer.error ?? pick.error ?? offer.error} />
    </Shell>
  );
}

function FolderCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const asksWrite = question.request.write === true;
  const asksCode = question.request.code === true;
  const [folder, setFolder] = useState<string | null>(null);
  const [write, setWrite] = useState(false);
  const [code, setCode] = useState(asksCode);
  const pick = usePickFolder();
  const offer = useOfferDropped();
  const answer = useAnswer();
  const drop: Drop = { onDrop: (dropped) => offer.mutate(dropped, { onSuccess: (got) => got.folders[0] && setFolder(got.folders[0]) }) };
  return (
    <Shell question={question} icon={FolderOpen} labelledBy={`${id}-q`} drop={drop}>
      <Asked id={`${id}-q`} text={str(question.request.purpose)} />
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => pick.mutate(undefined, { onSuccess: (picked) => picked && setFolder(picked) })} disabled={pick.isPending} data-testid="question-pick-folder">
          <FolderOpen aria-hidden="true" />
          {t(folder ? 'tasks.q.folder.again' : 'tasks.q.folder.choose')}
        </Button>
        {folder && (
          <code className="rounded border border-line bg-panel px-2 py-0.5 text-sm" data-testid="question-folder">
            {folder}
          </code>
        )}
      </div>
      {asksCode && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={code} onChange={(e) => setCode(e.target.checked)} className="size-4 accent-accent" data-testid="question-folder-code" />
          {t('tasks.q.folder.code')}
        </label>
      )}
      {asksWrite && !code && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} className="size-4 accent-accent" data-testid="question-folder-write" />
          {t('tasks.q.folder.write')}
        </label>
      )}
      <p className="text-sm text-fg-muted">{t(code ? 'tasks.q.folder.grantCode' : write ? 'tasks.q.folder.grantWrite' : 'tasks.q.folder.grant')}</p>
      <SendRow
        question={question}
        onSend={() => folder && answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, answer: asksCode ? { path: folder, write: false, code } : { path: folder, write } })}
        disabled={answer.isPending || !folder}
        label="tasks.q.give"
        error={answer.error ?? pick.error ?? offer.error}
      />
    </Shell>
  );
}

function PermissionCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const answer = useAnswer();
  const scope = str(question.request.scope);
  const resource = str(question.request.resource);
  const send = (granted: boolean): void => answer.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, answer: { granted } });
  return (
    <Shell question={question} icon={ShieldQuestion} labelledBy={`${id}-q`}>
      <Asked id={`${id}-q`} text={str(question.request.purpose)} />
      <p className="text-sm" data-testid="question-permission">
        {needText({ scope, target: null, literal: resource, granted: null })}
      </p>
      <p className="text-sm text-fg-muted">{t('tasks.q.permission.help')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={() => send(true)} disabled={answer.isPending} data-testid="question-grant">
          <Check aria-hidden="true" />
          {t('tasks.q.permission.grant')}
        </Button>
        <Button onClick={() => send(false)} disabled={answer.isPending} data-testid="question-deny">
          <X aria-hidden="true" />
          {t('tasks.q.permission.deny')}
        </Button>
      </div>
      {answerError(answer.error) && (
        <p role="alert" className="text-sm text-danger">
          {answerError(answer.error)}
        </p>
      )}
    </Shell>
  );
}

function CredentialCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const [secret, setSecret] = useState('');
  const save = useCredential();
  const urls = strings(question.request.urls);
  const help = str(question.request.help_url);
  return (
    <Shell question={question} icon={KeyRound} labelledBy={`${id}-q`}>
      <p className="text-xs font-medium tracking-wide text-fg-subtle uppercase">{t('tasks.q.asks')}</p>
      <h3 id={`${id}-q`} className="text-base font-medium">
        {t('tasks.q.credential.title', { service: str(question.request.service) })}
      </h3>
      <blockquote className="border-l-2 border-accent pl-3 whitespace-pre-wrap">{str(question.request.purpose)}</blockquote>
      <div className="text-sm">
        <p className="text-fg-muted">{t('tasks.q.credential.where', { key: str(question.request.key) })}</p>
        <ul className="mt-1 list-disc pl-5 font-mono text-xs" data-testid="question-urls">
          {urls.map((u) => (
            <li key={u}>{u}</li>
          ))}
        </ul>
      </div>
      {help && <p className="text-sm text-fg-muted">{t('tasks.q.credential.help', { url: help })}</p>}
      <label htmlFor={`${id}-key`} className="flex flex-col gap-1 text-sm">
        {t('tasks.q.credential.key')}
        <Input id={`${id}-key`} type="password" autoComplete="off" spellCheck={false} value={secret} maxLength={8192} onChange={(e) => setSecret(e.target.value)} data-testid="question-secret" />
      </label>
      <p className="text-sm text-fg-muted">{t('tasks.q.credential.kept')}</p>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={() => secret.trim() && save.mutate({ runId: question.runId, node: question.node, argsHash: question.argsHash, secret: secret.trim() }, { onSuccess: () => setSecret('') })} disabled={save.isPending || !secret.trim()} data-testid="question-send">
            <KeyRound aria-hidden="true" />
            {t('tasks.q.credential.save')}
          </Button>
          <Decline question={question} disabled={save.isPending} />
        </div>
        {answerError(save.error) && (
          <p role="alert" className="text-sm text-danger" data-testid="question-error">
            {answerError(save.error)}
          </p>
        )}
      </div>
    </Shell>
  );
}

/** human.handoff: the task gives its browser window to the person (a sign-in, a payment, a check), who hands it back there. */
function HandoffCard({ question }: { question: Question }): React.JSX.Element {
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  const url = str(question.request.url);
  let site = '';
  try {
    site = url ? new URL(url).host : '';
  } catch {
    site = '';
  }
  const show = (): void => {
    setError(null);
    void window.ael.browsing.show(question.runId).then((result) => {
      if (!result.ok) setError(result.error.message);
    });
  };
  return (
    <Shell question={question} icon={Hand} labelledBy={`${id}-q`}>
      <Asked id={`${id}-q`} text={str(question.request.reason)} />
      {site && (
        <p className="text-sm" data-testid="question-site">
          {t('tasks.q.handoff.site', { site })}
        </p>
      )}
      <p className="text-sm text-fg-muted">{t('tasks.q.handoff.help')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={show} data-testid="question-show-window">
          <AppWindow aria-hidden="true" />
          {t('tasks.q.handoff.show')}
        </Button>
        <Decline question={question} disabled={false} />
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger" data-testid="question-error">
          {error}
        </p>
      )}
    </Shell>
  );
}

const CARDS: Record<string, (props: { question: Question }) => React.JSX.Element> = {
  'human.ask': AskCard,
  'human.choose': ChooseCard,
  'human.form': FormCard,
  'human.request_files': FilesCard,
  'human.request_folder': FolderCard,
  'human.request_permission': PermissionCard,
  'human.request_credential': CredentialCard,
  'human.handoff': HandoffCard,
};

export function QuestionCard({ question }: { question: Question }): React.JSX.Element | null {
  const Card = CARDS[question.capability];
  return Card ? <Card question={question} /> : null;
}

/** An answered or declined question, in one line. */
export function AnsweredQuestion({ question }: { question: Question }): React.JSX.Element {
  const asked = str(question.request.question) || str(question.request.purpose) || str(question.request.service) || str(question.request.reason);
  let answer = '';
  if (question.status === 'declined') answer = question.note ? t('tasks.q.declinedNote', { note: question.note }) : t('tasks.q.declined');
  else if (question.capability === 'human.request_credential') answer = t('tasks.q.keySaved');
  else if (question.capability === 'human.request_permission') answer = t(isGranted(question.answer) ? 'tasks.q.granted' : 'tasks.q.denied');
  else if (question.capability === 'human.handoff') answer = t('tasks.q.handedBack');
  else if (Array.isArray(question.answer)) answer = question.answer.map((f) => baseName(typeof f === 'string' ? f : str((f as { path?: unknown }).path))).join(', ');
  else if (typeof question.answer === 'string') answer = question.answer;
  else if (question.answer && typeof question.answer === 'object' && 'path' in question.answer) answer = str((question.answer as { path: unknown }).path);
  else answer = JSON.stringify(question.answer ?? null);
  return (
    <p className="flex items-start gap-2 text-sm text-fg-muted" data-testid="question-answered" data-node={question.node}>
      <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
      <span>
        <span className="text-fg">{asked}</span> — {answer.slice(0, 300)}
      </span>
    </p>
  );
}

function isGranted(answer: unknown): boolean {
  return answer === true || (typeof answer === 'object' && answer !== null && (answer as { granted?: unknown }).granted === true);
}

/** An approval the run waits for, in its thread: what it would do, then Approve or Deny. */
export function ApprovalCard({ approval }: { approval: Approval }): React.JSX.Element {
  const id = useId();
  const decide = useDecide();
  const send = (decision: 'approve' | 'deny'): void => decide.mutate({ runId: approval.runId, node: approval.node, decision, argsHash: approval.argsHash });
  const name = approval.capability.split('@')[0] ?? approval.capability;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3 rounded-lg border border-warning bg-warning-subtle p-4" data-testid="approval-card" data-node={approval.node}>
      <h3 id={id} className="flex flex-wrap items-center gap-2 font-medium">
        {t('tasks.approval.title', { capability: name })}
        <EffectBadge effect={approval.effect} />
      </h3>
      {approval.preview?.kind === 'diff' && <DiffView diff={approval.preview.diff} path={approval.preview.path} />}
      {approval.preview?.kind === 'computer' && <ComputerActionPreview preview={approval.preview} />}
      {approval.preview?.kind === 'computer-session' && <ComputerSessionCard preview={approval.preview} />}
      {approval.preview?.kind === 'browser' && <BrowserActionPreview preview={approval.preview} />}
      {approval.preview?.kind === 'mail' && <MailSendPreview preview={approval.preview} />}
      {approval.preview?.kind === 'event' && <EventCreatePreview preview={approval.preview} />}
      {approval.preview?.kind === 'connector' && <ConnectorRequestPreview preview={approval.preview} />}
      {(approval.preview?.kind === 'command' || approval.preview?.kind === 'new_project' || approval.preview?.kind === 'push') && <CodePreview preview={approval.preview} />}
      {Object.keys(approval.args).length > 0 && approval.preview?.kind !== 'browser' && ( // the preview names the page's element; a ref means nothing to the person
        <div className="rounded-lg border border-line bg-canvas px-3">
          <ValueTable values={approval.args} label={t('approvals.args')} />
        </div>
      )}
      {approval.reason && <p className="text-sm text-fg-muted">{approval.reason}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={() => send('approve')} disabled={decide.isPending} data-testid="approval-approve">
          <Check aria-hidden="true" />
          {t('approvals.approve')}
        </Button>
        <Button variant="danger" onClick={() => send('deny')} disabled={decide.isPending} data-testid="approval-deny">
          <X aria-hidden="true" />
          {t('approvals.deny')}
        </Button>
      </div>
      {decide.error && (
        <p role="alert" className="text-sm text-danger">
          {decide.error instanceof ApiError && decide.error.code === 'presence_required' ? t('approvals.error.presence') : errorText(decide.error)}
        </p>
      )}
    </section>
  );
}
