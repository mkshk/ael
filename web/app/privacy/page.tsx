import type { Metadata } from 'next';
import Link from 'next/link';
import { COPYRIGHT, PRIVACY_EMAIL, REPO_URL } from '../../lib/site';

export const metadata: Metadata = { title: 'Privacy policy' };

export default function PrivacyPage() {
  return (
    <div className="wrap narrow page prose">
      <h1>Privacy policy</h1>
      <div className="notice warning" data-testid="draft">
        <p>
          <strong>Draft.</strong> This policy is not in effect yet. It will be reviewed and completed before AEL&apos;s first
          public release. The bracketed parts are still to be filled in.
        </p>
      </div>

      <p>
        AEL is made by {COPYRIGHT}. It is built to keep your work on your own computer. This page says what leaves your
        computer, where it goes and why.
      </p>

      <h2>On your computer</h2>
      <p>
        Your workflows, documents, runs, approvals, settings, logs and model files stay in AEL&apos;s data folder on your
        computer. AEL does not send them to us or to anyone else. The desktop app sends no telemetry, usage statistics or
        crash reports.
      </p>
      <p>
        Workflows can use the network when you allow it, for example to fetch a web page. Those requests go where the workflow
        and your policy say, and AEL asks for your approval as your policy sets.
      </p>

      <h2>Your account</h2>
      <p>
        The desktop app asks you to sign in with your email address. Sign-in is run by Supabase, which stores, for each account:
      </p>
      <ul>
        <li>your email address and a random account id;</li>
        <li>when the account was created and when you last signed in;</li>
        <li>
          sign-in records that Supabase keeps for security, which include the IP address and browser or app details of each
          sign-in request.
        </li>
      </ul>
      <p>
        We use this only to sign you in. Nothing about what you do in AEL is stored with your account. Supabase keeps this data in
        Frankfurt, Germany. Sign-in emails are sent through Resend.
      </p>
      <p>
        The app keeps its sign-in tokens on your computer, encrypted with your system&apos;s keychain where it has one. When the
        app is online it checks with Supabase that your account is still valid, at most every few hours.
      </p>
      <p>
        You can delete your account in the app: Settings, Account, Delete my account. That removes it from Supabase straight away.
        Your local data stays on your computer until you remove it (Settings, Reset).
      </p>

      <h2>This website</h2>
      <p>
        This website uses no cookies, analytics or trackers, and loads nothing from other sites. It is hosted by Vercel, which
        processes the usual request details (IP address, requested address, browser) to serve and protect it. Downloads come
        from GitHub, which sees your download request.
      </p>
      <p>
        The <code>/auth/callback</code> page passes a one-time sign-in code from the email link to the app on your computer. The
        code works only for the app that asked for it, and only once.
      </p>

      <h2>Model providers</h2>
      <p>
        AEL runs models on your computer. It does not send your data to cloud model providers. If a later version adds optional
        cloud providers, this policy will say so before that version is released.
      </p>

      <h2>Contact</h2>
      <p>
        Questions about this policy: <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>. The source code is public on{' '}
        <a href={REPO_URL}>GitHub</a>.
      </p>
      <p className="small muted">
        See also the <Link href="/terms">terms</Link>. Last updated: [date].
      </p>
    </div>
  );
}
