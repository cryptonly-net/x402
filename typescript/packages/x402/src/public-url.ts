import {
  x402HTTPResourceServer,
  type HTTPAdapter,
  type HTTPProcessResult,
  type HTTPRequestContext,
  type HTTPTransportContext,
  type PaywallConfig,
  type RoutesConfig,
  type x402ResourceServer,
} from '@x402/core/server';
import { registerBazaar } from './bazaar.js';
import { paymentGuardOf, type PaymentGuard } from './payment-guard.js';
import { declarePaymentIdentifier, type Refusal } from './payment-identifier.js';
import { ResponseCapture, type StoredResponse } from './response-capture.js';

/**
 * Where the app sits behind a reverse proxy that rewrites its URLs. Dashboard
 * prices are keyed by the public path, so the path the app sees is mapped to
 * it before matching.
 */
export type X402PublicUrlOptions = {
  /**
   * Prefix the proxy strips before the request reaches the app: the public
   * path is `pathPrefix` + the app's path. `/v1` when the proxy serves the
   * public `/v1/weather` from the app's `/weather`.
   */
  pathPrefix?: string;
  /**
   * Maps the path the app sees to the public path, for other rewrites. A
   * proxy that adds `/internal`: `(path) => path.replace(/^\/internal/, '')`.
   * Not together with `pathPrefix`.
   */
  publicPath?: (path: string, request: HTTPAdapter) => string;
  /**
   * Public origin buyers call (`https://api.example.com`). The 402's
   * `resource.url` is built from it, else from the request's own host and
   * protocol.
   */
  publicBaseUrl?: string;
};

/** Maps a request context to its public path and URL. Mapping twice is a no-op. */
export type X402PublicRequestMapper = (context: HTTPRequestContext) => HTTPRequestContext;

const MAPPED = Symbol('cryptonly.x402.publicRequest');

/**
 * The mapper for `options`, or `undefined` when the app is served at its
 * public URL. Throws on invalid options, so call it at startup.
 */
export function createPublicRequestMapper(
  options: X402PublicUrlOptions,
): X402PublicRequestMapper | undefined {
  const { pathPrefix, publicPath, publicBaseUrl } = options;
  if (pathPrefix !== undefined && publicPath) {
    throw new Error('[@cryptonly/x402] set either `pathPrefix` or `publicPath`, not both');
  }
  const prefix = pathPrefix === undefined ? undefined : normalizePrefix(pathPrefix);
  const origin = publicBaseUrl === undefined ? undefined : originOf(publicBaseUrl);
  if (!prefix && !publicPath && !origin) return undefined;

  const toPublic = (path: string, adapter: HTTPAdapter): string => {
    if (prefix) return path === '/' ? prefix : `${prefix}${path}`;
    if (!publicPath) return path;
    const mapped = publicPath(path, adapter);
    return mapped.startsWith('/') ? mapped : `/${mapped}`;
  };

  return (context) => {
    if ((context as { [MAPPED]?: true })[MAPPED]) return context;
    const inner = context.adapter;
    const path = toPublic(context.path, inner);
    const adapter = withPublicUrl(inner, path, origin);
    return Object.assign(
      {
        ...context,
        adapter,
        path,
        ...(context.decodedPath === undefined
          ? {}
          : { decodedPath: toPublic(context.decodedPath, inner) }),
      },
      { [MAPPED]: true as const },
    );
  };
}

type PaymentError = Extract<HTTPProcessResult, { type: 'payment-error' }>['response'];

const storedResponses = new WeakMap<object, StoredResponse>();

/**
 * The stored response `result` answers a retry with, if it does. For adapters
 * that send it themselves.
 */
export function storedResponseOf(result: HTTPProcessResult): StoredResponse | undefined {
  return storedResponses.get(result);
}

/**
 * An `x402HTTPResourceServer` that matches routes and builds `resource.url`
 * on the public URL, for middleware that builds the request context itself
 * (the stock Express and Fastify ones), and that gives the answers of the
 * {@link PaymentGuard}.
 */
class CryptonlyHTTPResourceServer extends x402HTTPResourceServer {
  constructor(
    resourceServer: x402ResourceServer,
    routes: RoutesConfig,
    private readonly guard: PaymentGuard | undefined,
    private readonly toPublic: X402PublicRequestMapper = (context) => context,
  ) {
    super(resourceServer, routes);
  }

  override requiresPayment(context: HTTPRequestContext): boolean {
    return super.requiresPayment(this.toPublic(context));
  }

  override async processHTTPRequest(
    context: HTTPRequestContext,
    paywallConfig?: PaywallConfig,
  ): Promise<HTTPProcessResult> {
    const request = this.toPublic(context);
    this.guard?.begin(request.adapter);
    const result = await super.processHTTPRequest(request, paywallConfig);
    const decision = this.guard?.decisionFor(request.adapter);
    if (!decision || result.type !== 'payment-error') return result;
    if ('refuse' in decision) {
      return { type: 'payment-error', response: refusalResponse(decision.refuse, result.response) };
    }
    const { status, headers, body } = decision.replay;
    const replay: HTTPProcessResult = {
      type: 'payment-error',
      response: {
        status,
        headers,
        body: Buffer.from(body, 'base64'),
        isHtml: ResponseCapture.current()?.bytesAsHtml ?? false,
      },
    };
    storedResponses.set(replay, decision.replay);
    return replay;
  }

  override processSettlement(
    ...args: Parameters<x402HTTPResourceServer['processSettlement']>
  ): ReturnType<x402HTTPResourceServer['processSettlement']> {
    const [payload, requirements, extensions, transport, ...rest] = args;
    return super.processSettlement(
      payload,
      requirements,
      extensions,
      transport && this.publicTransport(transport),
      ...rest,
    );
  }

  private publicTransport(transport: HTTPTransportContext): HTTPTransportContext {
    return { ...transport, request: this.toPublic(transport.request) };
  }
}

/** A `402` keeps its offer in `PAYMENT-REQUIRED`; the others don't ask for a payment. */
function refusalResponse(refusal: Refusal, offered: PaymentError): PaymentError {
  const { status, retryAfterSeconds, ...body } = refusal;
  return {
    status,
    headers: {
      ...(status === 402 ? offered.headers : { 'Cache-Control': 'no-store' }),
      'Content-Type': 'application/json',
      ...(retryAfterSeconds ? { 'Retry-After': String(retryAfterSeconds) } : {}),
    },
    body,
  };
}

/**
 * An `x402HTTPResourceServer` for `routes`, on the public URL when `toPublic`
 * is given, with the bazaar extension registered when the routes declare it
 * and `payment-identifier` declared when it is on (`paymentIdentifier`).
 */
export function createHTTPResourceServer(
  resourceServer: x402ResourceServer,
  routes: RoutesConfig,
  toPublic?: X402PublicRequestMapper,
): x402HTTPResourceServer {
  registerBazaar(resourceServer, routes);
  const guard = paymentGuardOf(resourceServer);
  return new CryptonlyHTTPResourceServer(
    resourceServer,
    guard?.identifiers ? declarePaymentIdentifier(routes) : routes,
    guard,
    toPublic,
  );
}

function normalizePrefix(prefix: string): string | undefined {
  if (!prefix.startsWith('/') || /[?#]/.test(prefix)) {
    throw new Error(`[@cryptonly/x402] pathPrefix must be a path like "/v1", got "${prefix}"`);
  }
  const trimmed = prefix.replace(/\/+$/, '');
  return trimmed === '' ? undefined : trimmed;
}

function originOf(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`[@cryptonly/x402] publicBaseUrl must be an absolute URL, got "${baseUrl}"`);
  }
  if (!/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(
      `[@cryptonly/x402] publicBaseUrl must be an http(s) origin like "https://api.example.com" ` +
        `(put a path in pathPrefix), got "${baseUrl}"`,
    );
  }
  return url.origin;
}

/** `inner`, answering with the public path and URL. */
function withPublicUrl(inner: HTTPAdapter, path: string, origin: string | undefined): HTTPAdapter {
  const getUrl = () => {
    const own = inner.getUrl();
    let url: URL;
    try {
      url = new URL(own);
    } catch {
      return origin ? `${origin}${path}` : own;
    }
    return `${origin ?? url.origin}${path}${url.search}`;
  };
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === 'getPath') return () => path;
      if (property === 'getUrl') return getUrl;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
