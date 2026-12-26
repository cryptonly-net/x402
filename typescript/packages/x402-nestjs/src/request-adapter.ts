import type { ServerResponse } from 'node:http';
import type { HTTPAdapter, HTTPRequestContext } from '@x402/core/server';
import type { StoredResponse } from '@cryptonly/x402';

/** What the Express and Fastify request objects have in common. */
export type PlatformRequest = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query?: unknown;
  body?: unknown;
  protocol?: string;
  /** Express only. */
  path?: string;
  /** Express only. */
  originalUrl?: string;
  /** Express: the matched route. */
  route?: { path?: unknown };
  /** Fastify: the matched route. */
  routeOptions?: { url?: unknown };
};

/** What the Express response and the Fastify reply have in common. */
export type PlatformResponse = {
  statusCode: number;
  header(name: string, value: string): unknown;
  getHeader(name: string): unknown;
  getHeaders(): Record<string, unknown>;
  removeHeader(name: string): unknown;
  /** Fastify: the Node response. Express extends it instead. */
  raw?: ServerResponse;
};

/** `@x402/core`'s view of a request on either Nest platform. */
export class NestRequestAdapter implements HTTPAdapter {
  constructor(private readonly req: PlatformRequest) {}

  getHeader(name: string): string | undefined {
    const value = this.req.headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  }

  getMethod(): string {
    return this.req.method;
  }

  getPath(): string {
    return this.req.path ?? this.req.url.split('?')[0];
  }

  getUrl(): string {
    const protocol = this.req.protocol ?? 'http';
    return `${protocol}://${this.getHeader('host') ?? ''}${this.req.originalUrl ?? this.req.url}`;
  }

  getAcceptHeader(): string {
    return this.getHeader('accept') ?? '';
  }

  getUserAgent(): string {
    return this.getHeader('user-agent') ?? '';
  }

  getQueryParams(): Record<string, string | string[]> {
    return (this.req.query ?? {}) as Record<string, string | string[]>;
  }

  getQueryParam(name: string): string | string[] | undefined {
    return this.getQueryParams()[name];
  }

  getBody(): unknown {
    return this.req.body;
  }
}

/** The `@x402/core` request context of a Nest request. */
export function requestContextOf(req: PlatformRequest): HTTPRequestContext {
  const adapter = new NestRequestAdapter(req);
  const path = adapter.getPath();
  let decodedPath = path;
  try {
    decodedPath = decodeURIComponent(path);
  } catch {
    // Keep the raw path; route matching then fails closed.
  }
  return {
    adapter,
    path,
    decodedPath,
    method: req.method,
    paymentHeader: adapter.getHeader('payment-signature'),
  };
}

/** The route pattern the framework matched (`/weather/:city`), when it says. */
export function routePatternOf(req: PlatformRequest): string | undefined {
  const pattern = req.route?.path ?? req.routeOptions?.url;
  return typeof pattern === 'string' && pattern.startsWith('/') ? pattern : undefined;
}

/** Sets each header on the response. */
export function setHeaders(res: PlatformResponse, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) res.header(name, String(value));
}

/** The response's headers as strings. */
export function headersOf(res: PlatformResponse): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(res.getHeaders())) {
    if (value != null) headers[name] = String(value);
  }
  return headers;
}

/** A header's value as a string, or `null` when unset. */
export function headerOf(res: PlatformResponse, name: string): string | null {
  const value = res.getHeader(name);
  return value == null ? null : String(value);
}

/** The Node response under either platform's. */
export function rawResponseOf(res: PlatformResponse): ServerResponse {
  return res.raw ?? (res as unknown as ServerResponse);
}

/** How Nest's adapters send a response: Express has all of them, Fastify some. */
const SEND_METHODS = ['send', 'json', 'redirect', 'render'] as const;

/**
 * Sends `stored` when Nest sends a response, whatever that response is. The
 * interceptors around this one still run, but they already changed `stored`
 * when it was first sent, so their result now is not used.
 */
export function sendInstead(res: PlatformResponse, stored: StoredResponse): void {
  const target = res as PlatformResponse & Record<string, unknown>;
  const { send, ...rest } = Object.fromEntries(
    SEND_METHODS.filter((method) => typeof target[method] === 'function').map((method) => [
      method,
      target[method] as (...args: unknown[]) => unknown,
    ]),
  );
  const replay = () => {
    Object.assign(target, rest, { send });
    target.statusCode = stored.status;
    setHeaders(res, stored.headers);
    return send.call(target, Buffer.from(stored.body, 'base64'));
  };
  for (const method of ['send', ...Object.keys(rest)]) target[method] = replay;
}
