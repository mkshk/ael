// HTTP client for the engine's API (engine/docs/SERVE.md), used only by the main process.
//
// - The engine's address and tokens come from the supervisor at each request, so a restarted
//   engine (new port, new tokens) is picked up without reconnect logic here.
// - Every request carries the app token. The presence token is added only for a request
//   that holds a PresenceGrant, which only PresenceGate issues, right after the person
//   clicked or pressed a key in the app (see ../presence.ts and docs/decisions/0004).
// - Errors become EngineRequestError with a stable code: the engine's own (`args_changed`,
//   `not_found`, ...) or the app's (`engine_unavailable`, `timeout`, `network`,
//   `bad_response`). Messages never contain a token: the engine never echoes them, and
//   request headers are not part of any message.
import { PresenceGrant } from '../presence';

export interface EngineEndpoint {
  url: string;
  appToken: string;
  presenceToken: string;
}

export class EngineRequestError extends Error {
  override name = 'EngineRequestError';
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    /** The rest of the engine's error body, e.g. the `diagnostics` of `invalid_source`. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string>;
  presence?: PresenceGrant;
  timeoutMs?: number;
}

export interface EngineClientDeps {
  endpoint: () => EngineEndpoint | null;
  fetch: FetchLike;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export class EngineClient {
  constructor(private readonly deps: EngineClientDeps) {}

  /** Sends one request and returns the parsed JSON answer. */
  async request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, options: RequestOptions = {}): Promise<unknown> {
    const response = await this.send(method, path, options, 'application/json', options.timeoutMs ?? this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const text = await response.text().catch(() => {
      throw new EngineRequestError('network', 'The engine closed the connection before answering.');
    });
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      throw new EngineRequestError('bad_response', `The engine answered ${response.status} with something other than JSON.`, response.status);
    }
    if (!response.ok) throw errorFrom(response.status, body);
    return body;
  }

  /** Sends a GET and returns the answer as text (a CSV file, for example); errors as for request(). */
  async text(path: string, options: RequestOptions = {}): Promise<string> {
    const response = await this.send('GET', path, options, 'text/csv, text/plain, application/json', options.timeoutMs ?? this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const text = await response.text().catch(() => {
      throw new EngineRequestError('network', 'The engine closed the connection before answering.');
    });
    if (!response.ok) {
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // fall through with no body
      }
      throw errorFrom(response.status, body);
    }
    return text;
  }

  /**
   * Opens a long-lived stream (Server-Sent Events). Only the connection has a timeout;
   * the caller watches for silence and aborts with `signal`. With `body`, the request is a POST
   * (the planner's POST /v1/draft).
   */
  async stream(path: string, headers: Record<string, string>, signal: AbortSignal, body?: unknown, presence?: PresenceGrant): Promise<ReadableStream<Uint8Array>> {
    const response = await (body === undefined
      ? this.send('GET', path, {}, 'text/event-stream', DEFAULT_TIMEOUT_MS, headers, signal)
      : this.send('POST', path, { body, ...(presence ? { presence } : {}) }, 'text/event-stream', DEFAULT_TIMEOUT_MS, headers, signal));
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // fall through with no body
      }
      throw errorFrom(response.status, body);
    }
    if (!response.body) throw new EngineRequestError('bad_response', 'The engine sent an empty event stream.');
    return response.body;
  }

  private async send(
    method: string,
    path: string,
    options: RequestOptions,
    accept: string,
    timeoutMs: number,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    const endpoint = this.deps.endpoint();
    if (!endpoint) throw new EngineRequestError('engine_unavailable', 'The engine is not running.');
    if (!path.startsWith('/v1/')) throw new Error(`engine paths start with /v1/: ${path}`);
    const url = new URL(path, endpoint.url);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);

    const headers: Record<string, string> = { ...extraHeaders, Accept: accept, Authorization: `Bearer ${endpoint.appToken}` };
    if (options.presence !== undefined) {
      if (!(options.presence instanceof PresenceGrant)) throw new Error('presence needs a PresenceGrant');
      headers['X-AEL-Presence'] = endpoint.presenceToken;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['Content-Type'] = 'application/json';
    } else if (method !== 'GET') {
      body = '{}'; // the engine requires a Content-Length on every request with a body
      headers['Content-Type'] = 'application/json';
    }

    // The connection timeout; for a stream it stops counting once the headers arrive.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      return await this.deps.fetch(url.href, { method, headers, body, signal: combined, redirect: 'error' });
    } catch (error) {
      if (timeout.signal.aborted) throw new EngineRequestError('timeout', `The engine did not answer within ${Math.round(timeoutMs / 1000)} s.`);
      if (signal?.aborted) throw new EngineRequestError('aborted', 'The request was cancelled.');
      throw new EngineRequestError('network', `Could not reach the engine (${describe(error)}).`);
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorFrom(status: number, body: unknown): EngineRequestError {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (error && typeof error.code === 'string') {
    const message = typeof error.message === 'string' ? error.message : `The engine answered ${status} ${error.code}.`;
    const { error: _, ...details } = body as Record<string, unknown>;
    return new EngineRequestError(error.code, message, status, details);
  }
  return new EngineRequestError('http_error', `The engine answered ${status}.`, status);
}

function describe(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return error instanceof Error ? error.message : String(error);
}
