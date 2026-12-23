// The Workspace editor's addresses (./view.ts): which URLs are the editor's own, which links go to
// the system browser, and how a folder is named in the editor's URL. Pure functions, so they are
// tested on every OS.
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/;

export function partitionFor(profile: string): string {
  if (!PROFILE.test(profile)) throw new Error('invalid profile name');
  return `persist:workspace-${profile}`;
}

/** The editor's origins on `port`: the page itself and the hosts of its webviews. */
export function isEditorUrl(url: string, port: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!['http:', 'ws:'].includes(parsed.protocol) || parsed.port !== String(port) || parsed.username || parsed.password) return false;
  return parsed.hostname === 'localhost' || /^[a-z0-9-]{1,64}\.webview\.localhost$/.test(parsed.hostname);
}

/** A link the editor may hand to the system browser: http(s) to anywhere but the editor itself. */
export function isExternalLink(url: string, port: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !isEditorUrl(url, port) && url.length <= 8192;
}

/**
 * The URL fragment that makes Theia's browser app open `folder`: its path as a file URI has
 * it (`/C:/Users/...` on Windows, `//server/share/...` for a UNC path), URI-encoded.
 */
export function workspaceFragment(folder: string, platform: NodeJS.Platform): string {
  let p = folder;
  if (platform === 'win32') {
    p = p.replace(/\\/g, '/');
    if (/^[A-Za-z]:/.test(p)) p = `/${p}`;
  }
  return `#${encodeURI(p)}`;
}

/** Electron's own token makes Theia think it is its Electron app; the browser app is meant. */
export function browserUserAgent(userAgent: string): string {
  return userAgent.replace(/\sElectron\/\S+/, '').replace(/\s\S+\/[0-9.]+(?= Chrome)/, '');
}
