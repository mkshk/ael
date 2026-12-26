import type { Metadata } from 'next';
import Link from 'next/link';
import { COPYRIGHT, PRIVACY_EMAIL, REPO_URL } from '../../lib/site';

export const metadata: Metadata = { title: 'Privacy policy' };

// The day this version takes effect: the day it is merged and published (decision 0018).
const EFFECTIVE = '26 December 2026';

export default function PrivacyPage() {
  return (
    <div className="wrap narrow page prose">
      <h1>Privacy policy</h1>
      <p className="small muted" data-testid="effective">
        In effect from {EFFECTIVE}.
      </p>

      <p>
        AEL is made by {COPYRIGHT}. It runs on your own computer and keeps your work there. This page lists every place your data
        can go, and when. The desktop app&apos;s source code is public on <a href={REPO_URL}>GitHub</a>, so you can check it.
      </p>

      <h2>In short</h2>
      <ul>
        <li>Your workflows, files, runs and settings stay on your computer. We never receive them.</li>
        <li>The app sends no telemetry, usage statistics or crash reports.</li>
        <li>
          By itself, the app contacts only our sign-in service, GitHub to check for updates, and the places it downloads
          software from when you set it up or install something.
        </li>
        <li>
          Everything else goes out only because you chose it: a web page a workflow may read, a search provider, a cloud model
          with your own key, your mail account, an API or a server you added.
        </li>
      </ul>

      <h2>On your computer</h2>
      <p>
        Your workflows, documents, runs, approvals, memory, backups, settings, logs and model files are in AEL&apos;s data folder
        on your computer. Logs never leave it, and the keys and passwords you save are masked in them.
      </p>
      <p>
        Keys, passwords and sign-in tokens are encrypted with your system&apos;s keychain: Keychain on macOS, the Data Protection
        API on Windows, the Secret Service or KWallet on Linux. On Linux without a keyring, the app tells you that they are only
        protected by the file&apos;s permissions. Each one is sent only to the service it belongs to. Backups and exports never
        contain them.
      </p>
      <p>
        Settings, Reset deletes what AEL put on your computer. On Windows, uninstalling asks whether to delete your data too, and
        keeps it unless you say yes.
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
        Frankfurt, Germany. Sign-in emails, with your one-time link, are sent through Resend.
      </p>
      <p>
        While the app runs, it confirms your sign-in with Supabase when it starts and every 4 hours. It keeps working offline,
        for up to 30 days.
      </p>
      <p>
        You can delete your account in the app: Settings, Account, Delete my account. That removes it from Supabase straight away.
        Your local data stays on your computer until you remove it. You can also email us to ask what your account holds, or to
        delete it.
      </p>

      <h2>What the app contacts by itself</h2>
      <ul>
        <li>
          <strong>Supabase</strong>, for sign-in, as above.
        </li>
        <li>
          <strong>GitHub, to check for updates.</strong> The app asks GitHub for the latest release when it starts and every 6
          hours. The request says only that it comes from AEL, and its version; GitHub sees your IP address. You can turn this
          off in Settings, Updates. An
          update is downloaded from GitHub only when you click Download.
        </li>
        <li>
          <strong>Downloads you start.</strong> When you set AEL up or install something, the app downloads it from where it is
          published, and checks each file against the size and checksum AEL pins:
          <ul>
            <li>Ollama and PostgreSQL from GitHub, and the models you choose through Ollama, from Ollama&apos;s model library;</li>
            <li>Node.js, uv and Python for the Workspace, from nodejs.org and GitHub;</li>
            <li>optional modules (speech, voice, images and video, text recognition), from Hugging Face, GitHub, PyPI and the PyTorch download site;</li>
            <li>MCP servers from AEL&apos;s list, from the npm registry;</li>
            <li>an editor extension, from Open VSX, only if you install one.</li>
          </ul>
          These sites see your IP address and what you download.
        </li>
      </ul>
      <p>Nothing else leaves your computer unless you set it up, as below.</p>

      <h2>What goes out only when you choose it</h2>
      <p>
        Workflows and agents use the network only as far as your settings allow. Every grant is yours, and the app asks for your
        approval before anything that sends, posts or changes something outside your computer, as your policy sets.
      </p>
      <ul>
        <li>
          <strong>Web pages and APIs.</strong> A workflow can read the web pages and call the APIs your policy grants. Those sites
          see the request, and your IP address. An API key you saved goes only to the addresses you listed for it. When it reads
          web pages, AEL follows each site&apos;s robots.txt, and it never reads LinkedIn.
        </li>
        <li>
          <strong>Web search.</strong> If you choose a search provider, what workflows search for goes to it: the Brave Search API
          or the Mojeek Search API with your own key, or your own SearXNG. Their own privacy policies apply. The app shows a
          banner while one is in use.
        </li>
        <li>
          <strong>Cloud models.</strong> AEL runs models on your computer. If you switch a role to an Anthropic model, with your own
          key, everything that role is given goes to Anthropic: your prompts, and the text, files, pages, mail or screen contents a
          workflow passes to it. Anthropic&apos;s own terms and privacy policy apply. AEL does not send your operating system or
          other details about your computer. A banner, &ldquo;Data leaves this machine&rdquo;, shows on every screen while a role
          uses a cloud model. Switching back to your computer stops it.
        </li>
        <li>
          <strong>Mail, calendars, contacts and notes.</strong> If you add an account, AEL connects to your own provider: your
          mail server, a calendar or contacts server, Google&apos;s APIs or Microsoft Graph. Sending a message always asks you
          first. Google and Microsoft sign-ins happen in your browser, with your own app registration.
        </li>
        <li>
          <strong>LinkedIn.</strong> If you sign in, AEL posts to LinkedIn only the exact text you approve. It reads nothing from
          LinkedIn.
        </li>
        <li>
          <strong>MCP servers.</strong> A server you add receives what agents send its tools. A server on the internet sees that,
          and its own policy applies.
        </li>
        <li>
          <strong>The coding agent.</strong> A terminal command you approve, or allow with your own rule, can use the network, as
          any program you run can.
        </li>
      </ul>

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

      <h2>Changes</h2>
      <p>
        If a new version of AEL sends data somewhere this page does not list, we update this page before that version is
        released, and the release notes say so. The date at the top shows when this version took effect.
      </p>

      <h2>Contact</h2>
      <p>
        Questions about this policy, or about your account: <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>. To report a
        security problem, see <a href={`${REPO_URL}/blob/main/SECURITY.md`}>SECURITY.md</a>.
      </p>
      <p className="small muted">
        See also the <Link href="/terms">terms</Link>.
      </p>
    </div>
  );
}
