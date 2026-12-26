// Settings → LinkedIn (docs/decisions/0015, item 3): the LinkedIn app's client ID and the sign-in that lets
// the LinkedIn assistant pack post to the person's own profile through LinkedIn's official API. The token
// stays in the main process. AEL never reads LinkedIn or acts on linkedin.com.
import { Link } from '@tanstack/react-router';
import { CircleCheck, LogOut, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { errorText, Row } from '../components/settings-parts';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { t } from '../i18n';
import { dateTime } from '../lib/format';
import { useLinkedInCancel, useLinkedInClientId, useLinkedInInfo, useLinkedInSignIn, useLinkedInSignOut } from '../lib/linkedin';

export function LinkedIn(): React.JSX.Element {
  const info = useLinkedInInfo();
  const setClient = useLinkedInClientId();
  const signIn = useLinkedInSignIn();
  const cancel = useLinkedInCancel();
  const signOut = useLinkedInSignOut();
  const [clientId, setClientId] = useState<string | null>(null);
  const data = info.data;
  const typed = clientId ?? data?.clientId ?? '';
  const error = errorText(info.error) ?? errorText(setClient.error) ?? errorText(signIn.error) ?? errorText(signOut.error);
  return (
    <Card aria-labelledby="settings-linkedin" id="linkedin-card" data-testid="settings-linkedin">
      <CardHeader id="settings-linkedin" title={t('settings.linkedin')} />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('linkedin.intro')}</p>
      <Row label={t('linkedin.clientId')}>
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            setClient.mutate(typed.trim() || null, { onSuccess: () => setClientId(null) });
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Input className="w-72 font-mono" aria-label={t('linkedin.clientId')} value={typed} onChange={(e) => setClientId(e.target.value)} spellCheck={false} autoComplete="off" data-testid="linkedin-client-id" />
            <Button type="submit" size="sm" disabled={!data || setClient.isPending || typed.trim() === (data.clientId ?? '')} data-testid="linkedin-client-save">
              {t('action.save')}
            </Button>
          </div>
          <p className="text-sm text-fg-muted">{t('linkedin.clientIdHelp')}</p>
        </form>
      </Row>
      <Row label={t('linkedin.account')}>
        {!data?.clientId ? (
          <p className="text-sm text-fg-muted" data-testid="linkedin-state" data-state="no-client">
            {t('linkedin.noClient')}{' '}
            <Link to="/packs" search={{ tab: 'tables', table: 'linkedin_posts' }} className="text-accent-text underline underline-offset-2">
              {t('linkedin.drafts')}
            </Link>
          </p>
        ) : data.signedIn ? (
          <div className="flex flex-col gap-1.5" data-testid="linkedin-state" data-state={data.expired ? 'expired' : 'signed-in'}>
            {data.expired ? (
              <p className="inline-flex items-center gap-1.5 text-sm text-warning">
                <TriangleAlert aria-hidden="true" className="size-4" />
                {t('linkedin.expired', { name: data.name ?? '' })}
              </p>
            ) : (
              <p className="inline-flex items-center gap-1.5 text-sm">
                <CircleCheck aria-hidden="true" className="size-4 text-success" />
                {t('linkedin.signedIn', { name: data.name ?? '' })}
                {data.expiresAt && <span className="text-fg-muted">· {t('linkedin.until', { when: dateTime(data.expiresAt) })}</span>}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {data.expired && (
                <Button size="sm" variant="primary" onClick={() => signIn.mutate()} disabled={signIn.isPending} data-testid="linkedin-sign-in">
                  {t('linkedin.signInAgain')}
                </Button>
              )}
              <Button size="sm" onClick={() => signOut.mutate()} disabled={signOut.isPending} data-testid="linkedin-sign-out">
                <LogOut aria-hidden="true" />
                {t('linkedin.signOut')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5" data-testid="linkedin-state" data-state="signed-out">
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="primary" onClick={() => signIn.mutate()} disabled={signIn.isPending} data-testid="linkedin-sign-in">
                {signIn.isPending ? t('linkedin.signingIn') : t('linkedin.signIn')}
              </Button>
              {signIn.isPending && (
                <Button size="sm" onClick={() => cancel.mutate()} data-testid="linkedin-cancel">
                  {t('action.cancel')}
                </Button>
              )}
            </div>
            <p className="text-sm text-fg-muted">{t('linkedin.signInHelp')}</p>
          </div>
        )}
      </Row>
      <p className="px-4 pb-3 text-sm text-fg-muted">{t('linkedin.never')}</p>
      {error && (
        <p role="alert" className="px-4 pb-3 text-sm text-danger" data-testid="linkedin-error">
          {error}
        </p>
      )}
    </Card>
  );
}
