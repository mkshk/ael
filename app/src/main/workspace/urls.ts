// The Workspace's addresses: which URLs are the editor's own (./view.ts), which links go to the
// system browser, how a folder is named in the editor's URL, and what a preview tab may show
// (./previews.ts). Pure functions, so they are tested on every OS.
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

// ---- Previews ----

export function previewPartition(profile: string): string {
  if (!PROFILE.test(profile)) throw new Error('invalid profile name');
  return `persist:preview-${profile}`;
}

function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** A page a preview may show at the top level: http(s) on this machine, without credentials. */
export function isLocalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocalHost(parsed.hostname) && !parsed.username && !parsed.password && url.length <= 8192;
}

/** What the address bar accepts: "5173", "localhost:5173/x", "http://127.0.0.1:8000"; null for anything else. */
export function previewAddress(input: string): string | null {
  const text = input.trim();
  if (/^\d{1,5}$/.test(text)) {
    const port = Number(text);
    return port >= 1 && port <= 65535 ? `http://localhost:${port}/` : null;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  return isLocalUrl(parsed.href) ? parsed.href : null;
}

/** May a preview's page request this (its own subresources)? http(s) and WebSockets; never file: or app schemes. */
export function isPreviewRequest(url: string): boolean {
  try {
    return ['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** A link a preview hands to the system browser: http(s) only. */
export function isBrowserLink(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return (protocol === 'http:' || protocol === 'https:') && url.length <= 8192;
  } catch {
    return false;
  }
}
