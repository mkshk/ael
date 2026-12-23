import type { Metadata } from 'next';
import { Handoff } from './handoff';

// Static: the page reads the code in the browser and never renders it on the server.
export const dynamic = 'force-static';

export const metadata: Metadata = {
  title: 'Signing in',
  robots: { index: false, follow: false },
};

export default function AuthCallbackPage() {
  return <Handoff />;
}
