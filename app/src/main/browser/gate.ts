// What a rendered page may load (docs/decisions/0011). The engine's Gate decides every http(s) request
// of the page, with the rules of web.fetch: GET or HEAD, a web.browse grant, no private address unless
// web.allow_private, robots.txt for frames and navigations. This side adds what only the app can see:
// - schemes other than http(s), data, blob and about (WebSockets included) are refused here;
// - unless web.allow_private, a host whose Chromium DNS answer (session.resolveHost, which the
//   connection then uses) holds a private or local address is refused, a second check after the engine's;
// - service workers are refused (the renderer calls refuse() for their script requests).
// Refusals made here are counted here; the engine counts its own.
import net from 'node:net';
import { z } from 'zod';
import { isPrivateAddress } from '../search';

const ID = /^[A-Za-z0-9_-]{8,64}$/;

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** One browser.fetch call, as GET /v1/browser/jobs sends it. */
export const RenderJobSchema = z.object({
  id: z.string().regex(ID),
  gate: z.string().regex(ID),
  url: z.string().max(8192).refine(isHttpUrl),
  timeout_ms: z.number().int().min(1).max(30 * 60_000),
  max_bytes: z.number().int().min(1),
  wait_until: z.enum(['load', 'domcontentloaded', 'networkidle']),
  user_agent: z.string().min(1).max(512),
  allow_private: z.boolean(),
});
export type RenderJob = z.infer<typeof RenderJobSchema>;

/** What POST /v1/browser/jobs/{id} sends back. */
export type RenderAnswer =
  | { final_url: string; status: number; title: string | null; text: string; truncated: boolean; blocked: string[]; blocked_count: number }
  | { error: { code: 'blocked' | 'timeout' | 'load_failed' | 'gone'; message: string } };

/** Page text sent to the engine stops here: its request bodies stop at 4 MiB. */
export const MAX_TEXT_BYTES = 3_000_000;
const MAX_LISTED = 50;

/** The text cut to at most `maxBytes` of UTF-8, never in the middle of a character. */
export function fitText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

/** Private, loopback, link-local, carrier-grade NAT, "this network" (0.0.0.0/8) or unspecified. */
export function isLocalAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (net.isIPv4(bare) && bare.startsWith('0.')) return true;
  if (bare === '::') return true;
  return isPrivateAddress(bare);
}

/** Asks the engine's Gate: null to let the request through, else why not. */
export type Ask = (url: string, method: string, navigation: boolean) => Promise<string | null>;
/** The addresses Chromium resolves a host name to. */
export type Resolve = (host: string) => Promise<string[]>;

const NAVIGATIONS = new Set(['mainFrame', 'subFrame']);
const LOCAL_SCHEMES = new Set(['data:', 'blob:', 'about:']);

interface Answer {
  why: string | null;
  /** The engine refused it and counted it. */
  counted: boolean;
}

/** One page's requests. Answers are remembered for the page: the same request is asked about once. */
export class PageGate {
  readonly blocked: string[] = [];
  count = 0;
  /** Why the latest refused navigation of the page itself was refused: it explains a page that did not load. */
  main: string | null = null;
  private readonly answers = new Map<string, Promise<Answer>>();
  private readonly hosts = new Map<string, Promise<string | null>>();

  constructor(
    private readonly job: Pick<RenderJob, 'allow_private'>,
    private readonly ask: Ask,
    private readonly resolve: Resolve,
  ) {}

  /** Why this request must be cancelled, or null. Never throws. */
  async decide(url: string, method: string, resourceType: string): Promise<string | null> {
    const verb = method.toUpperCase();
    const navigation = NAVIGATIONS.has(resourceType);
    let why: string | null;
    try {
      why = await this.reason(url, verb, navigation);
    } catch {
      why = this.refuse(url, verb, 'it could not be checked');
    }
    if (why !== null && resourceType === 'mainFrame') this.main = `${verb} ${url}: ${why}`;
    return why;
  }

  /** Refuses a request for a reason found here (counted here). */
  refuse(url: string, method: string, why: string): string {
    this.count += 1;
    if (this.blocked.length < MAX_LISTED) this.blocked.push(`${method.toUpperCase()} ${url}: ${why}`);
    return why;
  }

  private async reason(url: string, method: string, navigation: boolean): Promise<string | null> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return this.refuse(url, method, 'not a valid URL');
    }
    if (LOCAL_SCHEMES.has(parsed.protocol)) return null; // never leaves the browser
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return this.refuse(url, method, `scheme ${parsed.protocol.slice(0, -1)}`);
    const key = `${method} ${navigation ? 'navigation' : 'request'} ${url}`;
    let pending = this.answers.get(key);
    if (pending === undefined) {
      pending = this.ask(url, method, navigation).then(
        (why): Answer => ({ why, counted: why !== null }),
        (): Answer => ({ why: 'the engine did not answer', counted: false }),
      );
      this.answers.set(key, pending);
    }
    const answer = await pending;
    if (answer.why !== null) return answer.counted ? answer.why : this.refuse(url, method, answer.why);
    if (this.job.allow_private) return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    let local = this.hosts.get(host);
    if (local === undefined) {
      local = this.resolve(host).then(
        (addresses) => (addresses.some(isLocalAddress) ? `${host} resolves to a private or local address (web.allow_private is off)` : null),
        () => null, // the connection fails the same way
      );
      this.hosts.set(host, local);
    }
    const why = await local;
    return why === null ? null : this.refuse(url, method, why);
  }
}
