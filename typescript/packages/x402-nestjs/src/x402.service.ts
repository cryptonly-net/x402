import {
  Inject,
  Injectable,
  Logger,
  RequestMethod,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import {
  x402ResourceServer,
  type x402HTTPResourceServer,
  type HTTPRequestContext,
  type RouteConfig,
  type RoutesConfig,
} from '@x402/core/server';
import {
  X402_LOG_PREFIX,
  createHTTPResourceServer,
  createPublicRequestMapper,
  createResourceServer,
  createX402RouteSource,
  isSolanaNetwork,
  routeKey,
  servePaymentsOnce,
  type CryptonlyFacilitatorClient,
  type X402Logger,
  type X402PublicRequestMapper,
  type X402RouteSource,
} from '@cryptonly/x402';
import type { X402RouteMetadata } from './decorators.js';
import { X402_MODULE_OPTIONS, X402_ROUTE_METADATA, type X402ModuleOptions } from './x402.options.js';

/** A resource server ready to process requests for one set of routes. */
export type PreparedServer = {
  readonly httpServer: x402HTTPResourceServer;
  /** Syncs the facilitator's `/supported` once. */
  prepare(): Promise<void>;
  /** The payer the facilitator verified for a payment payload. */
  payerOf(payload: object): string | undefined;
};

/** A handler with `@X402()`, as `METHOD /controller/path`. */
type DecoratedRoute = { method: string; path: string; priceInCode: boolean };

/**
 * The dashboard routes of the account, kept fresh, and the resource servers
 * that `@X402()` handlers are paid through.
 */
@Injectable()
export class X402Service implements OnApplicationBootstrap, OnModuleDestroy {
  readonly logger: X402Logger;
  private readonly source: X402RouteSource<PreparedServer>;
  /** Servers of handlers priced in code, by handler and route key. */
  private readonly inCode = new Map<object, Map<string, PreparedServer>>();
  private readonly publicRequest: X402PublicRequestMapper | undefined;
  private decorated: DecoratedRoute[] | undefined;
  private readonly warned = new Set<string>();
  /** Handlers already warned about at request time; one line each, whatever the path. */
  private readonly warnedHandlers = new WeakSet<object>();

  constructor(
    @Inject(X402_MODULE_OPTIONS) private readonly options: X402ModuleOptions,
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {
    const nest = new Logger('X402');
    this.logger = options.logger ?? {
      info: (message: string) => nest.log(message),
      warn: (message: string) => nest.warn(message),
      error: (message: string) => nest.error(message),
    };
    this.publicRequest = createPublicRequestMapper(options);
    this.source = createX402RouteSource({ ...options, logger: this.logger }, (routes, config) => {
      const server = this.prepared(
        createResourceServer(
          config,
          this.source.facilitator,
          this.source.schemes,
          this.source.svmSchemes,
        ),
        routes,
      );
      // Sync `/supported` in the background, as the stock middleware does.
      server.prepare().catch(() => {});
      this.checkRoutes(routes);
      return server;
    });
  }

  /** The facilitator client, for calls of your own (`/verify`, `/settle`, `/supported`). */
  get facilitator(): CryptonlyFacilitatorClient {
    return this.source.facilitator;
  }

  /** Whether buyers can retry with a payment identifier. */
  get offersPaymentIdentifier(): boolean {
    return !!this.options.paymentIdentifier;
  }

  /** For `Retry-After` while the configuration is unavailable. */
  get retryAfterMs(): number {
    return this.source.retryAfterMs;
  }

  /**
   * Loads the dashboard configuration now (if not loaded yet) and starts
   * refreshing. Rejects when the first load fails.
   */
  ready(): Promise<void> {
    return this.source.ready();
  }

  /** Reloads the configuration now. Resolves `true` when the routes changed. */
  refresh(): Promise<boolean> {
    return this.source.refresh();
  }

  /** The dashboard routes in use, or `undefined` before the first successful load. */
  routes(): RoutesConfig | undefined {
    return this.source.current()?.routes;
  }

  async onApplicationBootstrap(): Promise<void> {
    this.decorated = this.discoverDecorated();
    if (this.options.waitForConfig && this.decorated.some((route) => !route.priceInCode)) {
      await this.source.ready();
    }
    const current = this.source.current();
    if (current) this.checkRoutes(current.routes);
  }

  onModuleDestroy(): void {
    this.source.close();
  }

  /** The server for dashboard-priced routes, or `undefined` while the configuration is unavailable. */
  async dashboardServer(): Promise<PreparedServer | undefined> {
    if (!this.source.current()) {
      try {
        await this.source.ready();
      } catch {
        return undefined;
      }
    }
    return this.source.current()?.value;
  }

  /**
   * The server for a handler priced in code, built on first use. Its route
   * is keyed by `pattern`, the public route pattern the framework matched,
   * so that bazaar publishes `routeTemplate` and `pathParams`. Without a
   * pattern, or one the request does not match, the route matches any path.
   */
  inCodeServer(
    handler: object,
    route: RouteConfig,
    request: HTTPRequestContext,
    pattern: string | undefined,
  ): PreparedServer {
    const key = pattern ? routeKey({ method: request.method, path: pattern }) : '*';
    let servers = this.inCode.get(handler);
    if (!servers) this.inCode.set(handler, (servers = new Map()));
    let server = servers.get(key);
    if (!server) {
      const { facilitator } = this.source;
      const resourceServer = servePaymentsOnce(new x402ResourceServer(facilitator), facilitator);
      const accepts = Array.isArray(route.accepts) ? route.accepts : [route.accepts];
      for (const network of new Set(accepts.map((option) => option.network))) {
        const schemes = isSolanaNetwork(network) ? this.source.svmSchemes : this.source.schemes;
        for (const scheme of schemes) resourceServer.register(network, scheme);
      }
      server = this.prepared(resourceServer, pattern ? { [key]: route } : route);
      servers.set(key, server);
    }
    if (pattern && !server.httpServer.requiresPayment(request)) {
      return this.inCodeServer(handler, route, request, undefined);
    }
    return server;
  }

  /** The request context on its public path and URL (see `pathPrefix`, `publicPath`). */
  requestContext(context: HTTPRequestContext): HTTPRequestContext {
    return this.publicRequest ? this.publicRequest(context) : context;
  }

  /** Logs, once per route, that a dashboard-priced handler has no dashboard price. */
  warnUnpriced(method: string, path: string): void {
    this.warnOnce(
      `${X402_LOG_PREFIX} @X402() on ${method} ${path} has no dashboard price; ` +
        'it answers 503 until one is added',
    );
  }

  /**
   * {@link warnUnpriced} for a request, once per handler. Points at a dashboard
   * path that differs only by a prefix, the mark of a proxy that rewrites paths.
   */
  warnUnpricedRequest(handler: object, method: string, path: string): void {
    if (this.warnedHandlers.has(handler)) return;
    this.warnedHandlers.add(handler);
    const routes = this.source.current()?.routes;
    const near = routes
      ? Object.keys(routes)
          .map(parseRouteKey)
          .find(
            (priced) =>
              (priced.method === '*' || priced.method === method.toUpperCase()) &&
              (endsWithSegments(priced.path, path) || endsWithSegments(path, priced.path)),
          )
      : undefined;
    this.logger.warn(
      `${X402_LOG_PREFIX} @X402() on ${method} ${path} has no dashboard price; ` +
        'it answers 503 until one is added' +
        (near
          ? `. The dashboard prices ${near.method} ${near.path}: if a proxy rewrites ` +
            'the path, set `pathPrefix` or `publicPath`'
          : ''),
    );
  }

  private prepared(resourceServer: x402ResourceServer, routes: RoutesConfig): PreparedServer {
    const httpServer = createHTTPResourceServer(resourceServer, routes);
    const payers = new WeakMap<object, string>();
    resourceServer.onAfterVerify(async ({ paymentPayload, result }) => {
      if (result.payer) payers.set(paymentPayload, result.payer);
    });
    let initialized: Promise<void> | undefined;
    const prepare = () => {
      initialized ??= httpServer.initialize().catch((error: unknown) => {
        initialized = undefined;
        throw error;
      });
      return initialized;
    };
    return { httpServer, prepare, payerOf: (payload) => payers.get(payload) };
  }

  /** The `@X402()` handlers, with their controller and method paths. */
  private discoverDecorated(): DecoratedRoute[] {
    const routes: DecoratedRoute[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const prototype = Object.getPrototypeOf(instance) as Record<string, unknown>;
      const controllerPaths = asArray<string>(Reflect.getMetadata(PATH_METADATA, metatype) ?? '/');
      for (const name of this.scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name] as object;
        const meta = this.reflector.getAllAndOverride<X402RouteMetadata | undefined>(
          X402_ROUTE_METADATA,
          [handler as () => unknown, metatype],
        );
        const methodPath = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
        if (!meta || methodPath === undefined) continue;
        const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod;
        const method = requestMethod === RequestMethod.ALL ? '*' : RequestMethod[requestMethod];
        for (const controllerPath of controllerPaths) {
          for (const path of asArray(methodPath)) {
            routes.push({ method, path: joinPath(controllerPath, path), priceInCode: !!meta.route });
          }
        }
      }
    }
    return routes;
  }

  /**
   * Warns about mismatches between the dashboard and the `@X402()` handlers.
   * A handler's path matches a dashboard path that ends with it, so a global
   * prefix or a version segment is allowed for.
   */
  private checkRoutes(routes: RoutesConfig): void {
    if (!this.decorated) return;
    const dashboard = Object.keys(routes).map(parseRouteKey);
    const decorated = this.decorated.filter((route) => !route.priceInCode);
    const serves = (handler: DecoratedRoute, priced: DecoratedRoute) =>
      (handler.method === '*' || priced.method === '*' || handler.method === priced.method) &&
      endsWithSegments(priced.path, handler.path);

    for (const priced of dashboard) {
      if (!decorated.some((handler) => serves(handler, priced))) {
        this.warnOnce(
          `${X402_LOG_PREFIX} the dashboard prices ${priced.method} ${priced.path}, ` +
            'but no @X402() handler serves it: this app serves it for free',
        );
      }
    }
    for (const handler of decorated) {
      if (!dashboard.some((priced) => serves(handler, priced))) {
        this.warnUnpriced(handler.method, handler.path);
      }
    }
  }

  private warnOnce(message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.logger.warn(message);
  }
}

function asArray<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value];
}

function segments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function joinPath(...parts: string[]): string {
  return `/${parts.flatMap(segments).join('/')}`;
}

/** `GET /a/b` → `{ GET, /a/b }`; a bare path matches any method. */
function parseRouteKey(key: string): DecoratedRoute {
  const [first, ...rest] = key.trim().split(/\s+/);
  return rest.length > 0
    ? { method: first.toUpperCase(), path: joinPath(rest.join(' ')), priceInCode: false }
    : { method: '*', path: joinPath(first), priceInCode: false };
}

function endsWithSegments(path: string, suffix: string): boolean {
  const whole = segments(path);
  const tail = segments(suffix);
  if (tail.length > whole.length) return false;
  const offset = whole.length - tail.length;
  return tail.every((segment, index) => {
    const other = whole[offset + index];
    // `:param` in either path matches any one segment.
    return segment === other || segment.startsWith(':') || other.startsWith(':');
  });
}
