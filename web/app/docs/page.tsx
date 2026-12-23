import type { Metadata } from 'next';
import Link from 'next/link';
import { DOCS_URL, ENGINE_DOCS_URL, REPO_URL } from '../../lib/site';

export const metadata: Metadata = { title: 'Docs' };

export default function DocsPage() {
  return (
    <div className="wrap narrow page prose">
      <h1>Docs</h1>
      <p className="lead">
        The full documentation lives with the source on GitHub. This page covers getting started with the desktop app.
      </p>

      <h2>Install</h2>
      <p>
        Installers come with the first release, on the <Link href="/download">download page</Link>. They are meant to install
        into your user account without administrator rights. What the app sets up, such as Ollama, models and PostgreSQL, goes
        into its own data folder, and it leaves your system alone.
      </p>

      <h2>Sign in</h2>
      <ol>
        <li>Open AEL and type your email address. AEL sends you an email with a link and a code.</li>
        <li>
          Open the link on the same computer. Your browser shows a page that opens AEL; allow it. Or type the code from the
          email in AEL.
        </li>
        <li>The first time, AEL then offers to set up local models for your computer.</li>
      </ol>
      <p>
        After you sign in, AEL works offline. It checks your account when it is online. If it has not been able to check for
        30 days, it asks you to sign in again. Each account has its own workflows and documents on the computer. Signing out
        keeps them.
      </p>

      <h2>Where your data is</h2>
      <p>
        Everything AEL keeps is in its data folder. Settings, Data folder shows where it is and opens it. Settings, Reset removes it.
      </p>

      <h2>More</h2>
      <ul>
        <li>
          <a href={DOCS_URL}>The desktop app</a>: screens, the editor, setup, security, sign-in and the data folder.
        </li>
        <li>
          <a href={ENGINE_DOCS_URL}>The engine</a>: the AEL language, the checker, policies, the runtime and the{' '}
          <code>ael</code> command-line tool.
        </li>
        <li>
          <a href={REPO_URL}>The repository</a>: source, issues and releases.
        </li>
      </ul>
    </div>
  );
}
