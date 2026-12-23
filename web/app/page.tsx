import Link from 'next/link';
import { ENGINE_DOCS_URL, REPO_URL } from '../lib/site';

export default function Home() {
  return (
    <div className="wrap">
      <section className="hero">
        <h1>
          AI-agent workflows
          <br />
          that ask before they act.
        </h1>
        <p className="lead">
          AEL is a local-first language and runtime for agent workflows. A model writes the workflow, a checker validates it
          against typed capability contracts and your policy, and the runtime runs it with permissions, approvals and
          checkpoints.
        </p>
        <div className="actions">
          <Link className="button primary" href="/download">
            Download
          </Link>
          <a className="button" href={REPO_URL}>
            Source on GitHub
          </a>
        </div>
      </section>

      <div className="notice">
        <p>
          <strong>AEL is in development.</strong> The engine works today as a Python package and command-line tool. The
          desktop app is in early development, and its first release is not out yet.
        </p>
      </div>

      <h2>How it works</h2>
      <div className="grid">
        <div className="card">
          <div className="step-number">1</div>
          <h3>A model writes the workflow</h3>
          <p>Usually a local model running on your computer, writing in AEL, a small language made for agent workflows.</p>
        </div>
        <div className="card">
          <div className="step-number">2</div>
          <h3>The checker validates it</h3>
          <p>Every step is checked against typed capability contracts and your policy before anything runs.</p>
        </div>
        <div className="card">
          <div className="step-number">3</div>
          <h3>The runtime runs it safely</h3>
          <p>Permissions can only shrink. Steps with effects pause for your approval, as your policy says. Runs checkpoint and resume.</p>
        </div>
      </div>

      <h2>Local first</h2>
      <div className="grid">
        <div className="card">
          <h3>Your data stays on your computer</h3>
          <p>Workflows, documents, runs and settings live in AEL&apos;s data folder on your machine. There is no telemetry.</p>
        </div>
        <div className="card">
          <h3>Local models</h3>
          <p>The desktop app sizes models to your hardware and runs them with Ollama, installed inside its own data folder.</p>
        </div>
        <div className="card">
          <h3>An account for sign-in only</h3>
          <p>
            The desktop app asks you to sign in with your email. The sign-in service keeps your address and when you signed
            in, nothing about what you do in AEL. See the <Link href="/privacy">privacy policy</Link>.
          </p>
        </div>
      </div>

      <h2>Try the engine now</h2>
      <p className="muted">
        The engine, its command-line tool and its documentation are open source under the MIT licence.{' '}
        <a href={ENGINE_DOCS_URL}>Read the engine guide</a>.
      </p>
    </div>
  );
}
