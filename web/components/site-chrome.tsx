import Link from 'next/link';
import { COPYRIGHT, REPO_URL } from '../lib/site';

export function SiteHeader() {
  return (
    <header className="site-header">
      <div className="wrap">
        <Link href="/" className="brand" aria-label="AEL home">
          <span className="mark" aria-hidden="true">
            AEL
          </span>
          <span>Agent Execution Language</span>
        </Link>
        <nav className="site-nav" aria-label="Site">
          <Link href="/download">Download</Link>
          <Link href="/docs">Docs</Link>
          <a href={REPO_URL}>GitHub</a>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="wrap">
        <Link href="/privacy">Privacy</Link>
        <Link href="/terms">Terms</Link>
        <a href={REPO_URL}>Source</a>
        <span className="spacer">© 2026 {COPYRIGHT}</span>
      </div>
    </footer>
  );
}
