# Changelog

## 0.2.1

- The API key is sent as `Authorization: Bearer <key>`, not in the `x-tenant-api-key` header. Nothing to change on your side. The API still accepts the old header, so older versions keep working. `MERCHANT_API_KEY_HEADER` is deprecated.

## 0.2.0

- `DISCOVERY_FEED_URL` and `SANDBOX_DISCOVERY_FEED_URL` are renamed to `DISCOVERY_FACILITATOR_URL` and `SANDBOX_DISCOVERY_FACILITATOR_URL`. They are facilitator URLs for `with_bazaar(...)`; the feed itself is at `<url>/discovery/resources`.
