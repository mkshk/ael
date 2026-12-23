import type { Metadata } from 'next';
import { SuggestedPlatform } from '../../components/suggested-platform';
import { formatSize, latestRelease, TARGET_LABELS, TARGETS, type Release } from '../../lib/releases';
import { RELEASES_URL, REPO_URL } from '../../lib/site';

export const metadata: Metadata = { title: 'Download' };

// Ask GitHub again at most every ten minutes.
export const revalidate = 600;

function Downloads({ release }: { release: Release }) {
  const targets = TARGETS.filter((target) => release.downloads[target]?.length);
  return (
    <>
      <p className="muted">
        {release.name}
        {release.publishedAt ? `, published ${new Date(release.publishedAt).toISOString().slice(0, 10)}` : ''}.{' '}
        <a href={release.url}>Release notes</a>
      </p>
      <SuggestedPlatform targets={targets} />
      <div className="platforms" data-testid="downloads">
        {targets.map((target) => (
          <section key={target} className="platform" data-target={target} aria-labelledby={`t-${target}`}>
            <header>
              <h3 id={`t-${target}`}>{TARGET_LABELS[target]}</h3>
              <span className="badge" hidden data-suggested-badge>
                For this computer
              </span>
            </header>
            {release.downloads[target]?.map((asset) => (
              <div className="asset" key={asset.name}>
                <a href={asset.url}>{asset.name}</a>
                <span className="muted small">
                  {asset.kind}
                  {asset.size ? `, ${formatSize(asset.size)}` : ''}
                </span>
                {asset.sha256 ? <span className="sum">SHA-256 {asset.sha256}</span> : null}
              </div>
            ))}
          </section>
        ))}
      </div>
      {release.checksums ? (
        <p className="small muted">
          All checksums in one file: <a href={release.checksums.url}>{release.checksums.name}</a>.
        </p>
      ) : null}
      {targets.length === 0 ? (
        <div className="notice warning">
          <p>
            This release has no installers yet. See <a href={release.url}>the release on GitHub</a>.
          </p>
        </div>
      ) : null}
    </>
  );
}

export default async function DownloadPage() {
  const latest = await latestRelease();
  return (
    <div className="wrap narrow page">
      <h1>Download AEL</h1>
      <p className="lead">The desktop app for macOS, Windows and Linux. Downloads come from the project&apos;s GitHub Releases.</p>
      {latest.state === 'ready' ? <Downloads release={latest.release} /> : null}
      {latest.state === 'none' ? (
        <div className="notice" data-testid="no-release">
          <p>
            <strong>There is no release yet.</strong> The desktop app is in development, and its first release will appear here.
          </p>
          <p>
            Until then you can build it from <a href={REPO_URL}>the source on GitHub</a>, or use the engine on its own.
          </p>
        </div>
      ) : null}
      {latest.state === 'unavailable' ? (
        <div className="notice warning" data-testid="release-unavailable">
          <p>
            The list of downloads could not be loaded just now. They are all on <a href={RELEASES_URL}>GitHub Releases</a>.
          </p>
        </div>
      ) : null}
      {latest.state === 'ready' ? (
        <>
          <h2>Check your download</h2>
          <p className="muted">
            Each file above shows its SHA-256 checksum. Compare it with the checksum of the file you downloaded:
          </p>
          <ul className="muted">
            <li>
              macOS and Linux: <code>shasum -a 256 &lt;file&gt;</code>
            </li>
            <li>
              Windows (PowerShell): <code>Get-FileHash &lt;file&gt;</code>
            </li>
          </ul>
        </>
      ) : null}
    </div>
  );
}
