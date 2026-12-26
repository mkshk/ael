import type { Metadata } from 'next';
import Link from 'next/link';
import { COPYRIGHT, REPO_URL } from '../../lib/site';

export const metadata: Metadata = { title: 'Terms' };

export default function TermsPage() {
  return (
    <div className="wrap narrow page prose">
      <h1>Terms</h1>
      <div className="notice warning" data-testid="draft">
        <p>
          <strong>Draft.</strong> These terms are not in effect yet. Limitation of liability and governing law are still to
          be written and reviewed. The <Link href="/privacy">privacy policy</Link> is in effect.
        </p>
      </div>

      <h2>The software</h2>
      <p>
        The AEL engine (the <code>engine/</code> folder of <a href={REPO_URL}>the repository</a>) is open source under the MIT
        licence. The desktop app, this website and the rest of the repository are © 2026 {COPYRIGHT}, all rights reserved,
        unless a file says otherwise.
      </p>

      <h2>Your account</h2>
      <p>
        You need an account to use the desktop app. Use an email address that is yours, and keep access to it: signing in
        needs it. You can delete your account at any time in the app. We may close accounts that break these terms.
      </p>

      <h2>What you run</h2>
      <p>
        AEL runs workflows that you, or a model working for you, write. You decide what they may do through your policy and
        your approvals. You are responsible for the workflows you run and for what they do, including the websites they visit,
        the messages they send and the files they change. Do not use AEL:
      </p>
      <ul>
        <li>to send spam or messages people did not ask for;</li>
        <li>to scrape or automate sites against their terms or robots.txt;</li>
        <li>to automate invitations, messages or engagement on LinkedIn;</li>
        <li>to break the law or harm other people.</li>
      </ul>

      <h2>No warranty</h2>
      <p>
        AEL is provided as is, without warranty of any kind. Models make mistakes. Check what a workflow will do before you
        approve it. [Limitation of liability, governing law and contact details are still to be written.]
      </p>

      <p className="small muted">
        See also the <Link href="/privacy">privacy policy</Link>. Last updated: [date].
      </p>
    </div>
  );
}
