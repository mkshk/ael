// Sign-in (plan M4a; docs/desktop-app.md, "Accounts"). Shown instead of the app while a build
// with sign-in has nobody signed in. Email link only (D12): the link opens the app through
// ael:// or the loopback address; the code in the same email works from any device.
import { CircleCheck, Info, LoaderCircle, Mail, TriangleAlert, WifiOff } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import type { AuthView } from '../../../shared/auth';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { t } from '../i18n';
import { daysUntil, openSite, useCancelSignIn, useCheckAccount, useSendLink, useVerifyCode } from '../lib/auth';
import { cn } from '../lib/cn';
import { dateTime } from '../lib/format';

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function Notice({ tone, icon: Icon, children, testId }: { tone: 'info' | 'warning' | 'success'; icon: typeof Info; children: ReactNode; testId?: string }): React.JSX.Element {
  const colours = { info: 'bg-info-subtle text-info', warning: 'bg-warning-subtle text-warning', success: 'bg-success-subtle text-success' }[tone];
  return (
    <div role="status" data-testid={testId} className="flex gap-2.5 rounded-md border border-line px-3 py-2.5">
      <span className={cn('grid size-6 shrink-0 place-items-center rounded-full', colours)}>
        <Icon aria-hidden="true" className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 text-sm">{children}</div>
    </div>
  );
}

function ErrorText({ message }: { message: string | null | undefined }): React.JSX.Element | null {
  if (!message) return null;
  return (
    <p role="alert" data-testid="sign-in-error" className="flex gap-2 text-sm text-danger">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      {message}
    </p>
  );
}

/** Why the person is here, when it was not their own sign-out. */
function Reason({ view }: { view: AuthView }): React.JSX.Element | null {
  const check = useCheckAccount();
  if (view.reason === 'expired' && view.account) {
    return (
      <Notice tone="warning" icon={WifiOff} testId="sign-in-expired">
        <p className="font-medium text-fg">{t('auth.expired.title')}</p>
        <p className="text-fg-muted">{t('auth.expired.body', { email: view.account.email, date: dateTime(view.account.lastVerifiedAt) })}</p>
        <Button size="sm" className="mt-2" disabled={check.isPending || view.account.connection === 'checking'} onClick={() => check.mutate()}>
          {check.isPending || view.account.connection === 'checking' ? t('auth.expired.checking') : t('auth.expired.check')}
        </Button>
      </Notice>
    );
  }
  if (view.reason === 'revoked') return <Notice tone="info" icon={Info} testId="sign-in-revoked">{t('auth.revoked')}</Notice>;
  if (view.reason === 'deleted') return <Notice tone="success" icon={CircleCheck} testId="sign-in-deleted">{t('auth.deleted')}</Notice>;
  if (view.reason === 'signed-out') return <Notice tone="info" icon={Info} testId="sign-in-signed-out">{t('auth.signedOut')}</Notice>;
  return null;
}

function EmailForm({ view }: { view: AuthView }): React.JSX.Element {
  const send = useSendLink();
  const id = useId();
  const [email, setEmail] = useState(view.account?.email ?? '');
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    send.mutate(email);
  };
  const busy = send.isPending || view.state === 'sending';
  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <label htmlFor={`${id}-email`} className="font-medium">
        {t('auth.email')}
      </label>
      <Input
        id={`${id}-email`}
        type="email"
        name="email"
        autoComplete="email"
        inputMode="email"
        spellCheck={false}
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder={t('auth.emailPlaceholder')}
        data-autofocus
        autoFocus
        data-testid="sign-in-email"
      />
      <ErrorText message={send.error?.message ?? view.error?.message} />
      <Button type="submit" variant="primary" disabled={busy || email.trim() === ''} data-testid="sign-in-send">
        {busy ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : <Mail aria-hidden="true" className="size-4" />}
        {busy ? t('auth.sending') : t('auth.send')}
      </Button>
    </form>
  );
}

function Waiting({ view }: { view: AuthView }): React.JSX.Element {
  const pending = view.pending!;
  const verify = useVerifyCode();
  const send = useSendLink();
  const cancel = useCancelSignIn();
  const id = useId();
  const [code, setCode] = useState('');
  const now = useNow(true);
  const wait = Math.max(0, Math.ceil((Date.parse(pending.resendAt) - now) / 1000));
  const verifying = view.state === 'verifying' || verify.isPending;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    verify.mutate(code);
  };
  return (
    <div className="flex flex-col gap-4" data-testid="sign-in-waiting">
      <div className="flex flex-col gap-1">
        <p>{t('auth.waiting.sent', { email: pending.email })}</p>
        <p className="text-sm text-fg-muted">{t('auth.waiting.open')}</p>
      </div>
      {verifying ? (
        <p role="status" className="flex items-center gap-2 font-medium" data-testid="sign-in-verifying">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin text-accent" />
          {t('auth.verifying')}
        </p>
      ) : (
        <ErrorText message={verify.error?.message ?? send.error?.message ?? view.error?.message} />
      )}
      <form className="flex flex-col gap-2 border-t border-line pt-4" onSubmit={submit} noValidate>
        <label htmlFor={`${id}-code`} className="font-medium">
          {t('auth.code')}
        </label>
        <p className="text-sm text-fg-muted">{t('auth.codeHelp')}</p>
        <div className="flex gap-2">
          <Input
            id={`${id}-code`}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={10}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            className="font-mono tracking-widest"
            data-testid="sign-in-code"
          />
          <Button type="submit" disabled={verifying || code.length < 6} data-testid="sign-in-verify">
            {t('auth.verify')}
          </Button>
        </div>
      </form>
      <div className="flex flex-wrap gap-2 border-t border-line pt-4">
        <Button variant="ghost" size="sm" disabled={wait > 0 || send.isPending} onClick={() => send.mutate(pending.email)} data-testid="sign-in-resend">
          {wait > 0 ? t('auth.resendIn', { seconds: wait }) : t('auth.resend')}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => cancel.mutate()} data-testid="sign-in-change">
          {t('auth.change')}
        </Button>
      </div>
    </div>
  );
}

export function SignInScreen({ view }: { view: AuthView }): React.JSX.Element {
  const waiting = (view.state === 'waiting' || view.state === 'verifying') && view.pending;
  return (
    <main id="main" className="flex h-full overflow-y-auto bg-panel" data-testid="sign-in" data-state={view.state} data-reason={view.reason ?? ''}>
      <div className="m-auto flex w-full max-w-md flex-col gap-5 px-6 py-10">
        <div className="flex items-center gap-2.5">
          <span aria-hidden="true" className="grid size-9 place-items-center rounded-md bg-accent text-sm font-bold tracking-tight text-accent-fg">
            AEL
          </span>
          <span className="text-sm text-fg-muted">{t('app.tagline')}</span>
        </div>
        <Card aria-labelledby="sign-in-title">
          <div className="flex flex-col gap-4 px-6 py-6">
            <h1 id="sign-in-title" className="text-lg font-semibold">
              {waiting ? t('auth.waiting.title') : t('auth.title')}
            </h1>
            {!waiting && <p className="text-fg-muted">{t('auth.intro')}</p>}
            {!waiting && <Reason view={view} />}
            {waiting ? <Waiting view={view} /> : <EmailForm view={view} />}
          </div>
        </Card>
        <p className="text-sm text-fg-subtle">{t('auth.local')}</p>
        {!view.keychain && <p className="text-sm text-warning">{t('auth.noKeychain')}</p>}
        {view.site && (
          <p className="flex gap-4 text-sm">
            <button type="button" className="text-fg-muted underline-offset-2 hover:text-fg hover:underline" onClick={() => openSite('privacy')}>
              {t('auth.privacy')}
            </button>
            <button type="button" className="text-fg-muted underline-offset-2 hover:text-fg hover:underline" onClick={() => openSite('terms')}>
              {t('auth.terms')}
            </button>
          </p>
        )}
      </div>
    </main>
  );
}

/** For the banner and Settings: whole days of offline use left. */
export function graceDaysLeft(view: AuthView, now = Date.now()): number | null {
  return view.account ? daysUntil(view.account.graceEndsAt, now) : null;
}
