# Changelog

## 0.11.1

- No code changes. Published again from a new repository, because npm could not find the source commit of 0.11.0.

## 0.11.0

- **The API key is sent as `Authorization: Bearer <key>`,** not in the `x-tenant-api-key` header. Nothing to change on your side. The API still accepts the old header, so older versions keep working. `MERCHANT_API_KEY_HEADER` is deprecated.
- **Cryptonly now says "merchant" where it said "tenant".** `X402AccountStatus` has `merchant_not_verified` (was `tenant_not_verified`) and `merchant_blocked`. Production calls before business verification return the code `merchant.fullAccessRequired` (was `tenant.fullAccessRequired`). If your code compares these strings, update it; the API returns the new ones to every version of this package.

## 0.10.1

- **`servePaymentsOnce()` type-checks in ES modules.** In 0.10.0, TypeScript refused an `x402ResourceServer` from an ES module project (`Types have separate declarations of a private property`), although the code ran correctly. It now returns the type it was given. New type export: `X402PaymentHooks`.

## 0.10.0

- **Each payment is served once.** Until a payment was on chain, a buyer could send it with several requests at the same time and get a response to each. Now one request is served and the others get `402` (`authorization_already_used`).
  - With several instances, pass them one shared `store` (new option, type `X402PaymentStore`). The default is memory: `createMemoryPaymentStore()`.
  - A payment that was already settled gets `402` with its original `transaction` in the body, without a call to the facilitator.
  - While the store fails, paid requests get `503` (`payment_store_unavailable`) and nothing is charged.
  - A payment that wasn't charged, because the handler failed or the settlement was refused, can be used again.
  - With prices in your code and the stock middleware, add it yourself: `servePaymentsOnce(new x402ResourceServer(facilitator), facilitator)`. New exports: `servePaymentsOnce()` and `PAYMENT_ALREADY_USED`.
- **Buyers can retry safely, if you turn it on.** With the new option `paymentIdentifier`, the packages for Express, Fastify and NestJS offer the x402 `payment-identifier` extension. A retry with the same identifier, payer and request gets the first response and isn't charged again. It is off by default, because paid responses are stored for it.
  - Responses are kept for 1 hour and up to 256 KB each: `paymentIdentifier: { ttlMs, maxResponseBytes }`.
  - A retry during the first request waits for it. The same identifier for a different request gets `409`.
  - A custom `createMiddleware` (Express) needs `createHTTPResourceServer()` for it, as the default one has.
  - `createHTTPResourceServer()` returns the answers above. New exports for other frameworks: `ResponseCapture` and `storedResponseOf()`.
- **A lost `/settle` answer is asked for once more.** After a dropped connection, a timeout or a gateway error, `CryptonlyFacilitatorClient` sends the same payment again. Cryptonly answers with the first transaction, so the buyer isn't charged twice.
- **`@x402/*` 2.30 or later is required.** Those versions ask for payment on a `HEAD` request to a `GET` route, where the Express and Fastify handlers used to run for free, and repeat `/settle` once when a payment is still pending.

## 0.9.1

- The npm homepage link of all four packages now points to https://cryptonly.net/products/x402/. The repository link still points to GitHub.

## 0.9.0

- **Service metadata in every `402`.** `resource.serviceName` is the account's listing name and `resource.iconUrl` its logo, both from the dashboard. `resource.tags` are the endpoint's tags. They go on every route, listed or not, and are left out while unset.
  - Before this, `serviceName` was the account's internal name, and only on discoverable routes.
  - `X402Config.account` has `serviceName` and `iconUrl` (new type `X402ConfigAccount`). `X402ConfigResource` has `tags` and no longer has `url`.
- **The bazaar declaration of dashboard endpoints is built directly** (`dashboardDiscoveryExtension()`), without `@x402/extensions`.
  - A discoverable endpoint with method `*` gets no declaration, since bazaar needs a method.
  - `routesFromConfig()`'s `extensions` option is now only for EIP-2612 gas sponsoring. `loadX402Extensions()` is removed.
- **The bazaar server extension is registered when the server is built** (`registerBazaar()`, called by `createHTTPResourceServer()`). The first `402` already carries `routeTemplate` and `pathParams`.
- **NestJS: handlers priced in code publish their route template.** `@X402({ ... })` on `/quote/:symbol` used to declare every concrete path (`/quote/BTC`, `/quote/SOL`) as a resource of its own. The route is now keyed by the pattern the framework matched.
- **Discovery feed:**
  - New `fetchDiscoveryResources()` reads the public feed, with typed items (`CryptonlyDiscoveryResource`, including `extensions.cryptonly.verifiedMerchant`).
  - `DISCOVERY_FEED_URL` and `SANDBOX_DISCOVERY_FEED_URL` are renamed to `DISCOVERY_FACILITATOR_URL` and `SANDBOX_DISCOVERY_FACILITATOR_URL`.
- **NestJS no longer reads the v1 `X-PAYMENT` header,** only `PAYMENT-SIGNATURE`.

## 0.8.1

- `X402ConfigAsset.network` and `payTo`, `X402ConfigPrice.network` and `X402Config.networks` are required, as the API always sends them. `parseX402Config()` checks `networks` and each price's `network`.

## 0.8.0

- **Several prices per endpoint.** An endpoint priced in the dashboard can have one price for each currency you accept, such as USDC on Base and USDC on Solana.
  - The `402` offers them in the dashboard's order, as `accepts` entries, and the buyer pays with any of them.
  - A price the account can't be paid in is left out with a warning; the route is served with the rest.
- `routesFromConfig()` always returns `accepts` as an array. New export: the `X402ConfigPrice` type.
- `createResourceServer()` registers the EVM schemes on every EVM network the account lists, not only Base. New export: `evmNetworksOf()`.
- `createX402RouteSource()` checks each option for a registered scheme, not just the first.

## 0.7.0

- **The discovery feed moved** to `https://api.cryptonly.net/x402/discovery/resources` (sandbox: `https://sandbox-api.cryptonly.net/...`). The merchant API host no longer serves it.
  - `withBazaar(new CryptonlyFacilitatorClient(...))` no longer lists resources. Use `withBazaar(new HTTPFacilitatorClient({ url: DISCOVERY_FEED_URL }))`; the feed needs no key.
  - New: `DISCOVERY_FEED_URL` and `SANDBOX_DISCOVERY_FEED_URL`.
- **Behind a reverse proxy that rewrites paths.** Three new options in every package: `pathPrefix`, `publicPath` and `publicBaseUrl`.
  - Dashboard prices are keyed by the public path, so the path the app sees is now mapped to it before matching.
  - `resource.url` in the `402` is built on the public URL.
  - Before this, a rewritten path was served free by the Express middleware and the Fastify plugin, and got a `503` from NestJS.
  - The core exports `createPublicRequestMapper()` and `createHTTPResourceServer()` for other frameworks.
- **NestJS: the unpriced-route warning is logged once per handler.** Previously it was logged once per request path, and every new path parameter added a line and an entry kept in memory.
  - The warning now names a dashboard path that differs only by a prefix, if there is one.

## 0.6.0

No code changes. The first release published from CI, with npm provenance.

## 0.5.0

**Breaking:** the Express middleware moved to its own package.

```diff
- npm install @cryptonly/x402 @x402/core @x402/express @x402/evm express
+ npm install @cryptonly/x402-express @x402/core @x402/express @x402/evm express

- import { cryptonlyPaymentMiddleware } from '@cryptonly/x402/express';
+ import { cryptonlyPaymentMiddleware } from '@cryptonly/x402-express';
```

Its options and behaviour are unchanged.

- New `@cryptonly/x402-fastify`: a Fastify plugin with prices from the dashboard.
- New `@cryptonly/x402-nestjs`: `X402Module`, the `@X402()` and `@X402Payment()` decorators, on the Express and Fastify platforms.
- `@cryptonly/x402` adds `createX402RouteSource()` and `createResourceServer()`: the dashboard price loader the framework packages share.
