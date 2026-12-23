// Shown when AEL has been offline long enough that its 30-day limit (D7) is near: how long is
// left, and that nothing is lost.
import { WifiOff } from 'lucide-react';
import { tn } from '../i18n';
import { daysUntil, useAuthView } from '../lib/auth';
import { dateTime } from '../lib/format';

/** The banner shows once this few days of offline use are left. */
export const WARN_DAYS = 7;

export function AccountBanner(): React.JSX.Element | null {
  const auth = useAuthView();
  const account = auth.data?.account;
  if (!auth.data?.configured || auth.data.state !== 'signed-in' || !account || account.connection === 'online') return null;
  const left = daysUntil(account.graceEndsAt);
  if (left > WARN_DAYS) return null;
  return (
    <div role="status" data-testid="account-banner" className="flex shrink-0 items-start gap-3 border-b border-line bg-warning-subtle px-6 py-3 text-fg">
      <WifiOff aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-warning" />
      <p>{tn('banner.grace', left, { date: dateTime(account.lastVerifiedAt) })}</p>
    </div>
  );
}
