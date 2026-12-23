import '@fontsource-variable/inter';
import './globals.css';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { SiteFooter, SiteHeader } from '../components/site-chrome';

export const metadata: Metadata = {
  title: { default: 'AEL: Agent Execution Language', template: '%s · AEL' },
  description: 'A local-first language and runtime for AI-agent workflows that ask before they act.',
  referrer: 'no-referrer',
};

export const viewport: Viewport = {
  colorScheme: 'light dark',
};

// The tokens switch on data-theme, as in the app; follow the system setting. Runs before the
// first paint so a dark system never flashes white.
const THEME = `(()=>{const m=matchMedia('(prefers-color-scheme: dark)');const s=()=>{document.documentElement.dataset.theme=m.matches?'dark':'light'};s();m.addEventListener('change',s)})()`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-theme="light" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME }} />
      </head>
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <SiteHeader />
        <main id="main">{children}</main>
        <SiteFooter />
      </body>
    </html>
  );
}
